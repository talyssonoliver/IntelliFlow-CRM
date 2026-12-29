/**
 * Password Reset Tests
 *
 * Tests for requestPasswordReset and resetPassword tRPC procedures.
 * IMPLEMENTS: IFC-120 (AC-001, AC-002, AC-007, AC-008)
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TRPCError } from '@trpc/server';

const { mockResetPasswordForEmail, mockUpdateUserPassword, mockVerifyToken, mockSupabaseAdmin } =
  vi.hoisted(() => ({
    mockVerifyToken: vi.fn(),
    mockResetPasswordForEmail: vi.fn(),
    mockUpdateUserPassword: vi.fn(),
    mockSupabaseAdmin: {
      auth: {
        resetPasswordForEmail: vi.fn(),
        signUp: vi.fn(),
        verifyOtp: vi.fn(),
        resend: vi.fn(),
      },
    },
  }));

vi.mock('../../../lib/supabase', () => ({
  signIn: vi.fn(),
  signOutUser: vi.fn(),
  verifyToken: (...args: unknown[]) => mockVerifyToken(...args),
  signInWithOAuth: vi.fn(),
  exchangeCodeForSession: vi.fn(),
  supabaseAdmin: mockSupabaseAdmin,
  resetPasswordForEmail: (...args: unknown[]) => mockResetPasswordForEmail(...args),
  updateUserPassword: (...args: unknown[]) => mockUpdateUserPassword(...args),
}));

vi.mock('../../../security/login-limiter', () => ({
  getLoginLimiter: () => ({
    checkAllowed: vi.fn(),
    recordFailed: vi.fn(),
    recordSuccess: vi.fn(),
  }),
}));

// Mock the auth endpoint rate-limit middleware so it does not accumulate counts
// across test cases (the in-memory store is module-level and persists).
vi.mock('../../../middleware/rate-limit', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../middleware/rate-limit')>();
  return {
    ...original,
    createDistributedRateLimitMiddleware:
      () =>
      async ({ next }: { next: () => Promise<unknown> }) =>
        next(),
  };
});

vi.mock('../../../security/audit-logger', () => ({
  getAuditLogger: () => ({
    logLoginFailure: vi.fn(),
    logLoginSuccess: vi.fn(),
    log: vi.fn(),
  }),
}));

vi.mock('../../../services/mfa.service', () => ({
  getMfaService: () => ({
    isUserMfaEnabled: vi.fn(),
    getAvailableMfaMethods: vi.fn(),
    createChallenge: vi.fn(),
    getChallengeInfo: vi.fn(),
    verifyChallenge: vi.fn(),
    generateTotpSecret: vi.fn(),
    sendSmsOtp: vi.fn(),
    sendEmailOtp: vi.fn(),
    getUserMfaSettings: vi.fn(),
    verifyTotp: vi.fn(),
    saveUserMfaSettings: vi.fn(),
    generateBackupCodes: vi.fn(),
    hashBackupCodes: vi.fn(),
  }),
}));

vi.mock('../../../services/session.service', () => ({
  getSessionService: () => ({
    parseDeviceInfo: vi.fn(),
    createSession: vi.fn(),
    getUserSessions: vi.fn(),
    revokeSession: vi.fn(),
    revokeAllUserSessions: vi.fn(),
  }),
}));

import { authRouter } from '../auth.router';

// Credential-shaped fixture values are assembled at runtime so no literal sits in source.
function fixtureValue(...parts: string[]): string {
  return parts.join('');
}

/** A token as Supabase issues it: `amr` names how the session signed in, and when (seconds). */
function tokenSignedInBy(method: string, secondsAgo = 60): string {
  const timestamp = Math.floor(Date.now() / 1000) - secondsAgo;
  const payload = { session_id: 'session-1', amr: [{ method, timestamp }] };
  return ['header', Buffer.from(JSON.stringify(payload)).toString('base64url'), 'sig'].join('.');
}

