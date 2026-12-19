/**
 * Settings of the MVP-001 email end-to-end run: ports, folders, and the environment each local
 * process gets. Everything points at this machine: a local test database, a local Supabase
 * (sign-in only), a local Redis, the fake providers. Test tooling only.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface Ports {
  fake: number;
  api: number;
  web: number;
}

export interface SupabaseLocal {
  url: string;
  anonKey: string;
  serviceRoleKey: string;
  jwtSecret: string;
}

export interface RunConfig {
  repoRoot: string;
  /** Logs, the browser profile, state files. Outside the repo's tracked files. */
  workDir: string;
  ports: Ports;
  supabase: SupabaseLocal;
  /** Evidence folder: attestation.json and screenshots/. */
  evidenceDir: string;
  /** Wait between two reads of a caught-up mailbox (the run shortens it from five minutes). */
  mailboxIntervalMs: number;
  /** Tick of the inbox sync timer. */
  tickIntervalMs: number;
}

const DEFAULT_PORTS: Ports = { fake: 4799, api: 4711, web: 3711 };

export function portsFromEnv(env: NodeJS.ProcessEnv): Ports {
  const read = (name: string, fallback: number): number => {
    const value = Number(env[name]);
    return Number.isInteger(value) && value > 0 && value < 65536 ? value : fallback;
  };
  return {
    fake: read('E2E_PORT_FAKE', DEFAULT_PORTS.fake),
    api: read('E2E_PORT_API', DEFAULT_PORTS.api),
    web: read('E2E_PORT_WEB', DEFAULT_PORTS.web),
  };
}

/** KEY=value lines (the shape `supabase status -o env` prints), quotes removed. */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (match) out[match[1]!] = match[2]!.replace(/^["']|["']$/g, '');
  }
  return out;
}

/**
 * The local Supabase the sign-in uses, from a file holding ANON_KEY, SERVICE_ROLE_KEY and
 * JWT_SECRET (`supabase status -o env --workdir <scratch>`), on 127.0.0.1:54321 unless the file
 * names another API_URL. Keys are only ever put in child environments, never printed.
 */
export function loadSupabase(file: string): SupabaseLocal {
  const values = parseEnvFile(fs.readFileSync(file, 'utf8'));
  const url = values.API_URL ?? 'http://127.0.0.1:54321';
  const host = new URL(url).hostname;
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`Supabase must be local, got host ${host}`);
  }
  const anonKey = values.ANON_KEY;
  const serviceRoleKey = values.SERVICE_ROLE_KEY;
  const jwtSecret = values.JWT_SECRET;
  if (!anonKey || !serviceRoleKey || !jwtSecret) {
    throw new Error('The Supabase env file needs ANON_KEY, SERVICE_ROLE_KEY and JWT_SECRET');
  }
  return { url, anonKey, serviceRoleKey, jwtSecret };
}

export function loadConfig(env: NodeJS.ProcessEnv, repoRoot: string): RunConfig {
  const supabaseFile = env.E2E_SUPABASE_ENV_FILE;
  if (!supabaseFile) {
    throw new Error(
      'Set E2E_SUPABASE_ENV_FILE to a file with ANON_KEY, SERVICE_ROLE_KEY and JWT_SECRET of a local ' +
        'Supabase (docs: tools/local-verify/email-oauth/README.md)'
    );
  }
  const workDir = path.resolve(
    env.E2E_WORK_DIR ?? path.join(repoRoot, 'artifacts/misc/email-oauth-e2e')
  );
  const sprintDir = '.specify/sprints/sprint-26/attestations/MVP-001';
  return {
    repoRoot,
    workDir,
    ports: portsFromEnv(env),
    supabase: loadSupabase(supabaseFile),
    evidenceDir: path.join(repoRoot, sprintDir),
    mailboxIntervalMs: Number(env.E2E_MAILBOX_INTERVAL_MS) || 15_000,
    tickIntervalMs: Number(env.E2E_TICK_INTERVAL_MS) || 2_000,
  };
}

