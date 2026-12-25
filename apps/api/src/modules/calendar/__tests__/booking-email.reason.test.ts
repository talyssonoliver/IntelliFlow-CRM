/**
 * Why a booking email was not sent, logged as a fixed reason (never an address, a name or a
 * provider body), and the fixed cancellation email a public booker gets when the business
 * cancels.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createEmailServiceAdapter, RealNotificationServiceAdapter } from '@intelliflow/adapters';
import {
  buildBookerCancellation,
  sendBookerCancellation,
  sendBookingEmails,
  sendFailureReason,
  type BookingCancellationDetails,
  type BookingEmailDetails,
} from '../booking-email';
import { senderIdentityFromEnv } from '../../../lib/sender-identity';

const BOOKER = 'ada@example.invalid';
const HOST = 'host@firm.example.invalid';

function details(overrides: Partial<BookingEmailDetails> = {}): BookingEmailDetails {
  return {
    firmName: 'Smith & Co Law',
    eventName: 'Initial consultation',
    startsAt: new Date('2026-11-02T10:00:00Z'),
    endsAt: new Date('2026-11-02T10:30:00Z'),
    timezone: 'Europe/London',
    locationType: 'VIDEO',
    locationDetails: 'https://meet.example.invalid/smith',
    bookerName: 'Ada Lovelace',
    bookerEmail: BOOKER,
    answers: { phone: '+44 20 7946 0000' },
    hostEmail: HOST,
    matchedExistingRecord: false,
    ...overrides,
  };
}

function cancellation(
  overrides: Partial<BookingCancellationDetails> = {}
): BookingCancellationDetails {
  return {
    firmName: 'Smith & Co Law',
    eventName: 'Initial consultation',
    startsAt: new Date('2026-11-02T10:00:00Z'),
    endsAt: new Date('2026-11-02T10:30:00Z'),
    timezone: 'Europe/London',
    bookerEmail: BOOKER,
    hostEmail: HOST,
    ...overrides,
  };
}

/** A key-shaped value assembled at runtime; it only ever reaches the stubbed fetch. */
const LOCAL_KEY = ['local', 'test', 'key'].join('-');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('sendFailureReason', () => {
  it.each([
    ['email notification delivery failed: Recipients list is empty', 'no-recipient'],
    ['Email delivery failed (provider error 401)', 'provider-refused'],
    ['Rate limit exceeded', 'rate-limited'],
    ['This operation was aborted', 'timeout'],
    ['fetch failed', 'network'],
    [
      '[\n  {\n    "code": "invalid_format",\n    "path": [\n      "from",\n      "email"\n    ]\n  }\n]',
      'invalid-sender-address',
    ],
    ['[{"code":"invalid_format","path":["recipients",0,"email"]}]', 'invalid-recipient-address'],
    ['[{"code":"invalid_format","path":["replyTo","email"]}]', 'invalid-reply-to-address'],
    ['[{"code":"too_small","path":["subject"]}]', 'invalid-message'],
    ['something else entirely', 'unknown'],
  ])('reads %j as %s', (message, reason) => {
    expect(sendFailureReason(new Error(message)).reason).toBe(reason);
  });

  it('keeps the provider status code, which carries no personal data', () => {
    expect(sendFailureReason(new Error('Email delivery failed (provider error 403)'))).toEqual({
      reason: 'provider-refused',
      status: 403,
    });
  });

  it('copes with a value that is not an Error', () => {
    expect(sendFailureReason(undefined).reason).toBe('unknown');
    expect(sendFailureReason({ message: 'Rate limit exceeded' }).reason).toBe('rate-limited');
  });
});

