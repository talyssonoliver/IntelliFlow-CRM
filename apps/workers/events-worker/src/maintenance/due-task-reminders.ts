/**
 * Pre-due task reminders (PG-081).
 *
 * One in-app Notification (category REMINDERS, sourceType `due_task_reminder`) per task per due
 * date, sent from remindAt = dueDate - (task offset ?? tenant default) until the due date (the
 * overdue job takes over after that). The rules live in the domain (`TaskReminder`).
 *
 * - Recipient: the assignee, falling back to the owner.
 * - Dedupe: task id + due instant (`metadata.dueKey`), so a rescheduled task reminds again.
 * - Bounded: pages of REMINDER_PAGE_SIZE, soonest due first, at most REMINDER_MAX_PAGES_PER_RUN
 *   pages per run. A run that stops early returns a cursor and the next run continues from it,
 *   so a large backlog is worked through instead of the same first rows starving the rest.
 * - Tenant-scoped: tenant defaults are read per tenant (`TaskSettings`), notifications carry the
 *   task's own tenantId, and the dedupe lookup is limited to the page's tenants.
 */

import {
  MAX_REMINDER_MINUTES,
  dueReminderKey,
  isReminderDue,
  isReminderEligibleStatus,
} from '@intelliflow/domain';

export const DUE_TASK_REMINDER_SOURCE = 'due_task_reminder';
export const REMINDER_PAGE_SIZE = 200;
export const REMINDER_MAX_PAGES_PER_RUN = 5;

const CLOSED_STATUSES = ['COMPLETED', 'CANCELLED', 'ARCHIVED'] as const;

export interface ReminderCursor {
  readonly dueDate: Date;
  readonly id: string;
}

export interface DueReminderResult {
  readonly scanned: number;
  readonly sent: number;
  /** Where the next run continues; null when the whole window was read. */
  readonly nextCursor: ReminderCursor | null;
}

interface ReminderTaskRow {
  id: string;
  title: string;
  tenantId: string;
  ownerId: string;
  assigneeId: string | null;
  dueDate: Date | null;
  status: string;
  priority: string;
  reminderMinutesBefore: number | null;
}

export interface DueReminderDb {
  task: {
    findMany(args: {
      where: Record<string, unknown>;
      orderBy: Array<Record<string, 'asc' | 'desc'>>;
      take: number;
      select: Record<string, boolean>;
    }): Promise<ReminderTaskRow[]>;
  };
  taskSettings: {
    findMany(args: {
      where: { tenantId: { in: string[] } };
      select: { tenantId: true; reminderDefaults: true };
    }): Promise<Array<{ tenantId: string; reminderDefaults: unknown }>>;
  };
  notification: {
    findMany(args: {
      where: { tenantId: { in: string[] }; sourceType: string; sourceId: { in: string[] } };
      select: { sourceId: true; metadata: true };
    }): Promise<Array<{ sourceId: string | null; metadata: unknown }>>;
    createMany(args: { data: Array<Record<string, unknown>> }): Promise<unknown>;
  };
}

const TASK_SELECT = {
  id: true,
  title: true,
  tenantId: true,
  ownerId: true,
  assigneeId: true,
  dueDate: true,
  status: true,
  priority: true,
  reminderMinutesBefore: true,
};

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'}`;
}

/** "30 minutes", "2 hours", "2 days": the time left, rounded to the largest whole unit. */
function describeLeadTime(minutes: number): string {
  if (minutes >= 1440) return plural(Math.round(minutes / 1440), 'day');
  if (minutes >= 60) return plural(Math.round(minutes / 60), 'hour');
  return plural(Math.max(1, Math.round(minutes)), 'minute');
}

function readDueKey(metadata: unknown): string | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const key = (metadata as { dueKey?: unknown }).dueKey;
  return typeof key === 'string' ? key : null;
}

function pageFilter(now: Date, cursor: ReminderCursor | null): Record<string, unknown> {
  const horizon = new Date(now.getTime() + MAX_REMINDER_MINUTES * 60_000);
  const base: Record<string, unknown> = {
    dueDate: { gt: now, lte: horizon },
    status: { notIn: [...CLOSED_STATUSES] },
  };
  if (!cursor || cursor.dueDate.getTime() <= now.getTime()) return base;
  return {
    ...base,
    OR: [{ dueDate: { gt: cursor.dueDate } }, { dueDate: cursor.dueDate, id: { gt: cursor.id } }],
  };
}

