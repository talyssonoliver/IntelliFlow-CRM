/**
 * INT-02: the shared-grant check. Google's revoke withdraws the whole user-and-app grant, so a token is
 * given back only when nothing else in the tenant holds a token for the same account.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  assertGrantTokenLive,
  googleGrantInUse,
  lockGoogleGrant,
  hasPendingRevocation,
  prepareGrantActivation,
  scheduleGoogleGrantRevocation,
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

    expect(await googleGrantInUse(prisma, 't1', ref)).toBe(true);
  });

  it('is in use when there is no answer at all', async () => {
    const prisma = db();
    prisma.$queryRaw.mockResolvedValue(undefined as never);

    expect(await googleGrantInUse(prisma, 't1', ref)).toBe(true);
  });
});

describe('scheduleGoogleGrantRevocation: a disconnect records a marker, it never calls Google', () => {
  it('writes a marker with the id, the lower-case address and the token, under the account lock', async () => {
    const prisma = db();
    const created: unknown[] = [];
    prisma.googleGrantRevocation = {
      create: vi.fn(async (args: unknown) => void created.push(args)),
    };

    const ok = await scheduleGoogleGrantRevocation(
      prisma,
      't1',
      { providerAccountId: 'sub-1', accountAddress: ' Ann@Example.invalid ' },
      'token-x'
    );

    expect(ok).toBe(true);
    expect(created).toEqual([
      {
        data: {
          tenantId: 't1',
          providerAccountId: 'sub-1',
          accountAddress: 'ann@example.invalid',
          refreshToken: 'token-x',
        },
      },
    ]);
    expect(prisma.$executeRaw).toHaveBeenCalled();
  });

  it('records nothing without a token or without any way to name the account', async () => {
    const prisma = db();
    prisma.googleGrantRevocation = { create: vi.fn() };

    expect(
      await scheduleGoogleGrantRevocation(prisma, 't1', { providerAccountId: 'sub-1' }, null)
    ).toBe(false);
    expect(
      await scheduleGoogleGrantRevocation(prisma, 't1', { accountAddress: ' ' }, 'token-x')
    ).toBe(false);
    expect(prisma.googleGrantRevocation.create).not.toHaveBeenCalled();
  });

  it('a failure to record is swallowed: the grant then simply stays', async () => {
    const prisma = db();
    prisma.googleGrantRevocation = {
      create: vi.fn(async () => {
        throw new Error('db down');
      }),
    };

    expect(
      await scheduleGoogleGrantRevocation(prisma, 't1', { providerAccountId: 'sub-1' }, 'token-x')
    ).toBe(false);
  });
});

describe('prepareGrantActivation', () => {
  it('refuses, retryably, while a revoke of the account is under way', async () => {
    const prisma = db();
    prisma.$queryRaw = vi.fn(async () => [{ blocks: true }]);

    await expect(prepareGrantActivation(prisma, { providerAccountId: 'sub-1' })).rejects.toThrow(
      /TEMPORARY/
    );
    expect(prisma.$executeRaw).not.toHaveBeenCalled();
  });

  it('clears the waiting markers when nothing is under way', async () => {
    const prisma = db();
    prisma.$queryRaw = vi.fn(async () => [{ blocks: false }]);

    await prepareGrantActivation(prisma, { providerAccountId: 'sub-1', accountAddress: 'a@b.c' });

    expect(prisma.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('lets a failing function surface: the connect fails and nothing is stored', async () => {
    const prisma = db();
    prisma.$queryRaw = vi.fn(async () => {
      throw new Error('function missing');
    });

    await expect(prepareGrantActivation(prisma, { providerAccountId: 'sub-1' })).rejects.toThrow(
      'function missing'
    );
  });
});

describe('hasPendingRevocation', () => {
  it('is true when the function says so, and when it cannot answer', async () => {
    const prisma = db();
    prisma.$queryRaw = vi.fn(async () => [{ pending: false }]);
    expect(await hasPendingRevocation(prisma, { providerAccountId: 'sub-1' })).toBe(false);
    prisma.$queryRaw = vi.fn(async () => [{ pending: true }]);
    expect(await hasPendingRevocation(prisma, { providerAccountId: 'sub-1' })).toBe(true);
    prisma.$queryRaw = vi.fn(async () => {
      throw new Error('missing');
    });
    expect(await hasPendingRevocation(prisma, { providerAccountId: 'sub-1' })).toBe(true);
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
      prisma.googleGrantRevocation = { create: vi.fn(async () => undefined) };
      await scheduleGoogleGrantRevocation(
        prisma,
        tenant,
        { providerAccountId: 'sub-1', accountAddress: 'A@x.example.invalid' },
        'token-x'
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

describe('assertGrantTokenLive', () => {
  it('passes when Google still accepts the token', async () => {
    const refresh = vi.fn(async () => ({}));

    await expect(assertGrantTokenLive({ refresh }, 'token-x')).resolves.toBeUndefined();
    expect(refresh).toHaveBeenCalledWith('token-x', expect.any(Date));
  });

  it('refuses with a reconnect message when Google revoked the token', async () => {
    const refresh = vi.fn(async () => {
      throw Object.assign(new Error('invalid_grant'), { code: 'TOKEN_REVOKED' });
    });

    await expect(assertGrantTokenLive({ refresh }, 'token-x')).rejects.toThrow(/AUTH_FAILED/);
  });

  it.each(['RATE_LIMITED', 'CONNECT_FAILED'])(
    'LOW temporary-refresh-error-reported-as-revocation: %s is retryable, not a reconnect',
    async (code) => {
      const refresh = vi.fn(async () => {
        throw Object.assign(new Error(code), { code });
      });

      const failure = await assertGrantTokenLive({ refresh }, 'token-x').catch((e) => e);

      expect(failure.message).toMatch(/TEMPORARY/);
      expect(failure.message).not.toMatch(/AUTH_FAILED/);
      expect(failure.code).toBe('SERVICE_UNAVAILABLE');
    }
  );
});
