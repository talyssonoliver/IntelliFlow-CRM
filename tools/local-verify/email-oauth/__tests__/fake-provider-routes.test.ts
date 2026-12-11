/**
 * The fake providers' own checks and error answers (MVP-001), driven over plain HTTP: bad client,
 * bad redirect, bad PKCE, reused code, revoked and unknown refresh tokens, missing scopes, unknown
 * routes. The end-to-end run relies on these refusals being real, so they are tested here.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeProvider, makeClients, type FakeIdentity, type ProviderId } from '../fake-provider';

const REDIRECT = 'http://localhost:3999/email/oauth/callback';
const owner: FakeIdentity = { address: 'owner@acme.example.invalid', name: 'Owner One' };
const contact: FakeIdentity = { address: 'priya@client.example.invalid', name: 'Priya Patel' };
const clients = makeClients();
const VERIFIER = 'v'.repeat(48);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

const ROUTES = {
  GMAIL: { auth: '/google/o/oauth2/v2/auth', token: '/google/token' },
  MICROSOFT: {
    auth: '/ms-login/common/oauth2/v2.0/authorize',
    token: '/ms-login/common/oauth2/v2.0/token',
  },
  ZOHO: { auth: '/oauth/v2/auth', token: '/oauth/v2/token' },
} as const;

const SCOPES: Record<ProviderId, string> = {
  GMAIL:
    'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.send',
  MICROSOFT: 'Mail.Read Mail.Send User.Read',
  ZOHO: 'ZohoMail.accounts.READ,ZohoMail.messages.READ,ZohoMail.messages.CREATE',
};

let fake: FakeProvider;
let now: number;

beforeEach(async () => {
  now = 1_800_000_000_000;
  fake = new FakeProvider({ clients, redirectUri: REDIRECT, now: () => now });
  await fake.start();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fake.stop();
});

function authorizeUrl(provider: ProviderId, overrides: Record<string, string | null> = {}): string {
  const params: Record<string, string | null> = {
    client_id: clients[provider].clientId,
    redirect_uri: REDIRECT,
    response_type: 'code',
    code_challenge_method: 'S256',
    code_challenge: CHALLENGE,
    state: 'st-1',
    scope: SCOPES[provider],
    ...overrides,
  };
  const url = new URL(fake.origin + ROUTES[provider].auth);
  for (const [k, v] of Object.entries(params)) if (v !== null) url.searchParams.set(k, v);
  return url.toString();
}

async function form(
  provider: ProviderId,
  fields: Record<string, string>,
  secret: string = clients[provider].clientSecret
): Promise<Response> {
  return fetch(fake.origin + ROUTES[provider].token, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: clients[provider].clientId,
      client_secret: secret,
      ...fields,
    }).toString(),
  });
}

async function getCode(provider: ProviderId): Promise<string> {
  fake.nextConsent(provider, owner);
  const response = await fetch(authorizeUrl(provider), { redirect: 'manual' });
  return new URL(response.headers.get('location')!).searchParams.get('code')!;
}

interface Tokens {
  access: string;
  refresh: string;
}

async function signIn(provider: ProviderId): Promise<Tokens> {
  const code = await getCode(provider);
  const response = await form(provider, {
    grant_type: 'authorization_code',
    code,
    code_verifier: VERIFIER,
    redirect_uri: REDIRECT,
  });
  const body = (await response.json()) as { access_token: string; refresh_token: string };
  return { access: body.access_token, refresh: body.refresh_token };
}

function authed(token: string, init: RequestInit = {}): RequestInit {
  return { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } };
}

describe('authorize', () => {
  it.each(['GMAIL', 'MICROSOFT', 'ZOHO'] as const)(
    '%s: refuses a request with a wrong client',
    async (p) => {
      const response = await fetch(authorizeUrl(p, { client_id: 'other' }), { redirect: 'manual' });
      expect(response.status).toBe(400);
    }
  );

  it('refuses a wrong redirect, a missing challenge and a missing state', async () => {
    for (const overrides of [
      { redirect_uri: 'http://localhost:1/x' },
      { code_challenge: null },
      { state: null },
      { response_type: 'token' },
      { code_challenge_method: 'plain' },
    ]) {
      const response = await fetch(authorizeUrl('GMAIL', overrides), { redirect: 'manual' });
      expect(response.status).toBe(400);
    }
  });

  it('sends the user back with access_denied when consent is denied or none was queued', async () => {
    fake.nextConsent('GMAIL', owner, { deny: true });
    const denied = await fetch(authorizeUrl('GMAIL'), { redirect: 'manual' });
    expect(new URL(denied.headers.get('location')!).searchParams.get('error')).toBe(
      'access_denied'
    );
    const none = await fetch(authorizeUrl('GMAIL'), { redirect: 'manual' });
    expect(new URL(none.headers.get('location')!).searchParams.get('error')).toBe('access_denied');
  });

  it('names the data centre for Zoho', async () => {
    fake.nextConsent('ZOHO', owner);
    const response = await fetch(authorizeUrl('ZOHO'), { redirect: 'manual' });
    const target = new URL(response.headers.get('location')!);
    expect(target.searchParams.get('accounts-server')).toBe(fake.origin);
    expect(target.searchParams.get('location')).toBe('us');
  });
});

describe('token', () => {
  it('refuses a wrong client secret', async () => {
    const response = await form('GMAIL', { grant_type: 'authorization_code' }, 'wrong');
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: 'invalid_client' });
  });

  it('refuses an unknown grant type', async () => {
    const response = await form('GMAIL', { grant_type: 'password' });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'unsupported_grant_type' });
  });

  it('refuses an unknown code, a reused code, a wrong verifier and a wrong redirect', async () => {
    const base = { grant_type: 'authorization_code', redirect_uri: REDIRECT };
    expect((await form('GMAIL', { ...base, code: 'nope', code_verifier: VERIFIER })).status).toBe(
      400
    );

    const code = await getCode('GMAIL');
    expect((await form('GMAIL', { ...base, code, code_verifier: VERIFIER })).status).toBe(200);
    expect((await form('GMAIL', { ...base, code, code_verifier: VERIFIER })).status).toBe(400);

    const badVerifier = await getCode('GMAIL');
    expect((await form('GMAIL', { ...base, code: badVerifier, code_verifier: 'x' })).status).toBe(
      400
    );

    const badRedirect = await getCode('GMAIL');
    const response = await form('GMAIL', {
      grant_type: 'authorization_code',
      redirect_uri: 'http://localhost:1/x',
      code: badRedirect,
      code_verifier: VERIFIER,
    });
    expect(response.status).toBe(400);
  });

  it('refuses a code issued for another provider', async () => {
    const code = await getCode('GMAIL');
    const response = await form('ZOHO', {
      grant_type: 'authorization_code',
      redirect_uri: REDIRECT,
      code,
      code_verifier: VERIFIER,
    });
    expect(response.status).toBe(400);
  });

  it('refreshes Google and Zoho tokens without rotating the refresh token', async () => {
    for (const provider of ['GMAIL', 'ZOHO'] as const) {
      const tokens = await signIn(provider);
      const response = await form(provider, {
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh,
      });
      const body = (await response.json()) as Record<string, unknown>;
      expect(response.status).toBe(200);
      expect(body.refresh_token).toBeUndefined();
      expect(body.access_token).not.toBe(tokens.access);
    }
  });

  it('rotates the Microsoft refresh token on every use and retires the old one', async () => {
    const tokens = await signIn('MICROSOFT');
    const first = await form('MICROSOFT', {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh,
    });
    const next = ((await first.json()) as { refresh_token: string }).refresh_token;
    expect(next).not.toBe(tokens.refresh);
    expect(fake.isRevoked(tokens.refresh)).toBe(true);
    expect(fake.isRevoked(next)).toBe(false);
    const again = await form('MICROSOFT', {
      grant_type: 'refresh_token',
      refresh_token: tokens.refresh,
    });
    expect(again.status).toBe(400);
  });

  it('refuses unknown and revoked refresh tokens', async () => {
    expect(
      (await form('GMAIL', { grant_type: 'refresh_token', refresh_token: 'nope' })).status
    ).toBe(400);
    const tokens = await signIn('GMAIL');
    await fetch(`${fake.origin}/google/revoke`, {
      method: 'POST',
      body: new URLSearchParams({ token: tokens.refresh }).toString(),
    });
    expect(
      (await form('GMAIL', { grant_type: 'refresh_token', refresh_token: tokens.refresh })).status
    ).toBe(400);
  });
});

describe('revoke', () => {
  it('records a Google and a Zoho revoke and ignores an unknown token', async () => {
    const google = await signIn('GMAIL');
    const zoho = await signIn('ZOHO');
    await fetch(`${fake.origin}/google/revoke`, {
      method: 'POST',
      body: new URLSearchParams({ token: 'unknown' }).toString(),
    });
    expect(fake.revocations).toHaveLength(0);
    await fetch(`${fake.origin}/google/revoke`, {
      method: 'POST',
      body: new URLSearchParams({ token: google.refresh }).toString(),
    });
    const zohoResponse = await fetch(
      `${fake.origin}/oauth/v2/token/revoke?token=${encodeURIComponent(zoho.refresh)}`,
      { method: 'POST' }
    );
    expect(await zohoResponse.json()).toEqual({ status: 'success' });
    expect(fake.revocations.map((r) => r.provider)).toEqual(['GMAIL', 'ZOHO']);
    expect(fake.isRevoked(google.refresh)).toBe(true);
    expect(fake.isRevoked('never-issued')).toBe(false);
  });

  it("does not let one provider revoke another provider's token", async () => {
    const google = await signIn('GMAIL');
    await fetch(
      `${fake.origin}/oauth/v2/token/revoke?token=${encodeURIComponent(google.refresh)}`,
      {
        method: 'POST',
      }
    );
    expect(fake.isRevoked(google.refresh)).toBe(false);
  });
});

describe('access tokens', () => {
  it('answers 401 without a token, with an unknown token and after expiry', async () => {
    const tokens = await signIn('GMAIL');
    const info = `${fake.origin}/google/v1/userinfo`;
    expect((await fetch(info)).status).toBe(401);
    expect((await fetch(info, authed('unknown'))).status).toBe(401);
    expect((await fetch(info, authed(tokens.access))).status).toBe(200);
    now += 3_601_000;
    expect((await fetch(info, authed(tokens.access))).status).toBe(401);
  });

  it('drops every access token of an address so the next call has to refresh', async () => {
    const tokens = await signIn('GMAIL');
    expect(fake.expireAccessTokens(owner.address)).toBe(1);
    expect(fake.expireAccessTokens(owner.address)).toBe(0);
    const response = await fetch(`${fake.origin}/google/v1/userinfo`, authed(tokens.access));
    expect(response.status).toBe(401);
  });

  it('refuses a token of another provider', async () => {
    const zoho = await signIn('ZOHO');
    const response = await fetch(`${fake.origin}/google/v1/userinfo`, authed(zoho.access));
    expect(response.status).toBe(401);
  });
});

describe('Gmail routes', () => {
  const api = () => `${fake.origin}/google/gmail/v1/users/me`;

  it('answers 401 without a token and 401 without the send scope', async () => {
    expect((await fetch(`${api()}/profile`)).status).toBe(401);
    fake.nextConsent('GMAIL', owner);
    const url = authorizeUrl('GMAIL', { scope: 'https://www.googleapis.com/auth/gmail.readonly' });
    const code = new URL(
      (await fetch(url, { redirect: 'manual' })).headers.get('location')!
    ).searchParams.get('code')!;
    const body = (await (
      await form('GMAIL', {
        grant_type: 'authorization_code',
        code,
        code_verifier: VERIFIER,
        redirect_uri: REDIRECT,
      })
    ).json()) as { access_token: string };
    const send = await fetch(
      `${api()}/messages/send`,
      authed(body.access_token, { method: 'POST', body: JSON.stringify({ raw: '' }) })
    );
    expect(send.status).toBe(401);
  });

  it('serves the profile, lists the inbox, reads one message and 404s an unknown one', async () => {
    const tokens = await signIn('GMAIL');
    fake.deliver({
      provider: 'GMAIL',
      mailbox: owner.address,
      from: contact,
      subject: 'Hello',
      text: 'Hi',
    });
    const profile = await fetch(`${api()}/profile`, authed(tokens.access));
    expect(((await profile.json()) as { emailAddress: string }).emailAddress).toBe(owner.address);
    const list = (await (
      await fetch(`${api()}/messages?labelIds=INBOX&maxResults=1`, authed(tokens.access))
    ).json()) as {
      messages: Array<{ id: string }>;
    };
    expect(list.messages).toHaveLength(1);
    const one = await fetch(
      `${api()}/messages/${list.messages[0]!.id}?format=metadata`,
      authed(tokens.access)
    );
    const message = (await one.json()) as { payload: { parts?: unknown } };
    expect(message.payload.parts).toBeUndefined();
    expect((await fetch(`${api()}/messages/missing`, authed(tokens.access))).status).toBe(404);
    expect((await fetch(`${api()}/unknown`, authed(tokens.access))).status).toBe(404);
  });

  it('pages the list and filters by the after: time', async () => {
    const tokens = await signIn('GMAIL');
    for (const subject of ['one', 'two', 'three']) {
      fake.deliver({
        provider: 'GMAIL',
        mailbox: owner.address,
        from: contact,
        subject,
        text: subject,
        receivedAt: now,
      });
    }
    const first = (await (
      await fetch(`${api()}/messages?maxResults=2`, authed(tokens.access))
    ).json()) as {
      messages: unknown[];
      nextPageToken?: string;
    };
    expect(first.messages).toHaveLength(2);
    expect(first.nextPageToken).toBe('2');
    const query = encodeURIComponent('after:' + String(now / 1000 + 10));
    const later = (await (
      await fetch(`${api()}/messages?q=${query}`, authed(tokens.access))
    ).json()) as { messages: unknown[] };
    expect(later.messages).toHaveLength(0);
  });

  it('serves history only from a known start id, in pages', async () => {
    const tokens = await signIn('GMAIL');
    expect((await fetch(`${api()}/history?startHistoryId=abc`, authed(tokens.access))).status).toBe(
      404
    );
    expect((await fetch(`${api()}/history?startHistoryId=5`, authed(tokens.access))).status).toBe(
      404
    );
    const profile = (await (await fetch(`${api()}/profile`, authed(tokens.access))).json()) as {
      historyId: string;
    };
    for (const subject of ['a', 'b']) {
      fake.deliver({
        provider: 'GMAIL',
        mailbox: owner.address,
        from: contact,
        subject,
        text: subject,
      });
    }
    const page = (await (
      await fetch(
        `${api()}/history?startHistoryId=${profile.historyId}&maxResults=1`,
        authed(tokens.access)
      )
    ).json()) as { history: Array<{ messagesAdded: unknown[] }>; nextPageToken?: string };
    expect(page.history).toHaveLength(1);
    expect(page.nextPageToken).toBe('1');
  });
});

describe('Graph routes', () => {
  const api = () => `${fake.origin}/ms-graph/v1.0/me`;

  it('answers 401 without a token and serves the profile with one', async () => {
    expect((await fetch(api())).status).toBe(401);
    const tokens = await signIn('MICROSOFT');
    const profile = (await (await fetch(api(), authed(tokens.access))).json()) as { mail: string };
    expect(profile.mail).toBe(owner.address);
  });

  it('lists messages since a time, reads one with its body and attachments, and 404s the rest', async () => {
    const tokens = await signIn('MICROSOFT');
    const m = fake.deliver({
      provider: 'MICROSOFT',
      mailbox: owner.address,
      from: contact,
      subject: 'Hi',
      text: 'Body',
      receivedAt: now,
    });
    const since = encodeURIComponent(`receivedDateTime ge ${new Date(now - 1000).toISOString()}`);
    const list = (await (
      await fetch(`${api()}/messages?$filter=${since}`, authed(tokens.access))
    ).json()) as { value: unknown[] };
    expect(list.value).toHaveLength(1);
    const body = (await (
      await fetch(`${api()}/messages/${m.id}`, authed(tokens.access))
    ).json()) as { body: { content: string } };
    expect(body.body.content).toBe('<p>Body</p>');
    const atts = (await (
      await fetch(`${api()}/messages/${m.id}/attachments`, authed(tokens.access))
    ).json()) as { value: unknown[] };
    expect(atts.value).toEqual([]);
    expect((await fetch(`${api()}/messages/missing`, authed(tokens.access))).status).toBe(404);
    expect((await fetch(`${api()}/nothing`, authed(tokens.access))).status).toBe(404);
  });

  it('pages the delta listing and ends with a delta link that names the sequence', async () => {
    const tokens = await signIn('MICROSOFT');
    for (const subject of ['a', 'b', 'c']) {
      fake.deliver({
        provider: 'MICROSOFT',
        mailbox: owner.address,
        from: contact,
        subject,
        text: subject,
      });
    }
    const delta = `${api()}/mailFolders('inbox')/messages/delta`;
    const first = (await (
      await fetch(delta, authed(tokens.access, { headers: { Prefer: 'odata.maxpagesize=2' } }))
    ).json()) as { value: unknown[]; '@odata.nextLink'?: string };
    expect(first.value).toHaveLength(2);
    const next = first['@odata.nextLink']!;
    const last = (await (
      await fetch(next, authed(tokens.access, { headers: { Prefer: 'odata.maxpagesize=2' } }))
    ).json()) as { value: unknown[]; '@odata.deltaLink'?: string };
    expect(last.value).toHaveLength(1);
    expect(last['@odata.deltaLink']).toContain('$deltatoken=');
    const token = new URL(last['@odata.deltaLink']!).searchParams.get('$deltatoken')!;
    const nothing = (await (
      await fetch(`${delta}?$deltatoken=${token}`, authed(tokens.access))
    ).json()) as { value: unknown[] };
    expect(nothing.value).toEqual([]);
  });

  it('stores a mail sent through sendMail and answers 202', async () => {
    const tokens = await signIn('MICROSOFT');
    const mime = [
      'From: Owner One <owner@acme.example.invalid>',
      'To: priya@client.example.invalid',
      'Subject: Quote',
      'Message-ID: <m1@acme.example.invalid>',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Hello',
    ].join('\r\n');
    const response = await fetch(
      `${api()}/sendMail`,
      authed(tokens.access, { method: 'POST', body: Buffer.from(mime).toString('base64') })
    );
    expect(response.status).toBe(202);
    expect(fake.sentBy(owner.address)).toHaveLength(1);
    expect(fake.sentBy(owner.address)[0]!.subject).toBe('Quote');
  });
});

describe('Zoho routes', () => {
  const api = () => `${fake.origin}/api/accounts`;

  /** The account id is about 19 digits: read it from the text, as a JSON number would round it. */
  async function account(token: string): Promise<string> {
    const text = await (await fetch(api(), authed(token))).text();
    return /"accountId":(\d+)/.exec(text)![1]!;
  }

  it('answers 401 without a token', async () => {
    expect((await fetch(api())).status).toBe(401);
  });

  it('serves the account, the folders and a paged message list', async () => {
    const tokens = await signIn('ZOHO');
    const id = await account(tokens.access);
    expect(id.length).toBeGreaterThan(10);
    const folders = (await (
      await fetch(`${api()}/${id}/folders`, authed(tokens.access))
    ).json()) as { data: Array<{ folderType: string }> };
    expect(folders.data.map((f) => f.folderType)).toEqual(['Inbox', 'Sent']);
    for (const subject of ['a', 'b']) {
      fake.deliver({
        provider: 'ZOHO',
        mailbox: owner.address,
        from: contact,
        subject,
        text: subject,
      });
    }
    const view = (await (
      await fetch(`${api()}/${id}/messages/view?start=1&limit=1`, authed(tokens.access))
    ).json()) as { data: unknown[] };
    expect(view.data).toHaveLength(1);
  });

  it('reads a message body and its attachment info, and 404s unknown paths', async () => {
    const tokens = await signIn('ZOHO');
    const id = await account(tokens.access);
    const m = fake.deliver({
      provider: 'ZOHO',
      mailbox: owner.address,
      from: contact,
      subject: 'Hi',
      text: 'Body',
    });
    const body = (await (
      await fetch(`${api()}/${id}/folders/1/messages/${m.id}/content`, authed(tokens.access))
    ).json()) as { data: { content: string } };
    expect(body.data.content).toBe('<p>Body</p>');
    const info = (await (
      await fetch(`${api()}/${id}/folders/1/messages/${m.id}/attachmentinfo`, authed(tokens.access))
    ).json()) as { data: { attachments: unknown[] } };
    expect(info.data.attachments).toEqual([]);
    expect(
      (await fetch(`${api()}/${id}/folders/1/messages/999/content`, authed(tokens.access))).status
    ).toBe(404);
    expect((await fetch(`${api()}/${id}/nothing`, authed(tokens.access))).status).toBe(404);
    expect((await fetch(`${api()}/0000/folders`, authed(tokens.access))).status).toBe(404);
  });

  it('refuses reads and sends when the scope was not granted', async () => {
    fake.nextConsent('ZOHO', owner);
    const url = authorizeUrl('ZOHO', { scope: 'ZohoMail.accounts.READ' });
    const code = new URL(
      (await fetch(url, { redirect: 'manual' })).headers.get('location')!
    ).searchParams.get('code')!;
    const granted = (await (
      await form('ZOHO', {
        grant_type: 'authorization_code',
        code,
        code_verifier: VERIFIER,
        redirect_uri: REDIRECT,
      })
    ).json()) as { access_token: string };
    const id = await account(granted.access_token);
    expect((await fetch(`${api()}/${id}/folders`, authed(granted.access_token))).status).toBe(403);
    const send = await fetch(
      `${api()}/${id}/messages`,
      authed(granted.access_token, { method: 'POST', body: JSON.stringify({ subject: 'x' }) })
    );
    expect(send.status).toBe(403);
  });

  it('stores a sent mail with its recipients and a plain-text body', async () => {
    const tokens = await signIn('ZOHO');
    const id = await account(tokens.access);
    const response = await fetch(
      `${api()}/${id}/messages`,
      authed(tokens.access, {
        method: 'POST',
        body: JSON.stringify({
          fromAddress: owner.address,
          toAddress: `${contact.address}, other@client.example.invalid`,
          ccAddress: '',
          subject: 'Quote',
          content: '<p>Hello <b>Priya</b></p>',
        }),
      })
    );
    expect(response.status).toBe(200);
    const sent = fake.sentBy(owner.address)[0]!;
    expect(sent.to).toEqual([contact.address, 'other@client.example.invalid']);
    expect(sent.text).toBe('Hello Priya');
  });
});

