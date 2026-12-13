import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PrismaActivityFeedRepository } from '../PrismaActivityFeedRepository';
import type { PrismaClient } from '@intelliflow/db';
import type {
  ActivityFeedTelemetryEvent,
  ActivityFeedTelemetryPort,
} from '@intelliflow/application';

// IFC-204: every source query in the repository is timed with performance.now() and reported
// through the telemetry port. The clock is faked, so each delay below is the exact duration.

const TENANT_ID = 'tenant-perf-test';

/** A findMany that answers after `ms` of (fake) time. */
function slowFindMany(ms: number, rows: unknown[] = []) {
  return vi
    .fn()
    .mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve(rows), ms)));
}

function createMockPrisma(delays: { lead?: number; contact?: number } = {}) {
  return {
    leadActivity: { findMany: slowFindMany(delays.lead ?? 0), count: vi.fn() },
    contactActivity: { findMany: slowFindMany(delays.contact ?? 0), count: vi.fn() },
    activityEvent: { findMany: slowFindMany(0), count: vi.fn() },
    ticketActivity: { findMany: slowFindMany(0), count: vi.fn() },
    emailRecord: { findMany: slowFindMany(0), count: vi.fn().mockResolvedValue(0) },
    callRecord: { findMany: slowFindMany(0), count: vi.fn().mockResolvedValue(0) },
    chatMessage: { findMany: slowFindMany(0), count: vi.fn().mockResolvedValue(0) },
    $queryRaw: vi
      .fn()
      .mockImplementation(() => new Promise((resolve) => setTimeout(() => resolve([]), 70))),
  };
}

function leadRow(id: string) {
  return {
    id,
    type: 'NOTE',
    title: 'Called',
    description: null,
    timestamp: new Date('2026-12-01T10:00:00Z'),
    userId: 'u1',
    userName: 'Someone Private',
    leadId: 'lead-1',
    metadata: null,
    lead: {
      id: 'lead-1',
      firstName: 'Ada',
      lastName: 'Lovelace',
      company: null,
      email: 'a@x.test',
    },
  };
}

