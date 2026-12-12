/**
 * A fake identity provider and fake mail APIs for Google, Microsoft and Zoho (MVP-001).
 *
 * Test tooling only: nothing here ships. It stands in for the three providers behind the
 * EMAIL_OAUTH_*_BASE_URL overrides (packages/adapters/src/messaging/email/oauth-endpoints.ts) and
 * implements just what Aurora calls:
 *
 * - OAuth authorize (consent is automatic: a redirect back with a code), token (authorization
 *   code with PKCE S256, and refresh), revoke and user info, per provider;
 * - Gmail: messages.send, profile, messages.list, history.list, messages.get (metadata and full);
 * - Graph: me, sendMail, the Inbox and Sent Items delta query, message reads and the bounce scan list;
 * - Zoho Mail: accounts, folders, send, the paged message list and message content.
 *
 * It keeps one in-memory mailbox per address, so mail Aurora sends can be "replied to" and the
 * reply is then returned by the reader the way the real provider would return it. It checks what a
 * real provider checks that matters to the proof: the client id and secret, the redirect URI, the
 * PKCE verifier, that a code is used once, bearer tokens and their scopes, and a revoked refresh
 * token.
 *
 * Every id, address and secret here is made up. Secrets are built at run time from random bytes.
 */
import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { parseMime, type ParsedMime } from './mime-parse';

export type ProviderId = 'GMAIL' | 'MICROSOFT' | 'ZOHO';

export interface FakeIdentity {
  address: string;
  name: string;
}

export interface FakeClient {
  clientId: string;
  clientSecret: string;
}

export interface FakeProviderOptions {
  /** 0 picks a free port. */
  port?: number;
  clients: Record<ProviderId, FakeClient>;
  redirectUri: string;
  /** Lifetime of an access token; a short one shows the refresh path. */
  accessTokenTtlSeconds?: number;
  now?: () => number;
}

export interface FakeMessage {
  id: string;
  provider: ProviderId;
  mailbox: string;
  folder: 'inbox' | 'sent';
  /** Gmail threadId, Graph conversationId, Zoho threadId (null until a Zoho mail has a reply). */
  threadId: string | null;
  internetMessageId: string;
  inReplyTo: string | null;
  from: FakeIdentity;
  /** The From address the sender asked for (sent mail only): it must be the connected mailbox. */
  fromHeader: string | null;
  to: string[];
  cc: string[];
  subject: string;
  text: string;
  html: string | null;
  receivedAt: number;
  /** Change number: Gmail historyId and Graph delta token. */
  seq: number;
  read: boolean;
}

export interface RequestRecord {
  method: string;
  path: string;
  status: number;
  provider: ProviderId | null;
  /** The address the bearer token belongs to, when it carried a valid one. */
  mailbox: string | null;
}

interface CodeGrant {
  provider: ProviderId;
  identity: FakeIdentity;
  scopes: string[];
  challenge: string;
  clientId: string;
  redirectUri: string;
  used: boolean;
}

interface AccessGrant {
  provider: ProviderId;
  address: string;
  scopes: string[];
  expiresAt: number;
}

interface RefreshGrant {
  provider: ProviderId;
  address: string;
  scopes: string[];
  revoked: boolean;
}

interface Consent {
  identity: FakeIdentity;
  deny?: boolean;
}

const GOOGLE = '/google';
const GMAIL_API = `${GOOGLE}/gmail/v1/users/me`;
const MS_LOGIN = '/ms-login/common/oauth2/v2.0';
const MS_GRAPH = '/ms-graph/v1.0/me';
const ZOHO_API = '/api/accounts';
const HISTORY_START = 1000;

function randomId(bytes = 8): string {
  return randomBytes(bytes).toString('hex');
}

/** A Zoho-style id: about 19 digits, past what a JSON number holds exactly. */
function graphScope(sub: string): string {
  if (sub === '/sendMail') return 'Mail.Send';
  return sub === '' ? 'User.Read' : 'Mail.Read';
}

/** `prefix` plus 18 digits made from hex, so ids are about 19 digits long. */
function numericId(prefix: string, hex: string): string {
  const digits = BigInt('0x' + hex).toString();
  return prefix + digits.padStart(18, '0').slice(-18);
}

function zohoNumericId(): string {
  return numericId('6', randomId(8));
}

function accountIdFor(address: string): string {
  const digest = createHash('sha256').update(address).digest('hex');
  return numericId('5', digest.slice(0, 16));
}

function json(res: http.ServerResponse, status: number, body: unknown, headers = {}): number {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(text);
  return status;
}

/** JSON text with ids kept as bare numbers (placeholder `__ID__<digits>` strings made raw). */
function zohoJson(value: unknown): string {
  return JSON.stringify(value).replace(/"__ID__(\d+)"/g, '$1');
}

