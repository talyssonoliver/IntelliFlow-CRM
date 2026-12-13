/**
 * Task reminder rules (PG-081): when does a task remind its assignee?
 *
 * remindAt = dueDate - (task offset ?? tenant default), honouring the tenant switch.
 * Every test pins the clock it reasons about; nothing reads the wall clock.
 */

import { describe, it, expect } from 'vitest';
import {
  DEFAULT_TASK_REMINDER,
  MAX_REMINDER_MINUTES,
  TASK_REMINDER_OFF,
  TASK_REMINDER_CHOICES,
  computeRemindAt,
  dueReminderKey,
  isReminderDue,
  isReminderEligibleStatus,
  resolveReminderOffsetMinutes,
} from '../TaskReminder';

const DUE = new Date('2026-12-20T09:00:00.000Z');
const ON_60 = { enabled: true, minutesBefore: 60 };

describe('resolveReminderOffsetMinutes', () => {
  it('uses the task offset when one is set', () => {
    expect(resolveReminderOffsetMinutes(15, ON_60)).toBe(15);
    expect(resolveReminderOffsetMinutes(1440, ON_60)).toBe(1440);
  });

  it('uses the tenant default when the task has no offset', () => {
    expect(resolveReminderOffsetMinutes(null, ON_60)).toBe(60);
    expect(resolveReminderOffsetMinutes(undefined, ON_60)).toBe(60);
  });

  it('returns null when the task turned reminders off, even if the tenant has them on', () => {
    expect(resolveReminderOffsetMinutes(TASK_REMINDER_OFF, ON_60)).toBeNull();
  });

  it('returns null when the tenant switched reminders off and the task has no offset', () => {
    expect(resolveReminderOffsetMinutes(null, { enabled: false, minutesBefore: 60 })).toBeNull();
  });

  it('lets an explicit task offset win over a disabled tenant switch', () => {
    expect(resolveReminderOffsetMinutes(15, { enabled: false, minutesBefore: 60 })).toBe(15);
  });

  it('falls back to the product default when the tenant has no settings row', () => {
    expect(resolveReminderOffsetMinutes(null, null)).toBe(DEFAULT_TASK_REMINDER.minutesBefore);
    expect(resolveReminderOffsetMinutes(undefined, undefined)).toBe(60);
  });

  it('falls back to the product default when the stored defaults are malformed', () => {
    expect(resolveReminderOffsetMinutes(null, { enabled: 'yes' })).toBe(60);
    expect(resolveReminderOffsetMinutes(null, 'garbage')).toBe(60);
    expect(resolveReminderOffsetMinutes(null, { enabled: true, minutesBefore: -5 })).toBe(60);
    expect(resolveReminderOffsetMinutes(null, { enabled: true, minutesBefore: 1.5 })).toBe(60);
  });

  it('treats an enabled tenant default of 0 minutes as off (nothing to count back from)', () => {
    expect(resolveReminderOffsetMinutes(null, { enabled: true, minutesBefore: 0 })).toBeNull();
  });

  it('ignores a corrupt task offset and uses the tenant default', () => {
    expect(resolveReminderOffsetMinutes(-1, ON_60)).toBe(60);
    expect(resolveReminderOffsetMinutes(MAX_REMINDER_MINUTES + 1, ON_60)).toBe(60);
    expect(resolveReminderOffsetMinutes(Number.NaN, ON_60)).toBe(60);
  });
});

describe('computeRemindAt', () => {
  it('counts the task offset back from the due date', () => {
    expect(computeRemindAt(DUE, 15, ON_60)?.toISOString()).toBe('2026-12-20T08:45:00.000Z');
    expect(computeRemindAt(DUE, 1440, ON_60)?.toISOString()).toBe('2026-12-19T09:00:00.000Z');
  });

  it('counts the tenant default back when the task has none', () => {
    expect(computeRemindAt(DUE, null, ON_60)?.toISOString()).toBe('2026-12-20T08:00:00.000Z');
  });

  it('is null without a due date', () => {
    expect(computeRemindAt(null, 15, ON_60)).toBeNull();
    expect(computeRemindAt(undefined, 15, ON_60)).toBeNull();
  });

  it('is null when reminders are off', () => {
    expect(computeRemindAt(DUE, 0, ON_60)).toBeNull();
    expect(computeRemindAt(DUE, null, { enabled: false, minutesBefore: 60 })).toBeNull();
  });

  it('is null for an invalid due date', () => {
    expect(computeRemindAt(new Date('nope'), 15, ON_60)).toBeNull();
  });

  it('does not mutate the due date', () => {
    const due = new Date(DUE);
    computeRemindAt(due, 15, ON_60);
    expect(due.getTime()).toBe(DUE.getTime());
  });
});

describe('isReminderDue', () => {
  const task = (dueDate: Date | null, offset: number | null = null) => ({
    dueDate,
    reminderMinutesBefore: offset,
  });

  it('is not due before remindAt', () => {
    const now = new Date('2026-12-20T07:59:59.999Z');
    expect(isReminderDue(task(DUE), ON_60, now)).toBe(false);
  });

  it('is due from remindAt on', () => {
    expect(isReminderDue(task(DUE), ON_60, new Date('2026-12-20T08:00:00.000Z'))).toBe(true);
    expect(isReminderDue(task(DUE), ON_60, new Date('2026-12-20T08:30:00.000Z'))).toBe(true);
  });

  it('is not due once the due date has arrived (the overdue reminder takes over)', () => {
    expect(isReminderDue(task(DUE), ON_60, DUE)).toBe(false);
    expect(isReminderDue(task(DUE), ON_60, new Date('2026-12-21T00:00:00.000Z'))).toBe(false);
  });

  it('is never due when reminders are off', () => {
    expect(isReminderDue(task(DUE, 0), ON_60, new Date('2026-12-20T08:30:00.000Z'))).toBe(false);
  });

  it('is never due without a due date', () => {
    expect(isReminderDue(task(null), ON_60, new Date('2026-12-20T08:30:00.000Z'))).toBe(false);
  });
});

describe('isReminderEligibleStatus', () => {
  it('skips completed, cancelled and archived tasks', () => {
    expect(isReminderEligibleStatus('COMPLETED')).toBe(false);
    expect(isReminderEligibleStatus('CANCELLED')).toBe(false);
    expect(isReminderEligibleStatus('ARCHIVED')).toBe(false);
  });

  it('keeps open tasks', () => {
    expect(isReminderEligibleStatus('PENDING')).toBe(true);
    expect(isReminderEligibleStatus('IN_PROGRESS')).toBe(true);
  });
});

describe('dueReminderKey', () => {
  it('is the task id plus the due instant', () => {
    expect(dueReminderKey('task-1', DUE)).toBe('task-1@2026-12-20T09:00:00.000Z');
  });

  it('changes when the task is rescheduled, so it reminds again', () => {
    const moved = new Date('2026-12-22T09:00:00.000Z');
    expect(dueReminderKey('task-1', moved)).not.toBe(dueReminderKey('task-1', DUE));
  });
});

describe('TASK_REMINDER_CHOICES', () => {
  it('offers default, off, 15 min, 1 h and 1 day, in that order', () => {
    expect(TASK_REMINDER_CHOICES.map((c) => c.label)).toEqual([
      'Use my default',
      'Off',
      '15 minutes before',
      '1 hour before',
      '1 day before',
    ]);
    expect(TASK_REMINDER_CHOICES.map((c) => c.minutes)).toEqual([null, 0, 15, 60, 1440]);
  });
});
