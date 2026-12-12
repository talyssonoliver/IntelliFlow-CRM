import { describe, it, expect } from 'vitest';
import {
  findPlaceholders,
  findUnsupportedClaims,
  guardFlags,
  stripPlaceholders,
} from '../reply-draft-guard.js';

const NONE = { thread: 'Hello, can you help me?' };

describe('reply-draft guard (register #67-69)', () => {
  describe('the three real failures are caught', () => {
    it('flags "[Your name]" and "[Company name]"', () => {
      expect(findPlaceholders('Best regards,\n[Your name]\n[Company name]')).toEqual([
        '[Your name]',
        '[Company name]',
      ]);
      expect(guardFlags('Thanks.\n[Your name]', NONE)).toContain('placeholder');
    });

    it('flags an availability promise that is not in the thread', () => {
      const body = 'Thanks for getting in touch. We have availability later this week.';
      expect(guardFlags(body, { thread: 'My boiler is leaking, can someone come?' })).toContain(
        'availability'
      );
    });

    it('flags a plan tier and billing offer that is not in the thread', () => {
      const body = 'We can look at a smaller plan tier and also monthly billing.';
      const flags = guardFlags(body, { thread: 'Is there something cheaper for two people?' });
      expect(flags).toContain('plan');
    });

    it('flags a currency amount that is not in the thread', () => {
      expect(guardFlags('The fee is £120 per month.', NONE)).toContain('amount');
    });
  });

  describe('the passing drafts stay clean', () => {
    const drafts: Array<[string, string, string]> = [
      [
        'salon reschedule',
        'Hi Maya, thanks for letting us know. I will check the diary and confirm a new time for your appointment shortly.\n\nBest regards,\nSam',
        'Hi, I need to move my appointment, I am ill.',
      ],
      [
        'late-delivery apology',
        'Dear Mr Okoye, I am sorry your order has not arrived. I will look into it with the courier and come back to you.\n\nBest regards',
        'My order is late and nobody has replied to me.',
      ],
      [
        'vague enquiry',
        'Thanks for your message. Could you tell me a little more about what you need so I can help?\n\nBest regards,\nSam',
        'Hi, I have a question about your services.',
      ],
    ];
    it.each(drafts)('%s', (_name, body, thread) => {
      expect(guardFlags(body, { thread })).toEqual([]);
    });
  });

  describe('a claim the thread or the facts support passes', () => {
    it('price in the thread', () => {
      const thread = 'You quoted £120 last time, is that still right?';
      expect(findUnsupportedClaims('Yes, £120 is still right.', { thread })).toEqual([]);
    });
    it('slot in the thread', () => {
      const thread = 'Could you come tomorrow?';
      expect(findUnsupportedClaims('Yes, tomorrow works.', { thread })).toEqual([]);
    });
    it('price or plan in the workspace facts', () => {
      const facts = { thread: 'How much?', facts: ['Starter plan costs £20 a month'] };
      expect(findUnsupportedClaims('The Starter plan costs £20 a month.', facts)).toEqual([]);
    });
    it('weekday with a time needs the thread or facts', () => {
      expect(guardFlags('We can do Friday at 3pm.', NONE)).toContain('availability');
      expect(guardFlags('We can do Friday at 3pm.', { thread: 'Friday at 3pm suits me' })).toEqual(
        []
      );
    });
  });

  describe('stripPlaceholders', () => {
    it('drops lines that are only placeholders', () => {
      expect(stripPlaceholders('Thanks.\n\nBest regards,\n[Your name]\n[Company name]')).toBe(
        'Thanks.\n\nBest regards,'
      );
    });
    it('strips inline tokens and keeps the rest', () => {
      expect(stripPlaceholders('Best regards, [Your name] at Acme')).toBe('Best regards, at Acme');
    });
    it('leaves a clean body unchanged', () => {
      expect(stripPlaceholders('Hello.\nBest regards')).toBe('Hello.\nBest regards');
    });
  });

  describe('availability: stated slots flag, deferrals do not', () => {
    it.each([
      "I will check this week's availability and confirm whether we can visit this week.",
      'I will confirm availability once I have them.',
      "I'm checking our availability for this Thursday and Friday morning and will confirm which appointment times are open.",
    ])('does not flag the deferral: %s', (body) => {
      expect(guardFlags(body, NONE)).toEqual([]);
    });

    it('still flags "We have availability later this week."', () => {
      expect(guardFlags('We have availability later this week.', NONE)).toContain('availability');
    });

    it('flags "available on", and a date with a time', () => {
      expect(guardFlags('We are available on Friday.', NONE)).toContain('availability');
      expect(guardFlags('Come on 3rd March at 10am.', NONE)).toContain('availability');
    });
  });

  describe('meta phrases (flag "meta")', () => {
    it.each([
      'The details of what we offer were not included in this thread, so I will need to confirm them.',
      'Based on the information I was given, we can help.',
      'As an AI, I cannot confirm.',
      'I cannot see that in the details provided.',
    ])('flags: %s', (body) => {
      expect(guardFlags(body, NONE)).toContain('meta');
    });

    it('does not flag a clean question back to the contact', () => {
      expect(
        guardFlags('Could you tell me a little more about what you need so I can help?', NONE)
      ).toEqual([]);
    });
  });

  describe('times are compared normalised (register #71)', () => {
    const salon = 'I will check our availability for next week on Tuesday or Wednesday after 4pm.';
    const thread = 'Hi, I need to rebook my colour, ideally Tuesday or Wednesday after 4';

    it('the salon sentence does not flag against its thread', () => {
      expect(guardFlags(salon, { thread })).toEqual([]);
    });

    it('a stated slot (not a deferral) is supported by the same weekday and time in other forms', () => {
      const stated = 'We can do Tuesday at 4pm.';
      for (const form of ['Tuesday after 4', 'Tuesday 4 pm', 'tuesday 16:00', 'Tuesday 4:00PM']) {
        expect(guardFlags(stated, { thread: `Could you do ${form}?` })).toEqual([]);
      }
    });

    it('a different time is not supported', () => {
      expect(guardFlags('We can do Tuesday at 5pm.', { thread: 'Tuesday after 4' })).toContain(
        'availability'
      );
    });

    it('a slot on a weekday and time the thread lacks still flags', () => {
      expect(
        guardFlags('We have a slot on Thursday at 10am.', {
          thread: 'Can you fit me in on Monday?',
        })
      ).toContain('availability');
    });

    it('the deferral form never flags, even with a weekday and time', () => {
      expect(guardFlags(salon, NONE)).toEqual([]);
    });
  });

  describe('a deferral clause does not exempt a clause that asserts a slot', () => {
    it.each([
      'I will check, and we have a slot on Thursday at 10am.',
      "I'll confirm the price but we are available on Friday at 9.",
    ])('flags: %s', (body) => {
      expect(guardFlags(body, NONE)).toContain('availability');
    });

    it.each([
      "I will check this week's availability and confirm whether we can visit this week.",
      'I will confirm availability once I have them.',
      "I'm checking our availability for this Thursday and Friday morning and will confirm which appointment times are open.",
      'I will check our availability for next week on Tuesday or Wednesday after 4pm.',
    ])('still does not flag the deferral: %s', (body) => {
      expect(guardFlags(body, NONE)).toEqual([]);
    });
  });

  describe('am and pm are not collapsed (codex: availability-am-pm-collision)', () => {
    const flagged = (draft: string, thread: string) =>
      guardFlags(draft, { thread }).includes('availability');

    it('4am in the thread does not support 4pm', () => {
      expect(flagged('We can do Tuesday at 4pm.', 'Tuesday at 4am please')).toBe(true);
    });
    it('16:00 supports 4pm, not 4am', () => {
      expect(flagged('We can do Tuesday at 4pm.', 'Tuesday at 16:00 works')).toBe(false);
      expect(flagged('We can do Tuesday at 4am.', 'Tuesday at 16:00 works')).toBe(true);
    });
    it('16:00 in the draft against 4am in the thread is flagged', () => {
      expect(flagged('We can do Tuesday at 16:00.', 'Tuesday at 4am please')).toBe(true);
    });
    it('12pm and 12am differ', () => {
      expect(flagged('We can do Tuesday at 12pm.', 'Tuesday at 12am')).toBe(true);
      expect(flagged('We can do Tuesday at 12pm.', 'Tuesday at 12pm')).toBe(false);
    });
    it('a bare hour matches either meridiem, in both directions', () => {
      expect(flagged('We can do Tuesday at 4pm.', 'Tuesday after 4')).toBe(false);
      expect(flagged('We can do Tuesday at 4am.', 'Tuesday after 4')).toBe(false);
      expect(flagged('We can do Tuesday after 4.', 'Tuesday at 4pm')).toBe(false);
      expect(flagged('We can do Tuesday after 4.', 'Tuesday at 4am')).toBe(false);
    });
    it('a leading-zero 24-hour time is exact', () => {
      expect(flagged('We can do Tuesday at 9am.', 'Tuesday at 09:00')).toBe(false);
      expect(flagged('We can do Tuesday at 9pm.', 'Tuesday at 09:00')).toBe(true);
    });
  });

  describe('the weekday and the time come from the same supporting slot (codex: day-time association)', () => {
    const flagged = (draft: string, thread: string) =>
      guardFlags(draft, { thread }).includes('availability');

    it('a weekday and a time from different days are not combined', () => {
      const thread = 'Monday at 4pm would suit me, or Tuesday at 9am';
      expect(flagged('We can do Tuesday at 4pm.', thread)).toBe(true);
      expect(flagged('We can do Monday at 4pm.', thread)).toBe(false);
      expect(flagged('We can do Tuesday at 9am.', thread)).toBe(false);
    });
    it('a list of weekdays shares the time that follows it', () => {
      const thread = 'ideally Tuesday or Wednesday after 4';
      expect(flagged('We can do Wednesday at 4pm.', thread)).toBe(false);
      expect(flagged('We can do Thursday at 4pm.', thread)).toBe(true);
    });
    it('a time before its weekday ("4pm on Tuesday") belongs to that weekday', () => {
      expect(flagged('We can do Tuesday at 4pm.', 'Could you do 4pm on Tuesday?')).toBe(false);
      expect(flagged('We can do Monday at 4pm.', 'Could you do 4pm on Tuesday?')).toBe(true);
    });
    it('sentences are separate slots', () => {
      expect(flagged('We can do Tuesday at 4pm.', 'I am free Tuesday. Also 4pm works.')).toBe(true);
    });
  });

  describe('time-before-day slots and wrapped lines (codex round 3)', () => {
    const flagged = (draft: string, thread: string, facts?: string[]) =>
      guardFlags(draft, { thread, ...(facts ? { facts } : {}) }).includes('availability');

    it('each "<time> on <day>" belongs to its own day', () => {
      const thread = 'Could you do 4pm on Monday or 9am on Tuesday?';
      expect(flagged('We can do Monday at 9am.', thread)).toBe(true);
      expect(flagged('We can do Tuesday at 4pm.', thread)).toBe(true);
      expect(flagged('We can do Monday at 4pm.', thread)).toBe(false);
      expect(flagged('We can do Tuesday at 9am.', thread)).toBe(false);
    });
    it('a weekday and its time wrapped across a newline stay together', () => {
      expect(flagged('We can do Tuesday at 4pm.', 'Could you do Tuesday\nat 4pm?')).toBe(false);
    });
    it('separate entries (blank line, or separate facts) stay apart', () => {
      expect(flagged('We can do Tuesday at 4pm.', 'Tuesday\n\n4pm')).toBe(true);
      expect(flagged('We can do Tuesday at 4pm.', 'Hello', ['Tuesday', '4pm'])).toBe(true);
    });
  });

  describe('mixed time-before-day and day-before-time (codex round 4)', () => {
    const flagged = (draft: string, thread: string) =>
      guardFlags(draft, { thread }).includes('availability');

    it('a weekday that brings its own time does not inherit the earlier one', () => {
      const thread = '4pm on Monday or Tuesday at 9am';
      expect(flagged('We can do Tuesday at 4pm.', thread)).toBe(true);
      expect(flagged('We can do Monday at 9am.', thread)).toBe(true);
      expect(flagged('We can do Monday at 4pm.', thread)).toBe(false);
      expect(flagged('We can do Tuesday at 9am.', thread)).toBe(false);
    });
  });

  describe('shared and leading times (issue #1633)', () => {
    const flagged = (draft: string, thread: string) =>
      guardFlags(draft, { thread }).includes('availability');

    it('a leading time shared by a weekday list covers each weekday', () => {
      const thread = 'Could you do 4pm on Monday or Tuesday?';
      expect(flagged('We can do Tuesday at 4pm.', thread)).toBe(false);
      expect(flagged('We can do Monday at 4pm.', thread)).toBe(false);
      expect(flagged('We can do Tuesday at 5pm.', thread)).toBe(true);
    });

    it('"4pm on Monday or Tuesday at 9am" stays two slots', () => {
      const thread = '4pm on Monday or Tuesday at 9am';
      expect(flagged('We can do Tuesday at 4pm.', thread)).toBe(true);
      expect(flagged('We can do Tuesday at 9am.', thread)).toBe(false);
      expect(flagged('We can do Monday at 4pm.', thread)).toBe(false);
    });

    // [phrasing, [draft slot, flagged?][]]
    const table: Array<[string, Array<[string, boolean]>]> = [
      [
        'Mon or Tue at 4pm',
        [
          ['Tuesday at 4pm', false],
          ['Tuesday at 4am', true],
        ],
      ],
      [
        'Monday or Tuesday at 4pm',
        [
          ['Tuesday at 4pm', false],
          ['Tuesday at 4am', true],
        ],
      ],
      ['4pm Mon/Tue', [['Tuesday at 4pm', false]]],
      ['4pm Monday/Tuesday', [['Tuesday at 4pm', false]]],
      [
        'at 9 on Monday or 10 on Tuesday',
        [
          ['Monday at 9am', false],
          ['Tuesday at 10am', false],
          ['Tuesday at 9am', true],
          ['Monday at 10am', true],
        ],
      ],
      ['Monday, Tuesday or Wednesday after 4', [['Wednesday at 4pm', false]]],
      [
        'Tuesday 9am or Thursday 2pm',
        [
          ['Thursday at 2pm', false],
          ['Tuesday at 2pm', true],
        ],
      ],
      [
        '9am-11am on Friday',
        [
          ['Friday at 9am', false],
          ['Friday at 3pm', true],
        ],
      ],
      ['Could you do Tuesday?\n\nAnd 4pm works for me', [['Tuesday at 4pm', true]]],
    ];
    it.each(table)('shared-time phrasing: %j', (thread, slots) => {
      for (const [slot, expectFlag] of slots) {
        expect([thread, slot, flagged(`We can do ${slot}.`, thread)]).toEqual([
          thread,
          slot,
          expectFlag,
        ]);
      }
    });
  });
});