/** The addresses the web app, the API and the callback page use, all on this machine. */
export function urls(ports: Ports) {
  return {
    web: `http://localhost:${String(ports.web)}`,
    api: `http://localhost:${String(ports.api)}`,
    fake: `http://127.0.0.1:${String(ports.fake)}`,
    redirect: `http://localhost:${String(ports.web)}/email/oauth/callback`,
  };
}

/** A local database URL only: 127.0.0.1 or localhost on the test port. */
export function assertLocalDatabase(url: string): void {
  const parsed = new URL(url.replace(/^postgres(ql)?:/, 'http:'));
  if (!['127.0.0.1', 'localhost'].includes(parsed.hostname) || parsed.port !== '5433') {
    throw new Error(
      `Refusing to run: the database must be on the local test server (5433), got ${parsed.hostname}:${parsed.port}`
    );
  }
}

/** Build-time web environment: the browser code must call this run's API and local Supabase only. */
export function webBuildEnv(config: RunConfig): Record<string, string> {
  const u = urls(config.ports);
  return {
    NODE_ENV: 'production',
    NEXT_PUBLIC_API_URL: u.api,
    NEXT_PUBLIC_BASE_URL: u.web,
    NEXT_PUBLIC_SITE_URL: u.web,
    NEXT_PUBLIC_APP_URL: u.web,
    NEXT_PUBLIC_SUPABASE_URL: config.supabase.url,
    NEXT_PUBLIC_SUPABASE_ANON_KEY: config.supabase.anonKey,
  };
}

/** One key per run, base64 of 32 random bytes, kept in memory and in the child's environment only. */
export function newSecrets(): { fieldEncryptionKey: string; auditSigningKey: string } {
  return {
    fieldEncryptionKey: randomBytes(32).toString('base64'),
    auditSigningKey: randomBytes(32).toString('hex'),
  };
}

export interface ApiEnvArgs {
  config: RunConfig;
  databaseUrl: string;
  fakeEnv: Record<string, string>;
  secrets: ReturnType<typeof newSecrets>;
}

/** The API's environment: the run's database, the fake providers, a short sync wait. */
export function apiEnv({
  config,
  databaseUrl,
  fakeEnv,
  secrets,
}: ApiEnvArgs): Record<string, string> {
  const u = urls(config.ports);
  assertLocalDatabase(databaseUrl);
  return {
    // The built API (dist/main.js) in development mode: production mode refuses to start without
    // the licensed IFC_LICENSE_KEY (packages/validators/src/license-check.ts), which a run on a
    // made-up workspace does not hold and must not fake. The web app is a production build.
    NODE_ENV: 'development',
    PORT: String(config.ports.api),
    API_PUBLIC_URL: 'https://api.example.invalid',
    DATABASE_URL: databaseUrl,
    DIRECT_URL: databaseUrl,
    DATABASE_DIRECT_URL: databaseUrl,
    DATABASE_TEST_URL: databaseUrl,
    SUPABASE_URL: config.supabase.url,
    SUPABASE_ANON_KEY: config.supabase.anonKey,
    SUPABASE_SERVICE_ROLE_KEY: config.supabase.serviceRoleKey,
    SUPABASE_JWT_SECRET: config.supabase.jwtSecret,
    REDIS_HOST: '127.0.0.1',
    REDIS_PORT: '6380',
    PRISMA_FIELD_ENCRYPTION_KEY: secrets.fieldEncryptionKey,
    AI_AUDIT_SIGNING_KEY: secrets.auditSigningKey,
    CORS_ALLOWED_ORIGINS: u.web,
    EMAIL_INBOX_SYNC_INTERVAL_MS: String(config.tickIntervalMs),
    EMAIL_INBOX_SYNC_MAILBOX_INTERVAL_MS: String(config.mailboxIntervalMs),
    GOOGLE_CALENDAR_SYNC: 'off',
    ...fakeEnv,
  };
}