describe('the fake itself', () => {
  it('answers 404 for an unknown route and records the request', async () => {
    const response = await fetch(`${fake.origin}/nothing/here`);
    expect(response.status).toBe(404);
    expect(fake.requests.at(-1)).toMatchObject({ path: '/nothing/here', status: 404 });
  });

  it('answers 500 when a handler throws, and keeps serving', async () => {
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const tokens = await signIn('GMAIL');
    const broken = await fetch(
      `${fake.origin}/google/gmail/v1/users/me/messages/send`,
      authed(tokens.access, { method: 'POST', body: '{not json' })
    );
    expect(broken.status).toBe(500);
    expect(quiet).toHaveBeenCalled();
    expect((await fetch(`${fake.origin}/google/v1/userinfo`, authed(tokens.access))).status).toBe(
      200
    );
  });

  it('stops cleanly when called twice', async () => {
    await fake.stop();
    await expect(fake.stop()).resolves.toBeUndefined();
  });

  it('replies to a message by id and keeps the Re: subject', () => {
    const sent = fake.deliver({
      provider: 'GMAIL',
      mailbox: owner.address,
      from: owner,
      subject: 'Re: Plan',
      text: 'x',
    });
    const reply = fake.reply({
      mailbox: owner.address,
      from: contact,
      text: 'ok',
      toMessageId: sent.id,
    });
    expect(reply.subject).toBe('Re: Plan');
    expect(reply.inReplyTo).toBe(sent.internetMessageId);
    expect(fake.inboxOf(owner.address)).toHaveLength(2);
  });

  it('cannot reply when nothing was sent', () => {
    expect(() => fake.reply({ mailbox: owner.address, from: contact, text: 'ok' })).toThrow(
      /no sent mail in owner@acme.example.invalid to reply to/
    );
  });
});
