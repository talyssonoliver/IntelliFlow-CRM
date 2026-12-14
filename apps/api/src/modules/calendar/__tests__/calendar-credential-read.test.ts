/**
 * The read of a calendar credential whose token cannot be decrypted, and the key probe the sync uses to
 * tell one damaged credential from a key that opens nothing.
 */
import { describe, expect, it, vi } from 'vitest';
import { keyOpensAnotherCredential, readCredentialOrBlank } from '../calendar-credential-read';

const decryptFailure = () => new Error('[field-encryption] decrypt failed');
const TENANT = 'tenant-1';

/** A table of ids, read in pages of the size asked, ordered by id and after the cursor like the real query. */
function table(rows: Record<string, 'plain' | 'damaged'>) {
  const ids = Object.keys(rows).sort();
  return {
    findMany: vi.fn(async ({ where, take }: any) =>
      ids
        .filter((id) => (where.id?.gt === undefined ? true : id > where.id.gt))
        .slice(0, take)
        .map((id) => ({ id }))
    ),
    findFirst: vi.fn(async ({ where }: any) => {
      if (rows[where.id] === 'damaged') throw decryptFailure();
      return { refreshToken: 'a plain token' };
    }),
  };
}

describe('keyOpensAnotherCredential', () => {
  it('finds the one decryptable credential behind more damaged ones than a page holds', async () => {
    const rows: Record<string, 'plain' | 'damaged'> = {};
    for (let n = 0; n < 60; n++) rows[`c-${String(n).padStart(2, '0')}`] = 'damaged';
    rows['c-59'] = 'plain';
    const prisma = { providerConnection: table(rows), emailMailbox: table({}) };

    const opens = await keyOpensAnotherCredential(prisma, {
      tenantId: TENANT,
      excludeCredentialId: 'c-00',
    });

    expect(opens).toBe(true);
    expect(prisma.providerConnection.findMany.mock.calls.length).toBeGreaterThan(1);
  });

  it('never tries the credential being diagnosed, but does try a mailbox with its id', async () => {
    const prisma = {
      providerConnection: table({ shared: 'plain' }),
      emailMailbox: table({ shared: 'plain' }),
    };

    expect(
      await keyOpensAnotherCredential(prisma, { tenantId: TENANT, excludeCredentialId: 'shared' })
    ).toBe(true);
    expect(prisma.providerConnection.findFirst).not.toHaveBeenCalled();
    expect(prisma.emailMailbox.findFirst).toHaveBeenCalledTimes(1);
  });

  it('asks only for the tenant its caller names', async () => {
    const prisma = { providerConnection: table({}), emailMailbox: table({}) };

    await keyOpensAnotherCredential(prisma, { tenantId: TENANT, excludeCredentialId: 'x' });

    for (const t of [prisma.providerConnection, prisma.emailMailbox]) {
      expect(t.findMany.mock.calls[0][0].where).toMatchObject({ tenantId: TENANT });
    }
  });

  it('is false when none decrypts, and when a stored value came back unchanged ciphertext', async () => {
    const prisma = {
      providerConnection: {
        ...table({ a: 'damaged' }),
        findFirst: vi.fn(async () => ({ refreshToken: 'v1:still-ciphertext' })),
      },
      emailMailbox: table({ m: 'damaged' }),
    };

    expect(
      await keyOpensAnotherCredential(prisma, { tenantId: TENANT, excludeCredentialId: 'x' })
    ).toBe(false);
  });

  it('rethrows what is not a decrypt failure', async () => {
    const prisma = {
      providerConnection: {
        ...table({ a: 'plain' }),
        findFirst: vi.fn(async () => {
          throw Object.assign(new Error('down'), { code: 'P1001' });
        }),
      },
      emailMailbox: table({}),
    };

    await expect(
      keyOpensAnotherCredential(prisma, { tenantId: TENANT, excludeCredentialId: 'x' })
    ).rejects.toThrow('down');
  });
});

describe('readCredentialOrBlank', () => {
  const meta = { id: 'pc', tenantId: TENANT, tokenVersion: 3 };
  const log = { warn: vi.fn() };

  it('reads the public fields first and pins the token read to that version', async () => {
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce(meta)
      .mockResolvedValueOnce({ ...meta, refreshToken: 'a plain token' });

    const row = await readCredentialOrBlank(
      { providerConnection: { findFirst } },
      {
        id: 'pc',
        tenantId: TENANT,
      }
    );

    expect(row).toMatchObject({ refreshToken: 'a plain token' });
    expect(findFirst.mock.calls[1][0].where).toEqual({
      id: 'pc',
      tenantId: TENANT,
      tokenVersion: 3,
    });
  });

  it('returns only the damaged version, with no token, when decrypting fails', async () => {
    const findFirst = vi
      .fn()
      .mockResolvedValueOnce(meta)
      .mockRejectedValueOnce(decryptFailure())
      .mockResolvedValueOnce(meta);

    const row = await readCredentialOrBlank(
      { providerConnection: { findFirst } },
      {
        id: 'pc',
        tenantId: TENANT,
      },
      log
    );

    expect(row).toEqual({ ...meta, refreshToken: null });
    expect(findFirst.mock.calls[2][0].where.tokenVersion).toBe(3);
    expect(JSON.stringify(log.warn.mock.calls)).not.toContain('v1:');
  });

  it('is null when a reconnect moved the version between the failed read and the fallback', async () => {
    const findFirst = vi.fn().mockRejectedValueOnce(decryptFailure()).mockResolvedValueOnce(null);

    const row = await readCredentialOrBlank(
      { providerConnection: { findFirst } },
      { id: 'pc', tenantId: TENANT, tokenVersion: 3 },
      log
    );

    expect(row).toBeNull();
  });

  it('rethrows what is not a decrypt failure', async () => {
    const findFirst = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error('down'), { code: 'P1001' }));

    await expect(
      readCredentialOrBlank(
        { providerConnection: { findFirst } },
        { id: 'pc', tenantId: TENANT, tokenVersion: 3 }
      )
    ).rejects.toThrow('down');
  });
});
