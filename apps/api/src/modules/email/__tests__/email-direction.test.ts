import { describe, expect, it } from 'vitest';
import { isOutbound as fromRouter } from '../email-log.router';
import { directionOf, isOutbound } from '../email-direction';

describe('email direction (PG-084)', () => {
  it('is the same rule "Log to contact" uses', () => {
    expect(fromRouter).toBe(isOutbound);
  });

  it('reads mail the CRM sent as outbound and mail it received as inbound', () => {
    expect(directionOf({ status: 'SENT', userId: 'u1', metadata: null })).toBe('outbound');
    expect(directionOf({ status: 'OPENED', userId: null, metadata: null })).toBe('outbound');
    expect(directionOf({ status: 'DELIVERED', userId: null, metadata: null })).toBe('inbound');
    expect(directionOf({ status: 'DELIVERED', userId: 'u1', metadata: { folder: 'inbox' } })).toBe(
      'inbound'
    );
    expect(directionOf({ status: 'DELIVERED', userId: 'u1', metadata: { folder: 'sent' } })).toBe(
      'outbound'
    );
  });
});
