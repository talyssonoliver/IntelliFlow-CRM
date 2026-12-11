import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  endpointOverride,
  googleEndpoints,
  isGraphOriginUrl,
  microsoftEndpoints,
  zohoEndpointOverride,
} from '../oauth-endpoints';
import { OAuthMailboxClient } from '../oauth-mailbox';
import { ZohoMailboxClient, zohoDataCentreByMailHost } from '../zoho-mailbox';

const config = {
  clientId: 'client-id',
  clientSecret: 'y'.repeat(16),
  redirectUri: 'https://app.example.invalid/email/oauth/callback',
};

describe('endpointOverride', () => {
  it('is null when unset, blank or not a URL', () => {
    expect(endpointOverride({}, 'X')).toBeNull();
    expect(endpointOverride({ X: '  ' }, 'X')).toBeNull();
    expect(endpointOverride({ X: 'not a url' }, 'X')).toBeNull();
  });

  it('takes https and loopback http, dropping the trailing slash', () => {
    expect(endpointOverride({ X: 'https://idp.example.invalid/' }, 'X')).toBe(
      'https://idp.example.invalid'
    );
    expect(endpointOverride({ X: 'http://localhost:4010/base/' }, 'X')).toBe(
      'http://localhost:4010/base'
    );
    expect(endpointOverride({ X: 'http://127.0.0.1:4010' }, 'X')).toBe('http://127.0.0.1:4010');
  });

  it('refuses plain http on other hosts, credentials, queries and other schemes', () => {
    expect(endpointOverride({ X: 'http://idp.example.invalid' }, 'X')).toBeNull();
    expect(
      endpointOverride({ X: ['https://', 'u', ':', 'p', '@idp.example.invalid'].join('') }, 'X')
    ).toBeNull();
    expect(endpointOverride({ X: 'https://idp.example.invalid/?a=1' }, 'X')).toBeNull();
    expect(endpointOverride({ X: 'ftp://localhost' }, 'X')).toBeNull();
  });
});

describe('defaults (nothing set)', () => {
  it('keeps the providers own hosts', () => {
    expect(googleEndpoints({})).toEqual({
      authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
      token: 'https://oauth2.googleapis.com/token',
      revoke: 'https://oauth2.googleapis.com/revoke',
      userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
      gmailApi: 'https://gmail.googleapis.com/gmail/v1/users/me',
    });
    expect(microsoftEndpoints({})).toEqual({
      authority: 'https://login.microsoftonline.com/common/oauth2/v2.0',
      graphMe: 'https://graph.microsoft.com/v1.0/me',
      graphOrigin: 'https://graph.microsoft.com',
    });
    expect(zohoEndpointOverride({})).toBeNull();
  });

  it('only trusts Graph itself for the Graph token', () => {
    expect(isGraphOriginUrl('https://graph.microsoft.com/v1.0/me/messages', {})).toBe(true);
    expect(isGraphOriginUrl('https://graph.microsoft.com.evil.example.invalid/x', {})).toBe(false);
    expect(isGraphOriginUrl('http://graph.microsoft.com/v1.0/me', {})).toBe(false);
    expect(isGraphOriginUrl('nonsense', {})).toBe(false);
  });
});

