/**
 * A provider, SSO or email-link sign-in finishes in the browser, so the first request of the new
 * session is where the API records it. These tests drive that request through createContext, with
 * a database that refuses a primary key it already holds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  prisma: {
    user: { findUnique: vi.fn(), update: vi.fn() },
    tenant: { findUnique: vi.fn() },
    tenantMembership: { findMany: vi.fn() },
    partnerLoginGrant: { findFirst: vi.fn(), findMany: vi.fn() },
    auditLogEntry: { create: vi.fn() },
    securityEvent: { create: vi.fn() },
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
  },
  verifyToken: vi.fn(),
}));

vi.mock('../container', () => ({
  container: {},
  containerReady: Promise.resolve(),
  apiPrisma: mocks.prisma,
}));

vi.mock('../lib/supabase', () => ({
  supabaseAdmin: { auth: { admin: { updateUserById: vi.fn() } } },
  verifyToken: mocks.verifyToken,
}));

import { createContext, createWSContext } from '../context';
import { resetAuditLogger } from '../security/audit-logger';
import { clearAllSessionCaches } from '../security/session-cache';
import { NEW_SESSION_WINDOW_MS, resetSeenSessions } from '../security/sign-in-records';

const HOME = 'tenant-home';
const CLIENT = 'tenant-client';
const OTHER = 'tenant-other';
const USER_ID = '11111111-1111-4111-8111-111111111111';
const SESSION = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const dbUser = {
  id: USER_ID,
  email: 'member@example.invalid',
  name: 'Member',
  role: 'SALES_REP',
  tenantId: HOME,
  stripeCustomerId: null,
  timezone: 'Europe/London',
  avatarUrl: null,
  emailVerified: true,
};

type Row = Record<string, unknown> & { id: string };
let entries: Row[];
let events: Row[];

/** Stores a row, or refuses it like Postgres does when the primary key exists. */
function insertInto(table: () => Row[]) {
  return async ({ data }: { data: Row }) => {
    await Promise.resolve();
    if (table().some((row) => row.id === data.id)) {
      throw Object.assign(new Error('duplicate key'), { code: 'P2002' });
    }
    table().push(data);
    return data;
  };
}

const membership = (tenantId: string, over: Record<string, unknown> = {}) => ({
  tenantId,
  role: 'USER',
  source: 'PORTAL_MEMBER',
  pinned: false,
  expiresAt: null,
  revokedAt: null,
  ...over,
});

/** A token of SESSION whose person authenticated `ageMs` ago. */
function sessionToken({ ageMs = 1_000, method = 'oauth', issue = 0 } = {}) {
  const timestamp = Math.floor((Date.now() - ageMs) / 1000);
  const payload = { sub: USER_ID, session_id: SESSION, amr: [{ method, timestamp }], issue };
  return ['h', Buffer.from(JSON.stringify(payload)).toString('base64url'), 's'].join('.');
}

function open(token: string, activeTenant?: string, procedure = 'auth.getStatus') {
  const headers: Record<string, string> = {
    authorization: ['Bearer', token].join(' '),
    'x-real-ip': '192.0.2.10',
    'user-agent': 'TestBrowser/1.0',
  };
  if (activeTenant) headers['x-active-tenant'] = activeTenant;
  return createContext({ req: new Request(`http://localhost/api/trpc/${procedure}`, { headers }) });
}

/** What a second API process starts with: the same database, nothing in memory. */
function forgetProcessMemory() {
  clearAllSessionCaches();
  resetSeenSessions();
  resetAuditLogger();
}

