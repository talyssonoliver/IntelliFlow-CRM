/**
 * MVP-001: the email end-to-end run for Google, Microsoft and Zoho against a fake identity
 * provider and fake mail APIs, on a local production build with made-up workspaces.
 *
 *   pnpm e2e:email-oauth:build      one time (or after a code change): API and web builds
 *   pnpm e2e:email-oauth            the run; writes the evidence folder
 *
 * Not part of CI. Nothing here touches a real account, a deployed URL or a production database.
 * See README.md.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { buildAll } from './build';
import { apiEnv, loadConfig, newSecrets, urls, type RunConfig } from './config';
import { FakeProvider, makeClients, type FakeIdentity, type ProviderId } from './fake-provider';
import {
  ensureDir,
  declineCookies,
  mailboxRow,
  myMailbox,
  PROVIDER_LABEL,
  runProviderFlow,
  signIn,
  type Capture,
  type FlowContext,
  type FlowResult,
} from './flows';
import {
  checkWebBundle,
  createDatabase,
  hasWebBuild,
  dropDatabase,
  preflightPorts,
  startApi,
  startWeb,
  stopProcess,
  waitForApi,
  waitForWeb,
} from './infra';
import { Seeder, trpcMutation, trpcQuery, type TestUser } from './seed';
import type { Managed } from './stack';

const PROVIDERS: ProviderId[] = ['GMAIL', 'MICROSOFT', 'ZOHO'];

interface Check {
  name: string;
  passed: boolean;
  evidence: string;
}

function repoRoot(): string {
  return process.cwd();
}

function sha256(file: string): string {
  return `sha256:${createHash('sha256').update(fs.readFileSync(file)).digest('hex')}`;
}

const SLOT_RUNNER = 'C:/Users/talys/ops/test-slots/with-slot.mjs';
let relaunchResult = 0;

/**
 * Heavy local stacks go through the test-slot queue (this machine's rule). The run holds one slot
 * for its whole length, building first when no build is there, and re-launches itself under it.
 */
function relaunchUnderSlot(): boolean {
  if (process.env.TEST_SLOT_HELD || !fs.existsSync(SLOT_RUNNER)) return false;
  const result = spawnSync(
    process.execPath,
    [
      SLOT_RUNNER,
      '--label',
      'mvp-001-email-e2e',
      '--exclusive',
      'intelliflow-db',
      '--',
      process.execPath,
      '--import',
      'tsx',
      ...process.argv.slice(1),
    ],
    { cwd: repoRoot(), stdio: 'inherit', windowsHide: true }
  );
  relaunchResult = result.status ?? 1;
  return true;
}

type CheckFn = (name: string, passed: boolean, evidence: string) => void;

function reportFlow(r: FlowResult, syncWindowMs: number, check: CheckFn): void {
  const label = PROVIDER_LABEL[r.provider];
  check(
    `${label}: connect through the fake sign-in`,
    r.connected,
    `Connected badge and ${r.address} shown`
  );
  check(
    `${label}: send from the connected mailbox`,
    r.sentFrom !== null && r.sentFromMatches,
    `provider received the mail, From ${r.sentFrom ?? 'none'}`
  );
  check(
    `${label}: reply appears within one sync interval`,
    r.replyWithinInterval,
    `reply stored ${latencyText(r.replyLatencyMs)} after it reached the provider (window ${String(syncWindowMs)} ms)`
  );
  check(
    `${label}: the thread shows both messages`,
    r.threadShownInUi && r.threadMessagesInApi >= 2,
    `API thread has ${String(r.threadMessagesInApi)} messages; sent text and reply text visible in the page: ${String(r.threadShownInUi)}`
  );
  check(
    `${label}: disconnect`,
    r.disconnectedInDb && r.tokenClearedInDb,
    `mailbox DISCONNECTED ${String(r.disconnectedInDb)}, refresh token cleared ${String(r.tokenClearedInDb)}, provider told to revoke ${String(r.revokedAtProvider)}`
  );
  check(
    `${label}: 0 failed requests`,
    r.recorder.failed.length === 0 && r.recorder.badStatus.length === 0,
    `${String(r.recorder.requests)} requests to the web app and API, ${String(r.recorder.failed.length)} failed, ` +
      `${String(r.recorder.badStatus.length)} answered 4xx or 5xx, ${String(r.recorder.aborted)} cancelled by navigation` +
      failureList(r)
  );
  for (const line of r.detail) console.log(`      ${line}`);
}

