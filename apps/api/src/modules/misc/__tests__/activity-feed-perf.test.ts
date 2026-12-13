import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createTestContext, TEST_UUIDS } from '../../../test/setup';

// IFC-204: activity feed performance observability.
// The logger is mocked at the module the api logs through; performance.now is pinned.
const apiLog = vi.hoisted(() => vi.fn());
vi.mock('../../../tracing/logger', () => ({ apiLog }));

import { activityFeedRouter } from '../activity-feed.router';
import {
  ACTIVITY_FEED_SLOW_MS,
  createActivityFeedTelemetry,
  recordProcedureTiming,
} from '../activity-feed-telemetry';

const EMPTY_PAGE = { items: [], nextCursor: null, hasMore: false };
const STATS = {
  timeWindow: '7d',
  windowStart: null,
  windowEnd: new Date('2026-12-10T00:00:00Z'),
  total: 3,
  byType: [],
  bySource: [],
  byEntityType: [],
};

/** The feed records only: the request middleware logs through the same mocked apiLog. */
const feedLogs = () =>
  apiLog.mock.calls.filter(
    (call) => typeof call[1]?.event === 'string' && call[1].event.startsWith('activity_feed.')
  );
const isFeedRecord = (record: { event?: unknown }) =>
  typeof record?.event === 'string' && record.event.startsWith('activity_feed.');

/** performance.now returns `start`, then `start + elapsed` on the next call. */
function pinClock(elapsedMs: number, start = 1000) {
  const spy = vi.spyOn(performance, 'now');
  spy.mockReturnValueOnce(start).mockReturnValueOnce(start + elapsedMs);
  return spy;
}

describe('activityFeedRouter queryDurationMs and structured logging (IFC-204)', () => {
  let service: Record<
    'getUnifiedFeed' | 'getEntityFeed' | 'getStats' | 'search',
    ReturnType<typeof vi.fn>
  >;
  let consoleWarn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    apiLog.mockReset();
    service = {
      getUnifiedFeed: vi.fn().mockResolvedValue({ ...EMPTY_PAGE }),
      getEntityFeed: vi.fn().mockResolvedValue({ ...EMPTY_PAGE }),
      getStats: vi.fn().mockResolvedValue({ ...STATS }),
      search: vi.fn().mockResolvedValue({ ...EMPTY_PAGE }),
    };
    consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function caller() {
    const ctx = createTestContext();
    ctx.container = { ...ctx.container, activityFeedService: service } as never;
    return activityFeedRouter.createCaller(ctx);
  }

  it('returns queryDurationMs from getUnifiedFeed', async () => {
    pinClock(42.5);

    const result = await caller().getUnifiedFeed({ limit: 10 });

    expect(result.queryDurationMs).toBe(42.5);
    expect(result.items).toEqual([]);
  });

  it('returns queryDurationMs from getEntityFeed', async () => {
    pinClock(17.25);

    const result = await caller().getEntityFeed({
      entityType: 'LEAD',
      entityId: TEST_UUIDS.lead1,
      limit: 10,
    });

    expect(result.queryDurationMs).toBe(17.25);
  });

  it('returns queryDurationMs from getStats', async () => {
    pinClock(8);

    const result = await caller().getStats({});

    expect(result.queryDurationMs).toBe(8);
    expect(result.total).toBe(3);
  });

  it('returns queryDurationMs from search', async () => {
    pinClock(61.75);

    const result = await caller().search({ query: 'renewal', limit: 10 });

    expect(result.queryDurationMs).toBe(61.75);
  });

  it('rounds queryDurationMs to two decimals', async () => {
    pinClock(12.34567);

    const result = await caller().getUnifiedFeed({ limit: 10 });

    expect(result.queryDurationMs).toBe(12.35);
  });

  it('does not change the object the service returned (a cached page stays clean)', async () => {
    const cached = { ...EMPTY_PAGE };
    service.getUnifiedFeed.mockResolvedValue(cached);
    pinClock(5);

    await caller().getUnifiedFeed({ limit: 10 });

    expect(cached).not.toHaveProperty('queryDurationMs');
  });

  it('logs one structured procedure record with the tenant id and the duration', async () => {
    pinClock(42.5);

    await caller().getUnifiedFeed({ limit: 10 });

    expect(feedLogs()).toHaveLength(1);
    expect(apiLog).toHaveBeenCalledWith(
      'info',
      {
        event: 'activity_feed.procedure',
        procedure: 'getUnifiedFeed',
        tenantId: TEST_UUIDS.tenant,
        queryDurationMs: 42.5,
        itemCount: 0,
        slow: false,
      },
      'activity feed procedure completed'
    );
  });

  it('logs at warn with slow=true above 500 ms, and never through console', async () => {
    pinClock(ACTIVITY_FEED_SLOW_MS + 0.5);

    await caller().getUnifiedFeed({ limit: 10 });

    expect(apiLog).toHaveBeenCalledWith(
      'warn',
      expect.objectContaining({ procedure: 'getUnifiedFeed', slow: true }),
      expect.any(String)
    );
    expect(consoleWarn).not.toHaveBeenCalled();
  });

  it('does not call a call of exactly 500 ms slow', async () => {
    pinClock(ACTIVITY_FEED_SLOW_MS);

    await caller().search({ query: 'x', limit: 5 });

    expect(apiLog).toHaveBeenCalledWith(
      'info',
      expect.objectContaining({ slow: false }),
      expect.any(String)
    );
  });

  it('keeps the 200 ms budget for getStats', async () => {
    pinClock(250);

    await caller().getStats({});

    expect(apiLog).toHaveBeenCalledWith(
      'warn',
      expect.objectContaining({ procedure: 'getStats', slow: true }),
      expect.any(String)
    );
  });

  it('carries no personal data: no search text, entity id, actor, email or item content', async () => {
    service.search.mockResolvedValue({
      items: [
        {
          id: 'lead_1',
          title: 'Spoke to Grace Hopper',
          description: 'grace@example.invalid',
          actor: { id: 'u1', name: 'Grace Hopper' },
        },
      ],
      nextCursor: null,
      hasMore: false,
    });
    pinClock(10);

    await caller().search({ query: 'grace-hopper-secret', limit: 10 });
    await caller().getEntityFeed({ entityType: 'LEAD', entityId: TEST_UUIDS.lead1, limit: 10 });

    const logged = JSON.stringify(feedLogs());
    expect(logged).not.toContain('grace-hopper-secret');
    expect(logged).not.toContain('Grace');
    expect(logged).not.toContain('example.invalid');
    expect(logged).not.toContain(TEST_UUIDS.lead1);
    expect(logged).not.toContain(TEST_UUIDS.user1);
    expect(logged).toContain(TEST_UUIDS.tenant);
  });

  it('still answers when the logger throws', async () => {
    apiLog.mockImplementation((_level: string, record: { event?: unknown }) => {
      if (isFeedRecord(record)) throw new Error('log sink down');
    });
    pinClock(3);

    await expect(caller().getUnifiedFeed({ limit: 10 })).resolves.toMatchObject({
      queryDurationMs: 3,
    });
  });

  it('does not time or log a failed call as a success', async () => {
    service.getUnifiedFeed.mockRejectedValue(new Error('db down'));

    await expect(caller().getUnifiedFeed({ limit: 10 })).rejects.toThrow('db down');

    expect(feedLogs()).toHaveLength(0);
  });
});