describe('overrides', () => {
  it('moves every Google URL under one base', () => {
    expect(googleEndpoints({ EMAIL_OAUTH_GOOGLE_BASE_URL: 'http://localhost:4010' })).toEqual({
      authorize: 'http://localhost:4010/o/oauth2/v2/auth',
      token: 'http://localhost:4010/token',
      revoke: 'http://localhost:4010/revoke',
      userinfo: 'http://localhost:4010/v1/userinfo',
      gmailApi: 'http://localhost:4010/gmail/v1/users/me',
    });
  });

  it('moves Microsoft login and Graph independently, and trusts the overridden Graph origin', () => {
    const env = {
      EMAIL_OAUTH_MICROSOFT_LOGIN_BASE_URL: 'http://localhost:4011',
      EMAIL_OAUTH_MICROSOFT_GRAPH_BASE_URL: 'http://localhost:4012',
    };
    expect(microsoftEndpoints(env)).toMatchObject({
      authority: 'http://localhost:4011/common/oauth2/v2.0',
      graphMe: 'http://localhost:4012/v1.0/me',
    });
    expect(isGraphOriginUrl('http://localhost:4012/v1.0/me/messages', env)).toBe(true);
    expect(isGraphOriginUrl('https://graph.microsoft.com/v1.0/me', env)).toBe(false);
  });

  it('needs both Zoho bases, on the same scheme and with no path', () => {
    const accounts = 'EMAIL_OAUTH_ZOHO_ACCOUNTS_BASE_URL';
    const mail = 'EMAIL_OAUTH_ZOHO_MAIL_BASE_URL';
    expect(zohoEndpointOverride({ [accounts]: 'http://localhost:4013' })).toBeNull();
    expect(
      zohoEndpointOverride({
        [accounts]: 'http://localhost:4013',
        [mail]: 'https://localhost:4014',
      })
    ).toBeNull();
    expect(
      zohoEndpointOverride({
        [accounts]: 'http://localhost:4013/a',
        [mail]: 'http://localhost:4014',
      })
    ).toBeNull();
    expect(
      zohoEndpointOverride({ [accounts]: 'http://localhost:4013', [mail]: 'http://localhost:4014' })
    ).toEqual({ scheme: 'http', accounts: 'localhost:4013', mail: 'localhost:4014' });
  });
});

describe('the clients honour the overrides', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('builds the Google consent URL and calls the token endpoint on the fake provider', async () => {
    vi.stubEnv('EMAIL_OAUTH_GOOGLE_BASE_URL', 'http://localhost:4010');
    const client = new OAuthMailboxClient('GMAIL', config);
    const url = new URL(client.authorizationUrl({ state: 's', codeChallenge: 'c' }));
    expect(url.origin + url.pathname).toBe('http://localhost:4010/o/oauth2/v2/auth');

    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 60 }))
    );
    await client.exchangeCode('code', 'v'.repeat(43), new Date());
    expect(fetchMock.mock.calls[0]![0]).toBe('http://localhost:4010/token');
  });

  it('builds the Microsoft consent URL on the fake login host', () => {
    vi.stubEnv('EMAIL_OAUTH_MICROSOFT_LOGIN_BASE_URL', 'http://localhost:4011');
    const url = new URL(
      new OAuthMailboxClient('MICROSOFT', config).authorizationUrl({
        state: 's',
        codeChallenge: 'c',
      })
    );
    expect(url.origin + url.pathname).toBe('http://localhost:4011/common/oauth2/v2.0/authorize');
  });

  it('uses the real hosts again when the variable is unset', () => {
    const url = new URL(
      new OAuthMailboxClient('GMAIL', config).authorizationUrl({ state: 's', codeChallenge: 'c' })
    );
    expect(url.origin).toBe('https://accounts.google.com');
  });

  it('sends Zoho consent and token calls to the fake provider and stores its mail host', async () => {
    vi.stubEnv('EMAIL_OAUTH_ZOHO_ACCOUNTS_BASE_URL', 'http://localhost:4013');
    vi.stubEnv('EMAIL_OAUTH_ZOHO_MAIL_BASE_URL', 'http://localhost:4014');
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 60 }))
    );
    const client = new ZohoMailboxClient(config, fetchImpl as unknown as typeof fetch);

    const consent = new URL(client.authorizationUrl({ state: 's', codeChallenge: 'c' }));
    expect(consent.origin + consent.pathname).toBe('http://localhost:4013/oauth/v2/auth');

    const tokens = await client.exchangeCode('code', 'v', new Date(), null);
    expect(fetchImpl.mock.calls[0]![0]).toBe('http://localhost:4013/oauth/v2/token');
    expect(tokens.mailHost).toBe('localhost:4014');
    expect(zohoDataCentreByMailHost('localhost:4014')?.location).toBe('override');
  });

  it('does not know the fake Zoho host unless the override is set', () => {
    expect(zohoDataCentreByMailHost('localhost:4014')).toBeNull();
  });
});
