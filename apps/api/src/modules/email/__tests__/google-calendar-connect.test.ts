/**
 * INT-02: the calendar is its own connection. Connecting a Google mailbox that also granted the
 * calendar permission records a calendar connection from that grant, but only when the user has none
 * (a calendar they disconnected is not brought back); mail is never failed by it. Disconnecting mail
 * returns the Google grant only when the calendar does not use it too.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NO_SMTP_ACCOUNT, NO_SMTP_ENDPOINT } from '@intelliflow/validators';
import { prismaMock, createTestContext, TEST_UUIDS } from '../../../test/setup';

vi.mock('../../../security/audit-logger', () => ({
  getAuditLogger: () => ({ logAction: vi.fn(async () => 'a'), logPermissionDenied: vi.fn() }),
}));

import { emailMailboxRouter } from '../email-mailbox.router';
import { __resetAccessTokenCache } from '../mailbox-transport';

const SEND = 'https://www.googleapis.com/auth/gmail.send';
const READ = 'https://www.googleapis.com/auth/gmail.readonly';
const CALENDAR = 'https://www.googleapis.com/auth/calendar.events';
// Not a real credential: built at runtime so nothing secret-shaped sits in the source.
const REFRESH = ['refresh', 'for', 'tests'].join('-');
const SUBJECT = '1000000000000000042';

function googleClient(granted: string[]) {
  return {
    clientId: ['1234', 'apps.googleusercontent.example.invalid'].join('-'),
    authorizationUrl: vi.fn(),
    exchangeCode: vi.fn(async () => ({
      accessToken: 'at',
      refreshToken: REFRESH,
      expiresAt: new Date(Date.UTC(2030, 0, 1)),
      scopes: ['openid', ...granted],
    })),
    accountAddress: vi.fn(async () => 'owner@studio.example.invalid'),
    accountSubject: vi.fn(async () => SUBJECT),
    revoke: vi.fn(async () => undefined),
    refresh: vi.fn(),
    sendRaw: vi.fn(),
    listDsnSince: vi.fn(),
  };
}

let google: ReturnType<typeof googleClient>;
const caller = () => {
  const base = createTestContext() as any;
  const transports = {
    smtp: {} as never,
    imap: {} as never,
    oauth: vi.fn((p: string) => (p === 'GMAIL' ? google : null)),
    zoho: null,
    oauthConfigured: { GMAIL: true, MICROSOFT: false, ZOHO: false },
  };
  return emailMailboxRouter.createCaller({
    ...base,
    adapters: { ...base.adapters, mailboxTransports: transports, storageService: {} },
  } as never);
};

const mailboxRow = (data: Record<string, unknown>) => ({
  id: 'mb1',
  tenantId: TEST_UUIDS.tenant,
  scope: 'USER',
  userId: TEST_UUIDS.user1,
  status: 'ACTIVE',
  lastErrorCode: null,
  fromName: null,
  ...NO_SMTP_ENDPOINT,
  ...NO_SMTP_ACCOUNT,
  imapHost: null,
  imapPort: null,
  imapUsername: null,
  imapPassword: null,
  tokenVersion: 0,
  updatedAt: new Date(Date.UTC(2026, 10, 19)),
  ...data,
});

beforeEach(() => {
  // The cross-tenant check: no other tenant holds the Google account.
  (prismaMock.$queryRaw as any).mockResolvedValue([{ in_use: false }]);
  vi.clearAllMocks();
  vi.stubEnv('PRISMA_FIELD_ENCRYPTION_KEY', 'k'.repeat(44));
  __resetAccessTokenCache();
  google = googleClient([SEND, READ, CALENDAR]);
  (prismaMock.$transaction as any).mockImplementation(async (fn: any) => fn(prismaMock));
  (prismaMock.emailMailbox.findFirst as any).mockResolvedValue(null);
  (prismaMock.emailMailbox.create as any).mockImplementation(async ({ data }: any) =>
    mailboxRow(data)
  );
  (prismaMock.emailOAuthState.findFirst as any).mockResolvedValue({
    id: 'st1',
    scope: 'USER',
    codeVerifier: 'v'.repeat(43),
    expiresAt: new Date(Date.now() + 60_000),
  });
  (prismaMock.emailOAuthState.deleteMany as any).mockResolvedValue({ count: 1 });
});

const complete = () =>
  caller().oauthComplete({
    provider: 'GMAIL',
    code: 'c'.repeat(20),
    state: `gm.${'s'.repeat(43)}`,
  });

const credentialCreate = () => prismaMock.providerConnection.create as any;
const calendarCreate = () => prismaMock.calendarConnection.create as any;

describe('connecting Gmail records the calendar connection when there is none (INT-02)', () => {
  beforeEach(() => {
    (prismaMock.calendarConnection.count as any).mockResolvedValue(0);
    (prismaMock.providerConnection.create as any).mockResolvedValue({ id: 'pc1' });
    (prismaMock.calendarConnection.create as any).mockResolvedValue({ id: 'cc1' });
    // No mailbox before the connect; then the one just written, still ACTIVE at its version, when the
    // adoption checks that it stands.
    (prismaMock.emailMailbox.findFirst as any)
      .mockResolvedValueOnce(null)
      .mockResolvedValue({ id: 'mb1' });
  });

  it('stores the mailbox and a calendar connection from the same grant', async () => {
    const dto = await complete();

    expect((prismaMock.emailMailbox.create as any).mock.calls[0][0].data.grantedScopes).toEqual([
      'openid',
      SEND,
      READ,
      CALENDAR,
    ]);
    expect(dto).toMatchObject({ status: 'ACTIVE', replySync: 'ON' });
    expect(credentialCreate().mock.calls[0][0].data).toMatchObject({
      tenantId: TEST_UUIDS.tenant,
      userId: TEST_UUIDS.user1,
      provider: 'GOOGLE',
      providerAccountId: SUBJECT,
      refreshToken: REFRESH,
      grantedScopes: ['openid', SEND, READ, CALENDAR],
    });
    expect(calendarCreate().mock.calls[0][0].data).toMatchObject({
      userId: TEST_UUIDS.user1,
      connectionId: 'pc1',
      mode: 'TWO_WAY',
    });
  });

  it('leaves a calendar the user already has (or disconnected) alone', async () => {
    (prismaMock.calendarConnection.count as any).mockResolvedValue(1);

    await complete();

    expect(credentialCreate()).not.toHaveBeenCalled();
    expect(calendarCreate()).not.toHaveBeenCalled();
  });

  it('records nothing when the user unticked the calendar, and keeps the mailbox', async () => {
    google = googleClient([SEND, READ]);

    const dto = await complete();

    expect(dto).toMatchObject({ kind: 'GMAIL', status: 'ACTIVE', replySync: 'ON' });
    expect(credentialCreate()).not.toHaveBeenCalled();
    // Kept for mail, so the grant is not given back.
    expect(google.revoke).not.toHaveBeenCalled();
  });

  it('records nothing when Google does not name the account, and keeps the mailbox', async () => {
    google.accountSubject.mockResolvedValue(null as never);

    await complete();

    expect((prismaMock.emailMailbox.create as any).mock.calls).toHaveLength(1);
    expect(credentialCreate()).not.toHaveBeenCalled();
  });

  it('never fails the mailbox when the calendar connection cannot be stored', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    (prismaMock.providerConnection.create as any).mockRejectedValue(new Error('db down'));

    const dto = await complete();

    expect(dto).toMatchObject({ kind: 'GMAIL', status: 'ACTIVE' });
  });

  it('does not record a company mailbox grant as a personal calendar', async () => {
    (prismaMock.emailOAuthState.findFirst as any).mockResolvedValue({
      id: 'st1',
      scope: 'TENANT',
      codeVerifier: 'v'.repeat(43),
      expiresAt: new Date(Date.now() + 60_000),
    });
    // The company mailbox needs an admin; this caller is a member, so the connect is refused first.
    await expect(complete()).rejects.toBeDefined();
    expect(credentialCreate()).not.toHaveBeenCalled();
  });
});

describe('disconnecting mail and the calendar grant (INT-02)', () => {
  const gmailRow = () =>
    mailboxRow({
      kind: 'GMAIL',
      fromAddress: 'owner@studio.example.invalid',
      accountAddress: 'owner@studio.example.invalid',
      refreshToken: REFRESH,
      oauthAccountId: SUBJECT,
      grantedScopes: [SEND, READ, CALENDAR],
    });

  beforeEach(() => {
    (prismaMock.emailMailbox.findFirst as any).mockResolvedValue(gmailRow());
    (prismaMock.emailMailbox.update as any).mockResolvedValue(gmailRow());
  });

  it('leaves what the calendar still uses to the job: nothing is revoked here', async () => {
    (prismaMock.providerConnection.count as any).mockResolvedValue(1);

    await caller().disconnect({ scope: 'USER' });

    expect(google.revoke).not.toHaveBeenCalled();
    expect((prismaMock.emailMailbox.update as any).mock.calls[0][0].data.status).toBe(
      'DISCONNECTED'
    );
  });

  it('queues the Google grant for the job, which checks what else uses it', async () => {
    (prismaMock.providerConnection.count as any).mockResolvedValue(0);

    await caller().disconnect({ scope: 'USER' });

    expect(google.revoke).not.toHaveBeenCalled();
    expect(
      (prismaMock.googleGrantRevocation.create as any).mock.calls.map(([a]: any) => a.data)
    ).toEqual([expect.objectContaining({ refreshToken: REFRESH })]);
  });
});