describe('recordProcedureTiming', () => {
  beforeEach(() => apiLog.mockReset());

  it('omits itemCount when the result has no items (stats)', () => {
    recordProcedureTiming({ procedure: 'getStats', tenantId: 't-1', queryDurationMs: 4 });

    const record = apiLog.mock.calls[0][1];
    expect(record).not.toHaveProperty('itemCount');
    expect(record).toMatchObject({ tenantId: 't-1', queryDurationMs: 4, slow: false });
  });

  it('writes only whitelisted fields even if a caller passes more', () => {
    recordProcedureTiming({
      procedure: 'search',
      tenantId: 't-1',
      queryDurationMs: 4,
      itemCount: 2,
      query: 'leak',
      email: 'leak@example.invalid',
    } as never);

    expect(Object.keys(apiLog.mock.calls[0][1]).sort()).toEqual(
      ['event', 'itemCount', 'procedure', 'queryDurationMs', 'slow', 'tenantId'].sort()
    );
  });
});

describe('createActivityFeedTelemetry (repository and service events)', () => {
  beforeEach(() => apiLog.mockReset());

  it('logs a source query record with tenant, source, duration and row count', () => {
    createActivityFeedTelemetry().record({
      event: 'activity_feed.source_query',
      tenantId: 't-1',
      operation: 'unified',
      source: 'LEAD_ACTIVITY',
      durationMs: 20,
      rowCount: 7,
      ok: true,
    });

    expect(apiLog).toHaveBeenCalledWith(
      'info',
      {
        event: 'activity_feed.source_query',
        tenantId: 't-1',
        operation: 'unified',
        source: 'LEAD_ACTIVITY',
        durationMs: 20,
        rowCount: 7,
        ok: true,
      },
      'activity feed source query'
    );
  });

  it('logs a failed query at warn', () => {
    createActivityFeedTelemetry().record({
      event: 'activity_feed.query',
      tenantId: 't-1',
      operation: 'stats',
      durationMs: 9,
      sourceCount: 4,
      itemCount: 0,
      ok: false,
    });

    expect(apiLog).toHaveBeenCalledWith(
      'warn',
      expect.objectContaining({ ok: false }),
      expect.any(String)
    );
  });

  it('logs the cache outcome', () => {
    createActivityFeedTelemetry().record({
      event: 'activity_feed.cache',
      tenantId: 't-1',
      operation: 'unified',
      cache: 'hit',
    });

    expect(apiLog).toHaveBeenCalledWith(
      'info',
      { event: 'activity_feed.cache', tenantId: 't-1', operation: 'unified', cache: 'hit' },
      'activity feed cache lookup'
    );
  });

  it('drops fields it does not know (no personal data can ride along)', () => {
    createActivityFeedTelemetry().record({
      event: 'activity_feed.cache',
      tenantId: 't-1',
      operation: 'search',
      cache: 'bypass',
      query: 'leak',
    } as never);

    expect(JSON.stringify(apiLog.mock.calls)).not.toContain('leak');
  });
});
