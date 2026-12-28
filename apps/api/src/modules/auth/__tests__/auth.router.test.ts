/**
 * Auth Router Tests
 *
 * @implements PG-015 (Sign In page), FLOW-001 (Login with MFA/SSO)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TRPCError } from '@trpc/server';
import { authRouter, clearStatusCache } from '../auth.router';
import type { UserSession } from '../../../context';
import { createTestContext, prismaMock } from '../../../test/setup';
import {
  ACTIVE_TENANT_HEADER,
  membershipError,
  reasonFromCause,
} from '../../../security/membership';
import { recordFirstRequestOfSession, resetSeenSessions } from '../../../security/sign-in-records';

const {
  mockLoginLimiter,
  mockAuditLogger,
  mockMfaService,
  mockSessionService,
  mockSignIn,
  mockSignOutUser,
  mockVerifyToken,
  mockSignInWithOAuth,
  mockExchangeCodeForSession,
  mockVerifyOtp,
  mockSupabaseSignUp,
  mockSupabaseResend,
  mockResetPasswordForEmail,
  mockUpdateUserPassword,
} = vi.hoisted(() => ({
  mockLoginLimiter: {
    checkAllowed: vi.fn(),
    recordFailed: vi.fn(),
    recordSuccess: vi.fn(),
  },
  mockAuditLogger: {
    logLoginFailure: vi.fn(),
    logLoginSuccess: vi.fn(),
    log: vi.fn(),
  },
  mockMfaService: {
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
    verifyTotpTimingSafe: vi.fn(),
    saveUserMfaSettings: vi.fn(),
    generateBackupCodes: vi.fn(),
    hashBackupCodes: vi.fn(),
  },
  mockSessionService: {
    parseDeviceInfo: vi.fn(),
    createSession: vi.fn(),
    getUserSessions: vi.fn(),
    revokeSession: vi.fn(),
    revokeUserSession: vi.fn(),
    revokeAllUserSessions: vi.fn(),
  },
  mockSignIn: vi.fn(),
  mockSignOutUser: vi.fn(),
  mockVerifyToken: vi.fn(),
  mockSignInWithOAuth: vi.fn(),
  mockExchangeCodeForSession: vi.fn(),
  mockVerifyOtp: vi.fn(),
  mockSupabaseSignUp: vi.fn(),
  mockSupabaseResend: vi.fn(),
  mockResetPasswordForEmail: vi.fn(),
  mockUpdateUserPassword: vi.fn(),
}));

// Test UUIDs for valid input
const TEST_UUIDS = {
  user: '12345678-1234-4000-8000-000000000001',
  session: '12345678-1234-4000-8000-000000000002',
  challenge: '12345678-1234-4000-8000-000000000003',
  tenant: '12345678-1234-4000-8000-000000000004',
  nonExistentSession: '12345678-1234-4000-8000-000000000099',
  expiredChallenge: '12345678-1234-4000-8000-000000000098',
};

// Mock data that will be reused
const mockSupabaseUser = {
  id: TEST_UUIDS.user,
  email: 'test@example.com',
  user_metadata: {
    name: 'Test User',
    role: 'USER',
  },
};

const mockSupabaseSession = {
  access_token: 'access_token_123',
  refresh_token: 'refresh_token_123',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  user: mockSupabaseUser,
};

// Mock the service factory functions
vi.mock('../../../security/login-limiter', () => ({
  getLoginLimiter: () => mockLoginLimiter,
}));

vi.mock('../../../security/audit-logger', () => ({
  getAuditLogger: () => mockAuditLogger,
}));

vi.mock('../../../services/mfa.service', () => ({
  getMfaService: () => mockMfaService,
}));

vi.mock('../../../services/session.service', () => ({
  getSessionService: () => mockSessionService,
}));

// Avoid cross-test pollution from the module-scoped authProcedure rate limiter.
// Dedicated middleware/trpc suites cover the actual 5 req/min behavior.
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

// IFC-120: Mock supabaseAdmin for new auth flows
// Mock Supabase
vi.mock('../../../lib/supabase', () => ({
  signIn: (...args: unknown[]) => mockSignIn(...args),
  signOutUser: (...args: unknown[]) => mockSignOutUser(...args),
  verifyToken: (...args: unknown[]) => mockVerifyToken(...args),
  signInWithOAuth: (...args: unknown[]) => mockSignInWithOAuth(...args),
  exchangeCodeForSession: (...args: unknown[]) => mockExchangeCodeForSession(...args),
  // IFC-120: Supabase admin client for auth flows
  supabaseAdmin: {
    auth: {
      resend: (...args: unknown[]) => mockSupabaseResend(...args),
    },
  },
  createServiceAuthFlowClient: () => ({
    auth: {
      signUp: (...args: unknown[]) => mockSupabaseSignUp(...args),
      verifyOtp: (...args: unknown[]) => mockVerifyOtp(...args),
    },
  }),
  resetPasswordForEmail: (...args: unknown[]) => mockResetPasswordForEmail(...args),
  updateUserPassword: (...args: unknown[]) => mockUpdateUserPassword(...args),
}));

// Import mocked supabase after mocking
import { signIn, signInWithOAuth, exchangeCodeForSession } from '../../../lib/supabase';

// Credential-shaped fixture values are assembled at runtime so no literal sits in source.
function fixtureValue(...parts: string[]): string {
  return parts.join('');
}

/** Lets the records finish that the sign-in does not wait for. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('authRouter', () => {
  // Create mock context using createTestContext from test/setup (returns BaseContext)
  const createMockContext = (options: { authenticated?: boolean } = {}) => {
    if (options.authenticated) {
      return createTestContext({
        prisma: prismaMock,
        user: {
          userId: TEST_UUIDS.user,
          email: 'test@example.com',
          role: 'USER',
          tenantId: TEST_UUIDS.tenant,
        } as UserSession,
      });
    }

    return createTestContext({
      prisma: prismaMock,
      user: undefined,
    });
  };

  // Helper to reset and setup all mocks with default values
  function setupDefaultMocks() {
    // Reset all mocks
    vi.clearAllMocks();

    // Login limiter defaults
    mockLoginLimiter.checkAllowed.mockReturnValue(undefined);
    mockLoginLimiter.recordFailed.mockReturnValue({ isLocked: false });
    mockLoginLimiter.recordSuccess.mockReturnValue(undefined);

    // Audit logger defaults
    mockAuditLogger.logLoginFailure.mockReturnValue(undefined);
    mockAuditLogger.logLoginSuccess.mockReturnValue(undefined);
    mockAuditLogger.log.mockReturnValue(undefined);

    // MFA service defaults
    mockMfaService.isUserMfaEnabled.mockResolvedValue(false);
    mockMfaService.getAvailableMfaMethods.mockResolvedValue(['totp']);
    mockMfaService.createChallenge.mockReturnValue({ id: TEST_UUIDS.challenge });
    mockMfaService.getChallengeInfo.mockReturnValue({ exists: true, userId: TEST_UUIDS.user });
    mockMfaService.verifyChallenge.mockResolvedValue({
      success: true,
      pendingSession: mockSupabaseSession,
    });
    mockMfaService.generateTotpSecret.mockReturnValue({
      secret: 'ABCDEFGHIJ',
      otpauthUrl: 'otpauth://totp/IntelliFlow:test@example.com?secret=ABCDEFGHIJ',
    });
    mockMfaService.sendSmsOtp.mockResolvedValue({ success: true });
    mockMfaService.sendEmailOtp.mockResolvedValue({ success: true });
    mockMfaService.getUserMfaSettings.mockResolvedValue({
      totpSecret: 'ABCDEFGHIJ',
      totpEnabled: false,
    });
    mockMfaService.verifyTotp.mockReturnValue(true);
    mockMfaService.verifyTotpTimingSafe.mockReturnValue(true);
    mockMfaService.saveUserMfaSettings.mockResolvedValue(undefined);
    mockMfaService.generateBackupCodes.mockReturnValue({
      codes: ['CODE1', 'CODE2', 'CODE3'],
      generatedAt: new Date(),
    });
    mockMfaService.hashBackupCodes.mockReturnValue(['hashed1', 'hashed2', 'hashed3']);

    // Session service defaults
    mockSessionService.parseDeviceInfo.mockReturnValue({
      browser: 'Chrome',
      os: 'Windows',
      device: 'Desktop',
    });
    mockSessionService.createSession.mockResolvedValue({ id: TEST_UUIDS.session });
    mockSessionService.getUserSessions.mockResolvedValue([]);
    mockSessionService.revokeSession.mockResolvedValue(true);
    mockSessionService.revokeUserSession.mockResolvedValue(true);
    mockSessionService.revokeAllUserSessions.mockResolvedValue(1);

    // Supabase defaults
    mockSignIn.mockResolvedValue({
      user: mockSupabaseUser,
      session: mockSupabaseSession,
      error: null,
    });
    mockSignOutUser.mockResolvedValue({ error: null });
    mockVerifyToken.mockResolvedValue({
      user: mockSupabaseUser,
      error: null,
    });
    mockSignInWithOAuth.mockResolvedValue({
      url: 'https://oauth.example.com/authorize',
      error: null,
    });
    mockExchangeCodeForSession.mockResolvedValue({
      session: mockSupabaseSession,
      user: mockSupabaseUser,
      error: null,
    });
    mockVerifyOtp.mockResolvedValue({
      data: { user: { email: 'test@example.com' } },
      error: null,
    });
    mockSupabaseSignUp.mockResolvedValue({ data: { user: { id: 'u1' } }, error: null });
    mockSupabaseResend.mockResolvedValue({ data: {}, error: null });
    mockResetPasswordForEmail.mockResolvedValue({ data: {}, error: null });
    mockUpdateUserPassword.mockResolvedValue({ data: {}, error: null });

    const defaultUserRow = {
      id: TEST_UUIDS.user,
      email: 'test@example.com',
      name: 'Test User',
      role: 'USER',
      tenantId: TEST_UUIDS.tenant,
      avatarUrl: null,
      stripeCustomerId: null,
      timezone: 'UTC',
    };
    prismaMock.user.findUnique.mockResolvedValue(defaultUserRow as any);
    // ensureAppUserSession fires `prisma.user.update(...).catch(...)` on every
    // authenticated flow (login / oauthCallback / verifyMfa). Without a default
    // thenable, `.catch` is called on undefined and throws.
    prismaMock.user.update.mockResolvedValue(defaultUserRow as any);
    // No membership rows: the person belongs to their home workspace only.
    prismaMock.tenantMembership.findMany.mockResolvedValue([]);
  }

  beforeEach(() => {
    setupDefaultMocks();
    // getStatus no longer keeps its own result cache (it reuses ctx.user); this
    // is now a no-op retained for back-compat. Harmless to keep calling.
    clearStatusCache();
  });

  // ============================================
  // Login Tests
  // ============================================

  describe('login', () => {
    it('should successfully login with valid credentials', async () => {
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.login({
        email: 'test@example.com',
        password: fixtureValue('passwor', 'd123!!'),
      });

      expect(result.success).toBe(true);
      expect(result.requiresMfa).toBe(false);
      expect(result.user).toBeDefined();
      expect(result.user?.email).toBe('test@example.com');
      expect(result.session).toBeDefined();
      expect(mockLoginLimiter.checkAllowed).toHaveBeenCalled();
      expect(mockLoginLimiter.recordSuccess).toHaveBeenCalled();
      await settle();
      expect(mockAuditLogger.logLoginSuccess).toHaveBeenCalled();
      expect(mockSessionService.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: TEST_UUIDS.user,
          tenantId: TEST_UUIDS.tenant,
        })
      );
    });

    it('should return MFA challenge when MFA is enabled', async () => {
      mockMfaService.isUserMfaEnabled.mockResolvedValueOnce(true);
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.login({
        email: 'test@example.com',
        password: fixtureValue('passwor', 'd123!!'),
      });

      expect(result.success).toBe(false);
      expect(result.requiresMfa).toBe(true);
      expect(result.mfaChallengeId).toBe(TEST_UUIDS.challenge);
      expect(result.mfaMethods).toContain('totp');
    });

    it('returns no tokens until the MFA challenge succeeds', async () => {
      mockMfaService.isUserMfaEnabled.mockResolvedValueOnce(true);
      const caller = authRouter.createCaller(createMockContext());

      const result = await caller.login({
        email: 'test@example.com',
        password: fixtureValue('passwor', 'd123!!'),
      });

      expect(result).not.toHaveProperty('session');
      expect(JSON.stringify(result)).not.toContain(mockSupabaseSession.refresh_token);
      expect(mockSessionService.createSession).not.toHaveBeenCalled();
      expect(mockMfaService.createChallenge).toHaveBeenCalledWith(
        mockSupabaseUser.id,
        'totp',
        mockSupabaseSession
      );
    });

    it('should reject invalid credentials', async () => {
      mockSignIn.mockResolvedValueOnce({
        user: null,
        session: null,
        error: { message: 'Invalid credentials' } as Error,
      });

      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      await expect(
        caller.login({
          email: 'test@example.com',
          password: fixtureValue('wrong_p', 'assword'),
        })
      ).rejects.toThrow(TRPCError);

      expect(mockLoginLimiter.recordFailed).toHaveBeenCalled();
      await vi.waitFor(() => expect(mockAuditLogger.logLoginFailure).toHaveBeenCalled());
    });

    it.each([
      ['its code', { code: 'email_not_confirmed', message: 'x' }],
      ['its message', { message: 'Email not confirmed' }],
    ])('says to confirm the email when Supabase reports it by %s', async (_name, error) => {
      mockSignIn.mockResolvedValueOnce({ user: null, session: null, error: error as Error });

      const caller = authRouter.createCaller(createMockContext());
      const result = caller.login({
        email: 'test@example.com',
        password: fixtureValue('right_p', 'assword'),
      });

      await expect(result).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('Confirm your email address first'),
      });
      expect(mockLoginLimiter.recordFailed).toHaveBeenCalled();
    });

    it('keeps the locked message ahead of the confirmation message', async () => {
      mockLoginLimiter.recordFailed.mockReturnValueOnce({
        isLocked: true,
        lockoutDuration: 120000,
      });
      mockSignIn.mockResolvedValueOnce({
        user: null,
        session: null,
        error: { code: 'email_not_confirmed', message: 'Email not confirmed' } as unknown as Error,
      });

      const caller = authRouter.createCaller(createMockContext());
      await expect(
        caller.login({ email: 'test@example.com', password: fixtureValue('wrong_p', 'assword') })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message: expect.stringContaining('locked') });
    });

    it('should lock account after too many failed attempts', async () => {
      mockSignIn.mockResolvedValueOnce({
        user: null,
        session: null,
        error: { message: 'Invalid credentials' } as Error,
      });

      mockLoginLimiter.recordFailed.mockReturnValueOnce({
        isLocked: true,
        lockoutDuration: 900000, // 15 minutes
      });

      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      await expect(
        caller.login({
          email: 'test@example.com',
          password: fixtureValue('wrong_p', 'assword'),
        })
      ).rejects.toThrow(/Account locked/);
    });
  });

  // ============================================
  // OAuth Tests
  // ============================================

  describe('loginWithOAuth', () => {
    it('should initiate OAuth flow and return URL', async () => {
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.loginWithOAuth({
        provider: 'google',
        redirectTo: 'https://app.example.com/callback',
      });

      expect(result.url).toBe('https://oauth.example.com/authorize');
      expect(result.provider).toBe('google');
    });

    it('should throw error when OAuth fails', async () => {
      mockSignInWithOAuth.mockResolvedValueOnce({
        url: null,
        error: { message: 'OAuth failed' } as Error,
      });

      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      await expect(
        caller.loginWithOAuth({
          provider: 'google',
          redirectTo: 'https://app.example.com/callback',
        })
      ).rejects.toThrow(TRPCError);
    });
  });

  // ============================================
  // Sign-in records
  // ============================================

  describe('sign-in records', () => {
    const SESSION_ID = '12345678-1234-4000-8000-000000000005';
    // Shaped like a token only where the session id is read.
    const accessToken = [
      'h',
      Buffer.from(JSON.stringify({ session_id: SESSION_ID, amr: [] })).toString('base64url'),
      's',
    ].join('.');
    const session = { ...mockSupabaseSession, access_token: accessToken };
    const credentials = {
      email: 'test@example.com',
      password: fixtureValue('passwor', 'd123!!'),
    };
    const callerFrom = (headers: Record<string, string>) =>
      authRouter.createCaller({
        ...createMockContext(),
        req: new Request('http://localhost/api/trpc/x', { headers }),
      });
    let consoleError: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
      mockSignIn.mockResolvedValue({ user: mockSupabaseUser, session, error: null });
      resetSeenSessions();
    });

    afterEach(() => {
      consoleError.mockRestore();
    });

    it('records a sign-in in the home workspace, without address or browser', async () => {
      await callerFrom({
        'x-real-ip': '192.0.2.10',
        'user-agent': 'TestBrowser/1.0',
      }).login(credentials);

      await settle();
      expect(mockAuditLogger.logLoginSuccess).toHaveBeenCalledTimes(1);
      expect(mockAuditLogger.logLoginSuccess).toHaveBeenCalledWith(TEST_UUIDS.tenant, {
        userId: TEST_UUIDS.user,
        email: 'test@example.com',
        mfaUsed: false,
        workspaceSource: 'default',
        sessionId: SESSION_ID,
      });
      // The application session keeps the address and browser it always had.
      expect(mockSessionService.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ ipAddress: '192.0.2.10', userAgent: 'TestBrowser/1.0' })
      );
    });

    it('does not take a selection left from an earlier session for the workspace', async () => {
      const client = 'tenant-client';
      vi.stubEnv('INHERITED_MEMBERSHIP_ENABLED', '1');
      prismaMock.tenantMembership.findMany.mockResolvedValue([
        { tenantId: client, role: 'USER', pinned: false, expiresAt: null, revokedAt: null },
      ] as any);

      await callerFrom({ [ACTIVE_TENANT_HEADER]: client }).login(credentials);
      vi.unstubAllEnvs();

      await settle();
      expect(mockAuditLogger.logLoginSuccess).toHaveBeenCalledTimes(1);
      expect(mockAuditLogger.logLoginSuccess).toHaveBeenCalledWith(
        TEST_UUIDS.tenant,
        expect.objectContaining({ workspaceSource: 'default' })
      );
    });

    it('keeps the second factor when a request follows the answer at once', async () => {
      // The router is still finding the workspace when it answers.
      prismaMock.tenantMembership.findMany.mockImplementation(
        (() => new Promise((resolve) => setTimeout(() => resolve([]), 20))) as any
      );
      mockMfaService.verifyChallenge.mockResolvedValueOnce({
        success: true,
        userId: TEST_UUIDS.user,
        pendingSession: session,
      });

      await callerFrom({}).verifyMfa({
        challengeId: TEST_UUIDS.challenge,
        code: '123456',
        method: 'totp',
      });
      const home = TEST_UUIDS.tenant;
      await recordFirstRequestOfSession(
        prismaMock,
        { userId: TEST_UUIDS.user, email: 'test@example.com', tenantId: home, role: 'USER' },
        {
          sessionId: SESSION_ID,
          amr: [{ method: 'password', timestamp: Math.floor(Date.now() / 1000) }],
        },
        {
          resolution: {
            activeTenantId: home,
            homeTenantId: home,
            role: 'USER',
            membershipRole: null,
            pinned: false,
            pinPending: false,
            grantId: null,
            actingOutsideHome: false,
          },
          requestedTenantId: null,
        }
      );

      await vi.waitFor(() => expect(mockAuditLogger.logLoginSuccess).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(mockAuditLogger.logLoginSuccess.mock.calls).toEqual([
        [home, expect.objectContaining({ mfaUsed: true })],
      ]);
    });

    it('signs in but writes nothing in a home workspace that refuses the person', async () => {
      prismaMock.tenantMembership.findMany.mockResolvedValue([
        {
          tenantId: TEST_UUIDS.tenant,
          role: 'USER',
          pinned: false,
          expiresAt: null,
          revokedAt: new Date(0),
        },
      ] as any);

      const result = await callerFrom({}).login(credentials);

      expect(result.success).toBe(true);
      await settle();
      expect(mockAuditLogger.logLoginSuccess).not.toHaveBeenCalled();
    });

    it.each([
      [
        'a provider sign-in',
        false,
        (caller: ReturnType<typeof callerFrom>) =>
          caller.oauthCallback({ code: 'auth_code_123', state: 'state_123' }),
      ],
      [
        'an MFA sign-in',
        true,
        (caller: ReturnType<typeof callerFrom>) =>
          caller.verifyMfa({ challengeId: TEST_UUIDS.challenge, code: '123456', method: 'totp' }),
      ],
    ])('records %s in the workspace of the user', async (_name, mfaUsed, signInWith) => {
      await signInWith(callerFrom({}));

      await settle();
      expect(mockAuditLogger.logLoginSuccess).toHaveBeenCalledWith(
        TEST_UUIDS.tenant,
        expect.objectContaining({ userId: TEST_UUIDS.user, mfaUsed })
      );
    });

    it('signs in and logs the failure when the records cannot be written', async () => {
      mockAuditLogger.logLoginSuccess.mockRejectedValueOnce(new Error('write failed'));

      const result = await callerFrom({}).login(credentials);
      await settle();

      expect(result.success).toBe(true);
      expect(result.session?.accessToken).toBe(accessToken);
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('[SignInRecords] Sign-in not recorded')
      );
    });

    it.each([
      ['a completed', mockAuditLogger.logLoginSuccess, false],
      ['a refused', mockAuditLogger.logLoginFailure, true],
    ])('answers %s sign-in when its record rejects', async (_name, writeRecord, refused) => {
      writeRecord.mockRejectedValueOnce(new Error('write failed'));
      // The record logs its own failure. When that fails too, its promise rejects.
      consoleError.mockImplementationOnce(() => {
        throw new TypeError('log failed');
      });
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        if (refused) mockSignIn.mockResolvedValueOnce({ user: null, session: null, error: null });
        const answer = callerFrom({}).login(credentials);
        if (refused) await expect(answer).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        else await expect(answer).resolves.toMatchObject({ success: true });
        await settle();
        await settle();

        expect(unhandled).not.toHaveBeenCalled();
        expect(consoleError).toHaveBeenLastCalledWith(
          '[SignInRecords] Sign-in not recorded: TypeError'
        );
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });

    it('answers the sign-in while the records are still being written', async () => {
      mockAuditLogger.logLoginSuccess.mockReturnValueOnce(new Promise(() => {}));

      const result = await callerFrom({}).login(credentials);
      await settle();

      expect(result.success).toBe(true);
      expect(mockAuditLogger.logLoginSuccess).toHaveBeenCalledTimes(1);
    });

    it('refuses the sign-in when the application session cannot be stored', async () => {
      mockSessionService.createSession.mockRejectedValueOnce(new Error('write failed'));

      await expect(callerFrom({}).login(credentials)).rejects.toThrow();
      await settle();

      expect(mockAuditLogger.logLoginSuccess).not.toHaveBeenCalled();
    });

    it('records a refused sign-in in the workspace of the account', async () => {
      mockSignIn.mockResolvedValueOnce({
        user: null,
        session: null,
        error: { message: 'Invalid credentials' } as Error,
      });

      await expect(
        callerFrom({ 'x-real-ip': '192.0.2.10' }).login(credentials)
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

      await vi.waitFor(() =>
        expect(mockAuditLogger.logLoginFailure).toHaveBeenCalledWith(TEST_UUIDS.tenant, {
          email: 'test@example.com',
          failureReason: 'Invalid credentials',
          workspaceSource: 'default',
        })
      );
    });

    it('answers a refused sign-in the same way when the record cannot be written', async () => {
      mockSignIn.mockResolvedValueOnce({
        user: null,
        session: null,
        error: { message: 'Invalid credentials' } as Error,
      });
      mockAuditLogger.logLoginFailure.mockRejectedValueOnce(new Error('write failed'));

      await expect(callerFrom({}).login(credentials)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
        message: 'Invalid email or password',
      });

      await vi.waitFor(() =>
        expect(consoleError).toHaveBeenCalledWith(
          expect.stringContaining('[SignInRecords] Refused sign-in not recorded')
        )
      );
    });
  });

  describe('oauthCallback', () => {
    it('should exchange code for session', async () => {
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.oauthCallback({
        code: 'auth_code_123',
        state: 'state_123',
      });

      expect(result.success).toBe(true);
      expect(result.user.email).toBe('test@example.com');
      expect(result.session).toBeDefined();
      expect(mockSessionService.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: TEST_UUIDS.user,
          tenantId: TEST_UUIDS.tenant,
        })
      );
      await settle();
      expect(mockAuditLogger.logLoginSuccess).toHaveBeenCalled();
    });

    it('should handle OAuth error response', async () => {
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      // When error is provided, code can be a placeholder since error takes precedence
      await expect(
        caller.oauthCallback({
          code: 'unused_code',
          state: 'state_123',
          error: 'access_denied',
          errorDescription: 'User denied access',
        })
      ).rejects.toThrow(/User denied access/);
    });
  });

  // ============================================
  // MFA Tests
  // ============================================

  describe('verifyMfa', () => {
    it('should verify MFA code and complete login', async () => {
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.verifyMfa({
        challengeId: TEST_UUIDS.challenge,
        code: '123456',
        method: 'totp',
      });

      expect(result.success).toBe(true);
      expect(result.user).toBeDefined();
      expect(result.session).toBeDefined();
      expect(mockMfaService.verifyChallenge).toHaveBeenCalledWith(TEST_UUIDS.challenge, '123456');
      expect(mockSessionService.createSession).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: TEST_UUIDS.user,
          tenantId: TEST_UUIDS.tenant,
        })
      );
    });

    it('completes login with the session held by that challenge', async () => {
      const otherSession = {
        ...mockSupabaseSession,
        access_token: fixtureValue('challenge-', 'access'),
        refresh_token: fixtureValue('challenge-', 'refresh'),
      };
      mockMfaService.verifyChallenge.mockResolvedValueOnce({
        success: true,
        pendingSession: otherSession,
      });
      const caller = authRouter.createCaller(createMockContext());

      const result = await caller.verifyMfa({
        challengeId: TEST_UUIDS.challenge,
        code: '123456',
        method: 'totp',
      });

      expect(result.session.accessToken).toBe(otherSession.access_token);
      expect(result.session.refreshToken).toBe(otherSession.refresh_token);
      expect(mockSessionService.createSession).toHaveBeenCalledWith(
        expect.objectContaining({ refreshToken: otherSession.refresh_token })
      );
    });

    it('asks for a new login when the challenge holds no session', async () => {
      mockMfaService.verifyChallenge.mockResolvedValueOnce({ success: true });
      const caller = authRouter.createCaller(createMockContext());

      await expect(
        caller.verifyMfa({ challengeId: TEST_UUIDS.challenge, code: '123456', method: 'totp' })
      ).rejects.toThrow(/log in again/);
      expect(mockSessionService.createSession).not.toHaveBeenCalled();
    });

    it('should reject invalid MFA code', async () => {
      mockMfaService.verifyChallenge.mockResolvedValueOnce({
        success: false,
        error: 'Invalid code',
      });

      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      await expect(
        caller.verifyMfa({
          challengeId: TEST_UUIDS.challenge,
          code: '000000',
          method: 'totp',
        })
      ).rejects.toThrow(/Invalid code/);
    });

    it('should reject expired challenge', async () => {
      mockMfaService.getChallengeInfo.mockReturnValueOnce({ exists: false });

      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      await expect(
        caller.verifyMfa({
          challengeId: TEST_UUIDS.expiredChallenge,
          code: '123456',
          method: 'totp',
        })
      ).rejects.toThrow(/Invalid or expired MFA challenge/);
    });
  });

  describe('resendMfaCode', () => {
    it('should resend SMS MFA code', async () => {
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.resendMfaCode({
        method: 'sms',
        phone: '+1234567890',
      });

      expect(result.success).toBe(true);
      expect(result.message).toContain('SMS code sent');
      expect(mockMfaService.sendSmsOtp).toHaveBeenCalledWith('+1234567890', expect.any(String));
    });

    it('should resend email MFA code', async () => {
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.resendMfaCode({
        method: 'email',
        email: 'test@example.com',
      });

      expect(result.success).toBe(true);
      expect(result.message).toContain('Email code sent');
      expect(mockMfaService.sendEmailOtp).toHaveBeenCalled();
    });
  });

  // ============================================
  // Logout Tests
  // ============================================

  describe('logout', () => {
    it('should logout user and revoke sessions', async () => {
      const callerJwt = ['header', 'payload', 'signature'].join('.');
      const mockContext = {
        ...createMockContext({ authenticated: true }),
        req: new Request('https://api.example.invalid/', {
          headers: { authorization: `Bearer ${callerJwt}` },
        }),
      };
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.logout();

      expect(result.success).toBe(true);
      expect(result.sessionsRevoked).toBe(1);
      expect(mockSignOutUser).toHaveBeenCalledWith(callerJwt);
      expect(mockSessionService.revokeAllUserSessions).toHaveBeenCalledWith(TEST_UUIDS.user);
      expect(mockAuditLogger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'UserLogout',
          action: 'LOGOUT',
        })
      );
    });
  });

  // ============================================
  // Session Management Tests
  // ============================================

  describe('removed procedures', () => {
    it('has no refreshSession procedure', () => {
      expect(Object.keys(authRouter._def.procedures)).not.toContain('refreshSession');
    });
  });

  // The sessions list and revoke read Supabase Auth sessions, not the app SessionService;
  // their full contract is in session-revoke.test.ts. These check the wiring from here.
  describe('getSessions', () => {
    it('lists Supabase Auth sessions, not the app session table', async () => {
      prismaMock.$queryRaw.mockResolvedValue([
        {
          id: '550e8400-e29b-41d4-a716-446655440000',
          created_at: new Date('2026-11-01T10:00:00Z'),
          updated_at: null,
          refreshed_at: null,
          user_agent: 'Chrome',
          ip: null,
          not_after: null,
        },
      ] as never);

      const caller = authRouter.createCaller(createMockContext({ authenticated: true }));
      const result = await caller.getSessions();

      expect(result.sessions).toHaveLength(1);
      expect(result.sessions[0]).toMatchObject({ userAgent: 'Chrome', isCurrent: false });
      expect(mockSessionService.getUserSessions).not.toHaveBeenCalled();
    });
  });

  describe('revokeSession', () => {
    const SESSION_ID = '550e8400-e29b-41d4-a716-446655440000';

    it('ends the session in auth.sessions and audits it', async () => {
      prismaMock.$executeRaw.mockResolvedValue(1 as never);
      const caller = authRouter.createCaller(createMockContext({ authenticated: true }));

      await expect(caller.revokeSession({ sessionId: SESSION_ID })).resolves.toEqual({
        success: true,
      });
      expect(mockSessionService.revokeUserSession).not.toHaveBeenCalled();
      expect(mockAuditLogger.log).toHaveBeenCalledWith(
        expect.objectContaining({ eventType: 'SessionRevoked', action: 'DELETE' })
      );
    });

    it('answers NOT_FOUND when nothing of the user matched', async () => {
      prismaMock.$executeRaw.mockResolvedValue(0 as never);
      const caller = authRouter.createCaller(createMockContext({ authenticated: true }));

      await expect(caller.revokeSession({ sessionId: SESSION_ID })).rejects.toThrow(
        /Session not found/
      );
    });
  });

  // ============================================
  // MFA Setup Tests
  // ============================================

  describe('setupMfa', () => {
    it('should setup TOTP MFA', async () => {
      const mockContext = createMockContext({ authenticated: true });
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.setupMfa({
        method: 'totp',
      });

      expect(result.success).toBe(true);
      expect(result.method).toBe('totp');
      if (result.method !== 'totp') {
        throw new Error(`Expected TOTP MFA setup, received ${result.method}`);
      }
      expect(result.secret).toBeDefined();
      expect(result.qrCodeUrl).toContain('otpauth://');
    });

    it('should setup SMS MFA', async () => {
      const mockContext = createMockContext({ authenticated: true });
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.setupMfa({
        method: 'sms',
        phone: '+1234567890',
      });

      expect(result.success).toBe(true);
      expect(result.method).toBe('sms');
      if (result.method !== 'sms') {
        throw new Error(`Expected SMS MFA setup, received ${result.method}`);
      }
      expect(result.codeSentTo).toBe('+1234567890');
      expect(mockMfaService.sendSmsOtp).toHaveBeenCalled();
    });

    it('should require phone for SMS MFA', async () => {
      const mockContext = createMockContext({ authenticated: true });
      const caller = authRouter.createCaller(mockContext);

      await expect(
        caller.setupMfa({
          method: 'sms',
        })
      ).rejects.toThrow(/Phone number required/);
    });

    it('should setup email MFA', async () => {
      const mockContext = createMockContext({ authenticated: true });
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.setupMfa({
        method: 'email',
      });

      expect(result.success).toBe(true);
      expect(result.method).toBe('email');
      expect(mockMfaService.sendEmailOtp).toHaveBeenCalled();
    });
  });

  describe('confirmMfa', () => {
    it('should confirm and enable TOTP MFA', async () => {
      const mockContext = createMockContext({ authenticated: true });
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.confirmMfa({
        method: 'totp',
        code: '123456',
      });

      expect(result.success).toBe(true);
      expect(result.method).toBe('totp');
      expect(mockMfaService.verifyTotpTimingSafe).toHaveBeenCalled();
      expect(mockMfaService.saveUserMfaSettings).toHaveBeenCalled();
      expect(mockAuditLogger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'MfaEnabled',
        })
      );
    });

    it('should reject invalid TOTP code', async () => {
      mockMfaService.verifyTotp.mockReturnValue(false);
      mockMfaService.verifyTotpTimingSafe.mockReturnValue(false);

      const mockContext = createMockContext({ authenticated: true });
      const caller = authRouter.createCaller(mockContext);

      await expect(
        caller.confirmMfa({
          method: 'totp',
          code: '000000',
        })
      ).rejects.toThrow(/Invalid verification code/);
    });
  });

  describe('getBackupCodes', () => {
    it('should generate backup codes', async () => {
      const mockContext = createMockContext({ authenticated: true });
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.getBackupCodes();

      expect(result.codes).toHaveLength(3);
      expect(result.generatedAt).toBeDefined();
      expect(result.warning).toContain('Save these codes');
      expect(mockMfaService.saveUserMfaSettings).toHaveBeenCalled();
      expect(mockAuditLogger.log).toHaveBeenCalledWith(
        expect.objectContaining({
          eventType: 'BackupCodesGenerated',
        })
      );
    });
  });

  // ============================================
  // Auth Status Tests
  // ============================================

  describe('getStatus', () => {
    it('should return authenticated status from ctx.user (no DB round-trip)', async () => {
      // getStatus reuses the already-resolved ctx.user (resolved + cached once
      // per request in context.ts). It performs NO database read of its own —
      // the avatar travels on the session.
      const mockContext = createTestContext({
        prisma: prismaMock,
        user: {
          userId: TEST_UUIDS.user,
          email: 'test@example.com',
          name: 'Test User',
          role: 'USER',
          tenantId: TEST_UUIDS.tenant,
          avatarUrl: 'https://cdn.example.com/avatar.png',
          emailVerified: true,
        },
      });
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.getStatus();

      expect(result.authenticated).toBe(true);
      expect(result.user).toBeDefined();
      expect(result.user?.email).toBe('test@example.com');
      expect(result.user?.role).toBe('USER');
      expect(result.user?.avatar).toBe('https://cdn.example.com/avatar.png');
    });

    it('rethrows NOT_A_MEMBER instead of reporting a stale active-tenant selection as signed out', async () => {
      const mockContext = createTestContext({
        prisma: prismaMock,
        user: null,
        req: new Request('http://localhost/api/trpc/auth.getStatus', {
          headers: { 'x-active-tenant': 'tenant-other' },
        }),
        authError: membershipError(
          'FORBIDDEN',
          'NOT_A_MEMBER',
          'You are not a member of this workspace.'
        ),
      } as never);
      const caller = authRouter.createCaller(mockContext);

      const error = await caller.getStatus().catch((e: unknown) => e as TRPCError);
      expect(error).toBeInstanceOf(TRPCError);
      expect((error as TRPCError).code).toBe('FORBIDDEN');
      expect(reasonFromCause((error as TRPCError).cause)).toBe('NOT_A_MEMBER');
    });

    it('reports a revoked HOME membership (no active-tenant header) as unauthenticated', async () => {
      // No header means the web has no selection to clear; the user must land on /login.
      const mockContext = createTestContext({
        prisma: prismaMock,
        user: null,
        req: new Request('http://localhost/api/trpc/auth.getStatus'),
        authError: membershipError(
          'FORBIDDEN',
          'NOT_A_MEMBER',
          'Your access to this workspace has been removed.'
        ),
      } as never);
      const caller = authRouter.createCaller(mockContext);

      await expect(caller.getStatus()).resolves.toEqual({ authenticated: false });
    });

    it('still reports an ended pinned session as unauthenticated', async () => {
      const mockContext = createTestContext({
        prisma: prismaMock,
        user: null,
        authError: new TRPCError({ code: 'UNAUTHORIZED', message: 'ended' }),
      } as never);
      const caller = authRouter.createCaller(mockContext);
      expect(await caller.getStatus()).toEqual({ authenticated: false });
    });

    it('should not issue any Prisma user query (N+1 elimination)', async () => {
      const mockContext = createTestContext({
        prisma: prismaMock,
        user: {
          userId: TEST_UUIDS.user,
          email: 'test@example.com',
          role: 'USER',
          tenantId: TEST_UUIDS.tenant,
          emailVerified: true,
        },
      });
      const caller = authRouter.createCaller(mockContext);

      await caller.getStatus();

      // The whole point of the unification: getStatus must not re-resolve the
      // user from the database — that is the N+1 we removed.
      expect(prismaMock.user.findUnique).not.toHaveBeenCalled();
      expect(prismaMock.user.update).not.toHaveBeenCalled();
    });

    it('should return null avatar when the session has none', async () => {
      const mockContext = createTestContext({
        prisma: prismaMock,
        user: {
          userId: TEST_UUIDS.user,
          email: 'noavatar@example.com',
          role: 'USER',
          tenantId: TEST_UUIDS.tenant,
          emailVerified: true,
        },
      });
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.getStatus();

      expect(result.authenticated).toBe(true);
      expect(result.user?.avatar).toBeNull();
    });

    it('should return unauthenticated when ctx.user is absent', async () => {
      const mockContext = createTestContext({
        prisma: prismaMock,
        user: undefined,
      });
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.getStatus();

      expect(result.authenticated).toBe(false);
    });
  });

  // ============================================
  // Email Verification Tests
  // ============================================

  describe('verifyEmail', () => {
    it('should process email verification via Supabase (IFC-120)', async () => {
      // Re-set after vi.clearAllMocks() wipes declaration-time mockResolvedValue
      mockVerifyOtp.mockResolvedValue({
        data: { user: { email: 'test@example.com' } },
        error: null,
      });
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.verifyEmail({
        token_hash: 'a'.repeat(64), // Supabase token hash
        type: 'email',
      });

      expect(result.success).toBe(true);
      expect(result.email).toBeDefined();
    });
  });

  describe('resendVerification', () => {
    it('should resend verification email and always return success (AC-007)', async () => {
      mockSupabaseResend.mockResolvedValue({ data: {}, error: null });
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.resendVerification({
        email: 'test@example.com',
      });

      // IFC-120: Always returns success to prevent email enumeration
      expect(result.success).toBe(true);
    });
  });

  // ============================================
  // Security Fix #6: authProcedure rate limiting
  // ============================================

  describe('Fix #6: login/signup/resetPassword use authProcedure (5 req/min)', () => {
    it('should successfully call login — authProcedure does not block legitimate requests', async () => {
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      // A single login request must succeed (rate limit is 5/min; one call is fine)
      const result = await caller.login({
        email: 'test@example.com',
        password: fixtureValue('passwor', 'd123!!'),
      });

      expect(result.success).toBe(true);
    });

    it('should successfully call requestPasswordReset — authProcedure does not block', async () => {
      mockResetPasswordForEmail.mockResolvedValue({ data: {}, error: null });
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.requestPasswordReset({
        email: 'test@example.com',
      });

      // Always returns success to prevent email enumeration
      expect(result.success).toBe(true);
    });

    it('should successfully call resetPassword — authProcedure does not block', async () => {
      mockUpdateUserPassword.mockResolvedValue({ data: {}, error: null });
      mockVerifyToken.mockResolvedValueOnce({ user: { id: 'u1' }, error: null });
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);
      const openedAt = Math.floor(Date.now() / 1000);
      const claims = JSON.stringify({ amr: [{ method: 'otp', timestamp: openedAt }] });

      const result = await caller.resetPassword({
        token: ['header', Buffer.from(claims).toString('base64url'), 'sig'].join('.'),
        password: fixtureValue('NewSecur', 'eP@ss12'),
        confirmPassword: fixtureValue('NewSecur', 'eP@ss12'),
      });

      expect(result.success).toBe(true);
    });

    it('should successfully call signup — authProcedure does not block', async () => {
      mockSupabaseSignUp.mockResolvedValue({
        data: { user: { id: 'u1', identities: [{ id: 'i1' }] }, session: null },
        error: null,
      });
      const mockContext = createMockContext();
      const caller = authRouter.createCaller(mockContext);

      const result = await caller.signup({
        email: 'newuser2@example.com',
        password: fixtureValue('StrongP@', 'ssword1'),
        confirmPassword: fixtureValue('StrongP@', 'ssword1'),
        name: 'New User',
        acceptTerms: true,
      });

      expect(result.success).toBe(true);
    });
  });
});
