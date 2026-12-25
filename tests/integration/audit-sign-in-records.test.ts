/**
 * Sign-in and audit records — Real-Database Integration Test
 *
 * Signs in over HTTP through the real API server, context and router, then finds the rows in
 * Postgres. Only Supabase is replaced: the local database has no auth service, so the password
 * check, the token check and the live-session check are given their answers here.
 *
 * Skips (like the other DB suites) when there is no DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIsolatedTestPrismaClient } from './setup';

const supabase = vi.hoisted(() => ({ signIn: vi.fn(), verifyToken: vi.fn() }));

vi.mock('../../apps/api/src/lib/supabase', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../apps/api/src/lib/supabase')>()),
  signIn: supabase.signIn,
  verifyToken: supabase.verifyToken,
}));

vi.mock('../../apps/api/src/security/auth-sessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../apps/api/src/security/auth-sessions')>()),
  isAuthSessionAlive: async () => true,
}));

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

if (!DB_URL) {
  console.log('Skipping sign-in records integration test: DATABASE_URL not set');
}

const TAG = `signinrec${Date.now()}`;
const EMAIL = `${TAG}@example.invalid`;
const ADDRESS = '192.0.2.10';
const BROWSER = 'TestBrowser/1.0';
/** Accepted by the input rules; the sign-in answer is given above. */
const ANY_PASSWORD = 'x'.repeat(16);

/** Shaped like an access token, with the claims the API reads. */
function accessToken(sessionId: string, authenticatedAt = Date.now()): string {
  const payload = {
    session_id: sessionId,
    amr: [{ method: 'oauth', timestamp: Math.floor(authenticatedAt / 1000) }],
  };
  return ['h', Buffer.from(JSON.stringify(payload)).toString('base64url'), 's'].join('.');
}

