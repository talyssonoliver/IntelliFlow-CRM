import { createCallerFromToken, getAccessToken } from '@/lib/trpc-server';

/**
 * Opens a deal file (PG-074).
 *
 * GET /api/deals/:id/files/:fileId is the target of the Open link on a deal file. It asks the API,
 * as the signed-in user, for a short-lived signed URL (`opportunity.fileUrl`: the API checks the
 * tenant, the deal and the user's access to the document) and redirects to it. Being a plain link
 * navigation, it keeps the click's user activation, so no browser blocks the new tab.
 *
 * Reading the access token (a cookie) makes this handler dynamic, and only this handler: no layout
 * or page reads it, and nothing here uses force-dynamic.
 */
type RouteContext = { params: Promise<{ id: string; fileId: string }> };

const NO_STORE = { 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' };

function refuse(status: number, message: string): Response {
  return new Response(message, { status, headers: NO_STORE });
}

/** The tRPC error code the API answered with, when it answered. */
function apiErrorCode(error: unknown): string | undefined {
  const data = (error as { data?: { code?: unknown } } | null)?.data;
  return typeof data?.code === 'string' ? data.code : undefined;
}

const STATUS_BY_CODE: Record<string, number> = {
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  // a malformed id is a file that does not exist as far as the user can tell
  BAD_REQUEST: 404,
};

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Where a signed URL may send the browser: https anywhere. Plain http only to this machine's own
 * storage (the local Supabase at http://127.0.0.1:54321), and never in production.
 */
function isFollowable(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol === 'https:') return true;
  return (
    url.protocol === 'http:' &&
    process.env.NODE_ENV !== 'production' &&
    url.username === '' &&
    url.password === '' &&
    LOOPBACK_HOSTS.has(url.hostname)
  );
}

export async function GET(_request: Request, { params }: RouteContext): Promise<Response> {
  const { id, fileId } = await params;

  const token = await getAccessToken();
  if (!token) return refuse(401, 'Sign in to open this file.');

  let url: string;
  try {
    const caller = await createCallerFromToken(token);
    ({ url } = await caller.opportunity.fileUrl.query({ opportunityId: id, fileId }));
  } catch (error) {
    const code = apiErrorCode(error);
    const status = code ? STATUS_BY_CODE[code] : undefined;
    return status ? refuse(status, 'This file cannot be opened.') : refuse(502, 'Try again.');
  }

  if (!isFollowable(url)) return refuse(502, 'Try again.');
  return new Response(null, { status: 302, headers: { ...NO_STORE, Location: url } });
}
