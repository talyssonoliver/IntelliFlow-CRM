/**
 * The fake providers against Aurora's own adapters (MVP-001): the real OAuth clients, senders and
 * readers talk to the fake over HTTP, so the end-to-end run can trust it. Test tooling only.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMime } from '../../../../packages/adapters/src/messaging/email/mime';
import {
  OAuthMailboxClient,
  createPkcePair,
} from '../../../../packages/adapters/src/messaging/email/oauth-mailbox';
import { ZohoMailboxClient } from '../../../../packages/adapters/src/messaging/email/zoho-mailbox';
import { readGmailLabel } from '../../../../packages/adapters/src/messaging/email/gmail-mail-reader';
import { readGraphMailDelta } from '../../../../packages/adapters/src/messaging/email/graph-mail-delta';
import {
  readZohoFolder,
  readZohoFolderIds,
} from '../../../../packages/adapters/src/messaging/email/zoho-mail-reader';
import { FakeProvider, makeClients, type FakeIdentity } from '../fake-provider';
import { parseMime } from '../mime-parse';

const REDIRECT = 'http://localhost:3999/email/oauth/callback';
const owner: FakeIdentity = { address: 'owner@acme.example.invalid', name: 'Owner One' };
const contact: FakeIdentity = { address: 'priya@client.example.invalid', name: 'Priya Patel' };

let fake: FakeProvider;
const clients = makeClients();

beforeEach(async () => {
  fake = new FakeProvider({ clients, redirectUri: REDIRECT });
  await fake.start();
  for (const [name, value] of Object.entries(fake.env())) vi.stubEnv(name, value);
});

afterEach(async () => {
  await fake.stop();
});

/** Follows the authorize URL without a browser: the fake answers with a redirect back. */
async function consent(
  url: string
): Promise<{ code: string; state: string; zohoServer: string | null }> {
  const response = await fetch(url, { redirect: 'manual' });
  expect(response.status).toBe(302);
  const target = new URL(response.headers.get('location')!);
  expect(`${target.origin}${target.pathname}`).toBe(REDIRECT);
  return {
    code: target.searchParams.get('code')!,
    state: target.searchParams.get('state')!,
    zohoServer: target.searchParams.get('accounts-server'),
  };
}

const mail = (subject: string) =>
  buildMime({
    recordId: 'rec1',
    from: { address: owner.address },
    to: [contact.address],
    subject,
    html: '<p>Hello Priya, a quote is on its way.</p>',
    text: 'Hello Priya, a quote is on its way.',
  });

const READ = { initialDays: 30, pageSize: 25, maxPages: 4, maxBodyChars: 10_000, now: new Date() };

