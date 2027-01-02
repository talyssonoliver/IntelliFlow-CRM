/** Starting, waiting for and stopping local processes (MVP-001 run), with real short-lived children. */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isPortFree, startNode, stopProcess, waitFor, waitForHttp, type Managed } from '../stack';

let dir: string;
const started: Managed[] = [];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-stack-'));
});

afterEach(() => {
  for (const m of started.splice(0)) stopProcess(m);
  fs.rmSync(dir, { recursive: true, force: true });
});

function start(script: string, env: Record<string, string> = {}): Managed {
  const managed = startNode({
    name: 'probe',
    cwd: dir,
    args: ['-e', script],
    env,
    logFile: path.join(dir, 'logs', 'probe.log'),
  });
  started.push(managed);
  return managed;
}

async function exited(m: Managed): Promise<number | null> {
  if (m.child.exitCode !== null) return m.child.exitCode;
  return new Promise((resolve) => m.child.once('exit', (code) => resolve(code)));
}

describe('startNode', () => {
  it('runs node with exactly the given environment and writes its output to the log', async () => {
    const m = start('console.log("hello " + process.env.PROBE_VALUE)', { PROBE_VALUE: 'abc' });
    expect(m.pid).toBeGreaterThan(0);
    expect(await exited(m)).toBe(0);
    expect(fs.readFileSync(m.logFile, 'utf8')).toContain('hello abc');
  });
});

describe('stopProcess', () => {
  it('stops a running process by its PID and is safe to call twice', async () => {
    const m = start('setInterval(() => undefined, 1000)');
    stopProcess(m);
    await exited(m);
    expect(m.child.exitCode !== null || m.child.signalCode !== null || m.child.killed).toBe(true);
    expect(() => stopProcess(m)).not.toThrow();
  });
});

describe('isPortFree', () => {
  it('is true for a free port and false for one in use', async () => {
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    expect(await isPortFree(port)).toBe(false);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(await isPortFree(port)).toBe(true);
  });
});

describe('waitFor', () => {
  it('returns when the check turns true', async () => {
    let calls = 0;
    await waitFor('thing', async () => ++calls >= 3, { everyMs: 5 });
    expect(calls).toBe(3);
  });

  it('treats a throwing check as not ready yet', async () => {
    let calls = 0;
    await waitFor(
      'thing',
      async () => {
        if (++calls < 2) throw new Error('not yet');
        return true;
      },
      { everyMs: 5 }
    );
    expect(calls).toBe(2);
  });

  it('times out with the name of what it waited for', async () => {
    await expect(
      waitFor('the api', async () => false, { timeoutMs: 30, everyMs: 5 })
    ).rejects.toThrow('Timed out waiting for the api');
  });

  it('stops at once when the failure check reports a reason', async () => {
    await expect(
      waitFor('the web app', async () => false, { failIf: () => 'exited with 1' })
    ).rejects.toThrow('the web app: exited with 1');
  });
});

describe('waitForHttp', () => {
  it('returns once the URL answers below 500', async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.statusCode = hits < 2 ? 503 : 404;
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as net.AddressInfo;
    const m = start('setInterval(() => undefined, 1000)');
    try {
      await waitForHttp(`http://127.0.0.1:${String(port)}/`, m, 20_000);
      expect(hits).toBeGreaterThanOrEqual(2);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('fails when the process has exited', async () => {
    const m = start('process.exit(3)');
    await exited(m);
    await expect(waitForHttp('http://127.0.0.1:9/', m, 5_000)).rejects.toThrow(/exited with 3/);
  });
});
