/**
 * INT-02: the user's own calendar connection. Proves it is separate from mail: a user with a Zoho
 * (or no) mailbox can connect Google Calendar, the mailbox row is never touched, the consent asks for
 * identity and calendar events only, the tenant's address allowlist applies, and disconnecting one
 * side leaves the other (the Google grant is returned only when neither uses it).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prismaMock, createTestContext, TEST_UUIDS } from '../../../test/setup';

vi.mock('../../../security/audit-logger', () => ({
  getAuditLogger: () => ({ logAction: vi.fn(async () => 'a'), logPermissionDenied: vi.fn() }),
}));

import { calendarConnectionRouter } from '../calendar-connection.router';
import { __resetAccessTokenCache } from '../../email/mailbox-transport';

const CALENDAR = 'https://www.googleapis.com/auth/calendar.events';
const SEND = 'https://www.googleapis.com/auth/gmail.send';
// Not real credentials: built at runtime so nothing secret-shaped sits in the source.
const REFRESH = ['refresh', 'for', 'calendar'].join('-');
const SUBJECT = '1000000000000000077';
const ADDRESS = 'owner@studio.example.invalid';

function googleClient(granted: string[], subject: string | null = SUBJECT, address = ADDRESS) {
  return {
    clientId: 'client-id-placeholder',
    authorizationUrl: vi.fn(() => 'https://accounts.example.invalid/consent?state=x'),
    exchangeCode: vi.fn(async () => ({
      accessToken: 'at',
      refreshToken: REFRESH,
      expiresAt: new Date(Date.UTC(2030, 0, 1)),
      scopes: ['openid', ...granted],
    })),
    accountAddress: vi.fn(async () => address),
    accountSubject: vi.fn(async () => subject),
    revoke: vi.fn(async () => undefined),
    refresh: vi.fn(),
  };
}

let google: ReturnType<typeof googleClient>;
/** What a top-level providerConnection read returns: by id, or (no id) the same-account lookup. */
let credentialsById: Record<string, unknown>;
let sameAccountRow: unknown;
const caller = () => {
  const base = createTestContext() as any;
  const transports = {
    smtp: {} as never,
    imap: {} as never,
    oauth: vi.fn((p: string) => (p === 'GMAIL' ? google : null)),
    zoho: null,
    oauthConfigured: { GMAIL: true, MICROSOFT: false, ZOHO: false },
  };
  return calendarConnectionRouter.createCaller({
    ...base,
    adapters: { ...base.adapters, mailboxTransports: transports },
  } as never);
};

const credentialRow = (over: Record<string, unknown> = {}) => ({
  id: 'pc1',
  tenantId: TEST_UUIDS.tenant,
  userId: TEST_UUIDS.user1,
  provider: 'GOOGLE',
  providerAccountId: SUBJECT,
  accountAddress: ADDRESS,
  status: 'ACTIVE',
  refreshToken: REFRESH,
  tokenVersion: 3,
  grantedScopes: ['openid', CALENDAR],
  ...over,
});
const calendarRow = (over: Record<string, unknown> = {}) => ({
  id: 'cc1',
  tenantId: TEST_UUIDS.tenant,
  userId: TEST_UUIDS.user1,
  connectionId: 'pc1',
  mode: 'TWO_WAY',
  status: 'ACTIVE',
  syncedAt: new Date(Date.UTC(2026, 10, 20, 10)),
  connection: credentialRow(),
  ...over,
});

/** A top-level credential read that fails as the field encryption extension does: only a read of the token fails. */
const undecryptable =
  (row: Record<string, unknown>) =>
  async ({ select }: any) => {
    if (!select) throw new Error('[field-encryption] decrypt failed');
    return { ...row, refreshToken: undefined };
  };

