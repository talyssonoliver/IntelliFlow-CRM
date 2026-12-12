/** Settings of the MVP-001 run: ports, the local-only guards, and the environments handed to children. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  apiEnv,
  assertLocalDatabase,
  loadConfig,
  loadSupabase,
  newSecrets,
  parseEnvFile,
  portsFromEnv,
  urls,
  webBuildEnv,
} from '../config';

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-config-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

/** An env file with placeholder values; never a real key. */
function envFile(lines: string[]): string {
  const file = path.join(dir, 'supabase.env');
  fs.writeFileSync(file, lines.join('\n'));
  return file;
}

const KEYS = [
  `ANON_KEY=${'a'.repeat(12)}`,
  `SERVICE_ROLE_KEY=${'s'.repeat(12)}`,
  `JWT_SECRET=${'j'.repeat(12)}`,
];

describe('portsFromEnv', () => {
  it('uses the defaults when nothing is set', () => {
    expect(portsFromEnv({})).toEqual({ fake: 4799, api: 4711, web: 3711 });
  });

  it('reads valid overrides and ignores invalid ones', () => {
    expect(
      portsFromEnv({ E2E_PORT_FAKE: '5001', E2E_PORT_API: 'abc', E2E_PORT_WEB: '70000' })
    ).toEqual({ fake: 5001, api: 4711, web: 3711 });
    expect(portsFromEnv({ E2E_PORT_API: '0' }).api).toBe(4711);
    expect(portsFromEnv({ E2E_PORT_API: '12.5' }).api).toBe(4711);
  });
});

describe('parseEnvFile', () => {
  it('reads KEY=value lines, removes quotes and skips the rest', () => {
    const parsed = parseEnvFile('A_B="one"\r\nC=\'two\'\n# comment\nlower=skip\nD=three=3\n\nE=');
    expect(parsed).toEqual({ A_B: 'one', C: 'two', D: 'three=3', E: '' });
  });
});

describe('loadSupabase', () => {
  it('returns the three keys and the default local URL', () => {
    const value = loadSupabase(envFile(KEYS));
    expect(value.url).toBe('http://127.0.0.1:54321');
    expect(value.anonKey.length).toBeGreaterThan(0);
    expect(value.serviceRoleKey.length).toBeGreaterThan(0);
    expect(value.jwtSecret.length).toBeGreaterThan(0);
  });

  it('accepts localhost and refuses any other host', () => {
    expect(loadSupabase(envFile([...KEYS, 'API_URL=http://localhost:54321'])).url).toBe(
      'http://localhost:54321'
    );
    expect(() => loadSupabase(envFile([...KEYS, 'API_URL=https://db.example.invalid']))).toThrow(
      /must be local, got host db.example.invalid/
    );
  });

  it('names the keys that are missing', () => {
    expect(() => loadSupabase(envFile(['ANON_KEY=x']))).toThrow(/needs ANON_KEY, SERVICE_ROLE_KEY/);
  });
});

describe('loadConfig', () => {
  it('needs the Supabase file variable', () => {
    expect(() => loadConfig({}, dir)).toThrow(/Set E2E_SUPABASE_ENV_FILE/);
  });

  it('builds the defaults', () => {
    const config = loadConfig({ E2E_SUPABASE_ENV_FILE: envFile(KEYS) }, dir);
    expect(config.repoRoot).toBe(dir);
    expect(config.workDir).toBe(path.resolve(dir, 'artifacts/misc/email-oauth-e2e'));
    expect(config.evidenceDir).toBe(
      path.join(dir, '.specify/sprints/sprint-26/attestations/MVP-001')
    );
    expect(config.mailboxIntervalMs).toBe(15_000);
    expect(config.tickIntervalMs).toBe(2_000);
    expect(config.ports.web).toBe(3711);
  });

  it('takes the folder, intervals and ports from the environment', () => {
    const config = loadConfig(
      {
        E2E_SUPABASE_ENV_FILE: envFile(KEYS),
        E2E_WORK_DIR: path.join(dir, 'work'),
        E2E_MAILBOX_INTERVAL_MS: '9000',
        E2E_TICK_INTERVAL_MS: '1500',
        E2E_PORT_WEB: '3999',
      },
      dir
    );
    expect(config.workDir).toBe(path.join(dir, 'work'));
    expect(config.mailboxIntervalMs).toBe(9000);
    expect(config.tickIntervalMs).toBe(1500);
    expect(config.ports.web).toBe(3999);
  });
});

