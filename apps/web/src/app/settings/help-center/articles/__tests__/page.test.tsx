/**
 * @vitest-environment node
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const getAccessTokenMock = vi.fn();
const createCallerFromTokenMock = vi.fn();
const fetchHelpArticlesFirstPageMock = vi.fn();

vi.mock('@/lib/trpc-server', () => ({
  getAccessToken: () => getAccessTokenMock(),
  createCallerFromToken: (token: string | null) => createCallerFromTokenMock(token),
}));

vi.mock('@/lib/cached-queries/help-article-queries', () => ({
  fetchHelpArticlesFirstPage: (token: string | null) => fetchHelpArticlesFirstPageMock(token),
}));

vi.mock('@/lib/shared/serialize-for-client', () => ({
  serializeForClient: <T,>(value: T) => value,
}));

// Named function components so React elements carry predictable `type.name`.
vi.mock('@/components/support/article-admin-list', () => ({
  ArticleAdminList: function ArticleAdminList() {
    return null;
  },
  ForbiddenSurface: function ForbiddenSurface() {
    return null;
  },
}));

vi.mock('@/components/support/article-analytics', () => ({
  ArticleAnalytics: function ArticleAnalytics() {
    return null;
  },
}));

type Node = { type?: { name?: string }; props?: { children?: unknown } & Record<string, unknown> };

/** Find the element whose component is named `name` anywhere in a returned React tree. */
function findByName(tree: unknown, name: string): Node | undefined {
  if (!tree || typeof tree !== 'object') return undefined;
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const found = findByName(child, name);
      if (found) return found;
    }
    return undefined;
  }
  const node = tree as Node;
  if (typeof node.type === 'function' && (node.type as { name?: string }).name === name) {
    return node;
  }
  return findByName(node.props?.children, name);
}

function makeCaller(role: string) {
  return {
    user: {
      getProfile: {
        query: vi.fn().mockResolvedValue({
          role,
          email: 'x@test.com',
          name: 'x',
          timezone: 'UTC',
          locale: 'en-GB',
        }),
      },
    },
  };
}

beforeEach(() => {
  getAccessTokenMock.mockReset();
  createCallerFromTokenMock.mockReset();
  fetchHelpArticlesFirstPageMock.mockReset();
});

describe('HelpArticleAdminListPage', () => {
  it('exports a default server component and Metadata with the admin title', async () => {
    const mod = await import('../page');
    expect(typeof mod.default).toBe('function');
    expect(mod.metadata).toBeDefined();
    expect(mod.metadata.title).toBe('Help Articles — Admin');
  });

  it('renders ArticleAdminList for ADMIN role with initialData from the prefetch', async () => {
    getAccessTokenMock.mockResolvedValue('tok-admin');
    createCallerFromTokenMock.mockResolvedValue(makeCaller('ADMIN'));
    const prefetched = { items: [{ id: 'a1' }], total: 1, page: 1, limit: 20, hasMore: false };
    fetchHelpArticlesFirstPageMock.mockResolvedValue(prefetched);

    const mod = await import('../page');
    const tree = await mod.default();
    const list = findByName(tree, 'ArticleAdminList');

    expect(list).toBeDefined();
    expect(list?.props?.role).toBe('ADMIN');
    expect(list?.props?.initialData).toEqual(prefetched);
    expect(fetchHelpArticlesFirstPageMock).toHaveBeenCalledWith('tok-admin');
  });

  it('renders ArticleAdminList for MANAGER role', async () => {
    getAccessTokenMock.mockResolvedValue('tok-mgr');
    createCallerFromTokenMock.mockResolvedValue(makeCaller('MANAGER'));
    fetchHelpArticlesFirstPageMock.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      limit: 20,
      hasMore: false,
    });
    const mod = await import('../page');
    const tree = await mod.default();
    const list = findByName(tree, 'ArticleAdminList');
    expect(list?.props?.role).toBe('MANAGER');
  });

  it('mounts the analytics dashboard under the article list for ADMIN and MANAGER', async () => {
    for (const role of ['ADMIN', 'MANAGER']) {
      getAccessTokenMock.mockResolvedValue('tok');
      createCallerFromTokenMock.mockResolvedValue(makeCaller(role));
      fetchHelpArticlesFirstPageMock.mockResolvedValue(null);
      const mod = await import('../page');
      const tree = await mod.default();
      expect(findByName(tree, 'ArticleAnalytics')).toBeDefined();
    }
  });

  it('does not mount the analytics dashboard for a USER, an anonymous visitor or a failed profile', async () => {
    const mod = await import('../page');

    getAccessTokenMock.mockResolvedValue('tok-user');
    createCallerFromTokenMock.mockResolvedValue(makeCaller('USER'));
    expect(findByName(await mod.default(), 'ArticleAnalytics')).toBeUndefined();

    getAccessTokenMock.mockResolvedValue(null);
    expect(findByName(await mod.default(), 'ArticleAnalytics')).toBeUndefined();

    getAccessTokenMock.mockResolvedValue('tok-bad');
    createCallerFromTokenMock.mockResolvedValue({
      user: { getProfile: { query: vi.fn().mockRejectedValue(new Error('UNAUTHORIZED')) } },
    });
    expect(findByName(await mod.default(), 'ArticleAnalytics')).toBeUndefined();
  });

  it('renders ForbiddenSurface for non-privileged USER role without issuing an articles tRPC call', async () => {
    getAccessTokenMock.mockResolvedValue('tok-user');
    createCallerFromTokenMock.mockResolvedValue(makeCaller('USER'));

    const mod = await import('../page');
    const result = (await mod.default()) as { type: { name: string } };

    expect(result.type.name).toBe('ForbiddenSurface');
    expect(fetchHelpArticlesFirstPageMock).not.toHaveBeenCalled();
  });

  it('renders ForbiddenSurface for anonymous (no access token)', async () => {
    getAccessTokenMock.mockResolvedValue(null);

    const mod = await import('../page');
    const result = (await mod.default()) as { type: { name: string } };

    expect(result.type.name).toBe('ForbiddenSurface');
    expect(createCallerFromTokenMock).not.toHaveBeenCalled();
    expect(fetchHelpArticlesFirstPageMock).not.toHaveBeenCalled();
  });

  it('renders ForbiddenSurface when user.getProfile fails (expired token, deleted user, etc.)', async () => {
    getAccessTokenMock.mockResolvedValue('tok-bad');
    createCallerFromTokenMock.mockResolvedValue({
      user: {
        getProfile: {
          query: vi.fn().mockRejectedValue(new Error('UNAUTHORIZED')),
        },
      },
    });

    const mod = await import('../page');
    const result = (await mod.default()) as { type: { name: string } };

    expect(result.type.name).toBe('ForbiddenSurface');
    expect(fetchHelpArticlesFirstPageMock).not.toHaveBeenCalled();
  });

  it('swallows prefetch errors and still renders ArticleAdminList with null initialData', async () => {
    getAccessTokenMock.mockResolvedValue('tok-admin');
    createCallerFromTokenMock.mockResolvedValue(makeCaller('ADMIN'));
    fetchHelpArticlesFirstPageMock.mockRejectedValue(new Error('network down'));

    const mod = await import('../page');
    const tree = await mod.default();
    const list = findByName(tree, 'ArticleAdminList');

    expect(list?.props?.role).toBe('ADMIN');
    expect(list?.props?.initialData).toBeNull();
    expect(findByName(tree, 'ArticleAnalytics')).toBeDefined();
  });
});
