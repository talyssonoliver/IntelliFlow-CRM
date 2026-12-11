/**
 * The browser side of the MVP-001 email run: sign in as a made-up user, connect a mailbox through
 * the fake provider, send, wait for the reply to be synced, open the thread, disconnect, and
 * record what was seen (failed requests, timings, screenshots). Test tooling only.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page, Request } from '@playwright/test';
import type { FakeIdentity, FakeProvider, ProviderId } from './fake-provider';
import { type Seeder, type TestUser, trpcMutation, trpcQuery } from './seed';

/** The "My mailbox" card; the page has a second one for the company mailbox with its own buttons. */
export function myMailbox(page: Page) {
  return page.getByLabel('My mailbox');
}

/** The cookie banner covers the bottom of the page (the Send bar); decline it like a visitor would. */
export async function declineCookies(page: Page): Promise<void> {
  await page
    .getByRole('button', { name: 'Reject All', exact: true })
    .click({ timeout: 4_000 })
    .catch(() => undefined);
}

export const PROVIDER_LABEL: Record<ProviderId, string> = {
  GMAIL: 'Google',
  MICROSOFT: 'Microsoft',
  ZOHO: 'Zoho Mail',
};

const VIEWPORTS = {
  '390': { width: 390, height: 844 },
  desktop: { width: 1440, height: 900 },
} as const;

type ViewportName = keyof typeof VIEWPORTS;

export interface Recorder {
  failed: Array<{ method: string; url: string; failure: string }>;
  aborted: number;
  badStatus: Array<{ status: number; url: string }>;
  requests: number;
}

export function newRecorder(): Recorder {
  return { failed: [], aborted: 0, badStatus: [], requests: 0 };
}

/** Counts failed requests and 4xx/5xx answers from this run's web app and API (not the fake). */
export function watch(page: Page, recorder: Recorder, origins: string[]): () => void {
  const ours = (url: string) => origins.some((origin) => url.startsWith(origin));
  const onRequest = () => {
    recorder.requests += 1;
  };
  const onFailed = (request: Request) => {
    if (!ours(request.url())) return;
    const failure = request.failure()?.errorText ?? 'unknown';
    // A page that navigates away cancels its own in-flight fetches; that is not a failed request.
    if (failure === 'net::ERR_ABORTED') {
      recorder.aborted += 1;
      return;
    }
    recorder.failed.push({ method: request.method(), url: request.url(), failure });
  };
  const onResponse = (response: { status(): number; url(): string }) => {
    if (ours(response.url()) && response.status() >= 400) {
      recorder.badStatus.push({ status: response.status(), url: response.url() });
    }
  };
  page.on('request', onRequest);
  page.on('requestfailed', onFailed);
  page.on('response', onResponse);
  return () => {
    page.off('request', onRequest);
    page.off('requestfailed', onFailed);
    page.off('response', onResponse);
  };
}