function id(value: string): string {
  return `__ID__${value}`;
}

function header(name: string, value: string): { name: string; value: string } {
  return { name, value };
}

function addressesOf(list: string[]): string {
  return list.join(', ');
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function bearer(req: http.IncomingMessage): string | null {
  const value = req.headers.authorization ?? '';
  const match = /^(Bearer|Zoho-oauthtoken) (.+)$/.exec(value);
  return match ? match[2]! : null;
}

export class FakeProvider {
  private server: http.Server | null = null;
  private readonly clock: () => number;
  private readonly codes = new Map<string, CodeGrant>();
  private readonly access = new Map<string, AccessGrant>();
  private readonly refresh = new Map<string, RefreshGrant>();
  private readonly consents: Record<ProviderId, Consent[]> = { GMAIL: [], MICROSOFT: [], ZOHO: [] };
  private seq = HISTORY_START;
  readonly messages: FakeMessage[] = [];
  readonly requests: RequestRecord[] = [];
  /** Refresh tokens given back through a revoke call, per provider. */
  readonly revocations: Array<{ provider: ProviderId; address: string }> = [];
  /** Grants issued (one per completed consent). */
  readonly grants: Array<{ provider: ProviderId; address: string; scopes: string[] }> = [];
  origin = '';

  constructor(private readonly options: FakeProviderOptions) {
    this.clock = options.now ?? Date.now;
  }

  // ---- lifecycle -------------------------------------------------------------------------

  async start(): Promise<string> {
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch((error: unknown) => {
        if (!res.headersSent) json(res, 500, { error: 'fake_provider_error' });
        else res.end();
        console.error(
          '[fake-provider] handler failed:',
          error instanceof Error ? error.message : error
        );
      });
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.options.port ?? 0, '127.0.0.1', resolve);
    });
    const port = (this.server.address() as AddressInfo).port;
    this.origin = `http://127.0.0.1:${String(port)}`;
    return this.origin;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    if (!server) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  /** The environment that points Aurora's API at this fake. */
  env(): Record<string, string> {
    const c = this.options.clients;
    return {
      EMAIL_OAUTH_REDIRECT_URI: this.options.redirectUri,
      EMAIL_OAUTH_GOOGLE_CLIENT_ID: c.GMAIL.clientId,
      EMAIL_OAUTH_GOOGLE_CLIENT_SECRET: c.GMAIL.clientSecret,
      EMAIL_OAUTH_MICROSOFT_CLIENT_ID: c.MICROSOFT.clientId,
      EMAIL_OAUTH_MICROSOFT_CLIENT_SECRET: c.MICROSOFT.clientSecret,
      EMAIL_OAUTH_ZOHO_CLIENT_ID: c.ZOHO.clientId,
      EMAIL_OAUTH_ZOHO_CLIENT_SECRET: c.ZOHO.clientSecret,
      EMAIL_OAUTH_GOOGLE_BASE_URL: `${this.origin}${GOOGLE}`,
      EMAIL_OAUTH_MICROSOFT_LOGIN_BASE_URL: `${this.origin}/ms-login`,
      EMAIL_OAUTH_MICROSOFT_GRAPH_BASE_URL: `${this.origin}/ms-graph`,
      EMAIL_OAUTH_ZOHO_ACCOUNTS_BASE_URL: this.origin,
      EMAIL_OAUTH_ZOHO_MAIL_BASE_URL: this.origin,
    };
  }

  // ---- test controls ---------------------------------------------------------------------

  /** The account the next sign-in for this provider consents as. */
  nextConsent(
    provider: ProviderId,
    identity: FakeIdentity,
    options: { deny?: boolean } = {}
  ): void {
    this.consents[provider].push({ identity, deny: options.deny });
  }

  /** Mail sent from `mailbox` through the provider's send API, oldest first. */
  sentBy(mailbox: string): FakeMessage[] {
    return this.messages.filter((m) => m.mailbox === mailbox && m.folder === 'sent');
  }

  inboxOf(mailbox: string): FakeMessage[] {
    return this.messages.filter((m) => m.mailbox === mailbox && m.folder === 'inbox');
  }

  /** Drops every access token of an address, so the next call has to refresh. */
  expireAccessTokens(address: string): number {
    let dropped = 0;
    for (const [token, grant] of this.access) {
      if (grant.address === address) {
        this.access.delete(token);
        dropped += 1;
      }
    }
    return dropped;
  }

  isRevoked(refreshToken: string): boolean {
    return this.refresh.get(refreshToken)?.revoked ?? false;
  }

  /** A reply to the latest mail `mailbox` sent (or to `toMessageId`), from the person it went to. */
  reply(args: {
    mailbox: string;
    from: FakeIdentity;
    text: string;
    toMessageId?: string;
    receivedAt?: number;
  }): FakeMessage {
    const sent = args.toMessageId
      ? this.messages.find((m) => m.id === args.toMessageId)
      : this.sentBy(args.mailbox).at(-1);
    if (!sent) throw new Error(`no sent mail in ${args.mailbox} to reply to`);
    if (sent.threadId === null) {
      // Zoho: a thread is named after its first mail, once it has a reply.
      sent.threadId = sent.id;
    }
    const reply = this.add({
      provider: sent.provider,
      mailbox: args.mailbox,
      folder: 'inbox',
      threadId: sent.threadId,
      inReplyTo: sent.internetMessageId,
      from: args.from,
      to: [args.mailbox],
      cc: [],
      subject: sent.subject.toLowerCase().startsWith('re:') ? sent.subject : `Re: ${sent.subject}`,
      text: args.text,
      html: `<p>${args.text}</p>`,
      receivedAt: args.receivedAt,
    });
    return reply;
  }

  /** New inbound mail that starts its own conversation. */
  deliver(args: {
    provider: ProviderId;
    mailbox: string;
    from: FakeIdentity;
    subject: string;
    text: string;
    receivedAt?: number;
  }): FakeMessage {
    return this.add({
      provider: args.provider,
      mailbox: args.mailbox,
      folder: 'inbox',
      threadId: null,
      inReplyTo: null,
      from: args.from,
      to: [args.mailbox],
      cc: [],
      subject: args.subject,
      text: args.text,
      html: `<p>${args.text}</p>`,
      receivedAt: args.receivedAt,
    });
  }

  // ---- mailbox ---------------------------------------------------------------------------

  private add(input: {
    provider: ProviderId;
    mailbox: string;
    folder: 'inbox' | 'sent';
    threadId: string | null;
    inReplyTo: string | null;
    from: FakeIdentity;
    fromHeader?: string | null;
    to: string[];
    cc: string[];
    subject: string;
    text: string;
    html: string | null;
    internetMessageId?: string;
    receivedAt?: number;
  }): FakeMessage {
    this.seq += 1;
    const domain = input.from.address.split('@')[1] ?? 'fake.example.invalid';
    const message: FakeMessage = {
      id: input.provider === 'ZOHO' ? zohoNumericId() : `m${randomId(10)}`,
      provider: input.provider,
      mailbox: input.mailbox,
      folder: input.folder,
      threadId: input.threadId,
      internetMessageId: input.internetMessageId ?? `<${randomId(12)}@${domain}>`,
      inReplyTo: input.inReplyTo,
      from: input.from,
      fromHeader: input.fromHeader ?? null,
      to: input.to,
      cc: input.cc,
      subject: input.subject,
      text: input.text,
      html: input.html,
      receivedAt: input.receivedAt ?? this.clock(),
      seq: this.seq,
      read: input.folder === 'sent',
    };
    this.messages.push(message);
    return message;
  }

  private store(
    provider: ProviderId,
    mailbox: string,
    name: string,
    parsed: ParsedMime
  ): FakeMessage {
    const to = parsed.to;
    // Gmail and Graph conversations start with the sent mail; a Zoho thread only once replied to.
    const threadId = provider === 'ZOHO' ? null : (this.threadFor(parsed) ?? `t${randomId(8)}`);
    return this.add({
      provider,
      mailbox,
      folder: 'sent',
      threadId,
      inReplyTo: parsed.inReplyTo,
      from: { address: mailbox, name },
      fromHeader: parsed.from,
      to,
      cc: parsed.cc,
      subject: parsed.subject,
      text: parsed.text,
      html: parsed.html,
      internetMessageId: parsed.messageId ?? undefined,
    });
  }

  private threadFor(parsed: ParsedMime): string | null {
    if (!parsed.inReplyTo) return null;
    return this.messages.find((m) => m.internetMessageId === parsed.inReplyTo)?.threadId ?? null;
  }

  // ---- routing ---------------------------------------------------------------------------

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.origin || 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method ?? 'GET';
    const record: RequestRecord = { method, path, status: 0, provider: null, mailbox: null };
    this.requests.push(record);
    const bodyText = method === 'GET' ? '' : await readBody(req);
    const ctx: Ctx = { req, res, url, path, method, bodyText, record };
    record.status = await this.route(ctx);
  }

  private async route(ctx: Ctx): Promise<number> {
    const { path } = ctx;
    if (path === `${GOOGLE}/o/oauth2/v2/auth`) return this.authorize(ctx, 'GMAIL');
    if (path === `${GOOGLE}/token`) return this.token(ctx, 'GMAIL');
    if (path === `${GOOGLE}/revoke`) return this.revokeGoogle(ctx);
    if (path === `${GOOGLE}/v1/userinfo`) return this.googleUserinfo(ctx);
    if (path.startsWith(`${GMAIL_API}/`)) return this.gmail(ctx, path.slice(GMAIL_API.length));
    if (path === `${MS_LOGIN}/authorize`) return this.authorize(ctx, 'MICROSOFT');
    if (path === `${MS_LOGIN}/token`) return this.token(ctx, 'MICROSOFT');
    if (path === MS_GRAPH || path.startsWith(`${MS_GRAPH}/`)) {
      return this.graph(ctx, path.slice(MS_GRAPH.length));
    }
    if (path === '/oauth/v2/auth') return this.authorize(ctx, 'ZOHO');
    if (path === '/oauth/v2/token') return this.token(ctx, 'ZOHO');
    if (path === '/oauth/v2/token/revoke') return this.revokeZoho(ctx);
    if (path === ZOHO_API || path.startsWith(`${ZOHO_API}/`)) {
      return this.zoho(ctx, path.slice(ZOHO_API.length));
    }
    return json(ctx.res, 404, { error: 'not_found' });
  }

  // ---- OAuth -----------------------------------------------------------------------------

  private authorize(ctx: Ctx, provider: ProviderId): number {
    const q = ctx.url.searchParams;
    const client = this.options.clients[provider];
    const redirectUri = q.get('redirect_uri') ?? '';
    const invalid =
      q.get('client_id') !== client.clientId ||
      redirectUri !== this.options.redirectUri ||
      q.get('response_type') !== 'code' ||
      q.get('code_challenge_method') !== 'S256' ||
      !q.get('code_challenge') ||
      !q.get('state');
    ctx.record.provider = provider;
    if (invalid) return json(ctx.res, 400, { error: 'invalid_request' });
    const consent = this.consents[provider].shift();
    const target = new URL(redirectUri);
    target.searchParams.set('state', q.get('state')!);
    if (!consent || consent.deny) {
      target.searchParams.set('error', 'access_denied');
      ctx.res.writeHead(302, { Location: target.toString() });
      ctx.res.end();
      return 302;
    }
    const code = `code-${randomId(12)}`;
    const scopes = (q.get('scope') ?? '').split(/[ ,]+/).filter(Boolean);
    this.codes.set(code, {
      provider,
      identity: consent.identity,
      scopes,
      challenge: q.get('code_challenge')!,
      clientId: client.clientId,
      redirectUri,
      used: false,
    });
    target.searchParams.set('code', code);
    if (provider === 'ZOHO') {
      target.searchParams.set('location', 'us');
      target.searchParams.set('accounts-server', this.origin);
    }
    ctx.res.writeHead(302, { Location: target.toString() });
    ctx.res.end();
    return 302;
  }

  private issue(provider: ProviderId, identity: FakeIdentity, scopes: string[]) {
    const accessToken = `at-${randomId(16)}`;
    const ttl = this.options.accessTokenTtlSeconds ?? 3600;
    this.access.set(accessToken, {
      provider,
      address: identity.address,
      scopes,
      expiresAt: this.clock() + ttl * 1000,
    });
    return { accessToken, ttl };
  }

  private token(ctx: Ctx, provider: ProviderId): number {
    const form = new URLSearchParams(ctx.bodyText);
    const client = this.options.clients[provider];
    ctx.record.provider = provider;
    const failure = (status: number, error: string) => json(ctx.res, status, { error });
    if (
      form.get('client_id') !== client.clientId ||
      form.get('client_secret') !== client.clientSecret
    ) {
      return failure(401, 'invalid_client');
    }
    const grantType = form.get('grant_type');
    if (grantType === 'authorization_code') {
      const grant = this.codes.get(form.get('code') ?? '');
      const verifier = form.get('code_verifier') ?? '';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      if (!grant || grant.used || grant.provider !== provider) return failure(400, 'invalid_grant');
      grant.used = true;
      if (grant.challenge !== challenge || form.get('redirect_uri') !== grant.redirectUri) {
        return failure(400, 'invalid_grant');
      }
      const { accessToken, ttl } = this.issue(provider, grant.identity, grant.scopes);
      const refreshToken = `rt-${randomId(16)}`;
      this.refresh.set(refreshToken, {
        provider,
        address: grant.identity.address,
        scopes: grant.scopes,
        revoked: false,
      });
      this.grants.push({ provider, address: grant.identity.address, scopes: grant.scopes });
      return json(ctx.res, 200, {
        access_token: accessToken,
        refresh_token: refreshToken,
        expires_in: ttl,
        scope: grant.scopes.join(provider === 'ZOHO' ? ',' : ' '),
        token_type: 'Bearer',
      });
    }
    if (grantType === 'refresh_token') {
      const old = form.get('refresh_token') ?? '';
      const grant = this.refresh.get(old);
      if (!grant || grant.revoked || grant.provider !== provider)
        return failure(400, 'invalid_grant');
      const { accessToken, ttl } = this.issue(
        provider,
        { address: grant.address, name: '' },
        grant.scopes
      );
      const body: Record<string, unknown> = {
        access_token: accessToken,
        expires_in: ttl,
        scope: grant.scopes.join(provider === 'ZOHO' ? ',' : ' '),
        token_type: 'Bearer',
      };
      if (provider === 'MICROSOFT') {
        // Microsoft rotates the refresh token on every use.
        grant.revoked = true;
        const next = `rt-${randomId(16)}`;
        this.refresh.set(next, { ...grant, revoked: false });
        body.refresh_token = next;
      }
      return json(ctx.res, 200, body);
    }
    return failure(400, 'unsupported_grant_type');
  }

  private markRevoked(provider: ProviderId, token: string): void {
    const grant = this.refresh.get(token);
    if (!grant || grant.provider !== provider) return;
    grant.revoked = true;
    this.revocations.push({ provider, address: grant.address });
  }

  private revokeGoogle(ctx: Ctx): number {
    ctx.record.provider = 'GMAIL';
    this.markRevoked('GMAIL', new URLSearchParams(ctx.bodyText).get('token') ?? '');
    return json(ctx.res, 200, {});
  }

  private revokeZoho(ctx: Ctx): number {
    ctx.record.provider = 'ZOHO';
    this.markRevoked('ZOHO', ctx.url.searchParams.get('token') ?? '');
    return json(ctx.res, 200, { status: 'success' });
  }

  /** The grant behind the request's bearer token, when it is valid and allows `scope`. */
  private authorized(ctx: Ctx, provider: ProviderId, scope?: string): AccessGrant | null {
    ctx.record.provider = provider;
    const token = bearer(ctx.req);
    const grant = token ? this.access.get(token) : undefined;
    if (!grant || grant.provider !== provider || grant.expiresAt <= this.clock()) return null;
    ctx.record.mailbox = grant.address;
    if (scope && !grant.scopes.some((s) => s === scope || s.endsWith(`/${scope}`))) return null;
    return grant;
  }

  private googleUserinfo(ctx: Ctx): number {
    const grant = this.authorized(ctx, 'GMAIL');
    if (!grant) return json(ctx.res, 401, { error: 'invalid_token' });
    return json(ctx.res, 200, {
      sub: `sub-${createHash('sha256').update(grant.address).digest('hex').slice(0, 20)}`,
      email: grant.address,
      email_verified: true,
    });
  }

  // ---- Gmail -----------------------------------------------------------------------------

  private gmailMessage(m: FakeMessage, format: string) {
    const headers = [
      header('From', `${m.from.name} <${m.from.address}>`),
      header('To', addressesOf(m.to)),
      header('Subject', m.subject),
      header('Message-ID', m.internetMessageId),
      header('Content-Type', 'multipart/alternative'),
    ];
    if (m.cc.length > 0) headers.push(header('Cc', addressesOf(m.cc)));
    if (m.inReplyTo) {
      headers.push(header('In-Reply-To', m.inReplyTo), header('References', m.inReplyTo));
    }
    const labelIds = m.folder === 'sent' ? ['SENT'] : ['INBOX', ...(m.read ? [] : ['UNREAD'])];
    const part = (mimeType: string, text: string) => ({
      mimeType,
      body: { data: Buffer.from(text, 'utf8').toString('base64url'), size: text.length },
    });
    return {
      id: m.id,
      threadId: m.threadId ?? m.id,
      labelIds,
      internalDate: String(m.receivedAt),
      payload:
        format === 'full'
          ? {
              mimeType: 'multipart/alternative',
              headers,
              parts: [part('text/plain', m.text), ...(m.html ? [part('text/html', m.html)] : [])],
            }
          : { mimeType: 'multipart/alternative', headers },
    };
  }

  private gmailLabelMessages(mailbox: string, label: string): FakeMessage[] {
    const folder = label === 'SENT' ? 'sent' : 'inbox';
    return this.messages.filter((m) => m.mailbox === mailbox && m.folder === folder);
  }

  private async gmail(ctx: Ctx, sub: string): Promise<number> {
    const q = ctx.url.searchParams;
    const need = sub === '/messages/send' ? 'gmail.send' : 'gmail.readonly';
    const grant = this.authorized(ctx, 'GMAIL', need);
    if (!grant) return json(ctx.res, 401, { error: { code: 401 } });
    const mailbox = grant.address;
    if (sub === '/messages/send' && ctx.method === 'POST') {
      const raw = (JSON.parse(ctx.bodyText) as { raw?: string }).raw ?? '';
      const parsed = await parseMime(Buffer.from(raw, 'base64url'));
      const sent = this.store('GMAIL', mailbox, '', parsed);
      return json(ctx.res, 200, { id: sent.id, threadId: sent.threadId, labelIds: ['SENT'] });
    }
    if (sub === '/profile') {
      return json(ctx.res, 200, { emailAddress: mailbox, historyId: String(this.seq) });
    }
    if (sub === '/messages') return this.gmailList(ctx, mailbox);
    if (sub === '/history') return this.gmailHistory(ctx, mailbox);
    const one = /^\/messages\/([^/]+)$/.exec(sub);
    if (one) {
      const message = this.messages.find(
        (m) => m.id === decodeURIComponent(one[1]!) && m.mailbox === mailbox
      );
      if (!message) return json(ctx.res, 404, { error: { code: 404 } });
      return json(ctx.res, 200, this.gmailMessage(message, q.get('format') ?? 'full'));
    }
    return json(ctx.res, 404, { error: { code: 404 } });
  }

  private gmailList(ctx: Ctx, mailbox: string): number {
    const q = ctx.url.searchParams;
    const after = Number(/after:(\d+)/.exec(q.get('q') ?? '')?.[1] ?? 0) * 1000;
    const size = Number(q.get('maxResults') ?? 25);
    const offset = Number(q.get('pageToken') ?? 0);
    const all = this.gmailLabelMessages(mailbox, q.get('labelIds') ?? 'INBOX')
      .filter((m) => m.receivedAt >= after)
      .sort((a, b) => b.receivedAt - a.receivedAt);
    const page = all.slice(offset, offset + size);
    const next = offset + size < all.length ? String(offset + size) : undefined;
    return json(ctx.res, 200, {
      messages: page.map((m) => ({ id: m.id, threadId: m.threadId ?? m.id })),
      ...(next ? { nextPageToken: next } : {}),
    });
  }

  private gmailHistory(ctx: Ctx, mailbox: string): number {
    const q = ctx.url.searchParams;
    const start = Number(q.get('startHistoryId'));
    if (!Number.isFinite(start) || start < HISTORY_START)
      return json(ctx.res, 404, { error: { code: 404 } });
    const label = q.get('labelId') ?? 'INBOX';
    const size = Number(q.get('maxResults') ?? 100);
    const offset = Number(q.get('pageToken') ?? 0);
    const added = this.gmailLabelMessages(mailbox, label).filter((m) => m.seq > start);
    const page = added.slice(offset, offset + size);
    const next = offset + size < added.length ? String(offset + size) : undefined;
    return json(ctx.res, 200, {
      history: page.map((m) => ({
        id: String(m.seq),
        messagesAdded: [
          {
            message: {
              id: m.id,
              threadId: m.threadId ?? m.id,
              labelIds: this.gmailMessage(m, 'metadata').labelIds,
            },
          },
        ],
      })),
      historyId: String(this.seq),
      ...(next ? { nextPageToken: next } : {}),
    });
  }

  // ---- Microsoft Graph -------------------------------------------------------------------

  private graphMessage(m: FakeMessage) {
    const address = (a: string) => ({ emailAddress: { address: a, name: '' } });
    return {
      id: m.id,
      internetMessageId: m.internetMessageId,
      conversationId: m.threadId ?? m.id,
      subject: m.subject,
      from: { emailAddress: { address: m.from.address, name: m.from.name } },
      toRecipients: m.to.map(address),
      ccRecipients: m.cc.map(address),
      receivedDateTime: new Date(m.receivedAt).toISOString(),
      isRead: m.read,
      body: { contentType: 'text', content: m.text },
      internetMessageHeaders: m.inReplyTo ? [{ name: 'In-Reply-To', value: m.inReplyTo }] : [],
    };
  }

  private async graph(ctx: Ctx, sub: string): Promise<number> {
    const grant = this.authorized(ctx, 'MICROSOFT', graphScope(sub));
    if (!grant) return json(ctx.res, 401, { error: { code: 'InvalidAuthenticationToken' } });
    const mailbox = grant.address;
    const q = ctx.url.searchParams;
    if (sub === '') {
      return json(ctx.res, 200, { mail: mailbox, userPrincipalName: mailbox, displayName: '' });
    }
    if (sub === '/sendMail' && ctx.method === 'POST') {
      const parsed = await parseMime(Buffer.from(ctx.bodyText, 'base64'));
      this.store('MICROSOFT', mailbox, '', parsed);
      ctx.res.writeHead(202);
      ctx.res.end();
      return 202;
    }
    const folder = /^\/mailFolders\('(inbox|sentitems)'\)\/messages\/delta$/.exec(sub);
    if (folder) return this.graphDelta(ctx, mailbox, folder[1] === 'inbox' ? 'inbox' : 'sent');
    if (sub === '/messages') {
      // The bounce scan: every message since a time, oldest first.
      const since =
        Date.parse(/receivedDateTime ge (\S+)/.exec(q.get('$filter') ?? '')?.[1] ?? '') || 0;
      const rows = this.messages
        .filter((m) => m.mailbox === mailbox && m.folder === 'inbox' && m.receivedAt >= since)
        .sort((a, b) => a.receivedAt - b.receivedAt);
      return json(ctx.res, 200, { value: rows.map((m) => this.graphMessage(m)) });
    }
    const one = /^\/messages\/([^/]+)(\/attachments)?$/.exec(sub);
    if (one) {
      const message = this.messages.find(
        (m) => m.id === decodeURIComponent(one[1]!) && m.mailbox === mailbox
      );
      if (!message) return json(ctx.res, 404, { error: { code: 'ErrorItemNotFound' } });
      if (one[2]) return json(ctx.res, 200, { value: [] });
      return json(ctx.res, 200, {
        receivedDateTime: new Date(message.receivedAt).toISOString(),
        body: { contentType: 'html', content: message.html ?? `<p>${message.text}</p>` },
        hasAttachments: false,
      });
    }
    return json(ctx.res, 404, { error: { code: 'ErrorInvalidRequest' } });
  }

  private graphDelta(ctx: Ctx, mailbox: string, folder: 'inbox' | 'sent'): number {
    const q = ctx.url.searchParams;
    const base = `${this.origin}${MS_GRAPH}/mailFolders('${folder === 'inbox' ? 'inbox' : 'sentitems'}')/messages/delta`;
    const prefer = String(ctx.req.headers.prefer ?? '');
    const size = Number(/odata\.maxpagesize=(\d+)/.exec(prefer)?.[1] ?? 50);
    const token = q.get('$deltatoken');
    const since =
      Date.parse(/receivedDateTime ge (\S+)/.exec(q.get('$filter') ?? '')?.[1] ?? '') || 0;
    const fromSeq = token === null ? 0 : Number(token);
    const offset = Number(q.get('$skiptoken') ?? 0);
    // The delta token of a continued listing is carried along, so the last page can name it.
    const startSeq = q.get('$startseq');
    const rows = this.messages
      .filter(
        (m) =>
          m.mailbox === mailbox &&
          m.folder === folder &&
          m.seq > fromSeq &&
          (token !== null || m.receivedAt >= since)
      )
      .sort((a, b) => a.seq - b.seq);
    const page = rows.slice(offset, offset + size);
    const value = page.map((m) => this.graphMessage(m));
    if (offset + size < rows.length) {
      const next = new URLSearchParams(q);
      next.set('$skiptoken', String(offset + size));
      next.set('$startseq', startSeq ?? String(this.seq));
      return json(ctx.res, 200, { value, '@odata.nextLink': `${base}?${next.toString()}` });
    }
    const final = startSeq ?? String(this.seq);
    return json(ctx.res, 200, { value, '@odata.deltaLink': `${base}?$deltatoken=${final}` });
  }

  // ---- Zoho Mail -------------------------------------------------------------------------

  private zohoSender(m: FakeMessage): string {
    return m.from.name || m.from.address;
  }

  private async zoho(ctx: Ctx, sub: string): Promise<number> {
    const need = sub === '' ? 'ZohoMail.accounts.READ' : undefined;
    const grant = this.authorized(ctx, 'ZOHO', need);
    if (!grant) {
      return json(ctx.res, 401, {
        status: { code: 401 },
        data: { errorCode: 'INVALID_OAUTHTOKEN' },
      });
    }
    const mailbox = grant.address;
    const accountId = accountIdFor(mailbox);
    if (sub === '') {
      return json(
        ctx.res,
        200,
        zohoJson({
          status: { code: 200 },
          data: [
            {
              accountId: id(accountId),
              primaryEmailAddress: mailbox,
              emailAddress: [{ mailId: mailbox, isConfirmed: true }],
              sendMailDetails: [{ fromAddress: mailbox, validated: true, status: true }],
            },
          ],
        })
      );
    }
    const mine = new RegExp(`^/${accountId}(/.*)?$`).exec(sub);
    if (!mine) return json(ctx.res, 404, { data: { errorCode: 'URL_RULE_NOT_CONFIGURED' } });
    return this.zohoAccount(ctx, mailbox, mine[1] ?? '', grant);
  }

  private zohoAccount(ctx: Ctx, mailbox: string, sub: string, grant: AccessGrant): number {
    const q = ctx.url.searchParams;
    const scoped = (scope: string) => grant.scopes.includes(scope);
    if (sub === '/messages' && ctx.method === 'POST') {
      if (!scoped('ZohoMail.messages.CREATE'))
        return json(ctx.res, 403, { data: { errorCode: 'INVALID_SCOPE' } });
      const body = JSON.parse(ctx.bodyText) as {
        fromAddress?: string;
        toAddress?: string;
        ccAddress?: string;
        subject?: string;
        content?: string;
      };
      const split = (v?: string) =>
        (v ?? '')
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
      const sent = this.add({
        provider: 'ZOHO',
        mailbox,
        folder: 'sent',
        threadId: null,
        inReplyTo: null,
        from: { address: mailbox, name: '' },
        fromHeader: body.fromAddress?.toLowerCase() ?? null,
        to: split(body.toAddress),
        cc: split(body.ccAddress),
        subject: body.subject ?? '',
        text: (body.content ?? '')
          .replace(/<[^<>]*>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim(),
        html: body.content ?? null,
      });
      return json(
        ctx.res,
        200,
        zohoJson({ status: { code: 200 }, data: { messageId: id(sent.id) } })
      );
    }
    if (!scoped('ZohoMail.messages.READ'))
      return json(ctx.res, 403, { data: { errorCode: 'INVALID_SCOPE' } });
    if (sub === '/folders') {
      return json(
        ctx.res,
        200,
        zohoJson({
          data: [
            {
              folderId: id(this.folderId(mailbox, 'inbox')),
              folderType: 'Inbox',
              folderName: 'Inbox',
            },
            {
              folderId: id(this.folderId(mailbox, 'sent')),
              folderType: 'Sent',
              folderName: 'Sent',
            },
          ],
        })
      );
    }
    if (sub === '/messages/view') {
      const folder = q.get('folderId') === this.folderId(mailbox, 'sent') ? 'sent' : 'inbox';
      const start = Math.max(1, Number(q.get('start') ?? 1));
      const limit = Number(q.get('limit') ?? 50);
      const rows = this.messages
        .filter((m) => m.mailbox === mailbox && m.folder === folder)
        .sort((a, b) => b.receivedAt - a.receivedAt || b.seq - a.seq);
      const page = rows.slice(start - 1, start - 1 + limit);
      return json(
        ctx.res,
        200,
        zohoJson({
          data: page.map((m) => ({
            messageId: id(m.id),
            ...(m.threadId ? { threadId: id(m.threadId) } : {}),
            fromAddress: m.from.address,
            sender: m.from.name || m.from.address,
            toAddress: m.to.join(','),
            ccAddress: m.cc.join(','),
            subject: m.subject,
            receivedTime: String(m.receivedAt),
            status: m.read ? '1' : '0',
            hasAttachment: '0',
          })),
        })
      );
    }
    const content = /^\/folders\/[^/]+\/messages\/([^/]+)\/(content|attachmentinfo)$/.exec(sub);
    if (content) {
      const message = this.messages.find((m) => m.id === content[1] && m.mailbox === mailbox);
      if (!message) return json(ctx.res, 404, { data: { errorCode: 'EXTRA_KEY_FOUND_IN_JSON' } });
      if (content[2] === 'attachmentinfo')
        return json(ctx.res, 200, { data: { attachments: [], inline: [] } });
      return json(ctx.res, 200, { data: { content: message.html ?? `<p>${message.text}</p>` } });
    }
    return json(ctx.res, 404, { data: { errorCode: 'URL_RULE_NOT_CONFIGURED' } });
  }

  private folderId(mailbox: string, folder: 'inbox' | 'sent'): string {
    const digest = createHash('sha256').update(`${mailbox}:${folder}`).digest('hex');
    return numericId('7', digest.slice(0, 16));
  }
}

interface Ctx {
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  path: string;
  method: string;
  bodyText: string;
  record: RequestRecord;
}

/** Client ids and secrets for a run: made up, built from parts, never secret-shaped in the repo. */
export function makeClients(): Record<ProviderId, FakeClient> {
  const one = (tag: string): FakeClient => ({
    clientId: `fake-${tag}-client-${randomId(6)}`,
    clientSecret: `fake-${tag}-${randomId(16)}`,
  });
  return { GMAIL: one('google'), MICROSOFT: one('microsoft'), ZOHO: one('zoho') };
}
