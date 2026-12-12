/**
 * Local processes for the MVP-001 email run: start one hidden (no console window, output to a log),
 * wait until it answers, stop it by its exact PID. Never by port, never anything this run did not
 * start. Test tooling only.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export interface Managed {
  name: string;
  pid: number;
  child: ChildProcess;
  logFile: string;
}

export interface StartArgs {
  name: string;
  cwd: string;
  args: string[];
  env: Record<string, string>;
  logFile: string;
}

/** Starts `node <args>` with exactly this environment (plus PATH basics) and no window. */
export function startNode({ name, cwd, args, env, logFile }: StartArgs): Managed {
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  const fd = fs.openSync(logFile, 'w');
  const child = spawn(process.execPath, args, {
    cwd,
    env: { PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', ...env },
    stdio: ['ignore', fd, fd],
    windowsHide: true,
  });
  if (!child.pid) throw new Error(`${name} did not start`);
  return { name, pid: child.pid, child, logFile };
}

/** Stops one process and its children by PID. Safe to call twice. */
export function stopProcess(managed: Managed): void {
  if (managed.child.exitCode !== null || managed.child.killed) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(managed.pid), '/T', '/F'], { windowsHide: true });
  } else {
    managed.child.kill('SIGTERM');
  }
}

export async function isPortFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

export async function waitFor(
  what: string,
  check: () => Promise<boolean>,
  { timeoutMs = 120_000, everyMs = 500, failIf = (): string | null => null } = {}
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const failure = failIf();
    if (failure) throw new Error(`${what}: ${failure}`);
    if (await check().catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

export function waitForHttp(url: string, managed: Managed, timeoutMs = 120_000): Promise<void> {
  return waitFor(
    `${managed.name} at ${url} (see ${managed.logFile})`,
    async () => {
      const response = await fetch(url, { signal: AbortSignal.timeout(5_000) });
      return response.status < 500;
    },
    {
      timeoutMs,
      failIf: () =>
        managed.child.exitCode === null ? null : `exited with ${String(managed.child.exitCode)}`,
    }
  );
}
