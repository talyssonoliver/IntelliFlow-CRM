import { describe, it, expect } from 'vitest';
import { buildReceiptEmail } from '../receipt-email';

describe('buildReceiptEmail', () => {
  const num = 'RC-1001';
  const amount = '£167.00';

  it('builds subject and plain-text body', () => {
    const { subject, textBody } = buildReceiptEmail(num, amount, { status: 'paid' });
    expect(subject).toBe('Your Receipt RC-1001 from IntelliFlow CRM');
    expect(textBody).toContain('Receipt: RC-1001');
    expect(textBody).toContain('Amount: £167.00');
    expect(textBody).toContain('Status: paid');
  });

  it('wraps the HTML in the IntelliFlow brand shell', () => {
    const { htmlBody } = buildReceiptEmail(num, amount, { status: 'paid' });
    expect(htmlBody).toContain('<!DOCTYPE html>');
    expect(htmlBody).toContain('INTELLIFLOW');
    expect(htmlBody).toContain('#137fec');
    expect(htmlBody).toContain('background-color:#0f172a');
    expect(htmlBody).toContain('crm@leangency.com');
    expect(htmlBody).toContain('>Receipt RC-1001</h1>');
    expect(htmlBody).toContain('£167.00');
  });

  it('ends as our other emails do, and says how to reach us', () => {
    const { htmlBody, textBody } = buildReceiptEmail(num, amount, { status: 'paid' });
    expect(htmlBody).toContain('Sent by IntelliFlow CRM &middot; crm@leangency.com');
    for (const body of [htmlBody, textBody]) {
      expect(body).toContain('Questions? Write to crm@leangency.com.');
      expect(body).toContain('We reply by email within one working day, UK time.');
    }
  });

  it.each([
    ['in summer, when the UK is an hour ahead', '2026-06-09T23:30:00Z', '10 Jun 2026'],
    ['in winter', '2026-12-09T23:30:00Z', '9 Dec 2026'],
  ])('gives the day it was paid in UK time %s', (_case, paidAt, day) => {
    const receipt = { status: 'paid', paidAt: new Date(paidAt) };
    expect(buildReceiptEmail(num, amount, receipt).textBody).toContain(`Paid: ${day}`);
  });

  it('formats and shows the Paid row/line only when paidAt is given', () => {
    const paidAt = new Date('2026-06-09T12:00:00Z');
    const withPaid = buildReceiptEmail(num, amount, { status: 'paid', paidAt });
    expect(withPaid.htmlBody).toContain('9 Jun 2026');
    expect(withPaid.textBody).toContain('Paid: 9 Jun 2026');

    const noPaid = buildReceiptEmail(num, amount, { status: 'paid', paidAt: null });
    expect(noPaid.htmlBody).not.toContain('Paid');
    expect(noPaid.textBody).not.toContain('Paid:');
  });

  it('shows the "View receipt online" button + text link only with a hostedInvoiceUrl', () => {
    const withUrl = buildReceiptEmail(num, amount, {
      status: 'paid',
      hostedInvoiceUrl: 'https://pay.example/r',
    });
    expect(withUrl.htmlBody).toContain('https://pay.example/r');
    expect(withUrl.htmlBody).toContain('View receipt online');
    expect(withUrl.textBody).toContain('View receipt: https://pay.example/r');

    const noUrl = buildReceiptEmail(num, amount, { status: 'paid' });
    expect(noUrl.htmlBody).not.toContain('View receipt online');
  });

  it('escapes HTML in inputs (no injection)', () => {
    const { htmlBody } = buildReceiptEmail(num, amount, { status: '<script>x</script>' });
    expect(htmlBody).not.toContain('<script>x</script>');
    expect(htmlBody).toContain('&lt;script&gt;x&lt;/script&gt;');
  });
});
