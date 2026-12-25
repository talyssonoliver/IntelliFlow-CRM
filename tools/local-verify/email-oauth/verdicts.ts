/**
 * The pure logic of the MVP-001 email run: what each check means, how requests are counted, the
 * isolation verdicts, the sync-window maths and the attestation document. No process, browser or
 * server is touched here, so it is unit-tested (see __tests__/verdicts.test.ts). The drivers
 * (run.ts, flows.ts) only gather facts and call these. Test tooling only.
 */
import type { ProviderId } from './fake-provider';

export const PROVIDERS: ProviderId[] = ['GMAIL', 'MICROSOFT', 'ZOHO'];

export const PROVIDER_LABEL: Record<ProviderId, string> = {
  GMAIL: 'Google',
  MICROSOFT: 'Microsoft',
  ZOHO: 'Zoho Mail',
};

export interface Check {
  name: string;
  passed: boolean;
  evidence: string;
}

export type CheckFn = (name: string, passed: boolean, evidence: string) => void;

// ---- requests --------------------------------------------------------------------------------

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
export function recorderHandlers(recorder: Recorder, origins: string[]) {
  const ours = (url: string) => origins.some((origin) => url.startsWith(origin));
  return {
    onRequest(): void {
      recorder.requests += 1;
    },
    onFailed(request: { url: string; method: string; failure: string | null }): void {
      if (!ours(request.url)) return;
      const failure = request.failure ?? 'unknown';
      // A page that navigates away cancels its own in-flight fetches; that is not a failed request.
      if (failure === 'net::ERR_ABORTED') {
        recorder.aborted += 1;
        return;
      }
      recorder.failed.push({ method: request.method, url: request.url, failure });
    },
    onResponse(response: { status: number; url: string }): void {
      if (ours(response.url) && response.status >= 400) {
        recorder.badStatus.push({ status: response.status, url: response.url });
      }
    },
  };
}

export function latencyText(ms: number | null): string {
  return ms === null ? 'never' : String(ms) + ' ms';
}

/**
 * Time a due mailbox needs to be claimed, read, stored and seen by the poll, on top of the wait.
 * A mailbox is read again at (last read + interval) and only the next tick notices it is due, so a
 * reply that lands just after a read waits the whole interval plus one tick; reading and storing
 * it takes a few seconds more. Without this allowance the check had no margin at that worst case.
 */
export const SYNC_ALLOWANCE_MS = 5_000;

/**
 * "Within one sync interval": the mailbox's own wait, plus one tick of the sync timer, plus the
 * stated allowance for the read itself. How long a reply really takes depends only on where in the
 * wait it lands (anything from the read time to this window), not on the configuration.
 */
export function syncWindowMs(
  mailboxIntervalMs: number,
  tickIntervalMs: number,
  allowanceMs: number = SYNC_ALLOWANCE_MS
): number {
  return mailboxIntervalMs + tickIntervalMs + allowanceMs;
}

/** The commit a run came from, with "-dirty" when the working tree held uncommitted changes. */
export function sourceCommitLabel(sha: string, dirty: boolean): string {
  return dirty ? `${sha}-dirty` : sha;
}

export function withinWindow(latencyMs: number | null, windowMs: number): boolean {
  return latencyMs !== null && latencyMs <= windowMs;
}

export function failureList(r: Pick<FlowFacts, 'recorder'>): string {
  const lines = [
    ...r.recorder.failed.map((f) => [f.method, new URL(f.url).pathname, f.failure].join(' ')),
    ...r.recorder.badStatus.map((b) => String(b.status) + ' ' + new URL(b.url).pathname),
  ];
  return lines.length === 0 ? '' : ': ' + lines.slice(0, 6).join('; ');
}

// ---- one provider's flow ----------------------------------------------------------------------

