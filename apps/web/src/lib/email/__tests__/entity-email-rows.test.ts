import { describe, expect, it } from 'vitest';
import { entityEmailRows, entityEmailLabel, type EntityEmail } from '../entity-email-rows';

const ADA = 'ada@example.invalid';
const mail = (over: Partial<EntityEmail> = {}): EntityEmail => ({
  id: 'e1',
  subject: 'Proposal',
  from: { address: 'me@acme.example.invalid' },
  to: [{ address: ADA }],
  status: 'SENT',
  receivedAt: '2026-12-01T09:00:00.000Z',
  ...over,
});

describe('entityEmailRows (PG-084)', () => {
  it('reads mail sent by the lead as received, whatever the case of the address', () => {
    const [row] = entityEmailRows([mail({ from: { address: 'Ada@Example.Invalid' } })], ADA);
    expect(row).toMatchObject({ direction: 'inbound', label: 'Received' });
  });

  it('reads mail addressed to the person as sent, even when it was synced as delivered', () => {
    const [row] = entityEmailRows(
      [mail({ status: 'DELIVERED', to: [{ address: ` ${ADA.toUpperCase()}` }] })],
      ADA
    );
    expect(row).toMatchObject({ direction: 'outbound', label: 'Sent' });
  });

  it('reads cc-ed mail as sent too', () => {
    const [row] = entityEmailRows(
      [mail({ to: [{ address: 'x@y.example.invalid' }], cc: [{ address: ADA }] })],
      ADA
    );
    expect(row?.direction).toBe('outbound');
  });

  it('reads delivered mail that names neither side as received, and other statuses as sent', () => {
    const other = { to: [{ address: 'team@acme.example.invalid' }] };
    expect(entityEmailRows([mail({ ...other, status: 'DELIVERED' })], ADA)[0]?.direction).toBe(
      'inbound'
    );
    expect(entityEmailRows([mail({ ...other, status: 'SENT' })], ADA)[0]?.direction).toBe(
      'outbound'
    );
  });

  it('treats a missing entity address as nobody: delivered mail is received, the rest sent', () => {
    expect(entityEmailRows([mail({ status: 'DELIVERED' })], null)[0]?.direction).toBe('inbound');
    expect(entityEmailRows([mail()], undefined)[0]?.direction).toBe('outbound');
  });

  it('keeps the order it was given and carries what the row shows and opens', () => {
    const rows = entityEmailRows(
      [mail({ id: 'a', subject: '', htmlBody: '<p>x</p>', textBody: 't' }), mail({ id: 'b' })],
      ADA
    );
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
    expect(entityEmailRows([mail({ leadActivityId: 'act-9' })], ADA)[0]?.activityId).toBe('act-9');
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
