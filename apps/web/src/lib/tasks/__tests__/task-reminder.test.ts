import { describe, it, expect } from 'vitest';
import {
  REMINDER_FORM_DEFAULT,
  computeRemindAt,
  describeReminderMinutes,
  reminderFormValueToMinutes,
  reminderMinutesToFormValue,
  reminderOptions,
} from '../task-reminder';

describe('task-reminder (web)', () => {
  it('re-exports the shared rule: remindAt = dueDate - (task offset ?? tenant default)', () => {
    const due = new Date('2026-12-20T09:00:00.000Z');
    const tenant = { enabled: true, minutesBefore: 60 };
    expect(computeRemindAt(due, 15, tenant)?.toISOString()).toBe('2026-12-20T08:45:00.000Z');
    expect(computeRemindAt(due, null, tenant)?.toISOString()).toBe('2026-12-20T08:00:00.000Z');
    expect(computeRemindAt(due, 0, tenant)).toBeNull();
  });

  describe('reminderMinutesToFormValue', () => {
    it('maps default, off and minutes to the select value', () => {
      expect(reminderMinutesToFormValue(null)).toBe(REMINDER_FORM_DEFAULT);
      expect(reminderMinutesToFormValue(undefined)).toBe('');
      expect(reminderMinutesToFormValue(0)).toBe('0');
      expect(reminderMinutesToFormValue(1440)).toBe('1440');
    });
  });

  describe('reminderFormValueToMinutes', () => {
    it('maps the select value back to stored minutes', () => {
      expect(reminderFormValueToMinutes('')).toBeNull();
      expect(reminderFormValueToMinutes('0')).toBe(0);
      expect(reminderFormValueToMinutes('15')).toBe(15);
      expect(reminderFormValueToMinutes('1440')).toBe(1440);
    });

    it('treats anything unreadable or out of range as the default', () => {
      expect(reminderFormValueToMinutes('abc')).toBeNull();
      expect(reminderFormValueToMinutes('-5')).toBeNull();
      expect(reminderFormValueToMinutes('1.5')).toBeNull();
      expect(reminderFormValueToMinutes('40321')).toBeNull();
    });
  });

  describe('describeReminderMinutes', () => {
    it('speaks in the largest whole unit', () => {
      expect(describeReminderMinutes(1)).toBe('1 minute before');
      expect(describeReminderMinutes(90)).toBe('90 minutes before');
      expect(describeReminderMinutes(60)).toBe('1 hour before');
      expect(describeReminderMinutes(120)).toBe('2 hours before');
      expect(describeReminderMinutes(1440)).toBe('1 day before');
      expect(describeReminderMinutes(2880)).toBe('2 days before');
    });
  });

  describe('reminderOptions', () => {
    it('lists the five choices when the value is one of them', () => {
      for (const current of ['', '0', '15', '60', '1440']) {
        expect(reminderOptions(current)).toHaveLength(5);
      }
    });

    it('adds the stored offset when the presets do not cover it', () => {
      const options = reminderOptions('120');
      expect(options).toHaveLength(6);
      expect(options.at(-1)).toEqual({ value: '120', label: '2 hours before' });
    });

    it('does not add an option for an unreadable value', () => {
      expect(reminderOptions('abc')).toHaveLength(5);
    });
  });
});