export interface FlowFacts {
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

export function reportFlow(r: FlowFacts, windowMs: number, check: CheckFn): void {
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
    `reply stored ${latencyText(r.replyLatencyMs)} after it reached the provider (window ${String(windowMs)} ms)`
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
}

/** The environment of an API with only Google configured (the "not available" copy check). */
export function onlyGoogle(env: Record<string, string>): Record<string, string> {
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

/** The pre-browser guard: the built web app calls this run's API and no deployed host. */
export function bundleVerdict(bundle: {
  filesScanned: number;
  apiHostFound: boolean;
  forbidden: string[];
}): Check {
  return {
    name: 'The web bundle calls only this run (local API, no deployed host)',
    passed: bundle.apiHostFound && bundle.forbidden.length === 0,
    evidence:
      `${String(bundle.filesScanned)} files scanned, local API host ${bundle.apiHostFound ? 'found' : 'MISSING'}, ` +
      `${String(bundle.forbidden.length)} deployed hosts found`,
  };
}

/** With only Google configured the page names Microsoft and Zoho (not Google) and shows no button for them. */
export function notAvailableVerdict(seen: {
  copy: string | null;
  microsoftButtons: number;
  zohoButtons: number;
}): Check {
  const copy = seen.copy;
  const names =
    copy !== null && /Microsoft/.test(copy) && /Zoho/.test(copy) && !/Google/.test(copy);
  return {
    name: 'Not-available copy appears when a provider is not configured',
    passed: names && seen.microsoftButtons === 0 && seen.zohoButtons === 0,
    evidence: `with only Google configured: copy "${copy ?? 'ABSENT'}", Connect Microsoft buttons ${String(seen.microsoftButtons)}, Connect Zoho Mail buttons ${String(seen.zohoButtons)}`,
  };
}

// ---- isolation ---------------------------------------------------------------------------------

export interface ListedMail {
  emails: Array<{ id: string; subject: string; threadId?: string | null }>;
}

export interface IsolationFacts {
  tenantA: string;
  tenantB: string;
  customerAddress: string;
  identityBAddress: string;
  /** Mail rows for the customer address, per tenant. */
  rowsPerTenant: Array<{ tenantId: string; n: number }>;
  /** Mail rows whose tenant differs from their mailbox's tenant. */
  crossingRows: number;
  listA: ListedMail;
  listB: ListedMail;
  /** Messages workspace B got when it asked for workspace A's thread (a refusal counts as 0). */
  leakedMessages: number;
  mailboxes: Array<{ tenantId: string; refreshToken: string | null }>;
  mineForB: string | undefined;
}

export function evaluateIsolation(f: IsolationFacts): Check[] {
  const out: Check[] = [];
  const add: CheckFn = (name, passed, evidence) => out.push({ name, passed, evidence });
  const counts = new Map(f.rowsPerTenant.map((r) => [r.tenantId, r.n]));
  const rowsA = counts.get(f.tenantA) ?? 0;
  const rowsB = counts.get(f.tenantB) ?? 0;
  add(
    'Isolation: the same customer address has mail in both workspaces, kept apart',
    rowsA >= 2 && rowsB >= 2,
    `rows for ${f.customerAddress}: workspace A ${String(rowsA)}, workspace B ${String(rowsB)}`
  );
  add(
    "Isolation: no mail row points at another workspace's mailbox",
    f.crossingRows === 0,
    `${String(f.crossingRows)} crossing rows`
  );

  const subjectsB = new Set(f.listB.emails.map((e) => e.subject));
  const overlap = f.listA.emails.map((e) => e.subject).filter((s) => subjectsB.has(s));
  add(
    'Isolation: each workspace lists only its own mail through the API',
    f.listA.emails.length > 0 && f.listB.emails.length > 0 && overlap.length === 0,
    `workspace A lists ${String(f.listA.emails.length)} mails, workspace B ${String(f.listB.emails.length)}, subjects in both: ${String(new Set(overlap).size)}`
  );

  const thread = aThreadId(f.listA);
  add(
    "Isolation: workspace B cannot read workspace A's thread",
    thread !== '' && f.leakedMessages === 0,
    `asked for A's thread ${thread === '' ? '(none found)' : 'by id'}: ${String(f.leakedMessages)} messages returned`
  );

  const stored = f.mailboxes.map((m) => m.refreshToken).filter((t): t is string => !!t);
  const bToken = f.mailboxes.find((m) => m.tenantId === f.tenantB)?.refreshToken ?? null;
  const aTokens = f.mailboxes.filter((m) => m.tenantId === f.tenantA).map((m) => m.refreshToken);
  const bSeparate = bToken !== null && !aTokens.includes(bToken);
  add(
    'Isolation: tokens are separate per mailbox and stored encrypted (v1: format)',
    bSeparate && new Set(stored).size === stored.length && stored.every((t) => t.startsWith('v1:')),
    `${String(stored.length)} stored tokens still held, ${String(new Set(stored).size)} distinct, B's token not in A's rows: ${String(bSeparate)}`
  );
  add(
    'Isolation: workspace B sees only its own mailbox',
    f.mineForB === f.identityBAddress,
    `getMine for B returns ${f.mineForB ?? 'none'}`
  );
  return out;
}

/** The thread workspace B is asked to read: the first reply in workspace A's list. */
export function aThreadId(listA: ListedMail): string {
  const reply = listA.emails.find((e) => e.subject.toLowerCase().startsWith('re:'));
  return reply?.threadId ?? reply?.id ?? '';
}

// ---- the attestation ---------------------------------------------------------------------------

export interface AttestationInput {
  checks: Check[];
  mailboxIntervalMs: number;
  tickIntervalMs: number;
  windowMs: number;
  /** From sourceCommitLabel: the commit the harness code ran from. */
  sourceCommit: string;
  startedAt: Date;
  now: Date;
  /** Screenshot file names (PNG) in the evidence folder, and a way to hash one. */
  screenshotFiles: string[];
  hashOf: (file: string) => string;
}

const SHOTS_PATH = '.specify/sprints/sprint-26/attestations/MVP-001/screenshots/';

function allPass(list: Check[]): boolean {
  return list.length > 0 && list.every((c) => c.passed);
}

function kpi(name: string, target: string, list: Check[]) {
  return {
    kpi: name,
    target,
    actual: list.map((c) => `${c.name}: ${c.passed ? 'yes' : 'NO'} (${c.evidence})`).join(' | '),
    met: allPass(list),
  };
}

export function buildKpis(a: AttestationInput) {
  const labels = PROVIDERS.map((p) => PROVIDER_LABEL[p]);
  return [
    kpi(
      '0 failed requests on Email Settings across the three connect flows in the end-to-end run',
      '0',
      a.checks.filter((c) => c.name.endsWith('0 failed requests'))
    ),
    kpi(
      'A reply appears in the thread within one sync interval',
      `within ${String(a.windowMs)} ms in this run (mailbox interval ${String(a.mailboxIntervalMs)} ms plus a ${String(a.tickIntervalMs)} ms tick plus a ${String(a.windowMs - a.mailboxIntervalMs - a.tickIntervalMs)} ms allowance for the read); the product default is 5 minutes`,
      a.checks.filter((c) => c.name.endsWith('reply appears within one sync interval'))
    ),
    kpi(
      'Each provider has an automated connect, send, receive and disconnect test',
      '3 of 3',
      labels.flatMap((label) => a.checks.filter((c) => c.name.startsWith(`${label}:`)))
    ),
    kpi(
      "The 'not available' copy shows only when a provider is not configured",
      'only when not configured',
      a.checks.filter((c) => c.name.includes('Not-available copy'))
    ),
  ];
}

export function buildAttestation(a: AttestationInput) {
  const kpis = buildKpis(a);
  const files = [...a.screenshotFiles].sort((x, y) => x.localeCompare(y));
  const hashes: Record<string, string> = {};
  for (const f of files) hashes[SHOTS_PATH + f] = a.hashOf(f);
  const met = kpis.filter((k) => k.met).length;
  const allChecksPass = a.checks.every((c) => c.passed);
  const stamp = a.now.toISOString();
  return {
    $schema: '../../../../../apps/project-tracker/docs/metrics/schemas/attestation.schema.json',
    schema_version: '1.0.0',
    task_id: 'MVP-001',
    run_id: `mvp-001-e2e-${a.startedAt.toISOString().slice(0, 10)}`,
    attestor: 'Claude Code (claude-sonnet-5-5), MVP-001 closing-proof lane for Aurora',
    attestation_timestamp: stamp,
    verdict: allChecksPass ? 'PASS' : 'PARTIAL',
    context_acknowledgment: {
      files_read: [],
      invariants_acknowledged: [
        'Run on a local build (next build and next start for the web app; the built API node dist/main.js in development mode, because production mode needs the licensed IFC_LICENSE_KEY) with a made-up workspace; the sign-in provider and the mail APIs are a fake (tools/local-verify/email-oauth/fake-provider.ts) behind the EMAIL_OAUTH_*_BASE_URL overrides. No real account, no deployed URL, no production database.',
        'The fake checks client id and secret, redirect URI, PKCE S256, one-use codes, bearer scopes and revoked refresh tokens, and the real adapters run against it (unit tests). A real-account smoke test per provider does not block the row (owner ruling 11/12/2026) and was not run.',
        `The mailbox sync wait was shortened for the run with EMAIL_INBOX_SYNC_MAILBOX_INTERVAL_MS (${String(a.mailboxIntervalMs)} ms) and the tick with EMAIL_INBOX_SYNC_INTERVAL_MS (${String(a.tickIntervalMs)} ms). The product default stays 5 minutes.`,
      ],
      acknowledged_at: stamp,
    },
    environment: { git_commit: a.sourceCommit },
    evidence_summary: {
      artifacts_verified: files.length,
      kpis_met: met,
      kpis_missed: kpis.length - met,
    },
    artifact_hashes: hashes,
    manual_verification: {
      performed_by: 'Claude Code (claude-sonnet-5-5), MVP-001 lane',
      performed_at: stamp,
      review_notes:
        'Screenshots are of the made-up workspace on the local build, at 390px and 1440px, per provider: connect button, connected, sent, thread, disconnected.',
      items_checked: a.checks.map((c) => `${c.passed ? 'PASS' : 'FAIL'} ${c.name}: ${c.evidence}`),
    },
    validation_results: [
      {
        name: 'MVP-001 email end-to-end run (Google, Microsoft, Zoho; fake provider; local build)',
        command: 'pnpm e2e:email-oauth',
        exit_code: allChecksPass ? 0 : 1,
        passed: allChecksPass,
        timestamp: stamp,
      },
    ],
    gate_results: [
      { gate_id: 'local-production-build-e2e', passed: allChecksPass },
      {
        gate_id: 'isolation-two-tenants',
        passed: allPass(a.checks.filter((c) => c.name.startsWith('Isolation'))),
      },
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
}
