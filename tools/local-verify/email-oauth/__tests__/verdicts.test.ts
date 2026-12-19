/** What the MVP-001 run concludes from what it saw: request counting, KPIs, isolation, attestation. */
import { describe, expect, it } from 'vitest';
import {
  aThreadId,
  buildAttestation,
  buildKpis,
  bundleVerdict,
  evaluateIsolation,
  failureList,
  latencyText,
  newRecorder,
  notAvailableVerdict,
  onlyGoogle,
  recorderHandlers,
  reportFlow,
  SYNC_ALLOWANCE_MS,
  sourceCommitLabel,
  syncWindowMs,
  withinWindow,
  type Check,
  type FlowFacts,
  type IsolationFacts,
} from '../verdicts';

const ORIGIN = 'http://localhost:3711';

describe('request recorder', () => {
  it('counts requests, failures, cancelled requests and bad answers from our origins only', () => {
    const recorder = newRecorder();
    const h = recorderHandlers(recorder, [ORIGIN, 'http://localhost:4711']);
    h.onRequest();
    h.onRequest();
    h.onFailed({ url: `${ORIGIN}/a`, method: 'GET', failure: 'net::ERR_ABORTED' });
    h.onFailed({ url: `${ORIGIN}/b`, method: 'POST', failure: 'net::ERR_FAILED' });
    h.onFailed({ url: `${ORIGIN}/c`, method: 'GET', failure: null });
    h.onFailed({ url: 'http://elsewhere.example.invalid/x', method: 'GET', failure: 'boom' });
    h.onResponse({ status: 200, url: `${ORIGIN}/ok` });
    h.onResponse({ status: 500, url: 'http://localhost:4711/api/x' });
    h.onResponse({ status: 404, url: 'http://elsewhere.example.invalid/y' });
    expect(recorder.requests).toBe(2);
    expect(recorder.aborted).toBe(1);
    expect(recorder.failed.map((f) => f.failure)).toEqual(['net::ERR_FAILED', 'unknown']);
    expect(recorder.badStatus).toEqual([{ status: 500, url: 'http://localhost:4711/api/x' }]);
  });
});

describe('window maths', () => {
  it('is the mailbox wait, one tick and the stated allowance', () => {
    expect(SYNC_ALLOWANCE_MS).toBe(5_000);
    expect(syncWindowMs(15_000, 2_000)).toBe(22_000);
    expect(syncWindowMs(15_000, 2_000, 0)).toBe(17_000);
    expect(syncWindowMs(300_000, 60_000, 1_000)).toBe(361_000);
  });

  it('still accepts the worst case: a reply that lands just after a read', () => {
    // Due at last read + 15 s, noticed by the next 2 s tick, then about 3 s to read and store.
    expect(withinWindow(15_000 + 2_000 + 3_000, syncWindowMs(15_000, 2_000))).toBe(true);
    expect(withinWindow(22_001, syncWindowMs(15_000, 2_000))).toBe(false);
  });

  it('labels a commit, with -dirty for uncommitted changes', () => {
    expect(sourceCommitLabel('abc123', false)).toBe('abc123');
    expect(sourceCommitLabel('abc123', true)).toBe('abc123-dirty');
  });

  it('accepts a reply inside the window only', () => {
    expect(withinWindow(8_200, 17_000)).toBe(true);
    expect(withinWindow(17_000, 17_000)).toBe(true);
    expect(withinWindow(17_001, 17_000)).toBe(false);
    expect(withinWindow(null, 17_000)).toBe(false);
  });

  it('writes a latency or "never"', () => {
    expect(latencyText(120)).toBe('120 ms');
    expect(latencyText(null)).toBe('never');
  });
});

function facts(overrides: Partial<FlowFacts> = {}): FlowFacts {
  return {
    provider: 'GMAIL',
    address: 'owner@x.example.invalid',
    connected: true,
    recorder: { ...newRecorder(), requests: 10 },
    sentFrom: 'owner@x.example.invalid',
    sentFromMatches: true,
    replyLatencyMs: 8_000,
    replyWithinInterval: true,
    threadMessagesInApi: 2,
    threadShownInUi: true,
    revokedAtProvider: true,
    disconnectedInDb: true,
    tokenClearedInDb: true,
    detail: [],
    ...overrides,
  };
}

function run(r: FlowFacts): Check[] {
  const out: Check[] = [];
  reportFlow(r, 17_000, (name, passed, evidence) => out.push({ name, passed, evidence }));
  return out;
}