describe('PrismaActivityFeedRepository timing (IFC-204)', () => {
  let events: ActivityFeedTelemetryEvent[];
  let telemetry: ActivityFeedTelemetryPort;

  beforeEach(() => {
    vi.useFakeTimers();
    events = [];
    telemetry = { record: (e) => events.push(e) };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const sourceEvents = () => events.filter((e) => e.event === 'activity_feed.source_query');
  const queryEvents = () => events.filter((e) => e.event === 'activity_feed.query');

  it('times each source query of getUnifiedFeed on its own', async () => {
    const prisma = createMockPrisma({ lead: 20, contact: 40 });
    prisma.leadActivity.findMany = slowFindMany(20, [leadRow('l1'), leadRow('l2')]);
    const repo = new PrismaActivityFeedRepository(prisma as unknown as PrismaClient, telemetry);

    const pending = repo.getUnifiedFeed(TENANT_ID, 10, null, {
      sources: ['LEAD_ACTIVITY', 'CONTACT_ACTIVITY'],
    });
    await vi.advanceTimersByTimeAsync(100);
    const items = await pending;

    expect(items).toHaveLength(2);
    const bySource = Object.fromEntries(
      sourceEvents().map((e) => [(e as { source: string }).source, e])
    );
    expect(bySource.LEAD_ACTIVITY).toMatchObject({
      tenantId: TENANT_ID,
      operation: 'unified',
      durationMs: 20,
      rowCount: 2,
      ok: true,
    });
    expect(bySource.CONTACT_ACTIVITY).toMatchObject({ durationMs: 40, rowCount: 0, ok: true });
  });

  it('reports the whole call: end-to-end duration, source count and item count', async () => {
    const prisma = createMockPrisma({ lead: 20, contact: 40 });
    prisma.leadActivity.findMany = slowFindMany(20, [leadRow('l1')]);
    const repo = new PrismaActivityFeedRepository(prisma as unknown as PrismaClient, telemetry);

    const pending = repo.getUnifiedFeed(TENANT_ID, 10, null, {
      sources: ['LEAD_ACTIVITY', 'CONTACT_ACTIVITY'],
    });
    await vi.advanceTimersByTimeAsync(100);
    await pending;

    expect(queryEvents()).toEqual([
      {
        event: 'activity_feed.query',
        tenantId: TENANT_ID,
        operation: 'unified',
        durationMs: 40,
        sourceCount: 2,
        itemCount: 1,
        ok: true,
      },
    ]);
  });

  it('times getEntityFeed with the entity operation', async () => {
    const prisma = createMockPrisma({ lead: 15 });
    const repo = new PrismaActivityFeedRepository(prisma as unknown as PrismaClient, telemetry);

    const pending = repo.getEntityFeed(TENANT_ID, 'LEAD', 'lead-1', 10, null);
    await vi.advanceTimersByTimeAsync(100);
    await pending;

    const lead = sourceEvents().find((e) => (e as { source: string }).source === 'LEAD_ACTIVITY');
    expect(lead).toMatchObject({ operation: 'entity', durationMs: 15, ok: true });
    expect(queryEvents()[0]).toMatchObject({ operation: 'entity', tenantId: TENANT_ID });
  });

  it('times searchFeed and never puts the search text in an event', async () => {
    const prisma = createMockPrisma({ lead: 25 });
    const repo = new PrismaActivityFeedRepository(prisma as unknown as PrismaClient, telemetry);

    const pending = repo.searchFeed(TENANT_ID, 'secret-customer-name', 10, null, {
      sources: ['LEAD_ACTIVITY'],
    });
    await vi.advanceTimersByTimeAsync(100);
    await pending;

    expect(sourceEvents()[0]).toMatchObject({ operation: 'search', durationMs: 25 });
    expect(JSON.stringify(events)).not.toContain('secret-customer-name');
    expect(JSON.stringify(events)).not.toContain('Someone Private');
  });

  it('times getStats: the grouped UNION query and each single-table count', async () => {
    const prisma = createMockPrisma();
    const repo = new PrismaActivityFeedRepository(prisma as unknown as PrismaClient, telemetry);

    const pending = repo.getStats(TENANT_ID, null, new Date('2026-12-02T00:00:00Z'), {});
    await vi.advanceTimersByTimeAsync(100);
    await pending;

    const sources = sourceEvents().map((e) => (e as { source: string }).source);
    expect(sources).toEqual(expect.arrayContaining(['GROUPED', 'EMAIL', 'CALL', 'CHAT']));
    const grouped = sourceEvents().find((e) => (e as { source: string }).source === 'GROUPED');
    expect(grouped).toMatchObject({ operation: 'stats', durationMs: 70, ok: true });
    expect(queryEvents()[0]).toMatchObject({ operation: 'stats', sourceCount: 4, durationMs: 70 });
  });

  it('reports a failing source query with ok=false and still rethrows the error', async () => {
    const prisma = createMockPrisma();
    prisma.leadActivity.findMany = vi.fn().mockRejectedValue(new Error('db down'));
    const repo = new PrismaActivityFeedRepository(prisma as unknown as PrismaClient, telemetry);

    await expect(
      repo.getUnifiedFeed(TENANT_ID, 10, null, { sources: ['LEAD_ACTIVITY'] })
    ).rejects.toThrow('db down');

    expect(sourceEvents()[0]).toMatchObject({ source: 'LEAD_ACTIVITY', ok: false });
    expect(queryEvents()[0]).toMatchObject({ ok: false, itemCount: 0 });
  });

  it('never lets a throwing telemetry sink change the feed result', async () => {
    const prisma = createMockPrisma();
    prisma.leadActivity.findMany = vi.fn().mockResolvedValue([leadRow('l1')]);
    const repo = new PrismaActivityFeedRepository(prisma as unknown as PrismaClient, {
      record: () => {
        throw new Error('sink broke');
      },
    });

    const items = await repo.getUnifiedFeed(TENANT_ID, 10, null, { sources: ['LEAD_ACTIVITY'] });

    expect(items).toHaveLength(1);
  });

  it('works with no telemetry sink (the default)', async () => {
    const prisma = createMockPrisma();
    const repo = new PrismaActivityFeedRepository(prisma as unknown as PrismaClient);

    const pending = repo.getUnifiedFeed(TENANT_ID, 10, null, { sources: ['LEAD_ACTIVITY'] });
    await vi.advanceTimersByTimeAsync(10);

    await expect(pending).resolves.toEqual([]);
  });

  it('measures with performance.now (not Date.now)', async () => {
    const prisma = createMockPrisma();
    const repo = new PrismaActivityFeedRepository(prisma as unknown as PrismaClient, telemetry);
    const spy = vi.spyOn(performance, 'now');

    const pending = repo.getUnifiedFeed(TENANT_ID, 10, null, { sources: ['LEAD_ACTIVITY'] });
    await vi.advanceTimersByTimeAsync(10);
    await pending;

    expect(spy).toHaveBeenCalled();
  });
});
