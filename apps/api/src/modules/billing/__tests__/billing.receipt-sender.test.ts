/**
 * The receipt a customer asks for by email (#1697) comes from the sender that every other email of
 * ours has. The environment may hold "Name <address>", which the email provider refuses as an address.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { billingRouter, clearBillingCache } from '../billing.router';
import { checkoutDb } from './checkout-db';

const sendEmail = vi.hoisted(() => vi.fn());
vi.mock('@intelliflow/adapters', async (original) => ({
  ...(await original<object>()),
  createEmailServiceAdapter: () => ({ sendEmail }),
  StripeAdapter: class {
    getInvoice = async () => ({
      isSuccess: true,
      isFailure: false,
      value: {
        ...{ id: 'in_1', number: 'A-1', customerId: 'cus_1', status: 'paid', currency: 'gbp' },
        ...{ amountPaid: 7_900, amountDue: 7_900, created: new Date('2026-12-01') },
      },
    });
  },
}));

const send = () =>
  billingRouter
    .createCaller({
      user: {
        ...{ userId: 'u1', email: 'a@example.invalid', role: 'ADMIN', tenantId: 't1' },
        ...{ stripeCustomerId: 'cus_1', emailVerified: true },
      },
      prisma: checkoutDb(),
    } as never)
    .sendReceiptEmail({ receiptId: 'in_1' });

describe('the sender of a receipt', () => {
  beforeEach(() => {
    clearBillingCache();
    vi.stubEnv('STRIPE_SECRET_KEY', 'x'.repeat(16));
    const names = ['RESEND_FROM_EMAIL', 'EMAIL_FROM_ADDRESS', 'EMAIL_FROM_NAME'];
    for (const name of [...names, 'BILLING_FROM_EMAIL']) vi.stubEnv(name, undefined);
    sendEmail.mockResolvedValue({ isSuccess: true, isFailure: false, value: { messageId: 'm1' } });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it.each([
    [
      'a name and an address in one setting',
      { RESEND_FROM_EMAIL: 'Aurora <hello@example.invalid>' },
      { email: 'hello@example.invalid', name: 'Aurora' },
    ],
    [
      'the address that the other emails use',
      { EMAIL_FROM_ADDRESS: 'team@example.invalid', EMAIL_FROM_NAME: 'Aurora' },
      { email: 'team@example.invalid', name: 'Aurora' },
    ],
    [
      'an address of its own when there is no other',
      { BILLING_FROM_EMAIL: 'bills@example.invalid' },
      { email: 'bills@example.invalid', name: 'IntelliFlow CRM' },
    ],
    [
      'settings that are there but empty',
      { RESEND_FROM_EMAIL: '', EMAIL_FROM_ADDRESS: '', BILLING_FROM_EMAIL: '' },
      { email: 'crm@leangency.com', name: 'IntelliFlow CRM' },
    ],
    ['nothing at all', {}, { email: 'crm@leangency.com', name: 'IntelliFlow CRM' }],
  ])('is right with %s', async (_case, settings, from) => {
    for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
    expect(await send()).toEqual({ success: true, messageId: 'm1' });
    expect(sendEmail).toHaveBeenCalledWith(expect.objectContaining({ from }));
  });
});
