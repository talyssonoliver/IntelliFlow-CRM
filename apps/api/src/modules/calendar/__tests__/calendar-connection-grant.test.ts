/**
 * INT-02: the shared-grant check. Google's revoke withdraws the whole user-and-app grant, so a token is
 * given back only when nothing else in the tenant holds a token for the same account.
 */
import { describe, expect, it, vi } from 'vitest';
import { googleGrantInUse, revokeGoogleGrantUnlessInUse } from '../calendar-connection-grant';

const db = (mail = 0, calendar = 0) => ({
  emailMailbox: { count: vi.fn(async () => mail) },
  providerConnection: { count: vi.fn(async () => calendar) },
});

describe('googleGrantInUse', () => {
  it('is true, without asking, when the account has neither an id nor an address', async () => {
    const prisma = db();

    expect(
      await googleGrantInUse(prisma, 't1', { providerAccountId: null, accountAddress: ' ' })
    ).toBe(true);

    expect(prisma.emailMailbox.count).not.toHaveBeenCalled();
  });

  it('stops at the first holder', async () => {
    const prisma = db(1, 1);

    expect(
      await googleGrantInUse(prisma, 't1', { providerAccountId: 'sub', accountAddress: null })
    ).toBe(true);

    expect(prisma.providerConnection.count).not.toHaveBeenCalled();
  });

  it('matches by id only when it has no address', async () => {
    const prisma = db();

    await googleGrantInUse(prisma, 't1', { providerAccountId: 'sub', accountAddress: null });

    const where = (prisma.emailMailbox.count.mock.calls[0] as any)[0].where;
    expect(where.OR).toEqual([{ oauthAccountId: 'sub' }]);
  });

  it('leaves out the mailbox and the credential being retired', async () => {
    const prisma = db();

    await googleGrantInUse(prisma, 't1', {
      providerAccountId: 'sub',
      accountAddress: 'A@x.example.invalid',
      excludeMailboxId: 'mb1',
      excludeConnectionId: 'pc1',
    });

    expect((prisma.emailMailbox.count.mock.calls[0] as any)[0].where.id).toEqual({ not: 'mb1' });
    expect((prisma.providerConnection.count.mock.calls[0] as any)[0].where.id).toEqual({
      not: 'pc1',
    });
  });
});

describe('revokeGoogleGrantUnlessInUse', () => {
  const ref = { providerAccountId: 'sub', accountAddress: null };

  it('revokes a grant nothing holds', async () => {
    const revoke = vi.fn(async () => undefined);

    expect(await revokeGoogleGrantUnlessInUse(db(), 't1', ref, revoke)).toBe(true);
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('keeps a grant something holds', async () => {
    const revoke = vi.fn(async () => undefined);

    expect(await revokeGoogleGrantUnlessInUse(db(0, 1), 't1', ref, revoke)).toBe(false);
    expect(revoke).not.toHaveBeenCalled();
  });

  it('revokes nothing when the check itself fails (unsure)', async () => {
    const prisma = db();
    prisma.emailMailbox.count.mockRejectedValue(new Error('db down'));
    const revoke = vi.fn(async () => undefined);

    expect(await revokeGoogleGrantUnlessInUse(prisma, 't1', ref, revoke)).toBe(false);
    expect(revoke).not.toHaveBeenCalled();
  });

  it('survives a revoke that fails', async () => {
    const revoke = vi.fn(async () => {
      throw new Error('down');
    });

    expect(await revokeGoogleGrantUnlessInUse(db(), 't1', ref, revoke)).toBe(false);
  });
});