describe('urls', () => {
  it('puts everything on this machine', () => {
    expect(urls({ fake: 1, api: 2, web: 3 })).toEqual({
      web: 'http://localhost:3',
      api: 'http://localhost:2',
      fake: 'http://127.0.0.1:1',
      redirect: 'http://localhost:3/email/oauth/callback',
    });
  });
});

describe('assertLocalDatabase', () => {
  const url = (host: string, port: string) =>
    ['post', 'gres://', 'user', ':', 'pw', '@', host, ':', port, '/db'].join('');

  it('accepts the local test server on 5433', () => {
    expect(() => assertLocalDatabase(url('127.0.0.1', '5433'))).not.toThrow();
    expect(() => assertLocalDatabase(url('localhost', '5433'))).not.toThrow();
  });

  it('refuses another host or port', () => {
    expect(() => assertLocalDatabase(url('db.example.invalid', '5433'))).toThrow(/Refusing to run/);
    expect(() => assertLocalDatabase(url('127.0.0.1', '5432'))).toThrow(/Refusing to run/);
  });
});

describe('environments for the child processes', () => {
  const configFor = () => loadConfig({ E2E_SUPABASE_ENV_FILE: envFile(KEYS) }, '/repo');
  const dbUrl = ['post', 'gres://', 'u', ':', 'p', '@', '127.0.0.1', ':5433/run'].join('');

  it('webBuildEnv points the browser code at this run only', () => {
    const env = webBuildEnv(configFor());
    expect(env.NEXT_PUBLIC_API_URL).toBe('http://localhost:4711');
    expect(env.NEXT_PUBLIC_SUPABASE_URL).toBe('http://127.0.0.1:54321');
    expect(env.NODE_ENV).toBe('production');
  });

  it('newSecrets makes a fresh key pair each time', () => {
    const a = newSecrets();
    const b = newSecrets();
    expect(Buffer.from(a.fieldEncryptionKey, 'base64')).toHaveLength(32);
    expect(a.auditSigningKey).toMatch(/^[0-9a-f]{64}$/);
    expect(a.fieldEncryptionKey).not.toBe(b.fieldEncryptionKey);
  });

  it('apiEnv carries the database, the short sync wait and the fake provider settings', () => {
    const env = apiEnv({
      config: configFor(),
      databaseUrl: dbUrl,
      fakeEnv: { EMAIL_OAUTH_GOOGLE_CLIENT_ID: 'fake-id' },
      secrets: newSecrets(),
    });
    expect(env.NODE_ENV).toBe('development');
    expect(env.PORT).toBe('4711');
    expect(env.DATABASE_URL).toBe(dbUrl);
    expect(env.EMAIL_INBOX_SYNC_INTERVAL_MS).toBe('2000');
    expect(env.EMAIL_INBOX_SYNC_MAILBOX_INTERVAL_MS).toBe('15000');
    expect(env.EMAIL_OAUTH_GOOGLE_CLIENT_ID).toBe('fake-id');
    expect(env.GOOGLE_CALENDAR_SYNC).toBe('off');
  });

  it('apiEnv refuses a database that is not the local test server', () => {
    const remote = ['post', 'gres://', 'u', ':', 'p', '@', 'db.example.invalid', ':5433/x'].join(
      ''
    );
    expect(() =>
      apiEnv({ config: configFor(), databaseUrl: remote, fakeEnv: {}, secrets: newSecrets() })
    ).toThrow(/Refusing to run/);
  });
});