const mailboxWrites = () =>
  [
    prismaMock.emailMailbox.create,
    prismaMock.emailMailbox.update,
    prismaMock.emailMailbox.updateMany,
    prismaMock.emailMailbox.upsert,
    prismaMock.emailMailbox.delete,
    prismaMock.emailMailbox.deleteMany,
  ].flatMap((fn) => (fn as any).mock.calls);

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  vi.stubEnv('PRISMA_FIELD_ENCRYPTION_KEY', 'k'.repeat(44));
  __resetAccessTokenCache();
  google = googleClient([CALENDAR]);
  (prismaMock.calendarOAuthState.findFirst as any).mockResolvedValue({
    id: 'st1',
    codeVerifier: 'v'.repeat(43),
    expiresAt: new Date(Date.now() + 60_000),
  });
  (prismaMock.calendarOAuthState.deleteMany as any).mockResolvedValue({ count: 1 });
  (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(null);
  credentialsById = {};
  sameAccountRow = null;
  (prismaMock.providerConnection.findFirst as any).mockImplementation(async ({ where }: any) =>
    where.id ? (credentialsById[where.id] ?? null) : sameAccountRow
  );
  (prismaMock.$transaction as any).mockImplementation(async (work: any) => work(prismaMock));
  (prismaMock.providerConnection.count as any).mockResolvedValue(0);
  (prismaMock.$queryRaw as any).mockResolvedValue([{ in_use: false }]);
  (prismaMock.providerConnection.create as any).mockResolvedValue(credentialRow());
  (prismaMock.providerConnection.update as any).mockResolvedValue(credentialRow());
  (prismaMock.calendarConnection.create as any).mockResolvedValue(calendarRow());
  (prismaMock.calendarConnection.update as any).mockResolvedValue(calendarRow());
  (prismaMock.emailMailbox.count as any).mockResolvedValue(0);
});

const complete = () =>
  caller().oauthComplete({
    provider: 'GOOGLE',
    code: 'c'.repeat(20),
    state: 'cal_' + 's'.repeat(43),
  });

describe('the status line (getMine)', () => {
  it('says NOT_CONNECTED before a connect and after a disconnect', async () => {
    expect((await caller().getMine()).connection.state).toBe('NOT_CONNECTED');
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(
      calendarRow({ status: 'DISCONNECTED' })
    );
    expect((await caller().getMine()).connection.state).toBe('NOT_CONNECTED');
  });

  it('says ON with the account and the last finished round', async () => {
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(calendarRow());

    const { connection, googleAvailable } = await caller().getMine();

    expect(googleAvailable).toBe(true);
    expect(connection).toEqual({
      state: 'ON',
      provider: 'GOOGLE',
      accountAddress: ADDRESS,
      syncedAt: '2026-11-20T10:00:00.000Z',
    });
  });

  it.each([
    ['the calendar needs a reconnect', { status: 'NEEDS_RECONNECT' }],
    [
      'the credential lacks the calendar permission',
      { connection: credentialRow({ grantedScopes: ['openid', SEND] }) },
    ],
    [
      'the credential needs a reconnect',
      { connection: credentialRow({ status: 'NEEDS_RECONNECT' }) },
    ],
  ])('says NEEDS_RECONNECT when %s', async (_name, over) => {
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(calendarRow(over));

    expect((await caller().getMine()).connection.state).toBe('NEEDS_RECONNECT');
  });
});