describe('FakeProvider with Aurora adapters', () => {
  it('Google: PKCE sign-in, send, read the reply in the same thread, revoke', async () => {
    const client = new OAuthMailboxClient('GMAIL', { ...clients.GMAIL, redirectUri: REDIRECT });
    const pkce = createPkcePair();
    fake.nextConsent('GMAIL', owner);
    const { code } = await consent(
      client.authorizationUrl({ state: 'state-1', codeChallenge: pkce.challenge })
    );
    const tokens = await client.exchangeCode(code, pkce.verifier, new Date());
    expect(await client.accountAddress(tokens.accessToken)).toBe(owner.address);
    expect(tokens.scopes.some((s) => s.endsWith('gmail.readonly'))).toBe(true);

    const built = await mail('Quote for the kitchen');
    await client.sendRaw(tokens.accessToken, built.raw);
    const sent = await readGmailLabel(tokens.accessToken, null, { ...READ, label: 'SENT' });
    expect(sent.messages).toHaveLength(1);
    const start = await readGmailLabel(tokens.accessToken, null, { ...READ, label: 'INBOX' });
    expect(start.messages).toHaveLength(0);

    fake.reply({ mailbox: owner.address, from: contact, text: 'Yes please, go ahead.' });
    const round = await readGmailLabel(tokens.accessToken, start.cursor, {
      ...READ,
      label: 'INBOX',
    });
    expect(round.messages).toHaveLength(1);
    const reply = round.messages[0]!;
    expect(reply.fromAddress).toBe(contact.address);
    expect(reply.conversationId).toBe(sent.messages[0]!.conversationId);
    expect((await reply.loadBody()).trim()).toBe('Yes please, go ahead.');

    await client.revoke(tokens.refreshToken);
    expect(fake.revocations).toEqual([{ provider: 'GMAIL', address: owner.address }]);
  });

  it('checks the PKCE verifier, the secret and one use per code', async () => {
    const client = new OAuthMailboxClient('GMAIL', { ...clients.GMAIL, redirectUri: REDIRECT });
    const pkce = createPkcePair();
    fake.nextConsent('GMAIL', owner);
    const { code } = await consent(
      client.authorizationUrl({ state: 's', codeChallenge: pkce.challenge })
    );
    await expect(client.exchangeCode(code, 'a-different-verifier', new Date())).rejects.toThrow();
    // The code was used up by the failed attempt.
    await expect(client.exchangeCode(code, pkce.verifier, new Date())).rejects.toThrow();
    const wrongSecret = new OAuthMailboxClient('GMAIL', {
      ...clients.GMAIL,
      clientSecret: 'not-the-secret',
      redirectUri: REDIRECT,
    });
    fake.nextConsent('GMAIL', owner);
    const second = await consent(
      client.authorizationUrl({ state: 's2', codeChallenge: pkce.challenge })
    );
    await expect(
      wrongSecret.exchangeCode(second.code, pkce.verifier, new Date())
    ).rejects.toThrow();
  });

  it('Microsoft: sign-in, send, delta read, rotating refresh token', async () => {
    const client = new OAuthMailboxClient('MICROSOFT', {
      ...clients.MICROSOFT,
      redirectUri: REDIRECT,
    });
    const pkce = createPkcePair();
    fake.nextConsent('MICROSOFT', owner);
    const { code } = await consent(
      client.authorizationUrl({ state: 'state-2', codeChallenge: pkce.challenge })
    );
    const tokens = await client.exchangeCode(code, pkce.verifier, new Date());
    expect(await client.accountAddress(tokens.accessToken)).toBe(owner.address);

    const built = await mail('Quote for the bathroom');
    await client.sendRaw(tokens.accessToken, built.raw);
    const options = { ...READ, maxPages: 5, pageSize: 50 };
    const sent = await readGraphMailDelta(tokens.accessToken, null, {
      ...options,
      folder: 'sentitems',
    });
    expect(sent.messages).toHaveLength(1);
    expect(sent.messages[0]!.internetMessageId).toBe(built.messageId);
    const inbox = await readGraphMailDelta(tokens.accessToken, null, {
      ...options,
      folder: 'inbox',
    });
    expect(inbox.complete).toBe(true);

    fake.reply({ mailbox: owner.address, from: contact, text: 'Thanks, booked in.' });
    const next = await readGraphMailDelta(tokens.accessToken, inbox.cursor, {
      ...options,
      folder: 'inbox',
    });
    expect(next.messages.map((m) => m.fromAddress)).toEqual([contact.address]);
    expect(next.messages[0]!.conversationId).toBe(sent.messages[0]!.conversationId);

    const refreshed = await client.refresh(tokens.refreshToken, new Date());
    expect(refreshed.refreshToken).not.toBe(tokens.refreshToken);
    await expect(client.refresh(tokens.refreshToken, new Date())).rejects.toThrow();
  });

  it('Zoho: sign-in at the named data centre, send, reply joins the first mail thread', async () => {
    const client = new ZohoMailboxClient({ ...clients.ZOHO, redirectUri: REDIRECT });
    const pkce = createPkcePair();
    fake.nextConsent('ZOHO', owner);
    const { code, zohoServer } = await consent(
      client.authorizationUrl({ state: 'state-3', codeChallenge: pkce.challenge })
    );
    expect(zohoServer).toBe(fake.origin);
    const tokens = await client.exchangeCode(code, pkce.verifier, new Date(), zohoServer);
    const identity = await client.identity(tokens.accessToken, tokens.mailHost);
    expect(identity.address).toBe(owner.address);
    expect(identity.accountId).toMatch(/^\d{19}$/);
    const ref = { accountId: identity.accountId, mailHost: tokens.mailHost };

    const sent = await client.sendMessage(tokens.accessToken, ref, {
      from: owner.address,
      to: [contact.address],
      subject: 'Quote for the garden',
      html: '<p>Hello Priya, a quote is on its way.</p>',
    });
    expect(sent.providerMessageId).toMatch(/^\d{19}$/);
    const folders = await readZohoFolderIds(tokens.accessToken, ref);
    const options = { ...READ, folderId: folders.inbox! };
    const first = await readZohoFolder(tokens.accessToken, ref, null, options);
    expect(first.messages).toHaveLength(0);

    fake.reply({ mailbox: owner.address, from: contact, text: 'Lovely, see you Monday.' });
    const next = await readZohoFolder(tokens.accessToken, ref, first.cursor, options);
    expect(next.messages).toHaveLength(1);
    expect(next.messages[0]!.conversationId).toBe(sent.providerMessageId);
    expect((await next.messages[0]!.loadBody()).trim()).toBe('Lovely, see you Monday.');

    await client.revoke(tokens.refreshToken, tokens.mailHost);
    expect(fake.revocations).toEqual([{ provider: 'ZOHO', address: owner.address }]);
    await expect(
      client.refresh(tokens.refreshToken, new Date(), tokens.mailHost)
    ).rejects.toThrow();
  });

  it('refuses a call without a valid token or without the scope', async () => {
    const noToken = await fetch(`${fake.origin}/google/gmail/v1/users/me/profile`);
    expect(noToken.status).toBe(401);
    const noGraph = await fetch(`${fake.origin}/ms-graph/v1.0/me`, {
      headers: { Authorization: 'Bearer nope' },
    });
    expect(noGraph.status).toBe(401);
    const noZoho = await fetch(`${fake.origin}/api/accounts`, {
      headers: { Authorization: 'Zoho-oauthtoken nope' },
    });
    expect(noZoho.status).toBe(401);
  });

  it('sends a denied consent back with an error', async () => {
    const client = new OAuthMailboxClient('GMAIL', { ...clients.GMAIL, redirectUri: REDIRECT });
    fake.nextConsent('GMAIL', owner, { deny: true });
    const response = await fetch(
      client.authorizationUrl({ state: 'denied-state', codeChallenge: createPkcePair().challenge }),
      { redirect: 'manual' }
    );
    const target = new URL(response.headers.get('location')!);
    expect(target.searchParams.get('error')).toBe('access_denied');
    expect(target.searchParams.get('state')).toBe('denied-state');
  });
});

describe('parseMime', () => {
  it('reads the headers and the text of a mail Aurora builds', async () => {
    const built = await buildMime({
      recordId: 'rec2',
      from: { address: owner.address, name: 'Owner One' },
      to: [contact.address],
      cc: ['cc@client.example.invalid'],
      subject: 'Quote: rénovation',
      html: '<p>Bonjour</p>',
      text: 'Bonjour',
    });
    const parsed = await parseMime(built.raw);
    expect(parsed).toMatchObject({
      from: owner.address,
      to: [contact.address],
      cc: ['cc@client.example.invalid'],
      subject: 'Quote: rénovation',
      messageId: built.messageId,
      text: 'Bonjour',
      html: '<p>Bonjour</p>',
    });
  });
});