describe('reportFlow', () => {
  it('passes six checks for a clean flow', () => {
    const checks = run(facts());
    expect(checks.map((c) => c.name)).toEqual([
      'Google: connect through the fake sign-in',
      'Google: send from the connected mailbox',
      'Google: reply appears within one sync interval',
      'Google: the thread shows both messages',
      'Google: disconnect',
      'Google: 0 failed requests',
    ]);
    expect(checks.every((c) => c.passed)).toBe(true);
  });

  it('fails each check for its own reason', () => {
    const checks = run(
      facts({
        provider: 'ZOHO',
        connected: false,
        sentFrom: null,
        replyWithinInterval: false,
        replyLatencyMs: null,
        threadMessagesInApi: 1,
        disconnectedInDb: false,
        recorder: {
          ...newRecorder(),
          failed: [{ method: 'GET', url: `${ORIGIN}/api/x?y=1`, failure: 'net::ERR_FAILED' }],
          badStatus: [{ status: 502, url: `${ORIGIN}/z` }],
        },
      })
    );
    expect(checks.every((c) => !c.passed)).toBe(true);
    expect(checks[0]!.name.startsWith('Zoho Mail:')).toBe(true);
    expect(checks[2]!.evidence).toContain('never');
    expect(checks[5]!.evidence).toContain('GET /api/x net::ERR_FAILED; 502 /z');
  });

  it('lists nothing when no request failed', () => {
    expect(failureList({ recorder: newRecorder() })).toBe('');
  });

  it('shows at most six failures', () => {
    const recorder = newRecorder();
    for (let i = 0; i < 9; i++) {
      recorder.badStatus.push({ status: 500, url: `${ORIGIN}/p${String(i)}` });
    }
    expect(failureList({ recorder }).split('; ')).toHaveLength(6);
  });
});

describe('bundleVerdict', () => {
  it('passes when the API host is found and no deployed host is', () => {
    const v = bundleVerdict({ filesScanned: 12, apiHostFound: true, forbidden: [] });
    expect(v.passed).toBe(true);
    expect(v.evidence).toBe('12 files scanned, local API host found, 0 deployed hosts found');
  });

  it('fails when the API host is missing or a deployed host is found', () => {
    expect(bundleVerdict({ filesScanned: 1, apiHostFound: false, forbidden: [] }).passed).toBe(
      false
    );
    const found = bundleVerdict({ filesScanned: 1, apiHostFound: true, forbidden: ['a.js: x'] });
    expect(found.passed).toBe(false);
    expect(found.evidence).toContain('1 deployed hosts found');
  });
});

describe('notAvailableVerdict', () => {
  const copy = "One-click Microsoft and Zoho Mail sign-in isn't available yet.";

  it('passes when the copy names the two missing providers and their buttons are absent', () => {
    expect(notAvailableVerdict({ copy, microsoftButtons: 0, zohoButtons: 0 }).passed).toBe(true);
  });

  it('fails when the copy is absent, names Google, or a button is shown', () => {
    expect(notAvailableVerdict({ copy: null, microsoftButtons: 0, zohoButtons: 0 })).toMatchObject({
      passed: false,
      evidence: expect.stringContaining('ABSENT'),
    });
    expect(
      notAvailableVerdict({ copy: copy + ' Google too', microsoftButtons: 0, zohoButtons: 0 })
        .passed
    ).toBe(false);
    expect(notAvailableVerdict({ copy, microsoftButtons: 1, zohoButtons: 0 }).passed).toBe(false);
    expect(notAvailableVerdict({ copy, microsoftButtons: 0, zohoButtons: 1 }).passed).toBe(false);
    expect(
      notAvailableVerdict({ copy: 'Zoho only', microsoftButtons: 0, zohoButtons: 0 }).passed
    ).toBe(false);
  });
});

describe('onlyGoogle', () => {
  it('removes the Microsoft and Zoho client settings and keeps the rest', () => {
    const env = {
      EMAIL_OAUTH_GOOGLE_CLIENT_ID: 'g',
      EMAIL_OAUTH_MICROSOFT_CLIENT_ID: 'm',
      EMAIL_OAUTH_MICROSOFT_CLIENT_SECRET: 'm2',
      EMAIL_OAUTH_ZOHO_CLIENT_ID: 'z',
      EMAIL_OAUTH_ZOHO_ACCOUNTS_BASE_URL: 'http://127.0.0.1:1',
    };
    expect(onlyGoogle(env)).toEqual({
      EMAIL_OAUTH_GOOGLE_CLIENT_ID: 'g',
      EMAIL_OAUTH_ZOHO_ACCOUNTS_BASE_URL: 'http://127.0.0.1:1',
    });
    expect(Object.keys(env)).toHaveLength(5);
  });
});

function isolation(overrides: Partial<IsolationFacts> = {}): IsolationFacts {
  return {
    tenantA: 'ta',
    tenantB: 'tb',
    customerAddress: 'sam@customers.example.invalid',
    identityBAddress: 'b@workspace-b.example.invalid',
    rowsPerTenant: [
      { tenantId: 'ta', n: 3 },
      { tenantId: 'tb', n: 2 },
    ],
    crossingRows: 0,
    listA: {
      emails: [
        { id: 'a1', subject: 'Quote A' },
        { id: 'a2', subject: 'Re: Quote A', threadId: 'thread-a' },
      ],
    },
    listB: { emails: [{ id: 'b1', subject: 'Quote B' }] },
    leakedMessages: 0,
    mailboxes: [
      { tenantId: 'ta', refreshToken: 'v1:aaa' },
      { tenantId: 'tb', refreshToken: 'v1:bbb' },
    ],
    mineForB: 'b@workspace-b.example.invalid',
    ...overrides,
  };
}

