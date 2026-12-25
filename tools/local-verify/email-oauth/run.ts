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
import { Seeder, type TestUser } from './seed';
import { trpcMutation, trpcQuery } from './trpc';
import type { Managed } from './stack';
import {
  buildAttestation,
  bundleVerdict,
  evaluateIsolation,
  notAvailableVerdict,
  onlyGoogle,
  PROVIDER_LABEL,
  PROVIDERS,
  reportFlow,
  sourceCommitLabel,
  syncWindowMs,
  type Check,
  type ListedMail,
} from './verdicts';

function repoRoot(): string {
  return process.cwd();
}

/** The commit the run's code comes from; "-dirty" when tracked files other than the evidence differ. */
function sourceCommit(root: string): string {
  const git = (args: string[]) =>
    spawnSync('git', args, { cwd: root, encoding: 'utf8', windowsHide: true }).stdout.trim();
  const dirty = git([
    'status',
    '--porcelain',
    '--untracked-files=no',
    '--',
    '.',
    ':!.specify/sprints/sprint-26/attestations/MVP-001',
  ]);
  return sourceCommitLabel(git(['rev-parse', 'HEAD']), dirty !== '');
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

function needsBuild(config: RunConfig, root: string, argv: string[]): boolean {
  return (
    argv.includes('--build') ||
    !hasWebBuild(config) ||
    !fs.existsSync(path.join(root, 'apps/api/dist/main.js'))
  );
}

async function main(): Promise<number> {
  const root = repoRoot();
  const config = loadConfig(process.env, root);
  if (relaunchUnderSlot()) return relaunchResult;
  // The slot queue removes apps/*/.next when an exclusive hold ends, so the builds happen inside this hold.
  if (needsBuild(config, root, process.argv)) {
    console.log('building the API and the web app (this takes several minutes)');
    buildAll(config);
    if (process.argv.includes('--build')) return 0;
  }

  const startedAt = new Date();
  const commit = sourceCommit(root);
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
  const bundleCheck = bundleVerdict(bundle);
  check(bundleCheck.name, bundleCheck.passed, bundleCheck.evidence);
  if (!bundleCheck.passed) {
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
    const notAvailable = notAvailableVerdict({
      copy: notYetText,
      microsoftButtons: await myMailbox(page)
        .getByRole('button', { name: 'Connect Microsoft', exact: true })
        .count(),
      zohoButtons: await myMailbox(page)
        .getByRole('button', { name: 'Connect Zoho Mail', exact: true })
        .count(),
    });
    check(notAvailable.name, notAvailable.passed, notAvailable.evidence);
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
      syncWindowMs: syncWindowMs(config.mailboxIntervalMs, config.tickIntervalMs),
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

    for (const r of results) {
      reportFlow(r, flow.syncWindowMs, check);
      for (const line of r.detail) console.log(`      ${line}`);
    }
    check(
      'Tenant B (Gmail) connected, sent and received',
      resultB.connected && resultB.replyLatencyMs !== null,
      resultB.detail.join('; ') || 'ok'
    );

    // ---- stage 4: tenant isolation --------------------------------------------------------------
    for (const c of await gatherIsolation({
      seeder,
      users,
      userB,
      identityB,
      customer: customers.GMAIL,
      api: u.api,
    })) {
      check(c.name, c.passed, c.evidence);
    }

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
      shotsDir,
      startedAt,
      windowMs: flow.syncWindowMs,
      sourceCommit: commit,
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
  identityB: FakeIdentity;
  customer: FakeIdentity;
  api: string;
}

/** Reads the database and the API for the two workspaces; the verdicts are in verdicts.ts. */
async function gatherIsolation(args: IsolationArgs): Promise<Check[]> {
  const { seeder, users, userB, api } = args;
  const tenantA = users.GMAIL.tenantId;
  const tenantB = userB.tenantId;
  const rows = await seeder.query<{ tenantId: string; n: bigint }>(
    `SELECT "tenantId", count(*) AS n FROM email_records WHERE "fromEmail" = $1 OR "toEmail" = $1 GROUP BY "tenantId"`,
    args.customer.address
  );
  const crossing = await seeder.query<{ n: bigint }>(
    `SELECT count(*) AS n FROM email_records r
       JOIN email_mailboxes m ON m.id = r."mailboxId"
      WHERE r."tenantId" <> m."tenantId"`
  );
  const listA = await trpcQuery<ListedMail>(api, users.GMAIL, 'email.listEmails', {
    limit: 100,
    offset: 0,
  });
  const listB = await trpcQuery<ListedMail>(api, userB, 'email.listEmails', {
    limit: 100,
    offset: 0,
  });
  const reply = listA.emails.find((e) => e.subject.toLowerCase().startsWith('re:'));
  const threadId = reply?.threadId ?? reply?.id ?? '';
  // A refusal counts as nothing returned.
  const leakedMessages = await trpcQuery<{ emails: unknown[] }>(api, userB, 'email.getThread', {
    threadId,
  }).then(
    (t) => t.emails.length,
    () => 0
  );
  const mailboxes = await seeder.query<{ tenantId: string; refreshToken: string | null }>(
    `SELECT "tenantId", "refreshToken" FROM email_mailboxes WHERE "tenantId" IN ($1, $2)`,
    tenantA,
    tenantB
  );
  const mine = await trpcQuery<{ mailbox?: { fromAddress?: string } | null }>(
    api,
    userB,
    'emailMailbox.getMine'
  );
  return evaluateIsolation({
    tenantA,
    tenantB,
    customerAddress: args.customer.address,
    identityBAddress: args.identityB.address,
    rowsPerTenant: rows.map((r) => ({ tenantId: r.tenantId, n: Number(r.n) })),
    crossingRows: Number(crossing[0]?.n ?? 0),
    listA,
    listB,
    leakedMessages,
    mailboxes,
    mineForB: mine.mailbox?.fromAddress,
  });
}

interface AttestationArgs {
  config: RunConfig;
  checks: Check[];
  shotsDir: string;
  startedAt: Date;
  windowMs: number;
  sourceCommit: string;
}

function writeAttestation(a: AttestationArgs): void {
  const files = fs.readdirSync(a.shotsDir).filter((f) => f.endsWith('.png') && !f.startsWith('_'));
  const attestation = buildAttestation({
    checks: a.checks,
    mailboxIntervalMs: a.config.mailboxIntervalMs,
    tickIntervalMs: a.config.tickIntervalMs,
    windowMs: a.windowMs,
    sourceCommit: a.sourceCommit,
    startedAt: a.startedAt,
    now: new Date(),
    screenshotFiles: files,
    hashOf: (f) => sha256(path.join(a.shotsDir, f)),
  });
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
