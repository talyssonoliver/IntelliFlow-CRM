/** The local stack helpers of the MVP-001 run: database choice, bundle guard, ports, process arguments. */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunConfig } from '../config';

const spawnSync = vi.fn();
const startNode = vi.fn();
const waitForHttp = vi.fn();

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawnSync: (...args: unknown[]) => spawnSync(...args),
}));
vi.mock('../stack', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stack')>()),
  startNode: (...args: unknown[]) => startNode(...args),
  waitForHttp: (...args: unknown[]) => waitForHttp(...args),
}));

import {
  checkWebBundle,
  createDatabase,
  dropDatabase,
  hasWebBuild,
  preflightPorts,
  startApi,
  startWeb,
  waitForApi,
  waitForWeb,
} from '../infra';

const dbUrl = (host: string) =>
  ['post', 'gres://', 'u', ':', 'p', '@', host, ':5433/run_1'].join('');

let root: string;

function config(overrides: Partial<RunConfig> = {}): RunConfig {
  return {
    repoRoot: root,
    workDir: path.join(root, 'work'),
    ports: { fake: 4799, api: 4711, web: 3711 },
    supabase: { url: 'http://127.0.0.1:54321', anonKey: 'a', serviceRoleKey: 's', jwtSecret: 'j' },
    evidenceDir: path.join(root, 'evidence'),
    mailboxIntervalMs: 15_000,
    tickIntervalMs: 2_000,
    ...overrides,
  };
}

function writeBuild(files: Record<string, string>): void {
  const next = path.join(root, 'apps/web/.next');
  fs.mkdirSync(path.join(next, 'static/chunks'), { recursive: true });
  fs.writeFileSync(path.join(next, 'BUILD_ID'), 'id');
  for (const [name, text] of Object.entries(files)) {
    fs.writeFileSync(path.join(next, 'static/chunks', name), text);
  }
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-infra-'));
  spawnSync.mockReset();
  startNode.mockReset();
  waitForHttp.mockReset();
  vi.stubEnv('E2E_DATABASE_URL', '');
  vi.stubEnv('TEST_SLOT_HELD', '1');
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('createDatabase', () => {
  it('uses a supplied local database as it is, pinned to 127.0.0.1, and does not own it', () => {
    vi.stubEnv('E2E_DATABASE_URL', dbUrl('localhost') + '?schema=x');
    const db = createDatabase(config());
    expect(db.url).toContain('@127.0.0.1:5433/');
    expect(db.name).toBe('run_1');
    expect(db.owned).toBe(false);
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('refuses a supplied database that is not local', () => {
    vi.stubEnv('E2E_DATABASE_URL', dbUrl('db.example.invalid'));
    expect(() => createDatabase(config())).toThrow(/Refusing to run/);
  });

  it('creates one through scripts/test-db.mjs and reads its URL from the output', () => {
    spawnSync.mockReturnValue({
      status: 0,
      stdout: `x\nTEST_DATABASE_URL=${dbUrl('localhost')}\n`,
    });
    const db = createDatabase(config());
    expect(db).toEqual({ name: 'run_1', url: dbUrl('127.0.0.1'), owned: true });
    const [, args] = spawnSync.mock.calls[0]!;
    expect(args.some((a: string) => a.endsWith('test-db.mjs'))).toBe(true);
    expect(args).toContain('up');
  });

  it('fails when the script prints no URL or exits non-zero', () => {
    spawnSync.mockReturnValue({ status: 1, stdout: '' });
    expect(() => createDatabase(config())).toThrow(
      /Could not create the run's database \(exit 1\)/
    );
  });

  it('runs through the slot queue when no slot is held and the runner exists', () => {
    vi.stubEnv('TEST_SLOT_HELD', '');
    spawnSync.mockReturnValue({ status: 0, stdout: `TEST_DATABASE_URL=${dbUrl('127.0.0.1')}` });
    createDatabase(config());
    const [, args] = spawnSync.mock.calls[0]!;
    const slotRunner = 'C:/Users/talys/ops/test-slots/with-slot.mjs';
    if (fs.existsSync(slotRunner)) {
      expect(args[0]).toBe(slotRunner);
      expect(args).toContain('--exclusive');
    } else {
      expect(args[0].endsWith('test-db.mjs')).toBe(true);
    }
  });
});

describe('dropDatabase', () => {
  it('leaves a supplied database alone', () => {
    dropDatabase(config(), { name: 'n', url: 'u', owned: false });
    expect(spawnSync).not.toHaveBeenCalled();
  });

  it('drops one this run created', () => {
    dropDatabase(config(), { name: 'run_1', url: 'u', owned: true });
    const [, args] = spawnSync.mock.calls[0]!;
    expect(args).toContain('down');
    expect(args).toContain('run_1');
  });
});

describe('web bundle guard', () => {
  it('has no build without BUILD_ID, and checkWebBundle says so', () => {
    expect(hasWebBuild(config())).toBe(false);
    expect(() => checkWebBundle(config())).toThrow(/no production build/);
  });

  it('finds the local API host and no forbidden host in a clean build', () => {
    writeBuild({ 'a.js': 'fetch("http://localhost:4711/api")', 'b.txt': 'ignored' });
    expect(hasWebBuild(config())).toBe(true);
    expect(checkWebBundle(config())).toEqual({
      filesScanned: 1,
      apiHostFound: true,
      forbidden: [],
    });
  });

  it('reports a Railway host and a Supabase project host, and a missing API host', () => {
    const railway = ['my-api', '.rail', 'way.app'].join('');
    const supabase = ['a'.repeat(20), '.supa', 'base.co'].join('');
    writeBuild({ 'a.js': `x("https://${railway}/y")`, 'b.json': `{"u":"https://${supabase}"}` });
    const result = checkWebBundle(config());
    expect(result.apiHostFound).toBe(false);
    expect(result.forbidden).toHaveLength(2);
    expect(result.forbidden[0]).toContain('chunks');
  });
});

describe('preflightPorts', () => {
  it('passes when the ports are free and names the busy one otherwise', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    try {
      await expect(
        preflightPorts(config({ ports: { fake: port, api: 1, web: 1 } }))
      ).rejects.toThrow(/Port \d+ \(fake\) is in use; set E2E_PORT_FAKE/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    await expect(
      preflightPorts(config({ ports: { fake: port, api: 0, web: 0 } }))
    ).resolves.toBeUndefined();
  });
});

describe('processes', () => {
  it('starts the built API in its own folder with the given environment', () => {
    startNode.mockReturnValue({ name: 'api' });
    startApi(config(), { A: '1' });
    expect(startNode).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'api',
        cwd: path.join(root, 'apps/api'),
        args: ['dist/main.js'],
        env: { A: '1' },
      })
    );
  });

  it('starts the web app with next start on the run port', () => {
    startNode.mockReturnValue({ name: 'web' });
    startWeb(config(), { B: '2' });
    const call = startNode.mock.calls[0]![0];
    expect(call.args.slice(1)).toEqual(['start', '-p', '3711']);
    expect(call.env).toEqual({ B: '2', PORT: '3711' });
  });

  it('waits on the API health URL and the web login page', async () => {
    const api = { name: 'api' };
    const web = { name: 'web' };
    await waitForApi(config(), api as never);
    await waitForWeb(config(), web as never);
    expect(waitForHttp).toHaveBeenNthCalledWith(1, 'http://localhost:4711/health', api, 180_000);
    expect(waitForHttp).toHaveBeenNthCalledWith(2, 'http://localhost:3711/login', web, 120_000);
  });
});
