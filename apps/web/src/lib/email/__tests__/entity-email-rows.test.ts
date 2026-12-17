import { describe, expect, it } from 'vitest';
import { entityEmailRows, entityEmailLabel, type EntityEmail } from '../entity-email-rows';

const mail = (over: Partial<EntityEmail> = {}): EntityEmail => ({
  id: 'e1',
  subject: 'Proposal',
  direction: 'outbound',
  status: 'SENT',
  receivedAt: '2026-12-01T09:00:00.000Z',
  ...over,
});

describe('entityEmailRows (PG-084)', () => {
  it('takes the direction the server gave, not who is among the recipients', () => {
    const rows = entityEmailRows([
      mail({ id: 'in', direction: 'inbound', status: 'DELIVERED' }),
      mail({ id: 'out', direction: 'outbound' }),
    ]);
    expect(rows.map((r) => [r.id, r.direction, r.label])).toEqual([
      ['in', 'inbound', 'Received'],
      ['out', 'outbound', 'Sent'],
    ]);
  });

  it('keeps the order it was given and carries what the row shows and opens', () => {
    const rows = entityEmailRows([
      mail({ id: 'a', subject: '  ', htmlBody: '<p>x</p>', textBody: 't' }),
      mail({ id: 'b' }),
    ]);
    expect(rows.map((r) => r.id)).toEqual(['a', 'b']);
    expect(rows[0]).toMatchObject({
      subject: '(No subject)',
      htmlBody: '<p>x</p>',
      textBody: 't',
      sentAt: '2026-12-01T09:00:00.000Z',
      attachments: [],
      activityId: null,
    });
  });

  it('carries the timeline entry a mail was logged as', () => {
    expect(entityEmailRows([mail({ leadActivityId: 'act-9' })])[0]?.activityId).toBe('act-9');
  });
});

describe('entityEmailLabel', () => {
  it.each([
    ['inbound', 'DELIVERED', 'Received'],
    ['outbound', 'SENT', 'Sent'],
    ['outbound', 'OPENED', 'Opened'],
    ['outbound', 'CLICKED', 'Opened'],
    ['outbound', 'BOUNCED', 'Bounced'],
    ['outbound', 'FAILED', 'Not sent'],
    ['outbound', 'PENDING', 'Not sent'],
    ['outbound', 'DELIVERED', 'Sent'],
  ] as const)('%s %s reads %s', (direction, status, label) => {
    expect(entityEmailLabel(direction, status)).toBe(label);
  });
});
