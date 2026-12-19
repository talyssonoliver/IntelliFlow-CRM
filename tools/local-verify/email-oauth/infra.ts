/**
 * The local stack of the MVP-001 email run: the run's own database, a guard on the built web
 * bundle, and the API and web processes. Test tooling only.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertLocalDatabase, urls, type RunConfig } from './config';
import { startNode, stopProcess, waitForHttp, isPortFree, type Managed } from './stack';

const SLOT_RUNNER = 'C:/Users/talys/ops/test-slots/with-slot.mjs';

export interface RunDatabase {
  name: string;
  url: string;
  /** False when the caller supplied the database: it is left alone. */
  owned: boolean;
}

/** `localhost` resolves to IPv6 first on this machine and flaps; the run uses the literal address. */
function pinned(url: string): string {
  return url.replace('@localhost:', '@127.0.0.1:');
}

/** Inside a held slot (the run re-launches itself under one) a nested call runs as is. */
function viaSlot(label: string, command: string[]): string[] {
  return fs.existsSync(SLOT_RUNNER) && !process.env.TEST_SLOT_HELD
    ? [SLOT_RUNNER, '--label', label, '--exclusive', 'intelliflow-db', '--', ...command]
    : command;
}

function runNode(repoRoot: string, args: string[]) {
  return spawnSync(process.execPath, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** A fresh database on the local test server with every migration applied (scripts/test-db.mjs). */
export function createDatabase(config: RunConfig): RunDatabase {
  const supplied = process.env.E2E_DATABASE_URL;
  if (supplied) {
    assertLocalDatabase(supplied);
    return {
      name: supplied.split('/').pop()?.split('?')[0] ?? 'supplied',
      url: pinned(supplied),
      owned: false,
    };
  }
  const result = runNode(
    config.repoRoot,
    viaSlot('mvp-001-e2e-db', [path.join(config.repoRoot, 'scripts/test-db.mjs'), 'up'])
  );
  const match = /^TEST_DATABASE_URL=(.+)$/m.exec(result.stdout ?? '');
  if (result.status !== 0 || !match) {
    throw new Error(`Could not create the run's database (exit ${String(result.status)})`);
  }
  const url = pinned(match[1]!.trim());
  assertLocalDatabase(url);
  const name = new URL(url.replace(/^postgres(ql)?:/, 'http:')).pathname.slice(1);
  return { name, url, owned: true };
}

export function dropDatabase(config: RunConfig, db: RunDatabase): void {
  if (!db.owned) return;
  runNode(
    config.repoRoot,
    viaSlot('mvp-001-e2e-dbdown', [
      path.join(config.repoRoot, 'scripts/test-db.mjs'),
      'down',
      db.name,
    ])
  );
}

/**
 * Hosts the browser code must not call: the production API (Railway) and any Supabase project host.
 * Marketing links and documentation URLs in page content (leangency.com, intelliflow.dev, a Vercel
 * site address used as a fallback label) are not calls and are not listed here.
 */
const FORBIDDEN_HOSTS = [/[a-z0-9-]{1,63}\.railway\.app/, /[a-z0-9]{20}\.supabase\.co/];

export interface BundleCheck {
  filesScanned: number;
  apiHostFound: boolean;
  forbidden: string[];
}

function walk(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(js|mjs|json|html)$/.test(entry.name)) out.push(full);
  }
}

/** The built web app calls this run's API and no other host (checked before any browser opens). */
export function hasWebBuild(config: RunConfig): boolean {
  return fs.existsSync(path.join(config.repoRoot, 'apps/web/.next/BUILD_ID'));
}

export function checkWebBundle(config: RunConfig): BundleCheck {
  const next = path.join(config.repoRoot, 'apps/web/.next');
  if (!fs.existsSync(path.join(next, 'BUILD_ID'))) {
    throw new Error('apps/web has no production build: run `pnpm e2e:email-oauth:build` first');
  }
  const files: string[] = [];
  walk(path.join(next, 'static'), files);
  const api = urls(config.ports).api;
  const result: BundleCheck = { filesScanned: files.length, apiHostFound: false, forbidden: [] };
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    if (text.includes(api)) result.apiHostFound = true;
    for (const pattern of FORBIDDEN_HOSTS) {
      const hit = pattern.exec(text);
      if (hit) result.forbidden.push(`${path.relative(next, file)}: ${hit[0]}`);
    }
  }
  return result;
}

export interface StackEnv {
  api: Record<string, string>;
  web: Record<string, string>;
}

export async function preflightPorts(config: RunConfig): Promise<void> {
  for (const [name, port] of Object.entries(config.ports)) {
    if (!(await isPortFree(port))) {
      throw new Error(
        `Port ${String(port)} (${name}) is in use; set E2E_PORT_${name.toUpperCase()} to another`
      );
    }
  }
}

export function startApi(config: RunConfig, env: Record<string, string>): Managed {
  return startNode({
    name: 'api',
    cwd: path.join(config.repoRoot, 'apps/api'),
    args: ['dist/main.js'],
    env,
    logFile: path.join(config.workDir, 'api.log'),
  });
}

export function startWeb(config: RunConfig, env: Record<string, string>): Managed {
  const nextBin = path.join(config.repoRoot, 'apps/web/node_modules/next/dist/bin/next');
  return startNode({
    name: 'web',
    cwd: path.join(config.repoRoot, 'apps/web'),
    args: [nextBin, 'start', '-p', String(config.ports.web)],
    env: { ...env, PORT: String(config.ports.web) },
    logFile: path.join(config.workDir, 'web.log'),
  });
}

export async function waitForApi(config: RunConfig, api: Managed): Promise<void> {
  await waitForHttp(`${urls(config.ports).api}/health`, api, 180_000);
}

export async function waitForWeb(config: RunConfig, web: Managed): Promise<void> {
  await waitForHttp(`${urls(config.ports).web}/login`, web, 120_000);
}

export { stopProcess };
