/**
 * Pre-due task reminders (PG-081): one in-app notification per task per due date, sent from
 * remindAt = dueDate - (task offset ?? tenant default). Every test pins `now`.
 */

import { describe, it, expect, vi } from 'vitest';
import {
  DUE_TASK_REMINDER_SOURCE,
  REMINDER_MAX_PAGES_PER_RUN,
  REMINDER_PAGE_SIZE,
  sendDueTaskReminders,
  type ReminderCursor,
} from '../due-task-reminders';

const NOW = new Date('2026-12-20T08:30:00.000Z');
const DUE_IN_30 = new Date('2026-12-20T09:00:00.000Z');

interface TaskRow {
  id: string;
  title: string;
  tenantId: string;
  ownerId: string;
  assigneeId: string | null;
  dueDate: Date;
  status: string;
  priority: string;
  reminderMinutesBefore: number | null;
}

function task(over: Partial<TaskRow> = {}): TaskRow {
  return {
    id: 't1',
    title: 'Call Acme',
    tenantId: 'ten-1',
    ownerId: 'owner-1',
    assigneeId: null,
    dueDate: DUE_IN_30,
    status: 'PENDING',
    priority: 'MEDIUM',
    reminderMinutesBefore: null,
    ...over,
  };
}

function makeDb(pages: TaskRow[][] = [[]]) {
  const taskFindMany = vi.fn();
  for (const page of pages) taskFindMany.mockResolvedValueOnce(page);
  taskFindMany.mockResolvedValue([]);
  return {
    task: { findMany: taskFindMany },
    taskSettings: { findMany: vi.fn().mockResolvedValue([]) },
    notification: {
      findMany: vi.fn().mockResolvedValue([]),
      createMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
  };
}

describe('sendDueTaskReminders', () => {
  it('sends one in-app reminder to the owner when the task has no assignee', async () => {
    const db = makeDb([[task()]]); // default 60 min before a due 09:00 => remindAt 08:00 <= 08:30
    const result = await sendDueTaskReminders(db, NOW);

    expect(result.sent).toBe(1);
    expect(db.notification.createMany).toHaveBeenCalledTimes(1);
    const [{ data }] = db.notification.createMany.mock.calls[0];
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({
      tenantId: 'ten-1',
      recipientId: 'owner-1',
      channel: 'IN_APP',
      category: 'REMINDERS',
      sourceType: DUE_TASK_REMINDER_SOURCE,
      sourceId: 't1',
      status: 'PENDING',
    });
    expect(data[0].subject).toContain('Call Acme');
    expect(data[0].metadata).toMatchObject({
      notificationType: 'due_task_reminder',
      dueKey: 't1@2026-12-20T09:00:00.000Z',
      actionUrl: '/tasks/t1',
    });
  });

  it('prefers the assignee over the owner', async () => {
    const db = makeDb([[task({ assigneeId: 'assignee-1' })]]);
    await sendDueTaskReminders(db, NOW);
    expect(db.notification.createMany.mock.calls[0][0].data[0].recipientId).toBe('assignee-1');
  });

  it('does not send before remindAt', async () => {
    const db = makeDb([[task({ reminderMinutesBefore: 15 })]]); // remindAt 08:45 > 08:30
    const result = await sendDueTaskReminders(db, NOW);
    expect(result.sent).toBe(0);
    expect(db.notification.createMany).not.toHaveBeenCalled();
  });

  it('honours a per-task offset over the tenant default', async () => {
    const db = makeDb([[task({ reminderMinutesBefore: 15 })]]);
    const later = new Date('2026-12-20T08:45:00.000Z');
    const result = await sendDueTaskReminders(db, later);
    expect(result.sent).toBe(1);
  });

  it('skips tasks that turned reminders off', async () => {
    const db = makeDb([[task({ reminderMinutesBefore: 0 })]]);
    expect((await sendDueTaskReminders(db, NOW)).sent).toBe(0);
  });

  it('uses the tenant default from TaskSettings, and skips a tenant that disabled reminders', async () => {
    const db = makeDb([
      [task({ id: 'a', tenantId: 'ten-1' }), task({ id: 'b', tenantId: 'ten-2' })],
    ]);
    db.taskSettings.findMany.mockResolvedValue([
      { tenantId: 'ten-1', reminderDefaults: { enabled: true, minutesBefore: 120 } },
      { tenantId: 'ten-2', reminderDefaults: { enabled: false, minutesBefore: 120 } },
    ]);
    const result = await sendDueTaskReminders(db, NOW);
    expect(result.sent).toBe(1);
    const data = db.notification.createMany.mock.calls[0][0].data;
    expect(data.map((n: { sourceId: string }) => n.sourceId)).toEqual(['a']);
    expect(data[0].tenantId).toBe('ten-1');
  });

  it('loads tenant settings and earlier reminders for the page in one query each', async () => {
    const db = makeDb([[task({ id: 'a' }), task({ id: 'b' }), task({ id: 'c' })]]);
    await sendDueTaskReminders(db, NOW);
    expect(db.taskSettings.findMany).toHaveBeenCalledTimes(1);
    expect(db.notification.findMany).toHaveBeenCalledTimes(1);
    expect(db.notification.createMany).toHaveBeenCalledTimes(1);
  });

  it('scopes the dedupe lookup to the page tenants and the reminder source', async () => {
    const db = makeDb([
      [task({ id: 'a', tenantId: 'ten-1' }), task({ id: 'b', tenantId: 'ten-2' })],
    ]);
    await sendDueTaskReminders(db, NOW);
    const where = db.notification.findMany.mock.calls[0][0].where;
    expect(where.sourceType).toBe(DUE_TASK_REMINDER_SOURCE);
    expect(where.sourceId.in.sort()).toEqual(['a', 'b']);
    expect(where.tenantId.in.sort()).toEqual(['ten-1', 'ten-2']);
  });

  it('reminds once per task per due date', async () => {
    const db = makeDb([[task()]]);
    db.notification.findMany.mockResolvedValue([
      { sourceId: 't1', metadata: { dueKey: 't1@2026-12-20T09:00:00.000Z' } },
    ]);
    expect((await sendDueTaskReminders(db, NOW)).sent).toBe(0);
    expect(db.notification.createMany).not.toHaveBeenCalled();
  });

  it('reminds again when the task was rescheduled to a new due date', async () => {
    const db = makeDb([[task()]]);
    db.notification.findMany.mockResolvedValue([
      { sourceId: 't1', metadata: { dueKey: 't1@2026-12-19T09:00:00.000Z' } },
    ]);
    expect((await sendDueTaskReminders(db, NOW)).sent).toBe(1);
  });

  it('tolerates earlier reminders whose metadata is missing or not an object', async () => {
    const db = makeDb([[task()]]);
    db.notification.findMany.mockResolvedValue([
      { sourceId: 't1', metadata: null },
      { sourceId: 't1', metadata: 'x' },
    ]);
    expect((await sendDueTaskReminders(db, NOW)).sent).toBe(1);
  });

  it('only asks for open tasks due in the future, oldest due first, in a bounded page', async () => {
    const db = makeDb([[]]);
    await sendDueTaskReminders(db, NOW);
    const args = db.task.findMany.mock.calls[0][0];
    expect(args.take).toBe(REMINDER_PAGE_SIZE);
    expect(args.orderBy).toEqual([{ dueDate: 'asc' }, { id: 'asc' }]);
    const text = JSON.stringify(args.where);
    expect(text).toContain('COMPLETED');
    expect(text).toContain('CANCELLED');
    expect(text).toContain('ARCHIVED');
    expect(args.where.dueDate.gt).toEqual(NOW);
    expect(args.where.dueDate.lte.getTime()).toBeGreaterThan(NOW.getTime());
  });

  it('filters out a status the query let through (defence in depth)', async () => {
    const db = makeDb([[task({ id: 'x', status: 'ARCHIVED' })]]);
    expect((await sendDueTaskReminders(db, NOW)).sent).toBe(0);
  });

  it('continues past a full page and reports a cursor when the run ends early', async () => {
    const fullPage = (n: number): TaskRow[] =>
      Array.from({ length: REMINDER_PAGE_SIZE }, (_, i) =>
        task({
          id: `p${n}-${String(i).padStart(4, '0')}`,
          reminderMinutesBefore: 0,
          dueDate: new Date(NOW.getTime() + (n * REMINDER_PAGE_SIZE + i + 1) * 1000),
        })
      );
    const pages = Array.from({ length: REMINDER_MAX_PAGES_PER_RUN }, (_, n) => fullPage(n));
    const db = makeDb(pages);
    const result = await sendDueTaskReminders(db, NOW);

    expect(db.task.findMany).toHaveBeenCalledTimes(REMINDER_MAX_PAGES_PER_RUN);
    expect(result.scanned).toBe(REMINDER_PAGE_SIZE * REMINDER_MAX_PAGES_PER_RUN);
    const last = pages[REMINDER_MAX_PAGES_PER_RUN - 1].at(-1)!;
    expect(result.nextCursor).toEqual({ dueDate: last.dueDate, id: last.id });
  });

  it('resumes from the cursor so the next run reads the next rows (no starvation)', async () => {
    const cursor: ReminderCursor = { dueDate: new Date('2026-12-21T00:00:00.000Z'), id: 'abc' };
    const db = makeDb([[]]);
    const result = await sendDueTaskReminders(db, NOW, cursor);
    const where = db.task.findMany.mock.calls[0][0].where;
    expect(JSON.stringify(where)).toContain('abc');
    expect(result.nextCursor).toBeNull();
  });

  it('drops a stale cursor that is already in the past', async () => {
    const cursor: ReminderCursor = { dueDate: new Date('2026-12-19T00:00:00.000Z'), id: 'abc' };
    const db = makeDb([[]]);
    await sendDueTaskReminders(db, NOW, cursor);
    expect(JSON.stringify(db.task.findMany.mock.calls[0][0].where)).not.toContain('abc');
  });

  it('ends with no cursor once the last page is short', async () => {
    const db = makeDb([[task()]]);
    expect((await sendDueTaskReminders(db, NOW)).nextCursor).toBeNull();
  });

  it('labels the lead time in the body', async () => {
    const db = makeDb([[task({ priority: 'URGENT' })]]);
    await sendDueTaskReminders(db, NOW);
    const n = db.notification.createMany.mock.calls[0][0].data[0];
    expect(n.body).toContain('30 minutes');
    expect(n.priority).toBe('HIGH');
  });

  it('says hours and days for longer lead times', async () => {
    const db = makeDb([
      [
        task({
          id: 'h',
          dueDate: new Date('2026-12-20T10:30:00.000Z'),
          reminderMinutesBefore: 120,
        }),
        task({
          id: 'd',
          dueDate: new Date('2026-12-22T08:30:00.000Z'),
          reminderMinutesBefore: 2880,
        }),
        task({ id: 'o', dueDate: new Date('2026-12-20T08:31:00.000Z'), reminderMinutesBefore: 60 }),
      ],
    ]);
    await sendDueTaskReminders(db, NOW);
    const bodies = db.notification.createMany.mock.calls[0][0].data.map(
      (n: { body: string }) => n.body
    );
    expect(bodies[0]).toContain('2 hours');
    expect(bodies[1]).toContain('2 days');
    expect(bodies[2]).toContain('1 minute');
    expect(bodies[2]).not.toContain('1 minutes');
  });
});