/** Let the record, which the request does not wait for, finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

let consoleError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  forgetProcessMemory();
  entries = [];
  events = [];
  vi.stubEnv('INHERITED_MEMBERSHIP_ENABLED', '1');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
  mocks.prisma.user.findUnique.mockResolvedValue(dbUser);
  mocks.prisma.user.update.mockResolvedValue(dbUser);
  mocks.prisma.tenant.findUnique.mockResolvedValue({ id: 'exists' });
  mocks.prisma.tenantMembership.findMany.mockResolvedValue([]);
  mocks.prisma.partnerLoginGrant.findFirst.mockResolvedValue(null);
  mocks.prisma.partnerLoginGrant.findMany.mockResolvedValue([]);
  mocks.prisma.auditLogEntry.create.mockImplementation(insertInto(() => entries));
  mocks.prisma.securityEvent.create.mockImplementation(insertInto(() => events));
  mocks.prisma.$queryRaw.mockResolvedValue([{ alive: 1 }]);
  mocks.verifyToken.mockResolvedValue({
    user: { id: USER_ID, email: dbUser.email, user_metadata: {}, email_confirmed_at: '2026-01-01' },
    error: null,
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetAuditLogger();
});

describe('createContext: workspace of a sign-in record', () => {
  it('records the home workspace as the default when the request names none', async () => {
    mocks.prisma.tenantMembership.findMany.mockResolvedValue([membership(CLIENT)]);

    const ctx = await open(sessionToken());
    await settle();

    expect(ctx.user?.tenantId).toBe(HOME);
    expect(entries).toMatchObject([
      {
        tenantId: HOME,
        actorId: USER_ID,
        action: 'LOGIN',
        metadata: { mfaUsed: false, workspaceSource: 'default' },
      },
    ]);
    expect(events).toMatchObject([
      { tenantId: HOME, eventType: 'LOGIN_SUCCESS', details: { workspaceSource: 'default' } },
    ]);
  });

  it('records the workspace the request names, not the home one', async () => {
    mocks.prisma.tenantMembership.findMany.mockResolvedValue([membership(CLIENT)]);

    await open(sessionToken(), CLIENT);
    await settle();

    expect(entries).toMatchObject([{ tenantId: CLIENT, metadata: { workspaceSource: 'chosen' } }]);
    expect(events).toMatchObject([{ tenantId: CLIENT }]);
  });

  it('writes nothing for a refused workspace, then records the first accepted one', async () => {
    mocks.prisma.tenantMembership.findMany.mockResolvedValue([membership(CLIENT)]);

    const refused = await open(sessionToken(), OTHER);
    await settle();
    expect(refused.user).toBeNull();
    expect(entries).toEqual([]);
    expect(events).toEqual([]);

    await open(sessionToken());
    await settle();
    expect(entries).toMatchObject([{ tenantId: HOME }]);
  });

  it('writes nothing in a home workspace the person was removed from', async () => {
    mocks.prisma.tenantMembership.findMany.mockResolvedValue([
      membership(HOME, { revokedAt: new Date(0) }),
    ]);

    await open(sessionToken());
    await settle();

    expect(entries).toEqual([]);
  });

  it.each([
    'user.claimLoginGrant',
    'auth.getStatus,user.claimLoginGrant,user.me',
    'user.claimLoginGrant%2Cuser.me',
  ])('waits for the request after a sign-in link is opened with %s', async (calls) => {
    mocks.prisma.tenantMembership.findMany.mockResolvedValue([membership(CLIENT)]);

    await open(sessionToken({ method: 'otp' }), undefined, calls);
    await settle();
    expect(entries).toEqual([]);

    await open(sessionToken({ method: 'otp' }), CLIENT);
    await settle();
    expect(entries).toMatchObject([{ tenantId: CLIENT, metadata: { workspaceSource: 'chosen' } }]);
  });

  it('records the workspace of a claimed staff link', async () => {
    mocks.prisma.tenantMembership.findMany.mockResolvedValue([
      membership(CLIENT, { pinned: true }),
    ]);
    mocks.prisma.partnerLoginGrant.findFirst.mockResolvedValue({
      id: 'grant-1',
      tenantId: CLIENT,
      sessionExpiresAt: new Date(Date.now() + 60_000),
    });

    await open(sessionToken({ method: 'otp' }));
    await settle();

    expect(entries).toMatchObject([{ tenantId: CLIENT, metadata: { workspaceSource: 'chosen' } }]);
  });

  it('records a session whose first contact is a live connection', async () => {
    mocks.prisma.tenantMembership.findMany.mockResolvedValue([membership(CLIENT)]);

    await createWSContext(['Bearer', sessionToken()].join(' '), CLIENT);
    await settle();

    expect(entries).toMatchObject([{ tenantId: CLIENT }]);
  });
});

describe('createContext: one sign-in record per session', () => {
  it('writes one of each for parallel first requests', async () => {
    const token = sessionToken();
    await Promise.all(Array.from({ length: 5 }, () => open(token)));
    await settle();

    expect(entries).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  it('writes one of each when another process sees the session too', async () => {
    await open(sessionToken());
    forgetProcessMemory();
    await open(sessionToken());
    await settle();

    expect(mocks.prisma.auditLogEntry.create).toHaveBeenCalledTimes(2);
    expect(entries).toHaveLength(1);
    expect(events).toHaveLength(1);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it('adds nothing for a refreshed token of the session', async () => {
    await open(sessionToken({ issue: 1 }));
    forgetProcessMemory();
    await open(sessionToken({ issue: 2 }));
    await settle();

    expect(entries).toHaveLength(1);
  });

  it('adds nothing when the person switches workspace later', async () => {
    mocks.prisma.tenantMembership.findMany.mockResolvedValue([membership(CLIENT)]);
    await open(sessionToken());
    await settle();
    forgetProcessMemory();
    await open(sessionToken(), CLIENT);
    await settle();

    expect(entries).toMatchObject([{ tenantId: HOME }]);
    expect(events).toMatchObject([{ tenantId: HOME }]);
  });

  it('does not take an older session for a new sign-in', async () => {
    await open(sessionToken({ ageMs: NEW_SESSION_WINDOW_MS + 60_000 }));
    await settle();

    expect(mocks.prisma.auditLogEntry.create).not.toHaveBeenCalled();
  });

  it('stores no address and no browser', async () => {
    await open(sessionToken());
    await settle();

    const stored = JSON.stringify([entries, events]);
    expect(entries).toHaveLength(1);
    expect(stored).not.toContain('192.0.2.10');
    expect(stored).not.toContain('TestBrowser');
  });
});

describe('createContext: a sign-in record that cannot be written', () => {
  it('serves the request, logs the failure and writes the missing record later', async () => {
    mocks.prisma.securityEvent.create.mockRejectedValueOnce(new Error('write failed'));

    const ctx = await open(sessionToken());

    expect(ctx.user?.userId).toBe(USER_ID);
    await vi.waitFor(() =>
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('[SignInRecords] Sign-in not recorded')
      )
    );
    expect(events).toEqual([]);

    clearAllSessionCaches();
    await open(sessionToken());
    await settle();
    expect(entries).toHaveLength(1);
    expect(events).toHaveLength(1);
  });
});
