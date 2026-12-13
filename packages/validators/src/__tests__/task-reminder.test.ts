import { describe, it, expect } from 'vitest';
import { createTaskSchema, taskReminderMinutesSchema, updateTaskSchema } from '../task';

const TASK_ID = 'c1234567890abcdef';

describe('task reminder offset validators (PG-081)', () => {
  it('accepts null/default (omitted), off (0) and minutes up to 28 days', () => {
    expect(taskReminderMinutesSchema.parse(0)).toBe(0);
    expect(taskReminderMinutesSchema.parse(15)).toBe(15);
    expect(taskReminderMinutesSchema.parse(40320)).toBe(40320);
  });

  it('rejects negative, fractional and too-long offsets', () => {
    for (const bad of [-1, 1.5, 40321, Number.NaN]) {
      expect(taskReminderMinutesSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('is optional and nullable on create', () => {
    expect(createTaskSchema.parse({ title: 'x' }).reminderMinutesBefore).toBeUndefined();
    expect(
      createTaskSchema.parse({ title: 'x', reminderMinutesBefore: null }).reminderMinutesBefore
    ).toBeNull();
    expect(
      createTaskSchema.parse({ title: 'x', reminderMinutesBefore: 60 }).reminderMinutesBefore
    ).toBe(60);
    expect(createTaskSchema.safeParse({ title: 'x', reminderMinutesBefore: 99999 }).success).toBe(
      false
    );
  });

  it('is optional and nullable on update (null puts the task back on the tenant default)', () => {
    expect(updateTaskSchema.parse({ id: TASK_ID }).reminderMinutesBefore).toBeUndefined();
    expect(
      updateTaskSchema.parse({ id: TASK_ID, reminderMinutesBefore: null }).reminderMinutesBefore
    ).toBeNull();
    expect(
      updateTaskSchema.parse({ id: TASK_ID, reminderMinutesBefore: 0 }).reminderMinutesBefore
    ).toBe(0);
    expect(updateTaskSchema.safeParse({ id: TASK_ID, reminderMinutesBefore: -5 }).success).toBe(
      false
    );
  });
});
