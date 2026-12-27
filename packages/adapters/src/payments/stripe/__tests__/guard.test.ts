/** The guard: asked before every request, wherever it comes from, and told what became of it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StripeAdapter } from '../adapter';
import type { StripeGuard } from '../types';

const secretKey = 'x'.repeat(16);
const object = {
  id: 'obj_1',
  status: 'active',
  data: [],
  items: { data: [] },
  lines: { data: [] },
};
const reply = (status = 200, body: unknown = object) =>
  new Response(JSON.stringify(body), { status });

const log: string[] = [];
let mayAsk = true;
const guard: StripeGuard = {
  mayAsk: async ({ id, isWrite, method, endpoint }) => {
    log.push(`${isWrite ? 'write' : 'read'} ${method} ${endpoint.split('?')[0]} ${id}`);
    return mayAsk;
  },
  answered: ({ id }, outcome) => void log.push(`${outcome} ${id}`),
};
const guarded = () => new StripeAdapter({ secretKey, guard });
const plain = () => new StripeAdapter({ secretKey });
const fetches = vi.fn(async (_url: string, _init: RequestInit): Promise<Response> => reply());

/** What other work asks of Stripe: instalments of a setup fee, the checkout page, bills and cards. */
const OTHER_WORK: [string, (stripe: StripeAdapter) => Promise<unknown>][] = [
  ['a customer', (s) => s.createCustomer({ email: 'a@example.invalid' }, 'key_1')],
  [
    'an item of a setup bill',
    (s) => s.createInvoiceItem({ customerId: 'cus_1', amountCents: 100, currency: 'gbp' }),
  ],
  ['a setup bill', (s) => s.createInvoice({ customerId: 'cus_1' })],
  ['its sending', (s) => s.finalizeInvoice('in_1')],
  ['its payment', (s) => s.payInvoice('in_1')],
  ['a payment', (s) => s.createPaymentIntent({ amount: 100, currency: 'gbp' })],
  ['a plan', (s) => s.sendSubscription('customer=cus_1', 'key_2')],
  ['the bills', (s) => s.listInvoices('cus_1')],
  ['the cards', (s) => s.listPaymentMethods('cus_1')],
  ['the plans', (s) => s.listSubscriptions('cus_1')],
];

describe('the guard of the Stripe adapter', () => {
  beforeEach(() => {
    log.length = 0;
    mayAsk = true;
    fetches.mockReset().mockImplementation(async () => reply());
    vi.stubGlobal('fetch', fetches);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(OTHER_WORK)(
    'changes nothing about %s: the same request, the same answer',
    async (_c, ask) => {
      const answers = [await ask(plain()), await ask(guarded())];
      const [without, withOne] = fetches.mock.calls;
      expect(fetches).toHaveBeenCalledTimes(2);
      const sent = ([url, init]: [string, RequestInit]) => {
        const { signal, ...rest } = init;
        expect(signal).toBeInstanceOf(AbortSignal);
        return { url, ...rest };
      };
      expect(sent(withOne!)).toEqual(sent(without!));
      expect(JSON.stringify(answers[1])).toBe(JSON.stringify(answers[0]));
      // Only the second client has a guard, so only it was asked.
      expect(log).toHaveLength(2);
    }
  );

  it.each([
    ['getCustomer', (s: StripeAdapter) => s.getCustomer('cus_1'), 'read GET /customers/cus_1'],
    [
      'a preview, although it is sent by POST',
      (s: StripeAdapter) =>
        s.previewPlanChange('sub_1', {
          itemId: 'si_1',
          priceId: 'p',
          quantity: 1,
          prorationDate: 1,
        }),
      'read POST /invoices/create_preview',
    ],
    [
      'what waits for the next bill',
      (s: StripeAdapter) => s.hasWaitingItem('cus_1'),
      'read GET /invoiceitems',
    ],
    ['a void', (s: StripeAdapter) => s.voidInvoice('in_1'), 'write POST /invoices/in_1/void'],
    [
      'a cancellation at once',
      (s: StripeAdapter) => s.cancelSubscription('sub_1', false),
      'write DELETE /subscriptions/sub_1',
    ],
  ])('says whether something may change: %s', async (_c, ask, expected) => {
    await ask(guarded());
    expect(log[0]).toContain(expected);
  });

  it('names a request sent again with the same key the same, and others not', async () => {
    const stripe = guarded();
    await stripe.sendSubscription('customer=cus_1', 'attempt_1');
    await stripe.sendSubscription('customer=cus_1', 'attempt_1');
    await stripe.voidInvoice('in_1');
    await stripe.voidInvoice('in_1');
    const ids = log.filter((line) => line.startsWith('write')).map((line) => line.split(' ')[3]);
    expect(ids.slice(0, 2)).toEqual(['attempt_1', 'attempt_1']);
    expect(new Set(ids).size).toBe(3);
  });

  it('sends nothing when it may not, and says that Stripe has not seen it', async () => {
    mayAsk = false;
    const result = await guarded().sendSubscription('customer=cus_1', 'attempt_1');
    expect(result.error).toMatchObject({ code: 'STRIPE_NOT_SENT' });
    expect(fetches).not.toHaveBeenCalled();
    expect(log).toHaveLength(1);
  });

  it('asks before each request of a step that has several', async () => {
    fetches.mockImplementation(async () =>
      reply(200, { ...object, phases: [{ start_date: 1, items: [] }] })
    );
    await guarded().schedulePlanChange(
      { id: 'sub_1' },
      { priceId: 'price_1', quantity: 1 },
      'key_1'
    );
    expect(fetches.mock.calls.length).toBeGreaterThan(1);
    const asked = log.filter((line) => /^(read|write) /.test(line));
    expect(asked).toHaveLength(fetches.mock.calls.length);
  });

  it.each([
    ['done', 'Stripe did it', async () => reply()],
    ['refused', 'the card is refused', async () => reply(402, { error: { message: 'no' } })],
    ['refused', 'the request is refused', async () => reply(400, { error: { message: 'no' } })],
    ['refused', 'it was not read', async () => reply(429, { error: {} })],
    ['refused', 'our key is refused', async () => reply(401, { error: {} })],
    ['unknown', 'Stripe fails', async () => reply(500, { error: {} })],
    ['unknown', 'Stripe still works on it', async () => reply(409, { error: {} })],
    ['unknown', 'the answer cannot be read', async () => new Response('<html>')],
    [
      'unknown',
      'no answer comes',
      async () => {
        throw new Error('timeout');
      },
    ],
  ])('tells it the outcome is %s when %s', async (outcome, _c, answer) => {
    fetches.mockImplementation(answer);
    await guarded().sendSubscription('customer=cus_1', 'attempt_1');
    expect(log[1]).toBe(`${outcome} attempt_1`);
  });
});
