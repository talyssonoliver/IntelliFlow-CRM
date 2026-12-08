import { beforeEach, describe, expect, it, vi } from 'vitest';
import { inboxEventId, receivedAtOf, recordEnquiry, startReplyTimer } from '../enquiry-intake';

type Row = Record<string, unknown> & { id: string };

let events: Row[];
let tasks: Record<string, unknown>[];
let taskFails: boolean;

const prisma = {
  domainEvent: {
    create: vi.fn(async ({ data }: { data: Row }) => {
      if (events.some((e) => e.id === data.id)) {
        throw Object.assign(new Error('unique'), { code: 'P2002' });
      }
      events.push({ ...data });
      return data;
    }),
    updateMany: vi.fn(async ({ where, data }: { where: Row; data: Record<string, unknown> }) => {
      const hits = events.filter((e) =>
        Object.entries(where).every(([key, value]) => e[key] === value)
      );
      hits.forEach((e) => Object.assign(e, data));
      return { count: hits.length };
    }),
  },
  task: {
    create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
      if (taskFails) throw new Error('database down');
      tasks.push(data);
      return { id: `task-${tasks.length}` };
    }),
  },
} as never;

const receivedAt = new Date('2026-12-08T09:00:00.000Z');
const enquiry = { tenantId: 't1', submissionId: 'sub-1', receivedAt };
const full = { ...enquiry, ownerId: 'u1', leadId: 'lead-1' };

async function process(): Promise<void> {
  await recordEnquiry(prisma, enquiry);
  await startReplyTimer(prisma, full);
}

beforeEach(() => {
  events = [];
  tasks = [];
  taskFails = false;
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('website enquiry intake', () => {
  it('replaying the same submission leaves one event and one task due in 2 h', async () => {
    await process();
    await process();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      id: inboxEventId('t1', 'sub-1'),
      status: 'PROCESSED',
      aggregateId: 'lead-1',
      occurredAt: receivedAt,
    });
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      dueDate: new Date('2026-12-08T11:00:00.000Z'),
      leadId: 'lead-1',
      tenantId: 't1',
    });
  });

  it('keeps the event pending when the task fails, and a retry finishes it', async () => {
    taskFails = true;
    await process();
    expect(events[0]).toMatchObject({ status: 'PROCESSING', lastError: 'database down' });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('WITHOUT A CLOCK'),
      expect.anything()
    );
    taskFails = false;
    await process();
    expect(events[0]).toMatchObject({ status: 'PROCESSED' });
    expect(tasks).toHaveLength(1);
  });

  it('never claims another tenant event', async () => {
    await recordEnquiry(prisma, enquiry);
    await startReplyTimer(prisma, { ...full, tenantId: 't2' });
    expect(tasks).toHaveLength(0);
  });

  it('stores no answer or contact detail on the event', async () => {
    await recordEnquiry(prisma, enquiry);
    expect(Object.keys(events[0]?.payload as object).sort()).toEqual([
      'receivedAt',
      'source',
      'submissionId',
    ]);
  });

  it('does not throw when the event cannot be stored', async () => {
    const broken = { domainEvent: { create: vi.fn().mockRejectedValue(new Error('down')) } };
    await expect(recordEnquiry(broken as never, enquiry)).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });

  it.each([
    [undefined],
    [{}],
    [{ receivedAt: 12 }],
    [{ receivedAt: 'yesterday' }],
    [{ receivedAt: '2027-01-01T00:00:00.000Z' }],
  ])('uses now for an unusable receivedAt: %j', (payload) => {
    expect(receivedAtOf(payload, receivedAt)).toEqual(receivedAt);
  });

  it('keeps the source submit time', () => {
    const sent = '2026-12-08T08:15:00.000Z';
    expect(receivedAtOf({ receivedAt: sent }, receivedAt)).toEqual(new Date(sent));
  });
});
