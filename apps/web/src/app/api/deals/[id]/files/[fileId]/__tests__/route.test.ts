/**
 * PG-074: GET /api/deals/:id/files/:fileId is the target of the Open link on a deal file. It asks
 * the API (as the signed-in user) for a short-lived signed URL and redirects to it, so the link
 * works as a plain navigation and the browser never has to open a tab after an async call.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mockGetAccessToken = vi.hoisted(() => vi.fn());
const mockQuery = vi.hoisted(() => vi.fn());
const mockCaller = vi.hoisted(() => vi.fn());

vi.mock('@/lib/trpc-server', () => ({
  getAccessToken: mockGetAccessToken,
  createCallerFromToken: mockCaller,
}));

import { GET } from '../route';

const DEAL = 'cmj0000000000000000000001';
const FILE = 'cmj0000000000000000000f01';
const params = (id = DEAL, fileId = FILE) => ({ params: Promise.resolve({ id, fileId }) });
const request = () => new Request(`https://app.example.invalid/api/deals/${DEAL}/files/${FILE}`);

const trpcError = (code: string) => Object.assign(new Error(code), { data: { code } });

describe('GET /api/deals/[id]/files/[fileId]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAccessToken.mockResolvedValue('token-1');
    mockCaller.mockResolvedValue({ opportunity: { fileUrl: { query: mockQuery } } });
    mockQuery.mockResolvedValue({ url: 'https://storage.example.invalid/signed?t=1' });
  });

  it('redirects to the signed URL the API gives for this deal and file', async () => {
    const response = await GET(request(), params());

    expect(mockCaller).toHaveBeenCalledWith('token-1');
    expect(mockQuery).toHaveBeenCalledWith({ opportunityId: DEAL, fileId: FILE });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://storage.example.invalid/signed?t=1');
    // a signed link must not be cached or leak through a referrer
    expect(response.headers.get('cache-control')).toMatch(/no-store/);
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('answers 401 without a signed-in user, and asks the API for nothing', async () => {
    mockGetAccessToken.mockResolvedValue(null);
    const response = await GET(request(), params());
    expect(response.status).toBe(401);
    expect(mockQuery).not.toHaveBeenCalled();
  });

  it.each([
    ['NOT_FOUND', 404],
    ['FORBIDDEN', 403],
    ['UNAUTHORIZED', 401],
    ['BAD_REQUEST', 404],
  ])('turns the API answer %s into %i, with no redirect', async (code, status) => {
    mockQuery.mockRejectedValue(trpcError(code));
    const response = await GET(request(), params());
    expect(response.status).toBe(status);
    expect(response.headers.get('location')).toBeNull();
  });

  it('answers 502 when the API cannot be reached', async () => {
    mockQuery.mockRejectedValue(new Error('fetch failed'));
    const response = await GET(request(), params());
    expect(response.status).toBe(502);
  });

  it('refuses to redirect to anything but https', async () => {
    mockQuery.mockResolvedValue({ url: 'javascript:alert(1)' });
    const response = await GET(request(), params());
    expect(response.status).toBe(502);
    expect(response.headers.get('location')).toBeNull();
  });
});