describeDb('sign-in records (real database)', () => {
  let prisma: any;
  let server: Server | undefined;
  let baseUrl: string;
  let tenantId: string;
  let clientTenantId: string;
  let forgetProcessMemory: () => void;
  const userId = randomUUID();
  const authUser = {
    id: userId,
    email: EMAIL,
    user_metadata: {},
    email_confirmed_at: '2026-01-01T00:00:00Z',
  };

  const login = () =>
    fetch(`${baseUrl}/api/trpc/auth.login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-real-ip': ADDRESS,
        'user-agent': BROWSER,
      },
      body: JSON.stringify({ email: EMAIL, password: ANY_PASSWORD }),
    });

  const requestWith = (token: string, activeTenant?: string) =>
    fetch(`${baseUrl}/api/trpc/auth.getStatus`, {
      headers: {
        authorization: ['Bearer', token].join(' '),
        'x-real-ip': ADDRESS,
        'user-agent': BROWSER,
        ...(activeTenant ? { 'x-active-tenant': activeTenant } : {}),
      },
    });

  /**
   * Eight requests at once, each served as if by its own process: what the API remembers is
   * cleared as every request arrives, so only the database can keep the records single.
   */
  const parallelRequests = async (token: string, activeTenant?: string) => {
    supabase.verifyToken.mockImplementation(async () => {
      forgetProcessMemory();
      return { user: authUser, error: null };
    });
    const responses = await Promise.all(
      Array.from({ length: 8 }, () => requestWith(token, activeTenant))
    );
    expect(responses.map((response) => response.status)).toEqual(Array(8).fill(200));
  };

  /** Every sign-in row of the person, in any workspace, once the background writes are done. */
  const signInRows = async () => {
    const where = { actorId: userId };
    await vi.waitFor(async () => expect(await prisma.securityEvent.count({ where })).toBe(1), {
      timeout: 10_000,
      interval: 100,
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    return {
      entries: await prisma.auditLogEntry.findMany({ where: { ...where, action: 'LOGIN' } }),
      events: await prisma.securityEvent.findMany({ where }),
    };
  };

  beforeAll(async () => {
    prisma = createIsolatedTestPrismaClient();
    if (!prisma) return;
    const [{ createApiServer }, { containerReady }, sessionCache, signInRecords] =
      await Promise.all([
        import('../../apps/api/src/http-server'),
        import('../../apps/api/src/container'),
        import('../../apps/api/src/security/session-cache'),
        import('../../apps/api/src/security/sign-in-records'),
      ]);
    await containerReady;
    forgetProcessMemory = () => {
      sessionCache.clearAllSessionCaches();
      signInRecords.resetSeenSessions();
    };

    const tenant = await prisma.tenant.create({ data: { name: TAG, slug: TAG } });
    tenantId = tenant.id;
    const client = await prisma.tenant.create({
      data: { name: `${TAG}-client`, slug: `${TAG}-client` },
    });
    clientTenantId = client.id;
    await prisma.user.create({ data: { id: userId, email: EMAIL, tenantId, role: 'ADMIN' } });
    await prisma.tenantMembership.create({
      data: { userId, tenantId: clientTenantId, role: 'USER', source: 'PORTAL_MEMBER' },
    });

    const listening: Server = createApiServer();
    server = listening;
    await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', () => resolve()));
    baseUrl = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
  }, 180_000);

  beforeEach(async (ctx) => {
    if (!prisma) ctx.skip();
    vi.stubEnv('INHERITED_MEMBERSHIP_ENABLED', '1');
    forgetProcessMemory();
    supabase.signIn.mockReset();
    supabase.verifyToken.mockReset();
    supabase.verifyToken.mockResolvedValue({ user: authUser, error: null });
    const where = { tenantId: { in: [tenantId, clientTenantId] } };
    await prisma.auditLogEntry.deleteMany({ where });
    await prisma.securityEvent.deleteMany({ where });
    await prisma.session.deleteMany({ where });
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    const running = server;
    if (running) await new Promise<void>((resolve) => running.close(() => resolve()));
    if (!prisma) return;
    try {
      await prisma.user.deleteMany({ where: { email: { endsWith: EMAIL } } });
      await prisma.tenant.deleteMany({ where: { slug: { in: [TAG, `${TAG}-client`] } } });
    } finally {
      await prisma.$disconnect();
    }
  });

  it('stores one entry and one event for a password sign-in and its first requests', async () => {
    const token = accessToken(randomUUID());
    supabase.signIn.mockResolvedValue({
      user: authUser,
      session: {
        access_token: token,
        refresh_token: `${TAG}-refresh`,
        expires_at: Math.floor(Date.now() / 1000) + 3600,
        user: authUser,
      },
      error: null,
    });

    expect((await login()).status).toBe(200);
    forgetProcessMemory();
    await parallelRequests(token);

    const { entries, events } = await signInRows();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      tenantId,
      actorEmail: EMAIL,
      ipAddress: null,
      userAgent: null,
      metadata: { mfaUsed: false, workspaceSource: 'default' },
    });
    expect(entries[0].retentionExpiresAt).toBeInstanceOf(Date);
    expect(events).toMatchObject([{ tenantId, eventType: 'LOGIN_SUCCESS', actorIp: null }]);
    expect(await prisma.session.count({ where: { userId } })).toBe(1);
  });

  it('stores one entry and one event for a sign-in that finished in the browser', async () => {
    await parallelRequests(accessToken(randomUUID()), clientTenantId);

    const { entries, events } = await signInRows();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      tenantId: clientTenantId,
      ipAddress: null,
      userAgent: null,
      metadata: { workspaceSource: 'chosen' },
    });
    expect(events).toMatchObject([
      { tenantId: clientTenantId, eventType: 'LOGIN_SUCCESS', actorIp: null },
    ]);
  });

  it('shows a session first seen late to an admin, dated at its sign-in, once', async () => {
    const threeDaysAgo = Math.floor(Date.now() / 1000) * 1000 - 3 * 24 * 60 * 60_000;
    await parallelRequests(accessToken(randomUUID(), threeDaysAgo), clientTenantId);

    const { entries, events } = await signInRows();
    expect(entries).toHaveLength(1);
    expect(events).toHaveLength(1);
    const signedInAt = new Date(threeDaysAgo);
    const details = {
      recordedLate: true,
      authenticatedAt: signedInAt.toISOString(),
      workspaceSource: 'unknown',
    };
    expect(entries[0]).toMatchObject({
      tenantId,
      timestamp: signedInAt,
      ipAddress: null,
      userAgent: null,
      metadata: details,
    });
    expect(events[0]).toMatchObject({ tenantId, createdAt: signedInAt, actorIp: null, details });

    const admin = { ...authUser, id: randomUUID(), email: `admin-${EMAIL}` };
    await prisma.user.create({
      data: { id: admin.id, email: admin.email, tenantId, role: 'ADMIN' },
    });
    supabase.verifyToken.mockReset();
    supabase.verifyToken.mockResolvedValue({ user: admin, error: null });
    const input = encodeURIComponent(JSON.stringify({ action: 'LOGIN', actorId: userId }));
    const answer = await fetch(`${baseUrl}/api/trpc/audit.search?input=${input}`, {
      headers: { authorization: ['Bearer', accessToken(randomUUID())].join(' ') },
    });
    expect(answer.status).toBe(200);
    expect((await answer.json()).result.data.logs).toMatchObject([
      { id: entries[0].id, timestamp: signedInAt.toISOString(), metadata: details },
    ]);
  });

  it('stores a late session in the workspace of the request when the home one ended', async () => {
    const homeMembership = { userId, tenantId };
    await prisma.tenantMembership.create({
      data: { ...homeMembership, role: 'USER', source: 'PORTAL_MEMBER', revokedAt: new Date() },
    });
    try {
      const yesterday = Date.now() - 24 * 60 * 60_000;
      await parallelRequests(accessToken(randomUUID(), yesterday), clientTenantId);

      const { entries, events } = await signInRows();
      const details = { recordedLate: true, workspaceSource: 'unknown' };
      expect(entries).toMatchObject([{ tenantId: clientTenantId, metadata: details }]);
      expect(events).toMatchObject([{ tenantId: clientTenantId, details }]);
    } finally {
      await prisma.tenantMembership.deleteMany({ where: homeMembership });
    }
  });

  it('adds nothing when the person switches workspace later in the session', async () => {
    const token = accessToken(randomUUID());
    expect((await requestWith(token)).status).toBe(200);
    await signInRows();
    forgetProcessMemory();
    expect((await requestWith(token, clientTenantId)).status).toBe(200);

    const { entries, events } = await signInRows();
    expect(entries).toMatchObject([{ tenantId }]);
    expect(events).toMatchObject([{ tenantId }]);
  });

  it('stores a refused sign-in in the home workspace of the account', async () => {
    supabase.signIn.mockResolvedValue({
      user: null,
      session: null,
      error: new Error('Invalid login credentials'),
    });

    expect((await login()).status).toBe(401);

    await vi.waitFor(
      async () => {
        expect(await prisma.securityEvent.findMany({ where: { tenantId } })).toMatchObject([
          { eventType: 'LOGIN_FAILURE', actorEmail: EMAIL, actorIp: null },
        ]);
      },
      { timeout: 10_000, interval: 100 }
    );
    expect(await prisma.auditLogEntry.findMany({ where: { tenantId } })).toMatchObject([
      { action: 'LOGIN_FAILED', actorEmail: EMAIL, ipAddress: null, userAgent: null },
    ]);
  });
});
