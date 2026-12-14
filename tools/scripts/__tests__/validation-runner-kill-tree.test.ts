import { describe, it, expect, vi } from 'vitest';
import { killProcessTree } from '../lib/sprint-audit/validation-runner';

const PARENT = 1016;

function killedBy(processes: Map<number, { ppid: number; t: number }>): string[] {
  const run = vi.fn();
  killProcessTree(PARENT, {
    platform: 'win32',
    alive: () => true,
    processes: () => processes,
    run,
  });
  for (const [cmd, args] of run.mock.calls) {
    expect(cmd).toBe('taskkill');
    expect(args).not.toContain('/T');
  }
  return run.mock.calls.map(([, args]) => args[2]);
}

describe('validation-runner killProcessTree', () => {
  it('leaves processes that only carry a reused parent pid', () => {
    // 700 was started by an earlier owner of pid 1016; 1016 now names our command.
    const killed = killedBy(
      new Map([
        [PARENT, { ppid: 4, t: 500 }],
        [700, { ppid: PARENT, t: 100 }],
        [701, { ppid: 700, t: 101 }],
        [2000, { ppid: PARENT, t: 600 }],
        [2001, { ppid: 2000, t: 700 }],
      ])
    );
    expect(killed).toEqual(['2001', '2000', '1016']);
  });

  it('stops only the pid itself when the process list cannot be read', () => {
    expect(killedBy(new Map())).toEqual(['1016']);
  });
});
