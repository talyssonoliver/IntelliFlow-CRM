/**
 * INT-02: the shared-grant check. Google's revoke withdraws the whole user-and-app grant, so a token is
 * given back only when nothing else in the tenant holds a token for the same account.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  assertGrantTokenLive,
  googleGrantInUse,
  lockGoogleGrant,
  revokeGoogleGrantUnlessInUse,
} from '../calendar-connection-grant';

/** `elsewhere` is what the cross-tenant SQL function answers; 'throws' makes the call fail. */
const db = (mail = 0, calendar = 0, elsewhere: boolean | null | 'throws' = false) => {
  const prisma: any = {
    emailMailbox: { count: vi.fn(async () => mail) },
    providerConnection: { count: vi.fn(async () => calendar) },
    calendarConnection: { count: vi.fn(async () => 0) },
    $queryRaw: vi.fn(async () => {
      if (elsewhere === 'throws') throw new Error('function missing');
      return [{ in_use: elsewhere }];
    }),
    $executeRaw: vi.fn(async () => 1),
  };
  // The check and the revoke run in one transaction, under the account's grant lock.
  prisma.$transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => work(prisma));
  return prisma;
};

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

describe('other tenants share the Google grant', () => {
  const ref = { providerAccountId: 'sub', accountAddress: 'A@x.example.invalid' };

  it('asks the SECURITY DEFINER function after the in-tenant check, with the tenant to leave out', async () => {
    const prisma = db();

    expect(await googleGrantInUse(prisma, 't1', ref)).toBe(false);

    const [, ...values] = prisma.$queryRaw.mock.calls[0] as unknown as unknown[];
    expect(values).toEqual(['sub', 'A@x.example.invalid', 't1']);
  });

  it('is in use when another tenant holds the account', async () => {
    expect(await googleGrantInUse(db(0, 0, true), 't1', ref)).toBe(true);
  });

  it('does not ask when this tenant already holds it', async () => {
    const prisma = db(1);

    expect(await googleGrantInUse(prisma, 't1', ref)).toBe(true);

    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it.each([
    ['the function throws', 'throws' as const],
    ['it answers null', null],
  ])('is in use, and nothing is revoked, when %s', async (_n, answer) => {
    const prisma = db(0, 0, answer);
    const revoke = vi.fn(async () => undefined);

    expect(await googleGrantInUse(prisma, 't1', ref)).toBe(true);
    expect(await revokeGoogleGrantUnlessInUse(prisma, 't1', ref, revoke)).toBe(false);
    expect(revoke).not.toHaveBeenCalled();
  });

  it('is in use when there is no answer at all', async () => {
    const prisma = db();
    prisma.$queryRaw.mockResolvedValue(undefined as never);

    expect(await googleGrantInUse(prisma, 't1', ref)).toBe(true);
  });
});

describe('revokeGoogleGrantUnlessInUse', () => {
  const ref = { providerAccountId: 'sub', accountAddress: null };

  it('revokes a grant nothing holds', async () => {
    const revoke = vi.fn(async () => undefined);

    expect(await revokeGoogleGrantUnlessInUse(db(), 't1', ref, revoke)).toBe(true);
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('takes the account lock before it checks, and holds it through the revoke', async () => {
    const prisma = db();
    const order: string[] = [];
    prisma.$executeRaw.mockImplementation(async () => void order.push('lock'));
    prisma.emailMailbox.count.mockImplementation(async () => {
      order.push('check');
      return 0;
    });

    await revokeGoogleGrantUnlessInUse(prisma, 't1', ref, async () => void order.push('revoke'));

    expect(order).toEqual(['lock', 'check', 'revoke']);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('keeps the grant when the calendar that was disconnected has been connected again since', async () => {
    const prisma = db();
    prisma.calendarConnection.count.mockResolvedValue(1);
    const revoke = vi.fn(async () => undefined);

    const done = await revokeGoogleGrantUnlessInUse(
      prisma,
      't1',
      { ...ref, endedGeneration: { calendarConnectionId: 'cc1', generation: 2 } },
      revoke
    );

    expect(done).toBe(false);
    expect(revoke).not.toHaveBeenCalled();
    expect(prisma.calendarConnection.count.mock.calls[0][0].where).toMatchObject({
      id: 'cc1',
      status: { not: 'DISCONNECTED' },
      generation: { gt: 2 },
      connection: { providerAccountId: 'sub' },
    });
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

describe('the grant lock is one per Google account, whatever the tenant', () => {
  const keysOf = async (account: {
    providerAccountId?: string | null;
    accountAddress?: string | null;
  }) => {
    const taken: string[] = [];
    const tx = { $executeRaw: vi.fn(async (_s: unknown, key: string) => void taken.push(key)) };
    await lockGoogleGrant(tx, account);
    return taken;
  };

  it('names the account, never the tenant: two tenants of one account take the same keys', async () => {
    const calls: string[][] = [];
    for (const tenant of ['tenant-a', 'tenant-b']) {
      const prisma = db();
      const keys: string[] = [];
      prisma.$executeRaw.mockImplementation(
        async (_s: unknown, key: string) => void keys.push(key)
      );
      await revokeGoogleGrantUnlessInUse(
        prisma,
        tenant,
        { providerAccountId: 'sub-1', accountAddress: 'A@x.example.invalid' },
        async () => undefined
      );
      calls.push(keys);
    }

    expect(calls[0]).toHaveLength(2);
    expect(calls[0]).toEqual(calls[1]);
    expect(calls[0].join(' ')).not.toMatch(/tenant/);
  });

  it('an account known by address only meets one known by both, on the address', async () => {
    const both = await keysOf({
      providerAccountId: 'sub-1',
      accountAddress: 'A@x.example.invalid',
    });
    const addressOnly = await keysOf({
      providerAccountId: null,
      accountAddress: ' a@X.example.invalid ',
    });

    expect(both.filter((k) => addressOnly.includes(k))).toHaveLength(1);
  });

  it('refuses to lock nothing: an account with neither an id nor an address', async () => {
    await expect(keysOf({ providerAccountId: null, accountAddress: ' ' })).rejects.toThrow();
  });
});

describe('a revoke request is bounded inside the lock', () => {
  it('gives up at its deadline, keeps nothing revoked, and holds the transaction longer than the call', async () => {
    vi.useFakeTimers();
    try {
      const prisma = db();
      const never = () => new Promise<void>(() => undefined);
      const pending = revokeGoogleGrantUnlessInUse(
        prisma,
        't1',
        { providerAccountId: 'sub-1', accountAddress: 'a@x.example.invalid' },
        never
      );
      await vi.advanceTimersByTimeAsync(10_001);

      expect(await pending).toBe(false);
      const options = prisma.$transaction.mock.calls[0][1] as { timeout: number };
      expect(options.timeout).toBeGreaterThan(10_000);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('assertGrantTokenLive', () => {
  it('passes when Google still accepts the token', async () => {
    const refresh = vi.fn(async () => ({}));

    await expect(assertGrantTokenLive({ refresh }, 'token-x')).resolves.toBeUndefined();
    expect(refresh).toHaveBeenCalledWith('token-x', expect.any(Date));
  });

  it('refuses with a reconnect message when Google rejects it', async () => {
    const refresh = vi.fn(async () => {
      throw new Error('invalid_grant');
    });

    await expect(assertGrantTokenLive({ refresh }, 'token-x')).rejects.toThrow(/AUTH_FAILED/);
  });
});
