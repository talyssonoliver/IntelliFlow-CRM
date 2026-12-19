/**
 * Tests for scripts/ops/railway-deploy-image.mjs: a promotion must fail unless the planned image
 * is the one running. On 2026-12-14 and 2026-12-19 the old workflow was green while Railway
 * restarted the previous, pinned build.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

import { main, railwayClient, run, targetsFor } from '../ops/railway-deploy-image.mjs';

const SHA = 'a'.repeat(40);
const digest = (c: string) => `sha256:${c.repeat(64)}`;
const NEW = { api: digest('1'), 'combined-worker': digest('2') };
const OLD = digest('9');
const plan = Object.entries(NEW).map(([service, d]) => ({
  service,
  repo: `ghcr.io/example/app-${service}`,
  digest: d,
}));

type Vars = Record<string, any>;

/** A fake Railway: what a deployment runs is decided by `digestOf`, as the real one decides it. */
function fakeRailway({
  digestOf = (service: string) => NEW[service as keyof typeof NEW],
  statuses = ['DEPLOYING', 'SUCCESS'],
  environment = 'production',
}: {
  digestOf?: (service: string) => string | undefined;
  statuses?: string[];
  environment?: string;
} = {}) {
  const calls: string[] = [];
  const polls: Record<string, number> = {};
  const pinned: Record<string, string> = {};
  const query = vi.fn(async (text: string, vars: Vars) => {
    if (text.includes('project(id')) {
      const edges = Object.keys(NEW).map((s) => ({
        node: { serviceId: `id-${s}`, serviceName: s, source: { image: 'old' } },
      }));
      const node = { id: 'env', name: environment, serviceInstances: { edges } };
      return { project: { environments: { edges: [{ node }] } } };
    }
    if (text.includes('serviceInstanceUpdate')) {
      calls.push(`pin ${vars.service}`);
      pinned[vars.service] = vars.input.source.image;
      return { serviceInstanceUpdate: true };
    }
    if (text.includes('serviceInstanceDeployV2')) {
      calls.push(`deploy ${vars.service}`);
      return { serviceInstanceDeployV2: `dep-${vars.service}` };
    }
    const meta = (service: string) => ({ image: `img-${service}`, imageDigest: digestOf(service) });
    if (text.includes('deployment(id')) {
      const service = vars.id.replace('dep-id-', '');
      const i = (polls[service] = (polls[service] ?? -1) + 1);
      const status = statuses[Math.min(i, statuses.length - 1)];
      return { deployment: { id: vars.id, status, meta: meta(service) } };
    }
    const service = vars.input.serviceId.replace('id-', '');
    return { deployments: { edges: [{ node: { status: 'SUCCESS', meta: meta(service) } }] } };
  });
  return { query, calls, pinned };
}

const options = (query: any, over: Vars = {}) => ({
  query,
  project: 'project',
  services: ['combined-worker', 'api'],
  plan,
  sha: SHA,
  attempts: 3,
  wait: async () => undefined,
  log: () => undefined,
  ...over,
});

afterEach(() => vi.restoreAllMocks());