describe('evaluateIsolation', () => {
  it('passes six checks when the workspaces are kept apart', () => {
    const checks = evaluateIsolation(isolation());
    expect(checks).toHaveLength(6);
    expect(checks.every((c) => c.passed)).toBe(true);
  });

  it('fails when a row crosses, a subject is shared, a thread leaks, a token is plain or shared', () => {
    const checks = evaluateIsolation(
      isolation({
        rowsPerTenant: [{ tenantId: 'ta', n: 3 }],
        crossingRows: 2,
        listB: { emails: [{ id: 'b1', subject: 'Quote A' }] },
        leakedMessages: 1,
        mailboxes: [
          { tenantId: 'ta', refreshToken: 'plain-token' },
          { tenantId: 'tb', refreshToken: 'plain-token' },
        ],
        mineForB: undefined,
      })
    );
    expect(checks.every((c) => !c.passed)).toBe(true);
    expect(checks[5]!.evidence).toBe('getMine for B returns none');
  });

  it('fails the thread check when workspace A has no reply to ask for', () => {
    const checks = evaluateIsolation(
      isolation({ listA: { emails: [{ id: 'a1', subject: 'Quote A' }] } })
    );
    expect(checks[3]!.passed).toBe(false);
    expect(checks[3]!.evidence).toContain('(none found)');
  });

  it('finds the thread id from the reply, or its own id', () => {
    expect(aThreadId({ emails: [{ id: 'r', subject: 'RE: x' }] })).toBe('r');
    expect(aThreadId({ emails: [{ id: 'r', subject: 'Re: x', threadId: 't' }] })).toBe('t');
    expect(aThreadId({ emails: [] })).toBe('');
  });
});

describe('attestation', () => {
  const pass = (name: string): Check => ({ name, passed: true, evidence: 'ok' });
  function allChecks(): Check[] {
    const out: Check[] = [];
    for (const label of ['Google', 'Microsoft', 'Zoho Mail']) {
      out.push(
        pass(`${label}: connect through the fake sign-in`),
        pass(`${label}: reply appears within one sync interval`),
        pass(`${label}: 0 failed requests`)
      );
    }
    out.push(pass('Not-available copy appears when a provider is not configured'));
    out.push(pass('Isolation: workspace B sees only its own mailbox'));
    return out;
  }
  const input = (checks: Check[], files: string[] = ['a.png', 'b.png']) => ({
    checks,
    mailboxIntervalMs: 15_000,
    tickIntervalMs: 2_000,
    windowMs: 22_000,
    sourceCommit: 'abc123def',
    startedAt: new Date('2026-12-11T10:00:00Z'),
    now: new Date('2026-12-11T11:00:00Z'),
    screenshotFiles: files,
    hashOf: (f: string) => `sha256:${f}`,
  });

  it('meets four of four KPIs when every check passes', () => {
    const kpis = buildKpis(input(allChecks()));
    expect(kpis).toHaveLength(4);
    expect(kpis.every((k) => k.met)).toBe(true);
    expect(kpis[1]!.target).toContain('within 22000 ms');
    expect(kpis[1]!.target).toContain('plus a 5000 ms allowance');
  });

  it('writes a PASS attestation with hashes and the isolation gate', () => {
    const doc = buildAttestation(input(allChecks(), ['z.png', 'a.png']));
    expect(doc.verdict).toBe('PASS');
    expect(doc.environment).toEqual({ git_commit: 'abc123def' });
    expect(doc.run_id).toBe('mvp-001-e2e-2026-12-11');
    expect(doc.evidence_summary).toEqual({ artifacts_verified: 2, kpis_met: 4, kpis_missed: 0 });
    expect(Object.keys(doc.artifact_hashes)[0]).toMatch(/screenshots\/a\.png$/);
    expect(doc.gate_results[1]).toEqual({ gate_id: 'isolation-two-tenants', passed: true });
    expect(doc.definition_of_done_items[0]!.met).toBe(false);
    expect(doc.validation_results[0]!.exit_code).toBe(0);
  });

  it('is PARTIAL and counts a missed KPI when a check fails or none exists', () => {
    const checks = allChecks().filter((c) => !c.name.includes('Not-available'));
    checks[0] = { ...checks[0]!, passed: false };
    const doc = buildAttestation(
      input(
        checks,
        Array.from({ length: 30 }, (_, i) => `${i}.png`)
      )
    );
    expect(doc.verdict).toBe('PARTIAL');
    expect(doc.evidence_summary.kpis_missed).toBe(2);
    expect(doc.definition_of_done_items[0]!.met).toBe(true);
    expect(doc.validation_results[0]!.exit_code).toBe(1);
  });
});
