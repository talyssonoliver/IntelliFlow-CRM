import { taskIdSchema } from '@intelliflow/validators';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENQUIRY_EVENT_TYPE,
  REPLY_TASK_FAILED,
  inboxEventId,
  isWaitingWithoutClock,
  phoneNoteId,
  receivedAtOf,
  recordEnquiry,
  stampLead,
  startReplyTimer,
} from '../enquiry-intake';
import { noteUnreadPhone } from '../enquiry-phone';

type Row = Record<string, unknown> & { id: string };

let events: Row[];
let tasks: Record<string, unknown>[];
let taskFails: boolean;

const matching = (where: Row): Row[] =>
  events.filter((e) => Object.entries(where).every(([key, value]) => e[key] === value));

const prisma = {
  domainEvent: {
    createMany: vi.fn(async ({ data, skipDuplicates }: { data: Row; skipDuplicates?: boolean }) => {
      if (events.some((e) => e.id === data.id)) {
        if (skipDuplicates) return { count: 0 };
        throw Object.assign(new Error('unique'), { code: 'P2002' });
      }
      events.push({ ...data });
      return { count: 1 };
    }),
    count: vi.fn(async ({ where }: { where: Row }) => matching(where).length),
    findFirst: vi.fn(async ({ where }: { where: Row }) => matching(where)[0] ?? null),
    updateMany: vi.fn(async ({ where, data }: { where: Row; data: Record<string, unknown> }) => {
      const hits = matching(where);
      hits.forEach((e) => Object.assign(e, data));
      return { count: hits.length };
    }),
  },
  task: {
    createMany: vi.fn(async ({ data, skipDuplicates }: { data: Row; skipDuplicates?: boolean }) => {
      if (taskFails) throw new Error('database down');
      if (tasks.some((t) => t.id === data.id)) {
        if (skipDuplicates) return { count: 0 };
        throw Object.assign(new Error('unique'), { code: 'P2002' });
      }
      tasks.push(data);
      return { count: 1 };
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
    // A refused insert would be logged, and would close the call's connection.
    expect(console.error).not.toHaveBeenCalled();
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
    expect(events[0]).toMatchObject({
      status: 'PROCESSING',
      // The error NAME only: a database message can repeat the row's values.
      lastError: `${REPLY_TASK_FAILED}: Error`,
    });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining('WITHOUT A CLOCK'),
      expect.anything()
    );
    taskFails = false;
    await process();
    expect(events[0]).toMatchObject({ status: 'PROCESSED', lastError: null });
    expect(tasks).toHaveLength(1);
  });

  it('counts the 2 h from the first arrival when a retry brings no time of its own', async () => {
    taskFails = true;
    await process();
    taskFails = false;
    const retry = { ...full, receivedAt: new Date('2026-12-08T15:00:00.000Z') };
    await recordEnquiry(prisma, retry);
    await startReplyTimer(prisma, retry);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      dueDate: new Date('2026-12-08T11:00:00.000Z'),
      description: expect.stringContaining('received 2026-12-08T09:00:00.000Z'),
    });
  });

  it('finishes an enquiry after a crash between the task and closing the event', async () => {
    await process();
    Object.assign(events[0] as Row, { status: 'PROCESSING' });
    await process();
    expect(tasks).toHaveLength(1);
    expect(events[0]).toMatchObject({ status: 'PROCESSED' });
  });

  it('makes one task from two concurrent retries, with an id the API accepts', async () => {
    await recordEnquiry(prisma, enquiry);
    await Promise.all([startReplyTimer(prisma, full), startReplyTimer(prisma, full)]);
    expect(tasks).toHaveLength(1);
    expect(taskIdSchema.safeParse(tasks[0]?.id).success).toBe(true);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('never claims another tenant event', async () => {
    await recordEnquiry(prisma, enquiry);
    await startReplyTimer(prisma, { ...full, tenantId: 't2' });
    expect(tasks).toHaveLength(0);
  });

  it('stores no answer or contact detail on the event', async () => {
    await recordEnquiry(prisma, enquiry);
    expect(Object.keys(events[0]?.payload as object).sort()).toEqual([
      'actorClass',
      'actorReason',
      'receivedAt',
      'recordedAt',
      'source',
      'submissionId',
    ]);
  });

  it('does not throw when the event cannot be stored', async () => {
    const broken = { domainEvent: { createMany: vi.fn().mockRejectedValue(new Error('down')) } };
    await expect(recordEnquiry(broken as never, enquiry)).resolves.toBeUndefined();
    expect(console.error).toHaveBeenCalled();
  });

  it.each([
    [undefined],
    [{}],
    [{ receivedAt: 12 }],
    [{ receivedAt: 'yesterday' }],
    [{ receivedAt: '2027-01-01T00:00:00.000Z' }],
    [{ receivedAt: '-004714-01-01T00:00:00.000Z' }],
  ])('uses now for an unusable receivedAt: %j', (payload) => {
    expect(receivedAtOf(payload, receivedAt)).toEqual(receivedAt);
  });

  it('keeps the source submit time', () => {
    const sent = '2026-12-08T08:15:00.000Z';
    expect(receivedAtOf({ receivedAt: sent }, receivedAt)).toEqual(new Date(sent));
  });
});