export async function signIn(
  context: BrowserContext,
  page: Page,
  webUrl: string,
  user: TestUser
): Promise<void> {
  await context.clearCookies();
  await context.addCookies([
    {
      name: 'accessToken',
      value: user.accessToken,
      url: webUrl,
      expires: user.expiresAt,
      sameSite: 'Lax',
    },
  ]);
  await page.goto(`${webUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(
    ([access, refresh]) => {
      localStorage.clear();
      sessionStorage.clear();
      localStorage.setItem('accessToken', access!);
      localStorage.setItem('refreshToken', refresh!);
    },
    [user.accessToken, user.refreshToken]
  );
}

async function shot(
  page: Page,
  dir: string,
  provider: ProviderId,
  stage: string,
  recorded: Capture[],
  tag: string
): Promise<void> {
  for (const name of Object.keys(VIEWPORTS) as ViewportName[]) {
    await page.setViewportSize(VIEWPORTS[name]);
    await page.waitForTimeout(400);
    const file = `${tag}-${stage}-${name}.png`;
    await page.screenshot({ path: path.join(dir, file), fullPage: false });
    recorded.push({ provider, stage, viewport: name, file });
  }
  await page.setViewportSize(VIEWPORTS.desktop);
}

export interface Capture {
  provider: ProviderId;
  stage: string;
  viewport: ViewportName;
  file: string;
}

export interface FlowContext {
  context: BrowserContext;
  page: Page;
  fake: FakeProvider;
  seeder: Seeder;
  webUrl: string;
  apiUrl: string;
  shotsDir: string;
  /** The longest the reply may take to show, from the sync settings of this run. */
  syncWindowMs: number;
  captures: Capture[];
}

export interface FlowResult {
  provider: ProviderId;
  address: string;
  connected: boolean;
  recorder: Recorder;
  sentFrom: string | null;
  sentFromMatches: boolean;
  replyLatencyMs: number | null;
  replyWithinInterval: boolean;
  threadMessagesInApi: number;
  threadShownInUi: boolean;
  revokedAtProvider: boolean;
  disconnectedInDb: boolean;
  tokenClearedInDb: boolean;
  detail: string[];
}

interface MailboxRow {
  status: string;
  hasToken: boolean;
  kind: string;
  tenantId: string;
}

export async function mailboxRow(seeder: Seeder, userId: string): Promise<MailboxRow | null> {
  const rows = await seeder.query<{
    status: string;
    has_token: boolean;
    kind: string;
    tenantId: string;
  }>(
    `SELECT status, ("refreshToken" IS NOT NULL) AS has_token, kind, "tenantId"
       FROM email_mailboxes WHERE "userId" = $1 ORDER BY "createdAt" DESC LIMIT 1`,
    userId
  );
  const row = rows[0];
  return row
    ? { status: row.status, hasToken: row.has_token, kind: row.kind, tenantId: row.tenantId }
    : null;
}

async function pollUntil<T>(
  read: () => Promise<T | null>,
  timeoutMs: number,
  everyMs = 500
): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/** One provider, one user: connect, send, reply, sync, thread, disconnect. */
export async function runProviderFlow(
  ctx: FlowContext,
  provider: ProviderId,
  user: TestUser,
  identity: FakeIdentity,
  contact: FakeIdentity,
  options: { keepConnected?: boolean; tag?: string } = {}
): Promise<FlowResult> {
  const tag = options.tag ?? provider.toLowerCase();
  const { page, fake, seeder, webUrl, apiUrl } = ctx;
  const label = PROVIDER_LABEL[provider];
  const recorder = newRecorder();
  const detail: string[] = [];
  const stopWatching = watch(page, recorder, [webUrl, apiUrl]);
  const result: FlowResult = {
    provider,
    address: identity.address,
    connected: false,
    recorder,
    sentFrom: null,
    sentFromMatches: false,
    replyLatencyMs: null,
    replyWithinInterval: false,
    threadMessagesInApi: 0,
    threadShownInUi: false,
    revokedAtProvider: false,
    disconnectedInDb: false,
    tokenClearedInDb: false,
    detail,
  };

  try {
    await signIn(ctx.context, page, webUrl, user);

    // ---- connect -----------------------------------------------------------------------
    await page.goto(`${webUrl}/email/email-settings`, { waitUntil: 'domcontentloaded' });
    const connectButton = myMailbox(page).getByRole('button', {
      name: `Connect ${label}`,
      exact: true,
    });
    await connectButton.waitFor({ state: 'visible', timeout: 60_000 });
    await declineCookies(page);
    await shot(page, ctx.shotsDir, provider, '1-connect-button', ctx.captures, tag);
    fake.nextConsent(provider, identity);
    await connectButton.click();
    await page.waitForURL(/\/email\/email-settings/, { timeout: 60_000 });
    await myMailbox(page)
      .getByText('Connected', { exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 60_000 });
    await myMailbox(page)
      .getByText(identity.address)
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 });
    result.connected = true;
    await page.waitForTimeout(1_000);
    await shot(page, ctx.shotsDir, provider, '2-connected', ctx.captures, tag);

    // ---- the customer, then the send ---------------------------------------------------
    await trpcMutation(apiUrl, user, 'lead.create', {
      email: contact.address,
      firstName: contact.name.split(' ')[0],
      lastName: contact.name.split(' ').slice(1).join(' ') || 'Contact',
      source: 'WEBSITE',
    });
    const subject = `Quote for the ${label} shop fit-out ${String(Date.now() % 100000)}`;
    const body = `Hello ${contact.name.split(' ')[0]}, here is the quote we talked about. Say yes and we start Monday.`;
    await page.goto(`${webUrl}/email/compose?to=${encodeURIComponent(contact.address)}`, {
      waitUntil: 'domcontentloaded',
    });
    await page.getByLabel('Subject').waitFor({ state: 'visible', timeout: 60_000 });
    await declineCookies(page);
    await page.getByLabel('Subject').fill(subject);
    await page.getByLabel('Message body').fill(body);
    const sentAt = Date.now();
    await page.getByRole('button', { name: 'Send', exact: true }).click();
    const sent = await pollUntil(async () => {
      const mail = fake.sentBy(identity.address).find((m) => m.subject === subject);
      return mail ?? null;
    }, 60_000);
    if (!sent) {
      detail.push('the provider never received the sent mail');
      return result;
    }
    result.sentFrom = sent.fromHeader ?? sent.from.address;
    result.sentFromMatches =
      (sent.fromHeader ?? identity.address).toLowerCase() === identity.address.toLowerCase();
    detail.push(`provider received the mail ${String(Date.now() - sentAt)} ms after Send`);
    await page.waitForTimeout(1_500);
    // Open the Sent folder so the capture shows the sent message itself.
    await page.goto(`${webUrl}/email`, { waitUntil: 'domcontentloaded' });
    await page
      .getByRole('button', { name: /^Sent/ })
      .first()
      .click({ timeout: 10_000 })
      .catch(() => undefined);
    await page
      .getByText(subject, { exact: false })
      .first()
      .waitFor({ state: 'visible', timeout: 20_000 })
      .catch(() => undefined);
    await page.keyboard.press('Escape');
    await shot(page, ctx.shotsDir, provider, '3-sent', ctx.captures, tag);

    // ---- the reply and the inbox sync ---------------------------------------------------
    const replyText = `Yes please, Monday works. Reference ${String(Date.now() % 10000)}.`;
    const repliedAt = Date.now();
    fake.reply({ mailbox: identity.address, from: contact, text: replyText });
    const arrived = await pollUntil(
      async () => {
        const rows = await seeder.query<{ id: string }>(
          `SELECT id FROM email_records WHERE "tenantId" = $1 AND "fromEmail" = $2 AND body LIKE $3 LIMIT 1`,
          user.tenantId,
          contact.address,
          `%${replyText.slice(0, 20)}%`
        );
        return rows[0] ?? null;
      },
      ctx.syncWindowMs * 2 + 10_000
    );
    result.replyLatencyMs = arrived ? Date.now() - repliedAt : null;
    result.replyWithinInterval =
      result.replyLatencyMs !== null && result.replyLatencyMs <= ctx.syncWindowMs;
    if (!arrived) {
      detail.push('the reply was not stored by the inbox sync');
      return result;
    }

    // ---- the thread --------------------------------------------------------------------
    const listed = await trpcQuery<{
      emails: Array<{ id: string; threadId?: string | null; subject: string }>;
    }>(apiUrl, user, 'email.listEmails', { limit: 50, offset: 0 });
    const replyRow = listed.emails.find(
      (e) => e.subject.toLowerCase().startsWith('re:') && e.subject.includes(subject)
    );
    const threadId = replyRow?.threadId ?? replyRow?.id;
    if (threadId) {
      const thread = await trpcQuery<{ emails: unknown[] }>(apiUrl, user, 'email.getThread', {
        threadId,
      });
      result.threadMessagesInApi = thread.emails.length;
    }
    await page.goto(`${webUrl}/email`, { waitUntil: 'domcontentloaded' });
    const row = page.getByRole('list', { name: 'Email list' }).getByText(`Re: ${subject}`).first();
    await row.waitFor({ state: 'visible', timeout: 60_000 });
    await row.click();
    await page
      .getByText(replyText, { exact: false })
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 });
    // The sent message sits collapsed above the reply: open every collapsed one.
    // Only the message headers ("... to <address>"), not the account menu or the navigation.
    const collapsed = page
      .locator('button[aria-expanded="false"]')
      .filter({ hasText: /\bto\b\s+\S+@/ });
    for (const toggle of await collapsed.all()) {
      await toggle.click({ timeout: 2_000 }).catch(() => undefined);
    }
    await page
      .getByText(body, { exact: false })
      .first()
      .waitFor({ state: 'visible', timeout: 15_000 })
      .catch(() => undefined);
    result.threadShownInUi =
      (await page.getByText(replyText, { exact: false }).count()) > 0 &&
      (await page.getByText(body, { exact: false }).count()) > 0;
    await shot(page, ctx.shotsDir, provider, '4-thread', ctx.captures, tag);

    // ---- disconnect --------------------------------------------------------------------
    if (options.keepConnected) return result;
    await page.goto(`${webUrl}/email/email-settings`, { waitUntil: 'domcontentloaded' });
    await myMailbox(page).getByRole('button', { name: 'Disconnect', exact: true }).click();
    await page.getByRole('button', { name: 'Disconnect Mailbox', exact: true }).click();
    await myMailbox(page)
      .getByText('Not connected', { exact: true })
      .first()
      .waitFor({ state: 'visible', timeout: 60_000 });
    await shot(page, ctx.shotsDir, provider, '5-disconnected', ctx.captures, tag);
    const after = await mailboxRow(seeder, user.userId);
    result.disconnectedInDb = after?.status === 'DISCONNECTED';
    result.tokenClearedInDb = after !== null && !after.hasToken;
    result.revokedAtProvider = fake.revocations.some(
      (r) => r.provider === provider && r.address === identity.address
    );
  } catch (error) {
    detail.push(
      `flow stopped: ${error instanceof Error ? error.message.split('\n')[0] : String(error)}`
    );
    const failureShot = path.join(ctx.shotsDir, `_failure-${tag}.png`);
    await page.screenshot({ path: failureShot }).catch(() => undefined);
  } finally {
    stopWatching();
  }
  return result;
}

export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}