describe('connect starts with its own consent', () => {
  it('asks for identity and calendar events only, with its own state row', async () => {
    const { url } = await caller().oauthStart({ provider: 'GOOGLE' });

    expect(url).toContain('consent');
    const [args] = google.authorizationUrl.mock.calls[0] as unknown as [Record<string, unknown>];
    expect(args).toMatchObject({ calendarOnly: true });
    expect(String(args.state).startsWith('cal_')).toBe(true);
    const row = (prismaMock.calendarOAuthState.create as any).mock.calls[0][0].data;
    expect(row).toMatchObject({ tenantId: TEST_UUIDS.tenant, userId: TEST_UUIDS.user1 });
    // Only the hash of the state is stored, and the mail flow's table is never touched.
    expect(row.stateHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(String(args.state));
    expect((prismaMock.emailOAuthState.create as any).mock.calls).toHaveLength(0);
  });
});

describe('connect completes for a user of any mail provider', () => {
  it('stores a credential and a calendar connection and never touches the mailbox row', async () => {
    // This user's mail is Zoho: the calendar flow must not read or write it at all.
    const overview = await complete();

    expect(overview.connection).toMatchObject({ state: 'ON', provider: 'GOOGLE' });
    expect((prismaMock.providerConnection.create as any).mock.calls[0][0].data).toMatchObject({
      tenantId: TEST_UUIDS.tenant,
      userId: TEST_UUIDS.user1,
      provider: 'GOOGLE',
      providerAccountId: SUBJECT,
      refreshToken: REFRESH,
      grantedScopes: ['openid', CALENDAR],
    });
    expect((prismaMock.calendarConnection.create as any).mock.calls[0][0].data).toMatchObject({
      userId: TEST_UUIDS.user1,
      connectionId: 'pc1',
      mode: 'TWO_WAY',
    });
    expect(mailboxWrites()).toEqual([]);
    expect(prismaMock.emailMailbox.findFirst).not.toHaveBeenCalled();
    expect(google.revoke).not.toHaveBeenCalled();
  });

  it('reconnecting the same account reuses its credential and keeps the calendar (and its links)', async () => {
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(
      calendarRow({ status: 'NEEDS_RECONNECT' })
    );
    sameAccountRow = credentialRow();
    credentialsById.pc1 = credentialRow();

    await complete();

    expect(prismaMock.providerConnection.create).not.toHaveBeenCalled();
    expect(prismaMock.calendarConnection.create).not.toHaveBeenCalled();
    expect((prismaMock.providerConnection.update as any).mock.calls[0][0].data).toMatchObject({
      status: 'ACTIVE',
      refreshToken: REFRESH,
      tokenVersion: { increment: 1 },
    });
    expect((prismaMock.calendarConnection.update as any).mock.calls[0][0].data).toMatchObject({
      status: 'ACTIVE',
      failureCount: 0,
      connectionId: 'pc1',
    });
  });

  it('reconnecting replaces a token that cannot be decrypted, without revoking it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(
      calendarRow({ status: 'NEEDS_RECONNECT' })
    );
    (prismaMock.providerConnection.findFirst as any).mockImplementation(
      async (args: any) => (args.where.id ? undecryptable(credentialRow())(args) : { id: 'pc1' }) // the same-account lookup selects the id only
    );

    await complete();

    expect((prismaMock.providerConnection.update as any).mock.calls[0][0].data).toMatchObject({
      status: 'ACTIVE',
      refreshToken: REFRESH,
    });
    expect(google.revoke).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).toContain('cannot be decrypted');
  });

  it('moving to another Google account retires the old credential and returns its grant', async () => {
    const old = credentialRow({
      id: 'pc-old',
      providerAccountId: 'sub-old',
      refreshToken: 'old-token',
    });
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(
      calendarRow({ connectionId: 'pc-old', connection: old })
    );
    credentialsById['pc-old'] = old;

    await complete();

    const retire = (prismaMock.providerConnection.update as any).mock.calls.find(
      ([a]: any) => a.where.id === 'pc-old'
    );
    expect(retire[0].data).toMatchObject({ status: 'DISCONNECTED', refreshToken: null });
    expect(google.revoke).toHaveBeenCalledWith('old-token');
    expect(google.revoke).not.toHaveBeenCalledWith(REFRESH);
  });

  it('refuses a grant without the calendar permission, and gives it back', async () => {
    google = googleClient([SEND]);

    await expect(complete()).rejects.toThrow(/MISSING_PERMISSIONS/);

    expect(google.revoke).toHaveBeenCalled();
    expect(prismaMock.providerConnection.create).not.toHaveBeenCalled();
  });

  it('refuses an account Google does not identify, and gives it back', async () => {
    google = googleClient([CALENDAR], null);

    await expect(complete()).rejects.toThrow(/AUTH_FAILED/);

    expect(google.revoke).toHaveBeenCalled();
    expect(prismaMock.providerConnection.create).not.toHaveBeenCalled();
  });

  it('applies the tenant address allowlist, as mail does', async () => {
    const key = `MAILBOX_CONNECT_ALLOWLIST_${TEST_UUIDS.tenant.toUpperCase().replaceAll(/[^A-Z0-9]/g, '_')}`;
    vi.stubEnv(key, 'only@studio.example.invalid');

    await expect(complete()).rejects.toThrow(/MAILBOX_NOT_ALLOWED/);

    expect(google.revoke).toHaveBeenCalled();
    expect(prismaMock.providerConnection.create).not.toHaveBeenCalled();
    expect(prismaMock.calendarConnection.create).not.toHaveBeenCalled();
  });

  it('lets an allowed address through', async () => {
    const key = `MAILBOX_CONNECT_ALLOWLIST_${TEST_UUIDS.tenant.toUpperCase().replaceAll(/[^A-Z0-9]/g, '_')}`;
    vi.stubEnv(key, ADDRESS);

    expect((await complete()).connection.state).toBe('ON');
  });

  it.each([
    ['unknown', null],
    ['expired', { id: 'st1', codeVerifier: 'v'.repeat(43), expiresAt: new Date(Date.now() - 1) }],
  ])('refuses a %s state, before any code is exchanged', async (_name, saved) => {
    (prismaMock.calendarOAuthState.findFirst as any).mockResolvedValue(saved);

    await expect(complete()).rejects.toThrow(/expired/);

    expect(google.exchangeCode).not.toHaveBeenCalled();
  });

  it('refuses a state already used', async () => {
    (prismaMock.calendarOAuthState.deleteMany as any).mockResolvedValue({ count: 0 });

    await expect(complete()).rejects.toThrow(/expired/);

    expect(google.exchangeCode).not.toHaveBeenCalled();
  });

  it('gives the new grant back when it cannot be stored', async () => {
    (prismaMock.providerConnection.create as any).mockRejectedValue(new Error('db down'));

    await expect(complete()).rejects.toThrow('db down');

    expect(google.revoke).toHaveBeenCalledWith(REFRESH);
  });
});

