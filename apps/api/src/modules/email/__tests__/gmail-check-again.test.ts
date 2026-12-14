/**
 * "Check again" (MVP-011) signs in with Google once more to see whether the admin trusts Aurora now.
 * It must never cost the working mailbox: Google's revoke ends an account's whole grant to Aurora, so
 * a sign-in that is not stored is only dropped; and the read check is bound to the mailbox and Google
 * account it started from.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NO_SMTP_ACCOUNT, NO_SMTP_ENDPOINT } from '@intelliflow/validators';
import { prismaMock, createTestContext, TEST_UUIDS } from '../../../test/setup';

vi.mock('../../../security/audit-logger', () => ({
  getAuditLogger: () => ({ logAction: vi.fn(async () => 'a'), logPermissionDenied: vi.fn() }),
}));

import { MailboxTransportError } from '@intelliflow/adapters';
import { emailMailboxRouter } from '../email-mailbox.router';
import { __resetAccessTokenCache } from '../mailbox-transport';

const SEND = 'https://www.googleapis.com/auth/gmail.send';
const READ = 'https://www.googleapis.com/auth/gmail.readonly';
// Not a real credential: built at runtime so nothing secret-shaped sits in the source.
const REFRESH = ['refresh', 'for', 'tests'].join('-');
const CONNECTED = 'owner@studio.example.invalid';
const OTHER = 'someone.else@studio.example.invalid';

const google = {
  clientId: 'client',
  authorizationUrl: vi.fn(
    (args: { state: string }) => `https://accounts.google.com/auth?state=${args.state}`
  ),
  exchangeCode: vi.fn(),
  accountAddress: vi.fn(),
  accountSubject: vi.fn(),
  revoke: vi.fn(async () => undefined),
  refresh: vi.fn(),
  sendRaw: vi.fn(),
  listDsnSince: vi.fn(),
};

const caller = () => {
  const base = createTestContext() as any;
  const mailboxTransports = {
    smtp: {} as never,
    imap: {} as never,
    oauth: (p: string) => (p === 'GMAIL' ? google : null),
    zoho: null,
    oauthConfigured: { GMAIL: true, MICROSOFT: false, ZOHO: false },
  };
  return emailMailboxRouter.createCaller({
    ...base,
    adapters: { ...base.adapters, mailboxTransports, storageService: {} },
  } as never);
};

const stored = {
  id: 'mb1',
  tenantId: TEST_UUIDS.tenant,
  scope: 'USER',
  userId: TEST_UUIDS.user1,
  kind: 'GMAIL',
  status: 'ACTIVE',
  lastErrorCode: null,
  fromAddress: CONNECTED,
  accountAddress: CONNECTED,
  oauthAccountId: 'sub-owner',
  fromName: null,
  refreshToken: REFRESH,
  grantedScopes: [SEND],
  ...NO_SMTP_ENDPOINT,
  ...NO_SMTP_ACCOUNT,
  imapHost: null,
  imapPort: null,
  imapUsername: null,
  imapPassword: null,
  tokenVersion: 3,
  updatedAt: new Date(Date.UTC(2026, 10, 18)),
};

function signsIn(address: string, subject: string | null, scopes = [SEND, READ]) {
  google.accountAddress.mockResolvedValue(address);
  google.accountSubject.mockResolvedValue(subject);
  google.exchangeCode.mockResolvedValue({
    accessToken: 'at',
    refreshToken: REFRESH,
    expiresAt: new Date(Date.UTC(2030, 0, 1)),
    scopes: ['openid', ...scopes],
  });
}

/** The scope's own mailbox. */
function mailboxes(own: Record<string, unknown> | null) {
  (prismaMock.emailMailbox.findFirst as any).mockResolvedValue(own);
}

/** The state "Check again" starts with, as the browser gets it back from Google. */
async function checkAgainState(): Promise<string> {
  const { url } = await caller().oauthStart({ provider: 'GMAIL', scope: 'USER', readCheck: true });
  return new URL(url).searchParams.get('state') as string;
}

const complete = (state: string) =>
  caller().oauthComplete({ provider: 'GMAIL', code: 'c'.repeat(20), state });

/** The state an ordinary Gmail connect carries. */
const PLAIN_STATE = `gm.${'s'.repeat(43)}`;

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv('PRISMA_FIELD_ENCRYPTION_KEY', 'k'.repeat(44));
  __resetAccessTokenCache();
  signsIn(CONNECTED, 'sub-owner');
  mailboxes(stored);
  (prismaMock.$transaction as any).mockImplementation(async (fn: any) => fn(prismaMock));
  (prismaMock.emailMailbox.update as any).mockImplementation(async ({ data }: any) => ({
    ...stored,
    ...data,
    tokenVersion: 4,
  }));
  (prismaMock.emailOAuthState.create as any).mockResolvedValue({});
  (prismaMock.emailOAuthState.findFirst as any).mockResolvedValue({
    id: 'st1',
    scope: 'USER',
    codeVerifier: 'v'.repeat(43),
    expiresAt: new Date(Date.now() + 60_000),
  });
  (prismaMock.emailOAuthState.deleteMany as any).mockResolvedValue({ count: 1 });
});

