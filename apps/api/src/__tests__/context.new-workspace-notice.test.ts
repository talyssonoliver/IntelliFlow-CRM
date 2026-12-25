/**
 * A brand-new account tells the operator once, after its user row exists; an existing
 * account tells nobody, and a failing notice never fails or delays the sign-up.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const notify = vi.hoisted(() => vi.fn());
vi.mock('../modules/auth/new-workspace-notice', () => ({
  notifyOperatorOfNewWorkspace: notify,
}));
vi.mock('../lib/supabase', () => ({
  supabaseAdmin: {
    auth: {
      admin: {
        updateUserById: vi.fn().mockResolvedValue({ data: {}, error: null }),
        getUserById: vi.fn().mockResolvedValue({ data: { user: null }, error: null }),
      },
    },
  },
  verifyToken: vi.fn(),
}));
vi.mock('../container', () => ({ container: {}, apiPrisma: {} }));

import { ensureAppUserSession } from '../context';

const SUPABASE_USER = {
  id: '22222222-2222-4222-8222-222222222222',
  email: 'owner@brightclean.example.invalid',
  user_metadata: { name: 'Sofia Marchetti' },
  app_metadata: { provider: 'email' },
  email_confirmed_at: '2026-12-25T07:15:00Z',
};

function prismaFor(existing: unknown) {
  return {
    user: {
      findUnique: vi.fn().mockResolvedValue(existing),
      create: vi
        .fn()
        .mockImplementation(({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve({ ...data, avatarUrl: null })
        ),
      update: vi
        .fn()
        .mockImplementation(({ data }: { data: Record<string, unknown> }) =>
          Promise.resolve({ ...(existing as object), ...data })
        ),
    },
    tenant: {
      findUnique: vi.fn(),
      upsert: vi.fn().mockResolvedValue({ id: 'tenant-new' }),
      create: vi.fn(),
    },
  };
}

describe('ensureAppUserSession tells the operator about a new workspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    notify.mockResolvedValue('sent');
  });

  it('hands the new workspace facts to the notice exactly once', async () => {
    const prisma = prismaFor(null);
    const session = await ensureAppUserSession(prisma as never, SUPABASE_USER);
    expect(session.tenantId).toBe('tenant-new');
    expect(notify).toHaveBeenCalledTimes(1);
    const facts = notify.mock.calls[0]![0];
    expect(facts).toMatchObject({
      tenantId: 'tenant-new',
      provider: 'email',
      emailVerified: true,
      email: SUPABASE_USER.email,
    });
    expect(facts.createdAt).toBeInstanceOf(Date);
    expect(Object.keys(facts).sort()).toEqual(
      ['createdAt', 'email', 'emailVerified', 'provider', 'tenantId'].sort()
    );
  });

  it('logs the new account by id and role, without its email or name', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    await ensureAppUserSession(prismaFor(null) as never, SUPABASE_USER);
    const line = log.mock.calls.find(([text]) =>
      String(text).includes('[Auth] Auto-provisioned new user')
    );
    expect(line).toBeDefined();
    expect(line![1]).toEqual(
      expect.objectContaining({ id: SUPABASE_USER.id, tenantId: 'tenant-new' })
    );
    const logged = JSON.stringify(line);
    expect(logged).not.toContain(SUPABASE_USER.email);
    expect(logged).not.toContain('brightclean');
    expect(logged).not.toContain('Sofia');
    log.mockRestore();
  });

  it('tells nobody when the account already exists', async () => {
    const prisma = prismaFor({
      id: SUPABASE_USER.id,
      email: SUPABASE_USER.email,
      name: 'Sofia Marchetti',
      role: 'ADMIN',
      tenantId: 'tenant-old',
      emailVerified: true,
      avatarUrl: null,
    });
    await ensureAppUserSession(prisma as never, SUPABASE_USER);
    expect(notify).not.toHaveBeenCalled();
  });

  it('tells nobody when the user row could not be written', async () => {
    const prisma = prismaFor(null);
    prisma.user.create.mockRejectedValue(new Error('unique violation'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await expect(ensureAppUserSession(prisma as never, SUPABASE_USER)).rejects.toThrow();
    expect(notify).not.toHaveBeenCalled();
  });

  it('completes the sign-up when the notice fails, without waiting for it', async () => {
    let settle: (value: unknown) => void = () => {};
    notify.mockReturnValueOnce(new Promise((resolve) => (settle = resolve)));
    const session = await ensureAppUserSession(prismaFor(null) as never, SUPABASE_USER);
    expect(session.tenantId).toBe('tenant-new');
    settle('sent');

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    notify.mockRejectedValueOnce(new Error('mail down'));
    const again = await ensureAppUserSession(prismaFor(null) as never, {
      ...SUPABASE_USER,
      id: '33333333-3333-4333-8333-333333333333',
    });
    expect(again.tenantId).toBe('tenant-new');
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
  });
});