describe('booking email failure log', () => {
  it('logs the reason of a refused send without addresses, names or provider text', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sendEmail = vi.fn().mockResolvedValue({
      isFailure: true,
      error: new Error(`email notification delivery failed: mailbox full for ${BOOKER}`),
    });
    await sendBookingEmails({ sendEmail }, details());
    expect(warn).toHaveBeenCalledWith('[public-booking] Booking email was not sent', {
      kind: 'booker-confirmation',
      reason: 'unknown',
    });
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(BOOKER);
    expect(logged).not.toContain(HOST);
    expect(logged).not.toContain('Ada');
  });

  // Reproduces the first local run: the sender was set as "Name <address>", which the
  // outbound schema refuses before any request leaves, so neither email was sent.
  it('names an invalid sender address as the reason, and sends nothing', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchStub = vi.fn();
    vi.stubGlobal('fetch', fetchStub);
    const sender = new RealNotificationServiceAdapter(
      createEmailServiceAdapter({ resendApiKey: LOCAL_KEY }),
      { fromAddress: 'Aurora Bookings <bookings@example.invalid>' }
    );
    await sendBookingEmails(sender, details());
    expect(fetchStub).not.toHaveBeenCalled();
    expect(warn.mock.calls.map(([, meta]) => meta)).toEqual([
      { kind: 'booker-confirmation', reason: 'invalid-sender-address' },
      { kind: 'host-notification', reason: 'invalid-sender-address' },
    ]);
  });

  it('sends both emails once the "Name <address>" setting is read as name and address', async () => {
    const fetchStub = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchStub);
    const identity = senderIdentityFromEnv({
      RESEND_FROM_EMAIL: 'Aurora Bookings <bookings@example.invalid>',
    });
    const sender = new RealNotificationServiceAdapter(
      createEmailServiceAdapter({ resendApiKey: LOCAL_KEY }),
      identity
    );
    await sendBookingEmails(sender, details());
    expect(fetchStub).toHaveBeenCalledTimes(2);
    const bodies = fetchStub.mock.calls.map(([, init]) => JSON.parse(String(init.body)));
    expect(bodies.map((b) => b.from)).toEqual([
      'Aurora Bookings <bookings@example.invalid>',
      'Aurora Bookings <bookings@example.invalid>',
    ]);
    expect(bodies.map((b) => b.to)).toEqual([[BOOKER], [HOST]]);
  });

  it.each([
    ['a comma', { EMAIL_FROM_NAME: 'Smith, Jones & Co' }, '"Smith, Jones & Co"'],
    ['quotes', { EMAIL_FROM_NAME: 'The "Best" Cleaners' }, '"The \\"Best\\" Cleaners"'],
    [
      'a quoted name with a comma in the address setting',
      { RESEND_FROM_EMAIL: '"Smith, Jones" <bookings@example.invalid>' },
      '"Smith, Jones"',
    ],
    ['a plain name', { EMAIL_FROM_NAME: 'Aurora Bookings' }, 'Aurora Bookings'],
  ])('gives the provider a correctly quoted sender for %s', async (_case, env, name) => {
    const fetchStub = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchStub);
    const identity = senderIdentityFromEnv({
      RESEND_FROM_EMAIL: 'bookings@example.invalid',
      ...env,
    });
    const sender = new RealNotificationServiceAdapter(
      createEmailServiceAdapter({ resendApiKey: LOCAL_KEY }),
      identity
    );
    await sendBookerCancellation(sender, cancellation());
    expect(fetchStub).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String(fetchStub.mock.calls[0]![1].body));
    expect(body.from).toBe(`${name} <bookings@example.invalid>`);
  });
});

describe('buildBookerCancellation', () => {
  it('goes to the booker with the host as reply-to and a fixed subject', () => {
    const mail = buildBookerCancellation(cancellation());
    expect(mail.to).toEqual([BOOKER]);
    expect(mail.replyTo).toBe(HOST);
    expect(mail.subject).toBe('Booking cancelled: Initial consultation');
    expect(mail.textBody).toContain('Monday 2 November 2026, 10:00–10:30 (Europe/London)');
    expect(mail.textBody).toMatch(/Smith & Co Law has cancelled/);
    expect(mail.htmlBody).toContain('Smith &amp; Co Law has cancelled');
  });

  it('strips line breaks from the event name in the subject and escapes the body', () => {
    const mail = buildBookerCancellation(
      cancellation({ eventName: 'Intro\r\nBcc: x@example.invalid', firmName: '<b>Firm</b>' })
    );
    expect(mail.subject).not.toMatch(/[\r\n]/);
    expect(mail.htmlBody).toContain('&lt;b&gt;Firm&lt;/b&gt;');
    expect(mail.htmlBody).not.toContain('<b>Firm</b>');
  });

  it('reads naturally when the business name and the event name are missing', () => {
    const mail = buildBookerCancellation(cancellation({ firmName: null, eventName: null }));
    expect(mail.subject).toBe('Your booking was cancelled');
    expect(mail.textBody).toContain('Your booking has been cancelled by the business.');
    expect(mail.textBody).toContain('To book another time, contact the business by replying');
    expect(mail.textBody).not.toMatch(/The business/);
    expect(mail.htmlBody).toContain('Your booking has been cancelled by the business.');
  });

  it('keeps the business name when only the event name is missing', () => {
    const mail = buildBookerCancellation(cancellation({ eventName: null, hostEmail: null }));
    expect(mail.subject).toBe('Your booking was cancelled');
    expect(mail.textBody).toContain('Smith & Co Law has cancelled your booking.');
    expect(mail.textBody).toContain('To book another time, contact Smith & Co Law.');
  });

  it('logs a refused cancellation email with its reason only', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const sendEmail = vi
      .fn()
      .mockResolvedValue({ isFailure: true, error: new Error('Rate limit exceeded') });
    await expect(sendBookerCancellation({ sendEmail }, cancellation())).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith('[public-booking] Booking email was not sent', {
      kind: 'booker-cancellation',
      reason: 'rate-limited',
    });
  });

  it('reports a sent cancellation', async () => {
    const sendEmail = vi.fn().mockResolvedValue({ isFailure: false });
    await expect(sendBookerCancellation({ sendEmail }, cancellation())).resolves.toBe(true);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });
});