describe('actor class on the inbox event', () => {
  it('stores the class and reason with the event', async () => {
    await recordEnquiry(prisma, {
      ...enquiry,
      actor: { actorClass: 'automated', actorReason: 'honeypot' },
    });
    expect(events[0]?.payload).toMatchObject({ actorClass: 'automated', actorReason: 'honeypot' });
  });

  it('stores unknown when the sender gave none', async () => {
    await recordEnquiry(prisma, enquiry);
    expect(events[0]?.payload).toMatchObject({ actorClass: 'unknown', actorReason: null });
  });
});

describe('received time and actor class on the lead row', () => {
  let leads: Row[];
  const leadPrisma = {
    lead: {
      updateMany: vi.fn(async ({ where, data }: { where: Row; data: Record<string, unknown> }) => {
        // A key whose where value is null matches only a NULL column, as SQL does.
        const hits = leads.filter((l) =>
          Object.entries(where).every(([k, v]) => (v === null ? l[k] == null : l[k] === v))
        );
        hits.forEach((l) => Object.assign(l, data));
        return { count: hits.length };
      }),
    },
  } as never;

  beforeEach(() => {
    leads = [{ id: 'lead-1', tenantId: 't1', receivedAt: null, actorClass: null }];
  });

  it('sets both once, and a replay with a later time and another class moves neither', async () => {
    const actor = { actorClass: 'likely_human', actorReason: 'normal browser' } as const;
    await stampLead(leadPrisma, 'lead-1', 't1', { receivedAt, actor });
    await stampLead(leadPrisma, 'lead-1', 't1', {
      receivedAt: new Date('2026-12-09T09:00:00.000Z'),
      actor: { actorClass: 'automated', actorReason: 'late' },
    });
    expect(leads[0]).toMatchObject({
      receivedAt,
      actorClass: 'likely_human',
      actorReason: 'normal browser',
    });
  });

  it('stores unknown when there is no actor', async () => {
    await stampLead(leadPrisma, 'lead-1', 't1', { receivedAt });
    expect(leads[0]).toMatchObject({ receivedAt, actorClass: 'unknown', actorReason: null });
  });

  it('never stamps another tenant lead', async () => {
    await stampLead(leadPrisma, 'lead-1', 't2', { receivedAt });
    expect(leads[0]).toMatchObject({ receivedAt: null, actorClass: null });
  });

  it('does not throw when the lead cannot be stamped', async () => {
    const broken = { lead: { updateMany: vi.fn().mockRejectedValue(new Error('down')) } };
    await expect(stampLead(broken as never, 'lead-1', 't1', { receivedAt })).resolves.toBe(
      undefined
    );
    expect(console.error).toHaveBeenCalled();
  });
});

