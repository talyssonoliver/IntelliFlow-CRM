/**
 * Task reminder rules (PG-081) — pure, no infrastructure.
 *
 * A task reminds its assignee (owner when unassigned) shortly before it is due:
 *
 *   remindAt = dueDate - (task offset ?? tenant default minutesBefore)
 *
 * - `Task.reminderMinutesBefore`: null = use the tenant default, 0 = off, > 0 = minutes before.
 * - Tenant default (`TaskSettings.reminderDefaults`): `{ enabled, minutesBefore }`.
 * - An explicit task offset wins over a disabled tenant switch: choosing "15 minutes before" on
 *   one task is a deliberate ask, the switch only governs tasks that did not choose.
 * - Once the due date has arrived the overdue reminder takes over, so a pre-due reminder is
 *   never due at or after the due date.
 */

/** Largest stored offset: 28 days in minutes (matches the tenant default validator). */
export const MAX_REMINDER_MINUTES = 40320;

/** Task offset meaning "no reminder for this task". */
export const TASK_REMINDER_OFF = 0;

export interface TaskReminderDefaults {
  readonly enabled: boolean;
  readonly minutesBefore: number;
}

/** What a tenant gets before anyone saved settings: matches the column default. */
export const DEFAULT_TASK_REMINDER: TaskReminderDefaults = { enabled: true, minutesBefore: 60 };

export interface ReminderChoice {
  readonly minutes: number | null;
  readonly label: string;
}

/** The "Remind me" choices on the task form. */
export const TASK_REMINDER_CHOICES: readonly ReminderChoice[] = [
  { minutes: null, label: 'Use my default' },
  { minutes: TASK_REMINDER_OFF, label: 'Off' },
  { minutes: 15, label: '15 minutes before' },
  { minutes: 60, label: '1 hour before' },
  { minutes: 1440, label: '1 day before' },
];

export interface ReminderTaskInput {
  readonly dueDate: Date | null | undefined;
  readonly reminderMinutesBefore: number | null | undefined;
}

const NON_REMINDING_STATUSES: readonly string[] = ['COMPLETED', 'CANCELLED', 'ARCHIVED'];

function isValidOffset(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= MAX_REMINDER_MINUTES
  );
}

/** Reads the stored JSON; anything malformed falls back to the product default. */
function readDefaults(raw: unknown): TaskReminderDefaults {
  if (raw === null || raw === undefined) return DEFAULT_TASK_REMINDER;
  if (typeof raw !== 'object') return DEFAULT_TASK_REMINDER;
  const { enabled, minutesBefore } = raw as { enabled?: unknown; minutesBefore?: unknown };
  if (typeof enabled !== 'boolean' || !isValidOffset(minutesBefore)) return DEFAULT_TASK_REMINDER;
  return { enabled, minutesBefore };
}

/**
 * Minutes before the due date a task reminds, or null when it must not remind.
 * `tenantDefaults` is the raw `TaskSettings.reminderDefaults` JSON (or null with no row).
 */
export function resolveReminderOffsetMinutes(
  taskOffset: number | null | undefined,
  tenantDefaults: unknown
): number | null {
  if (isValidOffset(taskOffset)) {
    return taskOffset === TASK_REMINDER_OFF ? null : taskOffset;
  }
  const defaults = readDefaults(tenantDefaults);
  if (!defaults.enabled || defaults.minutesBefore <= 0) return null;
  return defaults.minutesBefore;
}

/** When the pre-due reminder fires, or null (no due date, reminders off, invalid date). */
export function computeRemindAt(
  dueDate: Date | null | undefined,
  taskOffset: number | null | undefined,
  tenantDefaults: unknown
): Date | null {
  if (!dueDate || Number.isNaN(dueDate.getTime())) return null;
  const offset = resolveReminderOffsetMinutes(taskOffset, tenantDefaults);
  if (offset === null) return null;
  return new Date(dueDate.getTime() - offset * 60_000);
}

/** True from remindAt until the due date; at the due date the overdue reminder takes over. */
export function isReminderDue(
  task: ReminderTaskInput,
  tenantDefaults: unknown,
  now: Date
): boolean {
  const remindAt = computeRemindAt(task.dueDate, task.reminderMinutesBefore, tenantDefaults);
  if (!remindAt || !task.dueDate) return false;
  return remindAt.getTime() <= now.getTime() && now.getTime() < task.dueDate.getTime();
}

/** Completed, cancelled and archived tasks never remind. */
export function isReminderEligibleStatus(status: string): boolean {
  return !NON_REMINDING_STATUSES.includes(status);
}

/** One reminder per task per due date: rescheduling changes the key, so it reminds again. */
export function dueReminderKey(taskId: string, dueDate: Date): string {
  return `${taskId}@${dueDate.toISOString()}`;
}
