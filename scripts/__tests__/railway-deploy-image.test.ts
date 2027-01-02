/**
 * Tests for scripts/ops/railway-deploy-image.mjs: a promotion must fail unless the planned image
 * is the one running. On 2026-12-14 and 2026-12-19 the old workflow was green while Railway
 * restarted the previous, pinned build.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { main, railwayClient, run, targetsFor } from '../ops/railway-deploy-image.mjs';

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const NEW: Record<string, string> = { api: digest('1'), 'combined-worker': digest('2') };
const OLD = digest('9');
const plan = Object.entries(NEW).map(([service, d]) => ({
  service,
  repo: `ghcr.io/example/app-${service}`,
  digest: d,
}));

type Vars = Record<string, any>;
interface Fake {
  /** What a finished deployment runs; by default the image it was started from. */
  meta?: (service: string, source: string) => Record<string, unknown>;
  statuses?: string[];
  /** The newest deployment when everything is read again at the end. */
  atEnd?: (service: string) => { id?: string; status?: string };
  pinAnswer?: boolean;
  ignoresPin?: boolean;
  environment?: string;
}

function fakeRailway(fake: Fake = {}) {
  const calls: string[] = [];
  const polls: Record<string, number> = {};
  const source: Record<string, string> = {};
  for (const s of Object.keys(NEW)) source[s] = `ghcr.io/example/app-${s}:sha-old`;
  const meta =
    fake.meta ?? ((_s: string, image: string) => ({ image, imageDigest: image.split('@')[1] }));
  const query = vi.fn(async (text: string, vars: Vars) => {
    if (text.includes('project(id')) {
      const edges = Object.keys(NEW).map((s) => ({
        node: { serviceId: s, serviceName: s, source: { image: source[s] } },
      }));
      const node = {
        id: 'env',
        name: fake.environment ?? 'production',
        serviceInstances: { edges },
      };
      return { project: { environments: { edges: [{ node }] } } };
    }
    if (text.includes('serviceInstanceUpdate')) {
      calls.push(`pin ${vars.service}`);
      if (!fake.ignoresPin) source[vars.service] = vars.input.source.image;
      return { serviceInstanceUpdate: fake.pinAnswer ?? true };
    }
    if (text.includes('serviceInstanceDeployV2')) {
      calls.push(`deploy ${vars.service}`);
      return { serviceInstanceDeployV2: `dep-${vars.service}` };
    }
    if (text.includes('deployment(id')) {
      const service = vars.id.replace('dep-', '');
      const i = (polls[service] = (polls[service] ?? -1) + 1);
      const statuses = fake.statuses ?? ['DEPLOYING', 'SUCCESS'];
      const status = statuses[Math.min(i, statuses.length - 1)];
      return { deployment: { id: vars.id, status, meta: meta(service, source[service]) } };
    }
    const service = vars.input.serviceId;
    const newest = { id: `dep-${service}`, status: 'SUCCESS', ...fake.atEnd?.(service) };
    return {
      deployments: { edges: [{ node: { ...newest, meta: meta(service, source[service]) } }] },
    };
  });
  return { query, calls, source };
}

/** Runs against the fake with a clock that moves ten seconds per wait. */
function start(railway: { query: any }, over: Vars = {}) {
  let time = 0;
  const lines: string[] = [];
  const done = run({
    query: railway.query,
    project: 'project',
    services: ['combined-worker', 'api'],
    plan,
    limit: 60_000,
    wait: async () => void (time += 10_000),
    now: () => time,
    log: (line: string) => void lines.push(line),
    ...over,
  });
  return { done, lines };
}

const oldBuild = () => ({ image: 'ghcr.io/example/app:sha-old', imageDigest: OLD });

afterEach(() => vi.restoreAllMocks());

describe('deploying', () => {
  it('pins each service to the exact digest, deploys it, and reads all of them again', async () => {
    const railway = fakeRailway();
    const { done, lines } = start(railway);
    await done;
    expect(railway.calls).toEqual([
      'pin combined-worker',
      'deploy combined-worker',
      'pin api',
      'deploy api',
    ]);
    expect(railway.source.api).toBe(`ghcr.io/example/app-api@${NEW.api}`);
    expect(lines.slice(-2)).toEqual([
      `combined-worker: running ${NEW['combined-worker']}`,
      `api: running ${NEW.api}`,
    ]);
  });

  it('fails when the deployment succeeds but runs the old build, and says what is left', async () => {
    const railway = fakeRailway({ meta: oldBuild });
    const { done, lines } = start(railway);
    await expect(done).rejects.toThrow(/combined-worker runs .*expected/);
    expect(railway.calls).not.toContain('pin api');
    expect(lines).toContain(
      'left: combined-worker CHANGED, NOT CONFIRMED; image before this run: ghcr.io/example/app-combined-worker:sha-old'
    );
    expect(lines).toContain(
      'left: api not touched; image before this run: ghcr.io/example/app-api:sha-old'
    );
  });

  it('reads the digest from the image name when Railway records none', async () => {
    await start(fakeRailway({ meta: (_s, image) => ({ image }) })).done;
    const unknown = fakeRailway({ meta: () => ({ image: 'ghcr.io/example/app:latest' }) });
    await expect(start(unknown).done).rejects.toThrow(/unknown/);
  });

  it.each(['FAILED', 'CRASHED', 'REMOVED', 'SKIPPED'])(
    'fails at once when the deployment is %s',
    async (status) => {
      const { done } = start(fakeRailway({ statuses: [status] }));
      await expect(done).rejects.toThrow(new RegExp(`ended ${status}`));
    }
  );

  it('stops waiting at its time limit', async () => {
    const { done } = start(fakeRailway({ statuses: ['DEPLOYING'] }));
    await expect(done).rejects.toThrow(/did not succeed in time/);
  });

  it('fails when the first service went down while the second was deploying', async () => {
    const railway = fakeRailway({
      atEnd: (s) => (s === 'combined-worker' ? { status: 'CRASHED' } : {}),
    });
    await expect(start(railway).done).rejects.toThrow('combined-worker is CRASHED');
  });

  it('fails when another deployment replaced this one', async () => {
    const railway = fakeRailway({ atEnd: () => ({ id: 'someone-else' }) });
    await expect(start(railway).done).rejects.toThrow(/another deployment replaced/);
  });

  it('does not deploy when Railway refuses the pin, or says yes and keeps the old one', async () => {
    for (const fake of [{ pinAnswer: false }, { ignoresPin: true }]) {
      const railway = fakeRailway(fake);
      await expect(start(railway).done).rejects.toThrow(/did not accept the new image/);
      expect(railway.calls).toEqual(['pin combined-worker']);
    }
  });

  it('changes nothing when a service name is wrong or production is missing', async () => {
    const railway = fakeRailway();
    const extra = [...plan, { service: 'typo', repo: 'r', digest: digest('3') }];
    const wrong = start(railway, { services: ['api', 'typo'], plan: extra });
    await expect(wrong.done).rejects.toThrow(/typo does not exist/);
    expect(railway.calls).toEqual([]);

    const staging = fakeRailway({ environment: 'staging' });
    await expect(start(staging).done).rejects.toThrow(/no production environment/);
    expect(staging.calls).toEqual([]);
  });
});