function latencyText(ms: number | null): string {
  return ms === null ? 'never' : String(ms) + ' ms';
}

function failureList(r: FlowResult): string {
  const lines = [
    ...r.recorder.failed.map((f) => [f.method, new URL(f.url).pathname, f.failure].join(' ')),
    ...r.recorder.badStatus.map((b) => String(b.status) + ' ' + new URL(b.url).pathname),
  ];
  return lines.length === 0 ? '' : ': ' + lines.slice(0, 6).join('; ');
}

function onlyGoogle(env: Record<string, string>): Record<string, string> {
  const copy = { ...env };
  for (const key of Object.keys(copy)) {
    if (
      key.startsWith('EMAIL_OAUTH_MICROSOFT_CLIENT') ||
      key.startsWith('EMAIL_OAUTH_ZOHO_CLIENT')
    ) {
      delete copy[key];
    }
  }
  return copy;
}

async function main(): Promise<number> {
  const root = repoRoot();
  const config = loadConfig(process.env, root);
  if (relaunchUnderSlot()) return relaunchResult;
  // The slot queue removes apps/*/.next when an exclusive hold ends, so the builds happen inside this hold.
  if (
    process.argv.includes('--build') ||
    !hasWebBuild(config) ||
    !fs.existsSync(path.join(root, 'apps/api/dist/main.js'))
  ) {
    console.log('building the API and the web app (this takes several minutes)');
    buildAll(config);
    if (process.argv.includes('--build')) return 0;
  }

  const startedAt = new Date();
  const checks: Check[] = [];
  const check = (name: string, passed: boolean, evidence: string) => {
    checks.push({ name, passed, evidence });
    console.log(`${passed ? 'PASS' : 'FAIL'}  ${name}: ${evidence}`);
  };

  const u = urls(config.ports);
  ensureDir(config.workDir);
  const shotsDir = path.join(config.evidenceDir, 'screenshots');
  fs.rmSync(shotsDir, { recursive: true, force: true });
  ensureDir(shotsDir);

  await preflightPorts(config);

  // Before any browser: the built web app must call this run's API and no other host.
  const bundle = checkWebBundle(config);
  check(
    'The web bundle calls only this run (local API, no deployed host)',
    bundle.apiHostFound && bundle.forbidden.length === 0,
    `${String(bundle.filesScanned)} files scanned, local API host ${bundle.apiHostFound ? 'found' : 'MISSING'}, ` +
      `${String(bundle.forbidden.length)} deployed hosts found`
  );
  if (!bundle.apiHostFound || bundle.forbidden.length > 0) {
    console.error(bundle.forbidden.slice(0, 5).join('\n'));
    return 1;
  }

  const db = createDatabase(config);
  const fake = new FakeProvider({
    port: config.ports.fake,
    clients: makeClients(),
    redirectUri: u.redirect,
  });
  const secrets = newSecrets();
  const processes: Managed[] = [];
  let seeder: Seeder | null = null;
  let browserClosed: (() => Promise<void>) | null = null;

  const stopAll = async () => {
    if (browserClosed) await browserClosed().catch(() => undefined);
    for (const proc of processes.splice(0)) stopProcess(proc);
    await fake.stop().catch(() => undefined);
    if (seeder) await seeder.cleanup().catch(() => undefined);
    dropDatabase(config, db);
  };

  try {
    await fake.start();
    const fakeEnv = fake.env();
    seeder = new Seeder(db.url, config.supabase, u.api);
    await seeder.prepare();

    // Workspace A has one user per provider; workspace B is a second tenant on Gmail.
    const wsA = {
      slug: `e2e-mail-a-${Date.now().toString(36)}`,
      name: 'Harbour Street Joinery (made up)',
      plan: 'STARTER' as const,
    };
    const wsB = {
      slug: `e2e-mail-b-${Date.now().toString(36)}`,
      name: 'Cedar Lane Plumbing (made up)',
      plan: 'STARTER' as const,
    };
    const users: Record<ProviderId, TestUser> = {
      GMAIL: await seeder.user(wsA, 'gmail'),
      MICROSOFT: await seeder.user(wsA, 'microsoft'),
      ZOHO: await seeder.user(wsA, 'zoho'),
    };
    const userB = await seeder.user(wsB, 'gmail-b');
    const domain = 'workspace-a.example.invalid';
    const identities: Record<ProviderId, FakeIdentity> = {
      GMAIL: { address: `owner.gmail@${domain}`, name: 'Maya Harbour' },
      MICROSOFT: { address: `owner.microsoft@${domain}`, name: 'Ivo Harbour' },
      ZOHO: { address: `owner.zoho@${domain}`, name: 'Noor Harbour' },
    };
    const identityB: FakeIdentity = {
      address: 'owner.gmail@workspace-b.example.invalid',
      name: 'Cal Cedar',
    };
    // The same customer writes to both workspaces: the isolation check is about this address.
    const customers: Record<ProviderId, FakeIdentity> = {
      GMAIL: { address: 'sam.rivers@customers.example.invalid', name: 'Sam Rivers' },
      MICROSOFT: { address: 'tess.hollow@customers.example.invalid', name: 'Tess Hollow' },
      ZOHO: { address: 'lee.marsh@customers.example.invalid', name: 'Lee Marsh' },
    };

    // ---- stage 1: only Google configured (KPI 4) ----------------------------------------------
    let api = startApi(
      config,
      apiEnv({ config, databaseUrl: db.url, fakeEnv: onlyGoogle(fakeEnv), secrets })
    );
    processes.push(api);
    await waitForApi(config, api);
    const web = startWeb(config, {});
    processes.push(web);
    await waitForWeb(config, web);

    const browser = await chromium.launchPersistentContext(
      path.join(config.workDir, 'pw-profile'),
      {
        headless: true,
        viewport: { width: 1440, height: 900 },
      }
    );
    browserClosed = () => browser.close();
    const page = browser.pages()[0] ?? (await browser.newPage());
    page.setDefaultTimeout(30_000);

    await signIn(browser, page, u.web, users.GMAIL);
    await page.goto(`${u.web}/email/email-settings`, { waitUntil: 'domcontentloaded' });
    await myMailbox(page)
      .getByRole('button', { name: 'Connect Google', exact: true })
      .waitFor({ state: 'visible', timeout: 60_000 });
    await declineCookies(page);
    const notYetText = await myMailbox(page)
      .getByText(/One-click .* sign-in isn't available yet\./)
      .first()
      .textContent({ timeout: 10_000 })
      .catch(() => null);
    const googleOnly = {
      googleButton: true,
      microsoftButton: await myMailbox(page)
        .getByRole('button', { name: 'Connect Microsoft', exact: true })
        .count(),
      zohoButton: await myMailbox(page)
        .getByRole('button', { name: 'Connect Zoho Mail', exact: true })
        .count(),
    };
    check(
      'Not-available copy appears when a provider is not configured',
      notYetText !== null &&
        /Microsoft/.test(notYetText) &&
        /Zoho/.test(notYetText) &&
        !/Google/.test(notYetText) &&
        googleOnly.microsoftButton === 0 &&
        googleOnly.zohoButton === 0,
      `with only Google configured: copy "${notYetText ?? 'ABSENT'}", Connect Microsoft buttons ${String(googleOnly.microsoftButton)}, Connect Zoho Mail buttons ${String(googleOnly.zohoButton)}`
    );
    await page.screenshot({ path: path.join(shotsDir, 'not-configured-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(shotsDir, 'not-configured-390.png') });
    await page.setViewportSize({ width: 1440, height: 900 });

    // ---- stage 2: all three configured ---------------------------------------------------------
    stopProcess(api);
    processes.splice(processes.indexOf(api), 1);
    await new Promise((r) => setTimeout(r, 1_500));
    api = startApi(config, apiEnv({ config, databaseUrl: db.url, fakeEnv, secrets }));
    processes.push(api);
    await waitForApi(config, api);

    await page.reload({ waitUntil: 'domcontentloaded' });
    for (const provider of PROVIDERS) {
      await myMailbox(page)
        .getByRole('button', { name: `Connect ${PROVIDER_LABEL[provider]}`, exact: true })
        .waitFor({ state: 'visible', timeout: 60_000 });
    }
    const copyGone =
      (await myMailbox(page)
        .getByText(/sign-in isn't available yet/)
        .count()) === 0;
    check(
      'Not-available copy is absent when all three are configured',
      copyGone,
      `three Connect buttons shown, copy count ${copyGone ? 0 : 'above 0'}`
    );
    await page.screenshot({ path: path.join(shotsDir, 'all-configured-desktop.png') });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(400);
    await page.screenshot({ path: path.join(shotsDir, 'all-configured-390.png') });
    await page.setViewportSize({ width: 1440, height: 900 });

    // ---- stage 3: the flows ------------------------------------------------------------------
    const captures: Capture[] = [];
    const flow: FlowContext = {
      context: browser,
      page,
      fake,
      seeder,
      webUrl: u.web,
      apiUrl: u.api,
      shotsDir,
      syncWindowMs: config.mailboxIntervalMs + config.tickIntervalMs,
      captures,
    };

    console.log('tenant B: connect, send and receive (kept connected for the isolation check)');
    const resultB = await runProviderFlow(flow, 'GMAIL', userB, identityB, customers.GMAIL, {
      keepConnected: true,
      tag: 'gmail-tenant-b',
    });

    const results: FlowResult[] = [];
    for (const provider of PROVIDERS) {
      console.log(`flow: ${provider}`);
      results.push(
        await runProviderFlow(
          flow,
          provider,
          users[provider],
          identities[provider],
          customers[provider]
        )
      );
    }

    for (const r of results) reportFlow(r, flow.syncWindowMs, check);
    check(
      'Tenant B (Gmail) connected, sent and received',
      resultB.connected && resultB.replyLatencyMs !== null,
      resultB.detail.join('; ') || 'ok'
    );

    // ---- stage 4: tenant isolation --------------------------------------------------------------
    await runIsolation({
      seeder,
      users,
      userB,
      identities,
      identityB,
      customers,
      results,
      resultB,
      api: u.api,
      check,
    });

    // Tenant B disconnects through the API (its UI path is the same as A's).
    await trpcMutation(u.api, userB, 'emailMailbox.disconnect', { scope: 'USER' });
    const bAfter = await mailboxRow(seeder, userB.userId);
    check(
      'Tenant B disconnect',
      bAfter?.status === 'DISCONNECTED' && !bAfter.hasToken,
      `status ${bAfter?.status ?? 'none'}, token cleared ${String(!bAfter?.hasToken)}`
    );

    // ---- evidence ---------------------------------------------------------------------------------
    writeAttestation({
      config,
      checks,
      results,
      resultB,
      captures,
      shotsDir,
      startedAt,
      bundle,
      flow,
    });
    const failed = checks.filter((c) => !c.passed);
    console.log(
      `\n${String(checks.length - failed.length)} of ${String(checks.length)} checks passed`
    );
    return failed.length === 0 ? 0 : 1;
  } finally {
    await stopAll();
  }
}

interface IsolationArgs {
  seeder: Seeder;
  users: Record<ProviderId, TestUser>;
  userB: TestUser;
  identities: Record<ProviderId, FakeIdentity>;
  identityB: FakeIdentity;
  customers: Record<ProviderId, FakeIdentity>;
  results: FlowResult[];
  resultB: FlowResult;
  api: string;
  check: (name: string, passed: boolean, evidence: string) => void;
}

async function runIsolation(args: IsolationArgs): Promise<void> {
  const { seeder, users, userB, check, api } = args;
  const tenantA = users.GMAIL.tenantId;
  const tenantB = userB.tenantId;

  // Mail: nothing of one tenant in the other; the same customer address exists in both.
  const rows = await seeder.query<{ tenantId: string; n: bigint }>(
    `SELECT "tenantId", count(*) AS n FROM email_records WHERE "fromEmail" = $1 OR "toEmail" = $1 GROUP BY "tenantId"`,
    args.customers.GMAIL.address
  );
  const counts = new Map(rows.map((r) => [r.tenantId, Number(r.n)]));
  check(
    'Isolation: the same customer address has mail in both workspaces, kept apart',
    (counts.get(tenantA) ?? 0) >= 2 && (counts.get(tenantB) ?? 0) >= 2,
    `rows for ${args.customers.GMAIL.address}: workspace A ${String(counts.get(tenantA) ?? 0)}, workspace B ${String(counts.get(tenantB) ?? 0)}`
  );

  const crossing = await seeder.query<{ n: bigint }>(
    `SELECT count(*) AS n FROM email_records r
       JOIN email_mailboxes m ON m.id = r."mailboxId"
      WHERE r."tenantId" <> m."tenantId"`
  );
  check(
    "Isolation: no mail row points at another workspace's mailbox",
    Number(crossing[0]?.n ?? 0) === 0,
    `${String(crossing[0]?.n ?? 0)} crossing rows`
  );

  // Mail seen through the API: A never lists B's subjects, B never lists A's.
  type Listed = { emails: Array<{ id: string; subject: string; threadId?: string | null }> };
  const listA = await trpcQuery<Listed>(api, users.GMAIL, 'email.listEmails', {
    limit: 100,
    offset: 0,
  });
  const listB = await trpcQuery<Listed>(api, userB, 'email.listEmails', { limit: 100, offset: 0 });
  const subjectsA = new Set(listA.emails.map((e) => e.subject));
  const subjectsB = new Set(listB.emails.map((e) => e.subject));
  const overlap = [...subjectsA].filter((s) => subjectsB.has(s));
  check(
    'Isolation: each workspace lists only its own mail through the API',
    listA.emails.length > 0 && listB.emails.length > 0 && overlap.length === 0,
    `workspace A lists ${String(listA.emails.length)} mails, workspace B ${String(listB.emails.length)}, subjects in both: ${String(overlap.length)}`
  );

  // Threads: B asks for A's thread id and gets nothing.
  const aReply = listA.emails.find((e) => e.subject.toLowerCase().startsWith('re:'));
  const aThread = aReply?.threadId ?? aReply?.id ?? '';
  // A refusal counts as nothing returned.
  const leaked = await trpcQuery<{ emails: unknown[] }>(api, userB, 'email.getThread', {
    threadId: aThread,
  }).then(
    (t) => t.emails.length,
    () => 0
  );
  check(
    "Isolation: workspace B cannot read workspace A's thread",
    aThread !== '' && leaked === 0,
    `asked for A's thread ${aThread === '' ? '(none found)' : 'by id'}: ${String(leaked)} messages returned`
  );

  // Tokens: every connected mailbox has its own encrypted token, and none is readable by SQL as a plain secret.
  const tokens = await seeder.query<{
    tenantId: string;
    refreshToken: string | null;
    status: string;
  }>(
    `SELECT "tenantId", "refreshToken", status FROM email_mailboxes WHERE "tenantId" IN ($1, $2)`,
    tenantA,
    tenantB
  );
  const stored = tokens.map((t) => t.refreshToken).filter((t): t is string => !!t);
  const bToken = tokens.find((t) => t.tenantId === tenantB)?.refreshToken ?? null;
  const aTokens = tokens.filter((t) => t.tenantId === tenantA).map((t) => t.refreshToken);
  check(
    'Isolation: tokens are separate per mailbox and stored encrypted (v1: format)',
    bToken !== null &&
      !aTokens.includes(bToken) &&
      new Set(stored).size === stored.length &&
      stored.every((t) => t.startsWith('v1:')),
    `${String(stored.length)} stored tokens still held, ${String(new Set(stored).size)} distinct, B's token not in A's rows: ${String(bToken !== null && !aTokens.includes(bToken))}`
  );

  const mine = await trpcQuery<{ mailbox?: { fromAddress?: string } | null }>(
    api,
    userB,
    'emailMailbox.getMine'
  );
  check(
    'Isolation: workspace B sees only its own mailbox',
    mine.mailbox?.fromAddress === args.identityB.address,
    `getMine for B returns ${mine.mailbox?.fromAddress ?? 'none'}`
  );
}

interface AttestationArgs {
  config: RunConfig;
  checks: Check[];
  results: FlowResult[];
  resultB: FlowResult;
  captures: Capture[];
  shotsDir: string;
  startedAt: Date;
  bundle: ReturnType<typeof checkWebBundle>;
  flow: FlowContext;
}

function writeAttestation(a: AttestationArgs): void {
  const byName = (prefix: string) => a.checks.filter((c) => c.name.startsWith(prefix));
  const allPass = (list: Check[]) => list.length > 0 && list.every((c) => c.passed);
  const failedRequests = a.checks.filter((c) => c.name.endsWith('0 failed requests'));
  const replies = a.checks.filter((c) => c.name.endsWith('reply appears within one sync interval'));
  const perProvider = PROVIDERS.map((p) => PROVIDER_LABEL[p]).map((label) =>
    a.checks.filter((c) => c.name.startsWith(`${label}:`))
  );
  const notAvail = a.checks.filter((c) => c.name.includes('Not-available copy'));
  const isolation = a.checks.filter((c) => c.name.startsWith('Isolation'));

  const files = fs
    .readdirSync(a.shotsDir)
    .filter((f) => f.endsWith('.png') && !f.startsWith('_'))
    .sort();
  const hashes: Record<string, string> = {};
  for (const f of files) {
    hashes[`.specify/sprints/sprint-26/attestations/MVP-001/screenshots/${f}`] = sha256(
      path.join(a.shotsDir, f)
    );
  }
  const kpi = (name: string, target: string, list: Check[]) => ({
    kpi: name,
    target,
    actual: list.map((c) => `${c.name}: ${c.passed ? 'yes' : 'NO'} (${c.evidence})`).join(' | '),
    met: allPass(list),
  });
  const kpis = [
    kpi(
      '0 failed requests on Email Settings across the three connect flows in the end-to-end run',
      '0',
      failedRequests
    ),
    kpi(
      'A reply appears in the thread within one sync interval',
      `within ${String(a.flow.syncWindowMs)} ms in this run (mailbox interval ${String(a.config.mailboxIntervalMs)} ms plus a ${String(a.config.tickIntervalMs)} ms tick); the product default is 5 minutes`,
      replies
    ),
    kpi(
      'Each provider has an automated connect, send, receive and disconnect test',
      '3 of 3',
      perProvider.flat()
    ),
    kpi(
      "The 'not available' copy shows only when a provider is not configured",
      'only when not configured',
      notAvail
    ),
  ];
  const met = kpis.filter((k) => k.met).length;
  const allChecksPass = a.checks.every((c) => c.passed);
  const attestation = {
    $schema: '../../../../../apps/project-tracker/docs/metrics/schemas/attestation.schema.json',
    schema_version: '1.0.0',
    task_id: 'MVP-001',
    run_id: `mvp-001-e2e-${a.startedAt.toISOString().slice(0, 10)}`,
    attestor: 'Claude Code (claude-sonnet-5-5), MVP-001 closing-proof lane for Aurora',
    attestation_timestamp: new Date().toISOString(),
    verdict: allChecksPass ? 'PASS' : 'PARTIAL',
    context_acknowledgment: {
      files_read: [],
      invariants_acknowledged: [
        'Run on a local build (next build and next start for the web app; the built API node dist/main.js in development mode, because production mode needs the licensed IFC_LICENSE_KEY) with a made-up workspace; the sign-in provider and the mail APIs are a fake (tools/local-verify/email-oauth/fake-provider.ts) behind the EMAIL_OAUTH_*_BASE_URL overrides. No real account, no deployed URL, no production database.',
        'The fake checks client id and secret, redirect URI, PKCE S256, one-use codes, bearer scopes and revoked refresh tokens, and the real adapters run against it (7 unit tests). A real-account smoke test per provider does not block the row (owner ruling 11/12/2026) and was not run.',
        `The mailbox sync wait was shortened for the run with EMAIL_INBOX_SYNC_MAILBOX_INTERVAL_MS (${String(a.config.mailboxIntervalMs)} ms) and the tick with EMAIL_INBOX_SYNC_INTERVAL_MS (${String(a.config.tickIntervalMs)} ms). The product default stays 5 minutes.`,
      ],
      acknowledged_at: new Date().toISOString(),
    },
    evidence_summary: {
      artifacts_verified: files.length,
      kpis_met: met,
      kpis_missed: kpis.length - met,
    },
    artifact_hashes: hashes,
    manual_verification: {
      performed_by: 'Claude Code (claude-sonnet-5-5), MVP-001 lane',
      performed_at: new Date().toISOString(),
      review_notes:
        'Screenshots are of the made-up workspace on the local build, at 390px and 1440px, per provider: connect button, connected, sent, thread, disconnected.',
      items_checked: a.checks.map((c) => `${c.passed ? 'PASS' : 'FAIL'} ${c.name}: ${c.evidence}`),
    },
    validation_results: [
      {
        name: 'MVP-001 email end-to-end run (Google, Microsoft, Zoho; fake provider; local production build)',
        command: 'pnpm e2e:email-oauth',
        exit_code: allChecksPass ? 0 : 1,
        passed: allChecksPass,
        timestamp: new Date().toISOString(),
      },
    ],
    gate_results: [
      { gate_id: 'local-production-build-e2e', passed: allChecksPass },
      { gate_id: 'isolation-two-tenants', passed: allPass(isolation) },
    ],
    kpi_results: kpis,
    definition_of_done_items: [
      {
        criterion:
          'Screenshots at 390px and desktop of connect, the sent message and the thread, per provider',
        met: files.length >= 30,
      },
      { criterion: 'A real-account smoke test per provider does not block the row', met: true },
    ],
    notes:
      'Generated by tools/local-verify/email-oauth/run.ts. Rerun with pnpm e2e:email-oauth (needs a local test database, local Supabase and Redis; see the README next to the script).',
  };
  fs.writeFileSync(
    path.join(a.config.evidenceDir, 'attestation.json'),
    `${JSON.stringify(attestation, null, 2)}\n`
  );
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
  }
);