async function loadTenantDefaults(
  db: DueReminderDb,
  tenantIds: string[]
): Promise<Map<string, unknown>> {
  const rows = await db.taskSettings.findMany({
    where: { tenantId: { in: tenantIds } },
    select: { tenantId: true, reminderDefaults: true },
  });
  return new Map(rows.map((r) => [r.tenantId, r.reminderDefaults]));
}

async function loadSentKeys(db: DueReminderDb, tasks: ReminderTaskRow[]): Promise<Set<string>> {
  const rows = await db.notification.findMany({
    where: {
      tenantId: { in: [...new Set(tasks.map((t) => t.tenantId))] },
      sourceType: DUE_TASK_REMINDER_SOURCE,
      sourceId: { in: tasks.map((t) => t.id) },
    },
    select: { sourceId: true, metadata: true },
  });
  const keys = new Set<string>();
  for (const row of rows) {
    const key = readDueKey(row.metadata);
    if (key) keys.add(key);
  }
  return keys;
}

function buildNotification(task: ReminderTaskRow & { dueDate: Date }, key: string, now: Date) {
  const minutesLeft = Math.max(1, Math.round((task.dueDate.getTime() - now.getTime()) / 60_000));
  const urgent = task.priority === 'URGENT' || task.priority === 'HIGH';
  return {
    tenantId: task.tenantId,
    // The user working the task; the owner when it is unassigned.
    recipientId: task.assigneeId ?? task.ownerId,
    channel: 'IN_APP' as const,
    subject: `Task due soon: ${task.title}`,
    body: `Task "${task.title}" is due in ${describeLeadTime(minutesLeft)}.`,
    priority: urgent ? ('HIGH' as const) : ('NORMAL' as const),
    status: 'PENDING' as const,
    category: 'REMINDERS' as const,
    sourceType: DUE_TASK_REMINDER_SOURCE,
    sourceId: task.id,
    metadata: {
      notificationType: DUE_TASK_REMINDER_SOURCE,
      dueKey: key,
      dueDate: task.dueDate.toISOString(),
      minutesUntilDue: minutesLeft,
      actionUrl: `/tasks/${task.id}`,
    },
  };
}

/** Sends the reminders that are due now for one bounded slice of tasks. */
export async function sendDueTaskReminders(
  db: DueReminderDb,
  now: Date,
  cursor: ReminderCursor | null = null
): Promise<DueReminderResult> {
  let scanned = 0;
  let sent = 0;
  let position = cursor;

  for (let page = 0; page < REMINDER_MAX_PAGES_PER_RUN; page++) {
    const tasks = await db.task.findMany({
      where: pageFilter(now, position),
      orderBy: [{ dueDate: 'asc' }, { id: 'asc' }],
      take: REMINDER_PAGE_SIZE,
      select: TASK_SELECT,
    });
    scanned += tasks.length;
    if (tasks.length === 0) return { scanned, sent, nextCursor: null };

    sent += await remindPage(db, tasks, now);

    const last = tasks[tasks.length - 1];
    if (tasks.length < REMINDER_PAGE_SIZE || !last.dueDate) {
      return { scanned, sent, nextCursor: null };
    }
    position = { dueDate: last.dueDate, id: last.id };
  }
  return { scanned, sent, nextCursor: position };
}

async function remindPage(db: DueReminderDb, tasks: ReminderTaskRow[], now: Date): Promise<number> {
  const open = tasks.filter(
    (t): t is ReminderTaskRow & { dueDate: Date } =>
      t.dueDate !== null && isReminderEligibleStatus(t.status)
  );
  if (open.length === 0) return 0;

  const defaults = await loadTenantDefaults(db, [...new Set(open.map((t) => t.tenantId))]);
  const due = open.filter((t) => isReminderDue(t, defaults.get(t.tenantId), now));
  if (due.length === 0) return 0;

  const sentKeys = await loadSentKeys(db, due);
  const data = due
    .map((t) => ({ task: t, key: dueReminderKey(t.id, t.dueDate) }))
    .filter(({ key }) => !sentKeys.has(key))
    .map(({ task, key }) => buildNotification(task, key, now));
  if (data.length === 0) return 0;

  await db.notification.createMany({ data });
  return data.length;
}