describe('disconnect leaves mail alone, and mail leaves the calendar alone', () => {
  beforeEach(() => {
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(calendarRow());
    credentialsById.pc1 = credentialRow();
  });

  it('clears the credential, marks the calendar disconnected, and keeps the mailbox', async () => {
    await caller().disconnect();

    expect((prismaMock.providerConnection.update as any).mock.calls[0][0].data).toMatchObject({
      status: 'DISCONNECTED',
      refreshToken: null,
    });
    expect((prismaMock.calendarConnection.update as any).mock.calls[0][0].data).toMatchObject({
      status: 'DISCONNECTED',
      lockedUntil: null,
    });
    expect(mailboxWrites()).toEqual([]);
    expect(google.revoke).toHaveBeenCalledWith(REFRESH);
  });

  it('keeps the Google grant while the same account is still connected for mail', async () => {
    (prismaMock.emailMailbox.count as any).mockResolvedValue(1);

    await caller().disconnect();

    expect(google.revoke).not.toHaveBeenCalled();
    expect((prismaMock.providerConnection.update as any).mock.calls[0][0].data.status).toBe(
      'DISCONNECTED'
    );
  });

  it('disconnects a calendar whose token cannot be decrypted, and revokes nothing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    (prismaMock.providerConnection.findFirst as any).mockImplementation(
      undecryptable(credentialRow())
    );

    await caller().disconnect();

    expect((prismaMock.providerConnection.update as any).mock.calls[0][0].data).toMatchObject({
      status: 'DISCONNECTED',
      refreshToken: null,
    });
    expect((prismaMock.calendarConnection.update as any).mock.calls[0][0].data).toMatchObject({
      status: 'DISCONNECTED',
    });
    expect(google.revoke).not.toHaveBeenCalled();
  });

  it('reads the credential at the version the calendar was read with, so a reconnect between the reads is a conflict', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // The row was read at version 3. A same-account reconnect then stored version 4: only version 4
    // exists now, and its token reads (it decrypts), but the damaged version 3 read fails first.
    (prismaMock.providerConnection.findFirst as any).mockImplementation(
      async ({ where, select }: any) => {
        if (where.tokenVersion !== 3) return credentialRow({ tokenVersion: 4 });
        if (!select) throw new Error('[field-encryption] decrypt failed');
        return null; // version 3 is gone by the time the fallback looks
      }
    );

    await expect(caller().disconnect()).rejects.toMatchObject({ code: 'CONFLICT' });

    for (const [args] of (prismaMock.providerConnection.findFirst as any).mock.calls) {
      expect(args.where).toMatchObject({ id: 'pc1', tokenVersion: 3 });
    }
    expect(prismaMock.providerConnection.update).not.toHaveBeenCalled();
    expect(prismaMock.calendarConnection.update).not.toHaveBeenCalled();
    expect(google.revoke).not.toHaveBeenCalled();
  });

  it('writes the credential and the calendar together, the calendar only while it still points at the credential', async () => {
    await caller().disconnect();

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect((prismaMock.calendarConnection.update as any).mock.calls[0][0].where).toMatchObject({
      id: 'cc1',
      connectionId: 'pc1',
    });
  });

  it('is a conflict, and revokes nothing, when a reconnect moved the calendar meanwhile', async () => {
    (prismaMock.calendarConnection.update as any).mockRejectedValue(
      Object.assign(new Error('gone'), { code: 'P2025' })
    );

    await expect(caller().disconnect()).rejects.toThrow(/just changed/);

    expect(google.revoke).not.toHaveBeenCalled();
  });

  it('says so when there is no calendar to disconnect', async () => {
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(null);

    await expect(caller().disconnect()).rejects.toThrow(/No calendar is connected/);
  });

  it('is a conflict when the credentials changed meanwhile, and revokes nothing', async () => {
    (prismaMock.providerConnection.update as any).mockRejectedValue(
      Object.assign(new Error('gone'), { code: 'P2025' })
    );

    await expect(caller().disconnect()).rejects.toThrow(/just changed/);

    expect(google.revoke).not.toHaveBeenCalled();
  });
});

