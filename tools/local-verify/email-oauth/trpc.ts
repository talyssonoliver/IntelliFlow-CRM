/**
 * tRPC calls over HTTP as a made-up user (the API takes plain JSON, no transformer, and a Bearer
 * token). Test tooling only.
 */

interface Caller {
  accessToken: string;
}

interface TrpcBody<T> {
  result?: { data?: T };
  error?: { message?: string };
}

async function unwrap<T>(procedure: string, response: Response): Promise<T> {
  const body = (await response.json()) as TrpcBody<T>;
  if (!response.ok || body.result === undefined) {
    throw new Error(
      `${procedure} failed (${String(response.status)}): ${body.error?.message ?? 'no detail'}`
    );
  }
  return body.result.data as T;
}

/** A tRPC mutation as the user. */
export async function trpcMutation<T>(
  apiUrl: string,
  user: Caller,
  procedure: string,
  input: unknown
): Promise<T> {
  const response = await fetch(`${apiUrl}/api/trpc/${procedure}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${user.accessToken}` },
    body: JSON.stringify(input),
  });
  return unwrap<T>(procedure, response);
}

/** A tRPC query as the user; the input rides in the query string. */
export async function trpcQuery<T>(
  apiUrl: string,
  user: Caller,
  procedure: string,
  input?: unknown
): Promise<T> {
  const query = input === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(input))}`;
  const response = await fetch(`${apiUrl}/api/trpc/${procedure}${query}`, {
    headers: { Authorization: `Bearer ${user.accessToken}` },
  });
  return unwrap<T>(procedure, response);
}