describe('stampLead from the first inbox event', () => {
  const first = new Date('2026-12-08T09:00:00.000Z');
  const build = (event: unknown) => {
    const updateMany = vi.fn().mockResolvedValue({ count: 1 });
    return {
      updateMany,
      prisma: {
        lead: { updateMany },
        domainEvent: { findFirst: vi.fn().mockResolvedValue(event) },
      } as never,
    };
  };
  const data = (u: ReturnType<typeof vi.fn>) =>
    (u.mock.calls[0]![0] as { data: Record<string, unknown> }).data;

  it('a retry stamps the time and class of the FIRST delivery, not its own', async () => {
    const { updateMany, prisma: p } = build({
      occurredAt: first,
      payload: { actorClass: 'likely_human', actorReason: 'first' },
    });
    await stampLead(p, 'lead-1', 't1', {
      submissionId: 'sub-1',
      receivedAt: new Date('2026-12-08T15:00:00.000Z'),
      actor: { actorClass: 'automated', actorReason: 'retry' },
    });
    expect(data(updateMany)).toEqual({
      receivedAt: first,
      actorClass: 'likely_human',
      actorReason: 'first',
    });
  });

  it('an existing lead with no real source time is left alone', async () => {
    const { updateMany, prisma: p } = build(null);
    await stampLead(p, 'lead-1', 't1', { receivedAt }, { existingLead: true });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('a lead not proven to belong to this submission is never stamped, whatever the event says', async () => {
    // Another submission for the same email, even with an event and a known source time:
    // creation-time proximity proves nothing about who owns the lead.
    const { updateMany, prisma: p } = build({
      occurredAt: first,
      payload: { actorClass: 'likely_human', actorReason: null, recordedAt: first.toISOString() },
    });
    await stampLead(
      p,
      'lead-1',
      't1',
      { submissionId: 'sub-2', receivedAt },
      { existingLead: true, sourceTimeKnown: true }
    );
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('a retry of the same submission recovers a failed stamp from its first event', async () => {
    const { updateMany, prisma: p } = build({
      occurredAt: first,
      payload: { actorClass: 'likely_human', actorReason: null, recordedAt: first.toISOString() },
    });
    await stampLead(
      p,
      'lead-1',
      't1',
      { submissionId: 'sub-1', receivedAt: new Date('2026-12-08T15:00:00.000Z') },
      { existingLead: true, sameSubmission: true }
    );
    const call = updateMany.mock.calls[0]![0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(call.data).toMatchObject({ receivedAt: first, actorClass: 'likely_human' });
    expect(call.where).toEqual({
      id: 'lead-1',
      tenantId: 't1',
      receivedAt: null,
      actorClass: null,
    });
  });

  it('the same submission with no event but its own source time stamps from this call', async () => {
    const { updateMany, prisma: p } = build(null);
    await stampLead(
      p,
      'lead-1',
      't1',
      { submissionId: 'sub-1', receivedAt },
      { existingLead: true, sourceTimeKnown: true, sameSubmission: true }
    );
    expect(data(updateMany)).toMatchObject({ receivedAt });
  });

  it('the same submission with no event and no source time is left alone', async () => {
    const { updateMany, prisma: p } = build(null);
    await stampLead(
      p,
      'lead-1',
      't1',
      { submissionId: 'sub-1', receivedAt },
      { existingLead: true, sameSubmission: true }
    );
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('logs the error name only, never its message', async () => {
    const updateMany = vi
      .fn()
      .mockRejectedValue(new Error('Unique violation for jane@acme.example'));
    await stampLead({ lead: { updateMany } } as never, 'lead-1', 't1', { receivedAt });
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain('jane@acme');
  });
});

describe('isWaitingWithoutClock', () => {
  const now = new Date('2026-12-08T10:00:00.000Z');
  const grace = 5 * 60 * 1000;
  const event = { eventType: ENQUIRY_EVENT_TYPE, status: 'PROCESSING', occurredAt: receivedAt };

  it('is true for a PROCESSING enquiry older than the grace', () => {
    expect(isWaitingWithoutClock(event, now, grace)).toBe(true);
  });

  it.each([
    ['PROCESSED', ENQUIRY_EVENT_TYPE],
    ['PENDING', ENQUIRY_EVENT_TYPE],
    ['FAILED', ENQUIRY_EVENT_TYPE],
    ['PROCESSING', 'lead.created'],
  ])('is false for status %s of type %s', (status, eventType) => {
    expect(isWaitingWithoutClock({ ...event, status, eventType }, now, grace)).toBe(false);
  });

  it('is false inside the grace and exactly at its edge', () => {
    const fresh = { ...event, occurredAt: new Date(now.getTime() - grace) };
    expect(isWaitingWithoutClock(fresh, now, grace)).toBe(false);
    expect(
      isWaitingWithoutClock({ ...fresh, occurredAt: new Date(now.getTime() - 1) }, now, grace)
    ).toBe(false);
  });

  it('a failed reply task leaves exactly this state, with the stable error text', async () => {
    taskFails = true;
    await process();
    const stored = events[0] as Row;
    expect(String(stored.lastError).startsWith(REPLY_TASK_FAILED)).toBe(true);
    expect(
      isWaitingWithoutClock(
        {
          eventType: String(stored.eventType),
          status: String(stored.status),
          occurredAt: stored.occurredAt as Date,
        },
        now,
        grace
      )
    ).toBe(true);
  });
});

describe('the note about an unread phone', () => {
  it('keeps one note per lead: a second lead with the same source id gets its own', async () => {
    const notes = new Map<string, Row>();
    const store = {
      leadActivity: {
        createMany: vi.fn(
          async ({ data, skipDuplicates }: { data: Row; skipDuplicates: boolean }) => {
            if (skipDuplicates && notes.has(data.id)) return { count: 0 };
            notes.set(data.id, data);
            return { count: 1 };
          }
        ),
      },
    } as never;
    // A portal submission and a booking that happen to share a source id.
    const shared = { tenantId: 't1', sourceId: 'sub-1' };

    await noteUnreadPhone(store, { ...shared, leadId: 'lead-1' }, '7700900000');
    await noteUnreadPhone(store, { ...shared, leadId: 'lead-1' }, '7700900000');
    await noteUnreadPhone(store, { ...shared, leadId: 'lead-2' }, '7700900001');

    expect([...notes.values()].map((n) => [n.leadId, n.description])).toEqual([
      ['lead-1', expect.stringContaining('7700900000')],
      ['lead-2', expect.stringContaining('7700900001')],
    ]);
    expect(phoneNoteId('t1', 'lead-1', 'sub-1')).toBe(phoneNoteId('t1', 'lead-1', 'sub-1'));
    expect(phoneNoteId('t1', 'lead-1', 'sub-1')).not.toBe(phoneNoteId('t1', 'lead-2', 'sub-1'));
  });
});
