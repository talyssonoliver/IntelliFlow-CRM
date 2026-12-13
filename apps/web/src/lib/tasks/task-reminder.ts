/**
 * Task reminders on the web side (PG-081).
 *
 * The rule itself (remindAt = dueDate - (task offset ?? tenant default)) is a pure domain
 * function shared with the events-worker that sends the reminders; it is re-exported here so
 * the Tasks screens read it from one place. This file adds what only the form needs: turning the
 * "Remind me" select's string value into the stored minutes and back.
 *
 * Stored value: null = use the tenant default, 0 = off, otherwise minutes before the due date.
 */

import {
  TASK_REMINDER_CHOICES,
  TASK_REMINDER_OFF,
  MAX_REMINDER_MINUTES,
} from '@intelliflow/domain';

export {
  DEFAULT_TASK_REMINDER,
  MAX_REMINDER_MINUTES,
  TASK_REMINDER_CHOICES,
  TASK_REMINDER_OFF,
  computeRemindAt,
  dueReminderKey,
  isReminderDue,
  isReminderEligibleStatus,
  resolveReminderOffsetMinutes,
} from '@intelliflow/domain';

/** The select's value for "Use my default". */
export const REMINDER_FORM_DEFAULT = '';

/** Stored minutes -> the select's string value. */
export function reminderMinutesToFormValue(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return REMINDER_FORM_DEFAULT;
  return String(minutes);
}

/** The select's string value -> stored minutes (null = default). Anything unreadable = default. */
export function reminderFormValueToMinutes(value: string): number | null {
  if (value === REMINDER_FORM_DEFAULT) return null;
  const minutes = Number(value);
  const valid = Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_REMINDER_MINUTES;
  return valid ? minutes : null;
}

export interface ReminderOption {
  readonly value: string;
  readonly label: string;
}

/** "90 minutes before", "3 hours before", "2 days before" for an offset the form has no preset for. */
export function describeReminderMinutes(minutes: number): string {
  if (minutes % 1440 === 0) return `${minutes / 1440} ${minutes === 1440 ? 'day' : 'days'} before`;
  if (minutes % 60 === 0) return `${minutes / 60} ${minutes === 60 ? 'hour' : 'hours'} before`;
  return `${minutes} ${minutes === 1 ? 'minute' : 'minutes'} before`;
}

/**
 * The options for the "Remind me" select: the fixed choices, plus the task's own offset when the
 * API stored one the presets do not cover (so editing never silently changes it).
 */
export function reminderOptions(currentValue: string): ReminderOption[] {
  const options = TASK_REMINDER_CHOICES.map((c) => ({
    value: reminderMinutesToFormValue(c.minutes),
    label: c.label,
  }));
  const current = reminderFormValueToMinutes(currentValue);
  const known = options.some((o) => o.value === currentValue);
  if (current !== null && current !== TASK_REMINDER_OFF && !known) {
    options.push({ value: currentValue, label: describeReminderMinutes(current) });
  }
  return options;
}