/** The tenant-wide check that every revoke goes through. */
const grantQueries = () => ({
  mail: (prismaMock.emailMailbox.count as any).mock.calls.map(([a]: any) => a.where),
  calendar: (prismaMock.providerConnection.count as any).mock.calls.map(([a]: any) => a.where),
});

describe('the Google grant is shared: it is given back only when nothing else holds the account', () => {
  it.each([
    ['a mailbox of the tenant', () => (prismaMock.emailMailbox.count as any).mockResolvedValue(1)],
    [
      'another calendar credential',
      () => (prismaMock.providerConnection.count as any).mockResolvedValue(1),
    ],
  ])(
    'a refused connect (missing permission) keeps the grant while %s holds it',
    async (_n, hold) => {
      hold();
      google = googleClient([SEND]);

      await expect(complete()).rejects.toThrow(/MISSING_PERMISSIONS/);

      expect(google.revoke).not.toHaveBeenCalled();
    }
  );

  it('a refused connect with the address allowlist keeps the grant while mail holds it', async () => {
    (prismaMock.emailMailbox.count as any).mockResolvedValue(1);
    const key = `MAILBOX_CONNECT_ALLOWLIST_${TEST_UUIDS.tenant.toUpperCase().replaceAll(/[^A-Z0-9]/g, '_')}`;
    vi.stubEnv(key, 'only@studio.example.invalid');

    await expect(complete()).rejects.toThrow(/MAILBOX_NOT_ALLOWED/);

    expect(google.revoke).not.toHaveBeenCalled();
  });

  it('asks about every mailbox of the tenant (any scope, any live status) and every live credential', async () => {
    google = googleClient([SEND]);

    await expect(complete()).rejects.toThrow(/MISSING_PERMISSIONS/);

    const { mail, calendar } = grantQueries();
    expect(mail[0]).toMatchObject({
      tenantId: TEST_UUIDS.tenant,
      kind: 'GMAIL',
      status: { not: 'DISCONNECTED' },
    });
    expect(mail[0]).not.toHaveProperty('scope');
    expect(mail[0]).not.toHaveProperty('userId');
    expect(mail[0].OR).toEqual([
      { oauthAccountId: SUBJECT },
      { oauthAccountId: null, accountAddress: { equals: ADDRESS, mode: 'insensitive' } },
    ]);
    expect(calendar[0]).toMatchObject({
      tenantId: TEST_UUIDS.tenant,
      provider: 'GOOGLE',
      status: { not: 'DISCONNECTED' },
    });
    expect(google.revoke).toHaveBeenCalled();
  });

  it('a connect that cannot be stored keeps the grant when a racing completion stored it', async () => {
    (prismaMock.providerConnection.create as any).mockRejectedValue(new Error('unique'));
    (prismaMock.providerConnection.count as any).mockResolvedValue(1);

    await expect(complete()).rejects.toThrow('unique');

    expect(google.revoke).not.toHaveBeenCalled();
  });

  it('writes the connection in one transaction, and gives the old grant back only after it commits', async () => {
    const order: string[] = [];
    const old = credentialRow({
      id: 'pc-old',
      providerAccountId: 'sub-old',
      refreshToken: 'old-token',
    });
    credentialsById['pc-old'] = old;
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(
      calendarRow({ connectionId: 'pc-old', connection: old })
    );
    (prismaMock.$transaction as any).mockImplementation(async (work: any) => {
      const result = await work(prismaMock);
      order.push('commit');
      return result;
    });
    google.revoke.mockImplementation(async () => void order.push('revoke'));

    await complete();

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['commit', 'revoke']);
  });

  it('a failure partway through the transaction gives nothing back from the old account', async () => {
    const old = credentialRow({
      id: 'pc-old',
      providerAccountId: 'sub-old',
      refreshToken: 'old-token',
    });
    credentialsById['pc-old'] = old;
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(
      calendarRow({ connectionId: 'pc-old', connection: old })
    );
    (prismaMock.providerConnection.update as any).mockImplementation(async ({ where }: any) => {
      if (where.id === 'pc-old') throw new Error('retire failed');
      return credentialRow();
    });
    (prismaMock.providerConnection.count as any).mockResolvedValue(1);

    await expect(complete()).rejects.toThrow('retire failed');

    expect(google.revoke).not.toHaveBeenCalledWith('old-token');
  });

  it('moving away from a credential with no Google id never revokes a grant the new one shares', async () => {
    const old = credentialRow({ id: 'pc-old', providerAccountId: null, refreshToken: 'old-token' });
    credentialsById['pc-old'] = old;
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(
      calendarRow({ connectionId: 'pc-old', connection: old })
    );
    // The new credential is a live row for the same address by the time the old one is retired.
    (prismaMock.providerConnection.count as any).mockResolvedValue(1);

    await complete();

    expect(google.revoke).not.toHaveBeenCalled();
    expect(grantQueries().mail[0].OR).toEqual([
      { accountAddress: { equals: ADDRESS, mode: 'insensitive' } },
    ]);
  });

  it('a credential with neither an id nor an address is never revoked', async () => {
    const old = credentialRow({
      id: 'pc-old',
      providerAccountId: null,
      accountAddress: null,
      refreshToken: 'old-token',
    });
    credentialsById['pc-old'] = old;
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(
      calendarRow({ connectionId: 'pc-old', connection: old })
    );

    await complete();

    expect(google.revoke).not.toHaveBeenCalledWith('old-token');
  });

  it.each([
    ['a mailbox', () => (prismaMock.emailMailbox.count as any).mockResolvedValue(1)],
    [
      'another calendar credential',
      () => (prismaMock.providerConnection.count as any).mockResolvedValue(1),
    ],
  ])('disconnect keeps the grant while %s holds it', async (_n, hold) => {
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(calendarRow());
    credentialsById.pc1 = credentialRow();
    hold();

    await caller().disconnect();

    expect(google.revoke).not.toHaveBeenCalled();
  });

  it('disconnect keeps the grant while another tenant holds the account, and when the check fails', async () => {
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(calendarRow());
    credentialsById.pc1 = credentialRow();
    (prismaMock.$queryRaw as any).mockResolvedValue([{ in_use: true }]);
    await caller().disconnect();
    expect(google.revoke).not.toHaveBeenCalled();

    (prismaMock.$queryRaw as any).mockRejectedValue(new Error('no such function'));
    await caller().disconnect();
    expect(google.revoke).not.toHaveBeenCalled();
  });

  it('disconnect revokes the plain token it read with a top-level query', async () => {
    (prismaMock.calendarConnection.findFirst as any).mockResolvedValue(
      calendarRow({ connection: credentialRow({ refreshToken: 'v1:nested:cipher:text' }) })
    );
    credentialsById.pc1 = credentialRow();

    await caller().disconnect();

    expect(google.revoke).toHaveBeenCalledWith(REFRESH);
  });
});
