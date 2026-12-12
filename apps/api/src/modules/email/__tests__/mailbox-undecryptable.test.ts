/**
 * #1627: the per-mailbox decrypt isolation and its circuit breaker, against a mocked Prisma client
 * (the real-database run is tests/integration/mailbox-undecryptable-token.test.ts).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isDecryptFailure,
  readClaimedMailbox,
  resetUndecryptableBreaker,
} from '../mailbox-undecryptable';

const GCM = new Error('Unsupported state or unable to authenticate data');
const LEASE = new Date('2026-12-01T10:05:00.000Z');
const KEY_ERROR =
  '[email] field encryption key cannot decrypt mailbox tokens: check PRISMA_FIELD_ENCRYPTION_KEY';
const MINUTE = 60_000;

const claim = (id: string) => ({ id, leaseUntil: LEASE });

/** A mocked client: `reads` says per mailbox id what findFirst does (a row, or an error to throw). */
function client(reads: Record<string, unknown>, probeIds: string[] = []) {
  const findFirst = vi.fn(async ({ where }: { where: { id: string } }) => {
    const value = reads[where.id];
    if (value instanceof Error) throw value;
    return value ?? null;
  });
  const findMany = vi.fn(async () => probeIds.map((id) => ({ id })));
  const updateMany = vi.fn(async () => ({ count: 1 }));
  return {
    prisma: { emailMailbox: { findFirst, findMany, updateMany } },
    findFirst,
    findMany,
    updateMany,
  };
}

describe('readClaimedMailbox (#1627)', () => {
  const log = { error: vi.fn() };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T10:00:00.000Z'));
    resetUndecryptableBreaker();
    log.error.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it('returns the mailbox row on a successful read', async () => {
    const row = { id: 'm1', tokenVersion: 3 };
    const { prisma, updateMany } = client({ m1: row });

    await expect(readClaimedMailbox(prisma, claim('m1'), 'syncLockedUntil', log)).resolves.toBe(
      row
    );
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('returns null for a mailbox that is gone', async () => {
    const { prisma } = client({});
    await expect(readClaimedMailbox(prisma, claim('m1'), 'lockedUntil', log)).resolves.toBeNull();
  });

  it('marks a lone bad row for reconnect when another mailbox still decrypts', async () => {
    const { prisma, updateMany } = client({ bad: GCM, good: { id: 'good' } }, ['good']);

    await expect(
      readClaimedMailbox(prisma, claim('bad'), 'calendarLockedUntil', log)
    ).resolves.toBeNull();

    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'bad', calendarLockedUntil: LEASE },
      data: { status: 'ERROR', lastErrorCode: 'TOKEN_REVOKED', calendarLockedUntil: null },
    });
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('marked for reconnect'), {
      mailboxId: 'bad',
      cause: 'Error',
    });
  });

  it('does not mark when the probe fails too, and logs the key error', async () => {
    const { prisma, updateMany } = client({ bad: GCM, other: GCM }, ['other']);

    await expect(
      readClaimedMailbox(prisma, claim('bad'), 'syncLockedUntil', log)
    ).resolves.toBeNull();

    expect(updateMany).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(KEY_ERROR);
  });

  it('does not mark when there is no other ACTIVE mailbox to probe', async () => {
    const { prisma, updateMany } = client({ bad: GCM }, []);

    await expect(
      readClaimedMailbox(prisma, claim('bad'), 'syncLockedUntil', log)
    ).resolves.toBeNull();

    expect(updateMany).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(KEY_ERROR);
  });

  it('skips probe rows that already failed in this process', async () => {
    const { prisma, findMany } = client({ a: GCM, b: GCM, good: { id: 'good' } }, ['good']);

    await readClaimedMailbox(prisma, claim('a'), 'syncLockedUntil', log);
    await readClaimedMailbox(prisma, claim('b'), 'syncLockedUntil', log);

    const where = (findMany.mock.calls[1] as unknown as [{ where: { id: { notIn: string[] } } }])[0]
      .where;
    expect(where.id.notIn).toEqual(['a', 'b']);
  });

  it('opens the breaker after 3 distinct failures: no marking, the quiet window skips reads', async () => {
    const { prisma, updateMany, findFirst } = client({ a: GCM, b: GCM, c: GCM, d: { id: 'd' } }, [
      'good',
    ]);
    // `good` is not in reads: the probe finds a row that reads fine (null is a missing row, not an error).
    await readClaimedMailbox(prisma, claim('a'), 'syncLockedUntil', log);
    await readClaimedMailbox(prisma, claim('b'), 'syncLockedUntil', log);
    expect(updateMany).toHaveBeenCalledTimes(2);

    await readClaimedMailbox(prisma, claim('c'), 'syncLockedUntil', log);
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenLastCalledWith(KEY_ERROR);

    // Quiet window: the next claim is skipped without even reading the row, and nothing is logged.
    findFirst.mockClear();
    log.error.mockClear();
    await expect(
      readClaimedMailbox(prisma, claim('d'), 'syncLockedUntil', log)
    ).resolves.toBeNull();
    expect(findFirst).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it('closes again once the quiet window and the failure window have passed', async () => {
    const { prisma, updateMany } = client({ a: GCM, b: GCM, c: GCM, d: GCM, e: { id: 'e' } }, [
      'good',
    ]);
    for (const id of ['a', 'b', 'c']) {
      await readClaimedMailbox(prisma, claim(id), 'syncLockedUntil', log);
    }
    expect(updateMany).toHaveBeenCalledTimes(2);

    // After the quiet window reads resume.
    vi.setSystemTime(new Date(Date.now() + 31_000));
    await expect(readClaimedMailbox(prisma, claim('e'), 'syncLockedUntil', log)).resolves.toEqual({
      id: 'e',
    });

    // Failures older than ten minutes are forgotten: a lone bad row is marked again.
    vi.setSystemTime(new Date(Date.now() + 11 * MINUTE));
    await readClaimedMailbox(prisma, claim('d'), 'syncLockedUntil', log);
    expect(updateMany).toHaveBeenCalledTimes(3);
  });

  it('rethrows an error that is not a decrypt failure, marking nothing', async () => {
    const down = new Error('connection terminated');
    const { prisma, updateMany } = client({ m1: down });

    await expect(readClaimedMailbox(prisma, claim('m1'), 'syncLockedUntil', log)).rejects.toBe(
      down
    );
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('rethrows a non-decrypt error raised by the probe', async () => {
    const down = new Error('connection terminated');
    const { prisma } = client({ bad: GCM, other: down }, ['other']);

    await expect(readClaimedMailbox(prisma, claim('bad'), 'syncLockedUntil', log)).rejects.toBe(
      down
    );
  });
});

describe('isDecryptFailure', () => {
  it.each([
    ['[field-encryption] Unexpected ciphertext format', true],
    ['Unsupported state or unable to authenticate data', true],
    ['Invalid initialization vector', true],
    ['Invalid authentication tag length: 3', true],
    ['connection terminated', false],
  ])('%s -> %s', (message, expected) => {
    expect(isDecryptFailure(new Error(message))).toBe(expected);
  });

  it('is false for a value that is not an Error', () => {
    expect(isDecryptFailure('Unsupported state or unable to authenticate data')).toBe(false);
  });
});
