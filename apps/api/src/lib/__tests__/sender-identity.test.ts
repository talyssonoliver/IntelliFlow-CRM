/**
 * The sender setting may be a bare address or "Name <address>"; both give the outbound
 * mail a valid address, and EMAIL_FROM_NAME names the sender when set.
 */
import { describe, it, expect } from 'vitest';
import { parseSenderSetting, senderIdentityFromEnv } from '../sender-identity';

describe('parseSenderSetting', () => {
  it.each([
    ['bookings@example.invalid', { fromAddress: 'bookings@example.invalid' }],
    [
      'Aurora Bookings <bookings@example.invalid>',
      { fromAddress: 'bookings@example.invalid', fromName: 'Aurora Bookings' },
    ],
    [
      '  "Aurora, Bookings"   <bookings@example.invalid> ',
      { fromAddress: 'bookings@example.invalid', fromName: 'Aurora, Bookings' },
    ],
    ['<bookings@example.invalid>', { fromAddress: 'bookings@example.invalid' }],
  ])('reads %j', (value, expected) => {
    expect(parseSenderSetting(value)).toEqual(expected);
  });

  it('leaves a value it cannot read unchanged, so the send reports it', () => {
    expect(parseSenderSetting('Aurora <not an address')).toEqual({
      fromAddress: 'Aurora <not an address',
    });
  });
});

describe('senderIdentityFromEnv', () => {
  it('prefers RESEND_FROM_EMAIL, then EMAIL_FROM_ADDRESS, then the default', () => {
    expect(
      senderIdentityFromEnv({
        RESEND_FROM_EMAIL: 'a@example.invalid',
        EMAIL_FROM_ADDRESS: 'b@example.invalid',
      }).fromAddress
    ).toBe('a@example.invalid');
    expect(senderIdentityFromEnv({ EMAIL_FROM_ADDRESS: 'b@example.invalid' }).fromAddress).toBe(
      'b@example.invalid'
    );
    expect(senderIdentityFromEnv({}, 'c@example.invalid')).toEqual({
      fromAddress: 'c@example.invalid',
    });
  });

  it('lets EMAIL_FROM_NAME name the sender over the name in the address setting', () => {
    expect(
      senderIdentityFromEnv({
        RESEND_FROM_EMAIL: 'Old Name <a@example.invalid>',
        EMAIL_FROM_NAME: 'Aurora',
      })
    ).toEqual({ fromAddress: 'a@example.invalid', fromName: 'Aurora' });
  });
});
