import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ActivityFeedService } from '../ActivityFeedService';
import type { ActivityFeedRepositoryPort } from '../../ports/repositories/ActivityFeedRepositoryPort';
import type { CachePort } from '../../ports/external/CachePort';
import {
  NOOP_ACTIVITY_FEED_TELEMETRY,
  type ActivityFeedTelemetryEvent,
  type ActivityFeedTelemetryPort,
} from '../ActivityFeedTelemetry';

// IFC-204: the service reports whether each feed or stats call was served from the cache.

const TENANT = 'tenant-telemetry';

describe('ActivityFeedService cache telemetry (IFC-204)', () => {
  let repo: Record<keyof ActivityFeedRepositoryPort, ReturnType<typeof vi.fn>>;
  let cache: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
  let events: ActivityFeedTelemetryEvent[];
  let telemetry: ActivityFeedTelemetryPort;
  let service: ActivityFeedService;

  beforeEach(() => {
    repo = {
      getUnifiedFeed: vi.fn().mockResolvedValue([]),
      getEntityFeed: vi.fn().mockResolvedValue([]),
      searchFeed: vi.fn().mockResolvedValue([]),
      getStats: vi.fn().mockResolvedValue({ total: 0, byType: [], bySource: [], byEntityType: [] }),
    } as never;
    cache = { get: vi.fn().mockResolvedValue(null), set: vi.fn().mockResolvedValue(undefined) };
    events = [];
    telemetry = { record: (e) => events.push(e) };
    service = new ActivityFeedService(
      repo as unknown as ActivityFeedRepositoryPort,
      cache as unknown as CachePort,
      telemetry
    );
  });

  it('records a miss for a cacheable first page that was not cached', async () => {
    await service.getUnifiedFeed(TENANT, 20, null, {});

    expect(events).toEqual([
      { event: 'activity_feed.cache', tenantId: TENANT, operation: 'unified', cache: 'miss' },
    ]);
  });

  it('records a hit when the first page comes from the cache', async () => {
    cache.get.mockResolvedValue({ items: [], nextCursor: null, hasMore: false });

    await service.getUnifiedFeed(TENANT, 20, null, {});

    expect(events).toEqual([
      { event: 'activity_feed.cache', tenantId: TENANT, operation: 'unified', cache: 'hit' },
    ]);
    expect(repo.getUnifiedFeed).not.toHaveBeenCalled();
  });

  it('records a bypass for a filtered feed, which is never cached', async () => {
    await service.getUnifiedFeed(TENANT, 20, null, { types: ['EMAIL'] });

    expect(events[0]).toMatchObject({ operation: 'unified', cache: 'bypass' });
  });

  it('records a bypass for the entity feed and for search', async () => {
    await service.getEntityFeed(TENANT, 'LEAD', 'lead-1', 20, null);
    await service.search(TENANT, 'needle', 20, null, {});

    expect(
      events.map((e) => [(e as { operation: string }).operation, (e as { cache: string }).cache])
    ).toEqual([
      ['entity', 'bypass'],
      ['search', 'bypass'],
    ]);
    expect(JSON.stringify(events)).not.toContain('needle');
    expect(JSON.stringify(events)).not.toContain('lead-1');
  });

  it('records a miss then a hit for stats', async () => {
    await service.getStats(TENANT, '7d');
    cache.get.mockResolvedValue({ timeWindow: '7d', total: 0 });
    await service.getStats(TENANT, '7d');

    expect(events.map((e) => (e as { cache: string }).cache)).toEqual(['miss', 'hit']);
    expect(events.every((e) => (e as { operation: string }).operation === 'stats')).toBe(true);
  });

  it('works without a telemetry sink and survives a throwing one', async () => {
    const bare = new ActivityFeedService(
      repo as unknown as ActivityFeedRepositoryPort,
      cache as unknown as CachePort
    );
    await expect(bare.getUnifiedFeed(TENANT, 20, null, {})).resolves.toMatchObject({ items: [] });

    const broken = new ActivityFeedService(
      repo as unknown as ActivityFeedRepositoryPort,
      cache as unknown as CachePort,
      {
        record: () => {
          throw new Error('sink broke');
        },
      }
    );
    await expect(broken.getUnifiedFeed(TENANT, 20, null, {})).resolves.toMatchObject({ items: [] });
  });

  it('offers a no-op sink that accepts any event and returns nothing', () => {
    expect(
      NOOP_ACTIVITY_FEED_TELEMETRY.record({
        event: 'activity_feed.cache',
        tenantId: TENANT,
        operation: 'unified',
        cache: 'hit',
      })
    ).toBeUndefined();
  });
});
