/** The tRPC helpers of the MVP-001 run, against a stubbed fetch. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { trpcMutation, trpcQuery } from '../trpc';

const user = { accessToken: 'token-value' };

function answer(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('trpcMutation', () => {
  it('posts the input as JSON with the bearer token and returns the data', async () => {
    const fetchMock = vi.fn().mockResolvedValue(answer(200, { result: { data: { id: 'x1' } } }));
    vi.stubGlobal('fetch', fetchMock);
    const data = await trpcMutation<{ id: string }>('http://api.test', user, 'lead.create', {
      a: 1,
    });
    expect(data).toEqual({ id: 'x1' });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://api.test/api/trpc/lead.create');
    expect(init.method).toBe('POST');
    expect(init.headers.Authorization).toBe('Bearer token-value');
    expect(init.body).toBe('{"a":1}');
  });

  it('throws with the server message when the call fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(answer(403, { error: { message: 'not allowed' } }))
    );
    await expect(trpcMutation('http://api.test', user, 'x.y', {})).rejects.toThrow(
      'x.y failed (403): not allowed'
    );
  });
});

describe('trpcQuery', () => {
  it('puts the input in the query string', async () => {
    const fetchMock = vi.fn().mockResolvedValue(answer(200, { result: { data: [1, 2] } }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await trpcQuery<number[]>('http://api.test', user, 'email.list', { q: 'a b' })).toEqual([
      1, 2,
    ]);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      `http://api.test/api/trpc/email.list?input=${encodeURIComponent('{"q":"a b"}')}`
    );
  });

  it('sends no query string without an input', async () => {
    const fetchMock = vi.fn().mockResolvedValue(answer(200, { result: { data: null } }));
    vi.stubGlobal('fetch', fetchMock);
    await trpcQuery('http://api.test', user, 'emailMailbox.getMine');
    expect(fetchMock.mock.calls[0]![0]).toBe('http://api.test/api/trpc/emailMailbox.getMine');
  });

  it('reports "no detail" when the body has no error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(answer(200, {})));
    await expect(trpcQuery('http://api.test', user, 'p.q')).rejects.toThrow(
      'p.q failed (200): no detail'
    );
  });
});
