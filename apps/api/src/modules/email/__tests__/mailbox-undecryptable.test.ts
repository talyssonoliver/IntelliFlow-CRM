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

/** A decrypted probe row: ciphertext that this process's key can read. */
const decrypted = (id: string) => ({ id, refreshToken: 'decrypted-' + id });

interface Options {
  /** Ids the raw prefix check offers as ciphertext candidates. */
  probeIds?: string[];
  /** The claimed row's state in the raw read; null = the row is gone. */
  state?: { status: string; tokenVersion: number } | null;
  /** What the guarded update reports. */
  count?: number;
}

/** A mocked client: `reads` says per mailbox id what findFirst does (a row, or an error to throw). */
function client(reads: Record<string, unknown>, options: Options = {}) {
  const { probeIds = [], state = { status: 'ACTIVE', tokenVersion: 3 }, count = 1 } = options;
  const selects: unknown[] = [];
  const findFirst = vi.fn(
    async ({ where, select }: { where: { id: string }; select?: unknown }) => {
      if (select) {
        selects.push(select);
        return state;
      }
      const value = reads[where.id];
      if (value instanceof Error) throw value;
      return value ?? null;
    }
  );
  const findMany = vi.fn(async (_args: unknown) => probeIds.map((id) => ({ id })));
  const updateMany = vi.fn(async () => ({ count }));
  return {
    prisma: { emailMailbox: { findFirst, findMany, updateMany } },
    findFirst,
    findMany,
    selects,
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
    const { prisma, updateMany } = client(
      { bad: GCM, good: decrypted('good') },
      { probeIds: ['good'] }
    );

    await expect(
      readClaimedMailbox(prisma, claim('bad'), 'calendarLockedUntil', log)
    ).resolves.toBeNull();

    expect(updateMany).toHaveBeenCalledWith({
      where: {
        id: 'bad',
        status: 'ACTIVE',
        tokenVersion: 3,
        calendarLockedUntil: LEASE,
      },
      data: { status: 'ERROR', lastErrorCode: 'TOKEN_REVOKED', calendarLockedUntil: null },
    });
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('marked for reconnect'), {
      mailboxId: 'bad',
      cause: 'Error',
    });
  });

  it('does not mark when the probe fails too, and logs the key error', async () => {
    const { prisma, updateMany } = client({ bad: GCM, other: GCM }, { probeIds: ['other'] });

    await expect(
      readClaimedMailbox(prisma, claim('bad'), 'syncLockedUntil', log)
    ).resolves.toBeNull();

    expect(updateMany).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(KEY_ERROR);
  });

  it('does not mark when there is no other ACTIVE mailbox to probe', async () => {
    const { prisma, updateMany } = client({ bad: GCM });

    await expect(
      readClaimedMailbox(prisma, claim('bad'), 'syncLockedUntil', log)
    ).resolves.toBeNull();

    expect(updateMany).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(KEY_ERROR);
  });

  it('skips probe rows that already failed in this process', async () => {
    const { prisma, findMany } = client(
      { a: GCM, b: GCM, good: decrypted('good') },
      { probeIds: ['good'] }
    );

    await readClaimedMailbox(prisma, claim('a'), 'syncLockedUntil', log);
    await readClaimedMailbox(prisma, claim('b'), 'syncLockedUntil', log);

    // The second probe leaves out the first failure and its own claim.
    const where = (findMany.mock.calls[1]![0] as { where: { id: { notIn: string[] } } }).where;
    expect(where.id.notIn).toEqual(['a', 'b']);
  });

  it('opens the breaker after 3 distinct failures: no marking, the quiet window skips reads', async () => {
    const { prisma, updateMany, findFirst } = client(
      { a: GCM, b: GCM, c: GCM, d: { id: 'd' }, good: decrypted('good') },
      { probeIds: ['good'] }
    );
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
    const { prisma, updateMany } = client(
      { a: GCM, b: GCM, c: GCM, d: GCM, e: { id: 'e' }, good: decrypted('good') },
      { probeIds: ['good'] }
    );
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

  it('does not take plaintext-only candidates as proof (a wrong key reads them fine)', async () => {
    // The candidate reads without error but its token came back unchanged: still "v1:" ciphertext
    // would have thrown, plaintext passes through; the probe asks for a decrypted non-v1 value
    // from a row the raw prefix check offered, so a row without a token proves nothing.
    const { prisma, updateMany } = client(
      { bad: GCM, other: { id: 'other', refreshToken: 'v1:still-sealed' } },
      { probeIds: ['other'] }
    );

    await readClaimedMailbox(prisma, claim('bad'), 'syncLockedUntil', log);

    expect(updateMany).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(KEY_ERROR);
  });

  it('does not mark when the probe candidate was deleted between pick and read', async () => {
    const { prisma, updateMany } = client({ bad: GCM }, { probeIds: ['gone'] });

    await readClaimedMailbox(prisma, claim('bad'), 'syncLockedUntil', log);

    expect(updateMany).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(KEY_ERROR);
  });

  it('selects no token value: the probe lists ids only and the state read selects two plain fields', async () => {
    const { prisma, findMany, selects } = client(
      { bad: GCM, good: decrypted('good') },
      { probeIds: ['good'] }
    );

    await readClaimedMailbox(prisma, claim('bad'), 'syncLockedUntil', log);

    expect((findMany.mock.calls[0]![0] as { select: unknown }).select).toEqual({ id: true });
    expect(selects).toEqual([{ status: true, tokenVersion: true }]);
  });

  it('leaves a mailbox that was disconnected meanwhile alone', async () => {
    const { prisma, updateMany } = client(
      { bad: GCM, good: decrypted('good') },
      { probeIds: ['good'], state: { status: 'DISCONNECTED', tokenVersion: 4 } }
    );

    await expect(
      readClaimedMailbox(prisma, claim('bad'), 'syncLockedUntil', log)
    ).resolves.toBeNull();

    expect(updateMany).not.toHaveBeenCalled();
    expect(log.error).not.toHaveBeenCalled();
  });

  it('leaves a mailbox that vanished meanwhile alone', async () => {
    const { prisma, updateMany } = client(
      { bad: GCM, good: decrypted('good') },
      { probeIds: ['good'], state: null }
    );

    await readClaimedMailbox(prisma, claim('bad'), 'syncLockedUntil', log);

    expect(updateMany).not.toHaveBeenCalled();
  });

  it('writes and logs nothing when the guarded update matches no row (a disconnect landed after the read)', async () => {
    const { prisma, updateMany } = client(
      { bad: GCM, good: decrypted('good') },
      { probeIds: ['good'], count: 0 }
    );

    await readClaimedMailbox(prisma, claim('bad'), 'syncLockedUntil', log);

    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(log.error).not.toHaveBeenCalled();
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
    const { prisma } = client({ bad: GCM, other: down }, { probeIds: ['other'] });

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
