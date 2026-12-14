/**
 * INT-02 (round 10): the job that gives Google grants back. The database behaviour (locks, markers, a
 * reconnect in between) is proved on a real Postgres in tests/integration/google-grant-activation-lock;
 * these check the decisions with a fake client.
 */
import { describe, expect, it, vi } from 'vitest';
import { processGrantRevocations } from '../google-grant-revocations';

const marker = {
  id: 'm1',
  tenantId: 't1',
  providerAccountId: 'sub-1',
  accountAddress: 'a@x.invalid',
};

/** `held` is whether anything holds the grant; `fresh` is the marker as the locked transaction reads it. */
function fakes(options: { held?: boolean; fresh?: Record<string, unknown> | null } = {}) {
  const fresh =
    options.fresh === undefined
      ? { ...marker, status: 'PENDING', startedAt: null, refreshToken: 'token-x' }
      : options.fresh;
  const calls: string[] = [];
  const prisma: any = {
    googleGrantRevocation: {
      findMany: vi.fn(async () => [marker]),
      findFirst: vi.fn(async () => fresh),
      delete: vi.fn(async () => void calls.push('delete')),
      update: vi.fn(async (a: any) => void calls.push(`update:${a.data.status}`)),
      deleteMany: vi.fn(async () => void calls.push('clear')),
    },
    emailMailbox: { count: vi.fn(async () => (options.held ? 1 : 0)) },
    providerConnection: { count: vi.fn(async () => 0) },
    calendarConnection: { count: vi.fn(async () => 0) },
    $queryRaw: vi.fn(async () => [{ in_use: false }]),
    $executeRaw: vi.fn(async () => 1),
  };
  prisma.$transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(prisma));
  const revoke = vi.fn(async () => undefined);
  const deps = (extra = {}) => ({
    prisma,
    transports: { oauth: () => ({ revoke }) } as never,
    now: () => new Date(),
    ...extra,
  });
  return { prisma, revoke, calls, deps };
}

describe('processGrantRevocations', () => {
  it('revokes after the lock is released, then clears the marker', async () => {
    const f = fakes();
    f.revoke.mockImplementation(async () => void f.calls.push('revoke'));

    const report = await processGrantRevocations(f.deps());

    expect(report).toEqual({ revoked: 1, cleared: 0, unresolved: 0 });
    // The marker is claimed (REVOKING) inside the transaction; Google is called after it, and the
    // marker goes last.
    expect(f.calls).toEqual(['update:REVOKING', 'revoke', 'clear']);
    expect(f.revoke).toHaveBeenCalledWith('token-x');
    expect(f.prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('clears the marker without revoking when something holds the grant', async () => {
    const f = fakes({ held: true });

    const report = await processGrantRevocations(f.deps());

    expect(report).toEqual({ revoked: 0, cleared: 1, unresolved: 0 });
    expect(f.revoke).not.toHaveBeenCalled();
    expect(f.calls).toEqual(['delete']);
  });

  it('does nothing for a marker that has gone, or whose revoke is under way', async () => {
    for (const fresh of [
      null,
      { ...marker, status: 'REVOKING', startedAt: new Date(), refreshToken: 'token-x' },
    ]) {
      const f = fakes({ fresh });
      const report = await processGrantRevocations(f.deps());
      expect(report).toEqual({ revoked: 0, cleared: 0, unresolved: 0 });
      expect(f.revoke).not.toHaveBeenCalled();
    }
  });

  it('keeps the marker as REVOKING when Google does not answer in time, and clears it when the call ends', async () => {
    const f = fakes();
    let end: () => void = () => undefined;
    f.revoke.mockImplementation(
      () => new Promise<undefined>((resolve) => (end = () => resolve(undefined)))
    );

    const report = await processGrantRevocations(f.deps({ revokeDeadlineMs: 20 }));

    expect(report).toEqual({ revoked: 0, cleared: 0, unresolved: 1 });
    expect(f.calls).toEqual(['update:REVOKING']);
    end();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.calls).toEqual(['update:REVOKING', 'clear']);
  });

  it('survives a marker that fails, and logs only the cause', async () => {
    const f = fakes();
    f.prisma.$transaction.mockRejectedValue(new Error('db down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const report = await processGrantRevocations(f.deps());

    expect(report).toEqual({ revoked: 0, cleared: 0, unresolved: 0 });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('token-x');
    warn.mockRestore();
  });
});