describe('run', () => {
  it('pins each service to the built image, deploys it, and passes when that digest runs', async () => {
    const railway = fakeRailway();
    await run(options(railway.query));
    expect(railway.calls).toEqual([
      'pin id-combined-worker',
      'deploy id-combined-worker',
      'pin id-api',
      'deploy id-api',
    ]);
    expect(railway.pinned['id-api']).toBe(`ghcr.io/example/app-api:sha-${SHA}`);
  });

  it('fails when the deployment succeeds but runs the old build', async () => {
    const railway = fakeRailway({ digestOf: () => OLD });
    await expect(run(options(railway.query))).rejects.toThrow(/combined-worker runs .*expected/);
    expect(railway.calls).not.toContain('pin id-api');
  });

  it('fails when Railway does not say which digest is running', async () => {
    const railway = fakeRailway({ digestOf: () => undefined });
    await expect(run(options(railway.query))).rejects.toThrow(/unknown/);
  });

  it.each(['FAILED', 'CRASHED', 'REMOVED', 'SKIPPED'])(
    'fails at once when the deployment is %s',
    async (status) => {
      const railway = fakeRailway({ statuses: [status] });
      await expect(run(options(railway.query))).rejects.toThrow(new RegExp(`ended ${status}`));
    }
  );

  it('fails when the deployment never finishes', async () => {
    const railway = fakeRailway({ statuses: ['DEPLOYING'] });
    await expect(run(options(railway.query))).rejects.toThrow(/did not succeed in time/);
  });

  it('changes nothing when a service name is wrong or production is missing', async () => {
    const railway = fakeRailway();
    const extra = [...plan, { service: 'typo', repo: 'r', digest: digest('3') }];
    await expect(
      run(options(railway.query, { services: ['api', 'typo'], plan: extra }))
    ).rejects.toThrow(/typo does not exist/);
    expect(railway.calls).toEqual([]);

    const staging = fakeRailway({ environment: 'staging' });
    await expect(run(options(staging.query))).rejects.toThrow(/no production environment/);
    expect(staging.calls).toEqual([]);
  });

  it('only reads with verifyOnly, and still fails on the wrong digest', async () => {
    const good = fakeRailway();
    await run(options(good.query, { verifyOnly: true }));
    expect(good.calls).toEqual([]);

    const bad = fakeRailway({ digestOf: () => OLD });
    await expect(run(options(bad.query, { verifyOnly: true }))).rejects.toThrow(/expected/);
    expect(bad.calls).toEqual([]);
  });
});

describe('targetsFor', () => {
  it('refuses a service that was not promoted, or has no digest', () => {
    expect(() => targetsFor(['web'], plan, SHA)).toThrow(/not in the promotion plan/);
    const noDigest = [{ service: 'api', repo: 'r', digest: 'latest' }];
    expect(() => targetsFor(['api'], noDigest, SHA)).toThrow(/not in the promotion plan/);
  });
});

describe('railwayClient', () => {
  const reply = (status: number, body: unknown) =>
    vi.fn(async () => new Response(JSON.stringify(body), { status }));

  it('returns data, and turns an error reply into a failure', async () => {
    expect(await railwayClient('t', reply(200, { data: { ok: 1 } }) as any)('q', {})).toEqual({
      ok: 1,
    });
    const denied = reply(200, { errors: [{ message: 'Not Authorized' }] });
    await expect(railwayClient('t', denied as any)('q', {})).rejects.toThrow('Not Authorized');
    await expect(railwayClient('t', reply(502, {}) as any)('q', {})).rejects.toThrow('HTTP 502');
  });
});

describe('main', () => {
  const env = { RAILWAY_API_TOKEN: 't', RAILWAY_PROJECT_ID: 'p', PLAN: JSON.stringify(plan), SHA };
  const quiet = { wait: async () => undefined, log: () => undefined, attempts: 2 };

  it('exits 0 when the planned image runs and 1 when it does not', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const args = ['--services=combined-worker api'];
    expect(await main(args, env, { ...quiet, query: fakeRailway().query })).toBe(0);
    const old = fakeRailway({ digestOf: () => OLD });
    expect(await main(args, env, { ...quiet, query: old.query })).toBe(1);
    expect(errors.mock.calls.flat().join(' ')).toContain('::error::combined-worker runs');
  });

  it('exits 2 on missing input', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await main([], env)).toBe(2);
    expect(await main(['--services=api'], { ...env, SHA: 'abc' })).toBe(2);
    expect(await main(['--services=api'], { SHA })).toBe(2);
  });
});

describe('promote-production.yml', () => {
  const workflow = fs.readFileSync(
    path.resolve(__dirname, '../../.github/workflows/promote-production.yml'),
    'utf8'
  );

  it('deploys through the verified script, never a bare redeploy', () => {
    expect(workflow).toContain('node scripts/ops/railway-deploy-image.mjs --services="$REDEPLOY"');
    expect(workflow).not.toContain('@railway/cli');
  });
});
