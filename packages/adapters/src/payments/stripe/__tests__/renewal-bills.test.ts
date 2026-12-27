/**
 * Which bills of a plan's renewals are read from Stripe, and how one is given back (#1697). Only the
 * network is replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StripeAdapter } from '../client';

const adapter = new StripeAdapter({ secretKey: 'x'.repeat(16), apiVersion: '2024-12-18.acacia' });

let sent: { path: string; form: Record<string, string>; key?: string }[];
let reply: [status: number, body: unknown] | Error;

beforeEach(() => {
  sent = [];
  vi.stubGlobal(
    'fetch',
    async (
      input: string,
      init: { method: string; body?: string; headers: Record<string, string> }
    ) => {
      const { pathname, search } = new URL(input);
      const form = Object.fromEntries(new URLSearchParams(init.body ?? search));
      const path = `${init.method} ${pathname.replace('/v1', '')}`;
      sent.push({ path, form, key: init.headers['Idempotency-Key'] });
      if (reply instanceof Error) throw reply;
      return new Response(JSON.stringify(reply[1]), { status: reply[0] });
    }
  );
});
afterEach(() => vi.unstubAllGlobals());

const from = new Date('2027-02-20T17:46:40Z');
const until = new Date('2027-03-20T17:46:40Z');
const seconds = (date: Date) => String(date.getTime() / 1_000);
const list = () => adapter.listRenewalBills('sub_1', { from, until });
const paid = {
  ...{ id: 'in_1', status: 'paid', billing_reason: 'subscription_cycle' },
  ...{ total: 7_900, amount_paid: 6_900, post_payment_credit_notes_amount: 0, charge: null },
};

describe('the bills of renewals', () => {
  it('are asked for by plan and day, and other bills are left out', async () => {
    reply = [200, { data: [paid, { ...paid, id: 'in_2', billing_reason: 'subscription_update' }] }];
    expect((await list()).value).toEqual([
      { id: 'in_1', status: 'paid', total: 7_900, paidByCard: 6_900, givenBack: 0 },
    ]);
    expect(sent).toEqual([
      {
        path: 'GET /invoices',
        form: {
          ...{ subscription: 'sub_1', limit: '100', 'expand[]': 'data.charge' },
          ...{ 'created[gte]': seconds(from), 'created[lt]': seconds(until) },
        },
      },
    ]);
  });

  it('say what was given back, by a credit note or as a refund made by hand', async () => {
    const refunded = { ...paid, charge: { amount_refunded: 6_900 } };
    const byNote = { ...paid, post_payment_credit_notes_amount: 7_900 };
    reply = [200, { data: [refunded, byNote] }];
    expect((await list()).value.map(({ givenBack }) => givenBack)).toEqual([6_900, 7_900]);
  });

  it.each([
    ['Stripe says no', [400, { error: { message: 'no' } }]],
    ['no answer comes', new Error('lost')],
    ['the answer has no list', [200, {}]],
  ] as const)('are unknown, not none, when %s', async (_name, answer) => {
    reply = answer as typeof reply;
    expect((await list()).isFailure).toBe(true);
  });
});

describe('a bill that is given back', () => {
  const give = (paidByCard: number) =>
    adapter.giveBillBack(
      { id: 'in_1', status: 'paid', total: 7_900, paidByCard, givenBack: 0 },
      'key-1'
    );

  it.each([
    [7_900, { refund_amount: '7900' }],
    [6_900, { refund_amount: '6900', credit_amount: '1000' }],
    [0, { credit_amount: '7900' }],
  ])('of which the card paid %i', async (paidByCard, parts) => {
    reply = [200, { id: 'cn_1' }];
    expect((await give(paidByCard)).value).toEqual({ id: 'cn_1' });
    const form = { invoice: 'in_1', amount: '7900', email_type: 'none', ...parts };
    expect(sent).toEqual([{ path: 'POST /credit_notes', form, key: 'key-1' }]);
  });

  it.each([
    ['Stripe says no', [400, { error: { message: 'no' } }]],
    ['no answer comes', new Error('lost')],
  ] as const)('is not given back when %s', async (_name, answer) => {
    reply = answer as typeof reply;
    expect((await give(7_900)).isFailure).toBe(true);
  });
});