describe('modes that only read', () => {
  it('check names the current images and changes nothing', async () => {
    const railway = fakeRailway();
    const { done, lines } = start(railway, { mode: 'check' });
    await done;
    expect(lines).toContain('api: source now ghcr.io/example/app-api:sha-old');
    expect(railway.calls).toEqual([]);
  });

  it('verify passes on the planned digest and fails on any other', async () => {
    const good = fakeRailway({ meta: (s) => ({ imageDigest: NEW[s] }) });
    await start(good, { mode: 'verify' }).done;
    const bad = fakeRailway({ meta: oldBuild });
    await expect(start(bad, { mode: 'verify' }).done).rejects.toThrow(/expected/);
    expect([...good.calls, ...bad.calls]).toEqual([]);
  });
});

describe('targetsFor', () => {
  it('refuses a service that was not promoted, or has no digest', () => {
    expect(() => targetsFor(['web'], plan)).toThrow(/not in the promotion plan/);
    const noDigest = [{ service: 'api', repo: 'r', digest: 'latest' }];
    expect(() => targetsFor(['api'], noDigest)).toThrow(/not in the promotion plan/);
  });
});

describe('railwayClient', () => {
  const reply = (status: number, body: unknown): any =>
    vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it('returns data, and turns an error reply into a short failure without the token', async () => {
    expect(await railwayClient('tok', reply(200, { data: { ok: 1 } }))('q', {})).toEqual({ ok: 1 });
    const denied = reply(200, { errors: [{ message: `bad tok ${'x'.repeat(500)}` }] });
    const error = await railwayClient('tok', denied)('q', {}).catch((e: Error) => e);
    expect((error as Error).message).toMatch(/^Railway: bad \*\*\* x+$/);
    expect((error as Error).message.length).toBeLessThan(220);
    await expect(railwayClient('tok', reply(502, {}))('q', {})).rejects.toThrow('HTTP 502');
  });
});

describe('main', () => {
  const env = { RAILWAY_API_TOKEN: 't', RAILWAY_PROJECT_ID: 'p', PLAN: JSON.stringify(plan) };
  const quiet = { wait: async () => undefined, log: () => undefined };

  it('exits 0 when the planned images run and 1 when they do not', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const args = ['--services=combined-worker api'];
    expect(await main(args, env, { ...quiet, query: fakeRailway().query })).toBe(0);
    const old = fakeRailway({ meta: oldBuild });
    expect(await main(args, env, { ...quiet, query: old.query })).toBe(1);
    expect(errors.mock.calls.flat().join(' ')).toContain('::error::combined-worker runs');
  });

  it('passes the read-only modes through', async () => {
    for (const flag of ['--check', '--verify-only']) {
      const railway = fakeRailway({ meta: (s) => ({ imageDigest: NEW[s] }) });
      const args = ['--services=api', flag];
      expect(await main(args, env, { ...quiet, query: railway.query })).toBe(0);
      expect(railway.calls).toEqual([]);
    }
  });

  it('exits 2 on missing input, an empty service list included', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await main(['--services='], env)).toBe(2);
    expect(await main(['--services=api'], {})).toBe(2);
  });
});

describe('promote-production.yml', () => {
  const workflow = fs.readFileSync(
    path.resolve(__dirname, '../../.github/workflows/promote-production.yml'),
    'utf8'
  );
  const call = 'node scripts/ops/railway-deploy-image.mjs --services="$REDEPLOY"';

  it('checks Railway before any tag moves, then deploys through the verified script', () => {
    const check = workflow.indexOf(`${call} --check`);
    const move = workflow.indexOf('crane tag "$repo@$digest" latest');
    const deploy = workflow.lastIndexOf(call);
    expect(check).toBeGreaterThan(0);
    expect(move).toBeGreaterThan(check);
    expect(deploy).toBeGreaterThan(move);
    expect(workflow).not.toContain('@railway/cli');
  });

  it('never skips the deploy step because the service list is empty', () => {
    expect(workflow).not.toContain("inputs.redeploy != ''");
  });
});