/** Google's revoke ends the whole grant, in every tenant: an unstored sign-in never calls it. */
describe('a sign-in that is not stored never revokes the Google grant', () => {
  it('when the new token cannot be saved', async () => {
    (prismaMock.emailMailbox.update as any).mockRejectedValue(new Error('database unavailable'));
    await expect(complete(await checkAgainState())).rejects.toThrow('database unavailable');
    expect(google.revoke).not.toHaveBeenCalled();
  });

  it('when the permissions are missing', async () => {
    signsIn(OTHER, 'sub-other', [READ]);
    await expect(complete(PLAIN_STATE)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(google.revoke).not.toHaveBeenCalled();
  });
});

describe('"Check again" is bound to the mailbox it started from', () => {
  const refused = { message: expect.stringMatching(/^DIFFERENT_ACCOUNT:/) };

  it('asks Google for the connected account', async () => {
    await checkAgainState();
    expect(google.authorizationUrl).toHaveBeenLastCalledWith(
      expect.objectContaining({ readCheck: true, loginHint: CONNECTED })
    );
  });

  it('refuses another account and leaves the mailbox alone', async () => {
    signsIn(OTHER, 'sub-other');
    await expect(complete(await checkAgainState())).rejects.toMatchObject(refused);
    expect(prismaMock.emailMailbox.update).not.toHaveBeenCalled();
    expect(google.revoke).not.toHaveBeenCalled();
  });

  it('refuses a personal account without offering to connect it', async () => {
    signsIn('someone@gmail.com', 'sub-personal', [READ]);
    await expect(complete(await checkAgainState())).rejects.toMatchObject(refused);
  });

  it.each([
    ['the Google id cannot be read', null],
    ['the address now belongs to another Google account', 'sub-reassigned'],
  ])('refuses the same address when %s', async (_why, subject) => {
    signsIn(CONNECTED, subject);
    await expect(complete(await checkAgainState())).rejects.toMatchObject(refused);
    expect(prismaMock.emailMailbox.update).not.toHaveBeenCalled();
  });

  it.each([
    ['disconnected', { status: 'DISCONNECTED' }],
    ['connected again', { tokenVersion: 4 }],
    ['replaced by another provider', { kind: 'MICROSOFT', oauthAccountId: null }],
  ])('refuses when the mailbox was %s meanwhile', async (_what, change) => {
    const state = await checkAgainState();
    mailboxes({ ...stored, ...change });
    await expect(complete(state)).rejects.toMatchObject(refused);
    expect(prismaMock.emailMailbox.update).not.toHaveBeenCalled();
  });

  it('accepts the same account under a new address (same Google id)', async () => {
    signsIn('renamed@studio.example.invalid', 'sub-owner');
    const dto = await complete(await checkAgainState());
    expect(dto).toMatchObject({
      accountAddress: 'renamed@studio.example.invalid',
      replySync: 'ON',
    });
  });

  describe('for a mailbox saved without a Google id', () => {
    /** What Google says the stored credential and the new sign-in belong to. */
    function ids(storedId: string | null, signedInId: string) {
      mailboxes({ ...stored, oauthAccountId: null });
      google.refresh.mockResolvedValue({
        accessToken: 'stored-at',
        refreshToken: REFRESH,
        expiresAt: new Date(Date.UTC(2030, 0, 1)),
        scopes: [SEND],
      });
      google.accountSubject.mockImplementation(async (token: string) =>
        token === 'stored-at' ? storedId : signedInId
      );
    }

    it('leaves the mailbox unmarked when its stored credential is revoked', async () => {
      ids('sub-owner', 'sub-owner');
      google.refresh.mockRejectedValue(new MailboxTransportError('TOKEN_REVOKED'));
      await expect(complete(await checkAgainState())).rejects.toMatchObject(refused);
      expect(prismaMock.emailMailbox.updateMany).not.toHaveBeenCalled();
    });

    it('does not use the stored credential for a callback from an older connection', async () => {
      ids('sub-owner', 'sub-owner');
      const state = await checkAgainState();
      mailboxes({ ...stored, oauthAccountId: null, tokenVersion: 4 });
      await expect(complete(state)).rejects.toMatchObject(refused);
      expect(google.refresh).not.toHaveBeenCalled();
    });

    it('accepts the account its stored credential belongs to', async () => {
      ids('sub-owner', 'sub-owner');
      await expect(complete(await checkAgainState())).resolves.toMatchObject({ replySync: 'ON' });
    });

    it.each([
      ['another account inherited the address', 'sub-owner'],
      ['its own id cannot be read', null],
    ])('refuses when %s', async (_why, storedId) => {
      ids(storedId, 'sub-inherited');
      await expect(complete(await checkAgainState())).rejects.toMatchObject(refused);
      expect(prismaMock.emailMailbox.update).not.toHaveBeenCalled();
    });
  });

  it('still lets an ordinary connect change the account', async () => {
    signsIn(OTHER, 'sub-other');
    await expect(complete(PLAIN_STATE)).resolves.toMatchObject({ accountAddress: OTHER });
  });
});

/** A sign-in begun before the states were marked could be a "Check again": it starts over. */
describe('a Gmail state without a mark', () => {
  it('is refused before the code is exchanged, and nothing is stored', async () => {
    signsIn('other@studio.example', 'sub-other');
    await expect(complete('s'.repeat(43))).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/Start again/),
    });
    expect(google.exchangeCode).not.toHaveBeenCalled();
    expect(prismaMock.emailMailbox.update).not.toHaveBeenCalled();
  });

  it('is never issued to an ordinary connect', async () => {
    const { url } = await caller().oauthStart({ provider: 'GMAIL', scope: 'USER' });
    expect(new URL(url).searchParams.get('state')).toMatch(/^gm\./);
  });
});