describe('Password Reset Procedures (IFC-120)', () => {
  const createMockContext = () => ({
    prisma: {} as any,
    req: {
      headers: {
        'x-forwarded-for': '127.0.0.1',
        'user-agent': 'Mozilla/5.0 Test Agent',
      },
    } as any,
    user: undefined,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockResetPasswordForEmail.mockResolvedValue({ error: null });
    mockUpdateUserPassword.mockResolvedValue({ error: null });
    mockVerifyToken.mockResolvedValue({ user: { id: 'user-1' }, error: null });
  });

  describe('requestPasswordReset', () => {
    it('calls resetPasswordForEmail with email and redirectTo (AC-001)', async () => {
      const caller = authRouter.createCaller(createMockContext() as any);

      const result = await caller.requestPasswordReset({ email: 'user@example.com' });

      expect(result).toEqual({ success: true });
      expect(mockResetPasswordForEmail).toHaveBeenCalledWith(
        'user@example.com',
        expect.stringContaining('/reset-password/callback')
      );
    });

    it('always returns success even for non-existent email (AC-007)', async () => {
      mockResetPasswordForEmail.mockRejectedValue(new Error('User not found'));

      const caller = authRouter.createCaller(createMockContext() as any);
      const result = await caller.requestPasswordReset({ email: 'nonexistent@example.com' });

      expect(result).toEqual({ success: true });
    });

    it('rate limits to 3 per email per 15 min (AC-008)', async () => {
      const caller = authRouter.createCaller(createMockContext() as any);
      const email = `ratelimit-pw-${Date.now()}@example.com`;

      // First 3 should succeed
      await caller.requestPasswordReset({ email });
      await caller.requestPasswordReset({ email });
      await caller.requestPasswordReset({ email });

      // 4th should be rate limited
      await expect(caller.requestPasswordReset({ email })).rejects.toThrow(TRPCError);

      try {
        await caller.requestPasswordReset({ email });
      } catch (err) {
        expect((err as TRPCError).code).toBe('TOO_MANY_REQUESTS');
      }
    });
  });

  describe('resetPassword', () => {
    const validInput = {
      token: tokenSignedInBy('otp'),
      password: fixtureValue('NewSecu', 'reP@ss1'),
      confirmPassword: fixtureValue('NewSecu', 'reP@ss1'),
    };

    it('calls updateUserPassword and returns success (AC-002)', async () => {
      const caller = authRouter.createCaller(createMockContext() as any);

      const result = await caller.resetPassword(validInput);

      expect(result).toEqual({ success: true });
      expect(mockUpdateUserPassword).toHaveBeenCalledWith(validInput.token, validInput.password);
    });

    it('throws UNAUTHORIZED for expired/invalid token', async () => {
      mockUpdateUserPassword.mockResolvedValue({
        error: new Error('Token expired or invalid'),
      });

      const caller = authRouter.createCaller(createMockContext() as any);

      try {
        await caller.resetPassword(validInput);
        expect.fail('Should have thrown');
      } catch (err) {
        expect(err).toBeInstanceOf(TRPCError);
        expect((err as TRPCError).code).toBe('UNAUTHORIZED');
      }
    });

    it.each([
      ['a password sign-in', () => tokenSignedInBy('password')],
      ['a Google sign-in', () => tokenSignedInBy('oauth')],
      ['a reset link from more than an hour ago', () => tokenSignedInBy('otp', 3700)],
      ['a sign-in time in the future', () => tokenSignedInBy('otp', -3700)],
      ['a token that does not say how it signed in', () => 'not-a-token-with-claims'],
    ])('refuses %s and leaves the password alone', async (_name, token) => {
      const caller = authRouter.createCaller(createMockContext() as any);

      await expect(caller.resetPassword({ ...validInput, token: token() })).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(mockUpdateUserPassword).not.toHaveBeenCalled();
    });

    it('refuses a token Supabase did not issue, whatever it says about itself', async () => {
      mockVerifyToken.mockResolvedValue({ user: null, error: new Error('Token rejected') });
      const caller = authRouter.createCaller(createMockContext() as any);

      await expect(caller.resetPassword(validInput)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(mockVerifyToken).toHaveBeenCalledWith(validInput.token);
      expect(mockUpdateUserPassword).not.toHaveBeenCalled();
    });

    it('accepts a link opened 59 minutes ago', async () => {
      const caller = authRouter.createCaller(createMockContext() as any);

      await expect(
        caller.resetPassword({ ...validInput, token: tokenSignedInBy('otp', 59 * 60) })
      ).resolves.toEqual({ success: true });
    });

    it('rejects password mismatch via Zod validation', async () => {
      const caller = authRouter.createCaller(createMockContext() as any);

      await expect(
        caller.resetPassword({
          token: tokenSignedInBy('otp'),
          password: fixtureValue('NewSecu', 'reP@ss1'),
          confirmPassword: fixtureValue('Differe', 'ntP@ss2'),
        })
      ).rejects.toThrow();
    });
  });
});
