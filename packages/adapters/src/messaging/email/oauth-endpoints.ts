/**
 * Base-URL overrides for the Google, Microsoft and Zoho OAuth and mail API endpoints (MVP-001).
 *
 * Off by default: with none of the variables set every URL is the provider's own, so production
 * behaviour does not change. They exist so a local fake identity provider (or a test) can stand in
 * for a provider. An override must be https, or http on a loopback host; anything else is ignored
 * and the real endpoint is used, so a typo can never send a token to an arbitrary host.
 *
 * Variables (each a base URL, no query string):
 * - EMAIL_OAUTH_GOOGLE_BASE_URL: serves /o/oauth2/v2/auth, /token, /revoke, /v1/userinfo and
 *   /gmail/v1/users/me
 * - EMAIL_OAUTH_MICROSOFT_LOGIN_BASE_URL: serves /common/oauth2/v2.0/{authorize,token}
 * - EMAIL_OAUTH_MICROSOFT_GRAPH_BASE_URL: serves /v1.0/me/...
 * - EMAIL_OAUTH_ZOHO_ACCOUNTS_BASE_URL and EMAIL_OAUTH_ZOHO_MAIL_BASE_URL: both needed together;
 *   they act as one extra Zoho data centre and the default one for new connections
 */

export type EndpointEnv = Readonly<Record<string, string | undefined>>;

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/** A usable override as `origin + path` without a trailing slash, or null. */
export function endpointOverride(env: EndpointEnv, name: string): string | null {
  const raw = env[name]?.trim();
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const secure = url.protocol === 'https:';
  const loopback = url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname);
  if (!secure && !loopback) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  const path = url.pathname.endsWith('/') ? url.pathname.slice(0, -1) : url.pathname;
  return `${url.origin}${path}`;
}

export interface GoogleEndpoints {
  authorize: string;
  token: string;
  revoke: string;
  userinfo: string;
  gmailApi: string;
}

export function googleEndpoints(env: EndpointEnv = process.env): GoogleEndpoints {
  const base = endpointOverride(env, 'EMAIL_OAUTH_GOOGLE_BASE_URL');
  if (base) {
    return {
      authorize: `${base}/o/oauth2/v2/auth`,
      token: `${base}/token`,
      revoke: `${base}/revoke`,
      userinfo: `${base}/v1/userinfo`,
      gmailApi: `${base}/gmail/v1/users/me`,
    };
  }
  return {
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    revoke: 'https://oauth2.googleapis.com/revoke',
    userinfo: 'https://openidconnect.googleapis.com/v1/userinfo',
    gmailApi: 'https://gmail.googleapis.com/gmail/v1/users/me',
  };
}

export interface MicrosoftEndpoints {
  /** `…/common/oauth2/v2.0`: append `/authorize` or `/token`. */
  authority: string;
  /** `…/v1.0/me`. */
  graphMe: string;
  /** The origin the Graph token may be sent to. */
  graphOrigin: string;
}

export function microsoftEndpoints(env: EndpointEnv = process.env): MicrosoftEndpoints {
  const login = endpointOverride(env, 'EMAIL_OAUTH_MICROSOFT_LOGIN_BASE_URL');
  const graph = endpointOverride(env, 'EMAIL_OAUTH_MICROSOFT_GRAPH_BASE_URL');
  const graphBase = graph ?? 'https://graph.microsoft.com';
  return {
    authority: `${login ?? 'https://login.microsoftonline.com'}/common/oauth2/v2.0`,
    graphMe: `${graphBase}/v1.0/me`,
    graphOrigin: new URL(graphBase).origin,
  };
}

/** True for a URL on Graph's own origin (or the override): the only place the token may go. */
export function isGraphOriginUrl(url: string, env: EndpointEnv = process.env): boolean {
  try {
    return new URL(url).origin === microsoftEndpoints(env).graphOrigin;
  } catch {
    return false;
  }
}

/** The Zoho override as `host[:port]` pairs plus scheme, or null unless both bases are valid. */
export function zohoEndpointOverride(
  env: EndpointEnv = process.env
): { scheme: 'http' | 'https'; accounts: string; mail: string } | null {
  const accounts = endpointOverride(env, 'EMAIL_OAUTH_ZOHO_ACCOUNTS_BASE_URL');
  const mail = endpointOverride(env, 'EMAIL_OAUTH_ZOHO_MAIL_BASE_URL');
  if (!accounts || !mail) return null;
  const a = new URL(accounts);
  const m = new URL(mail);
  if (a.protocol !== m.protocol || a.pathname !== '/' || m.pathname !== '/') return null;
  return { scheme: a.protocol === 'http:' ? 'http' : 'https', accounts: a.host, mail: m.host };
}
