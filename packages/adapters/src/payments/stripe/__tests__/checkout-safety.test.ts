/** What keeps a customer from paying twice or hearing the wrong thing when Stripe is slow or lost. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { StripeAdapter } from '../adapter';

const adapter = () => new StripeAdapter({ secretKey: 'x'.repeat(16) } as never);
const order = { customerId: 'cus_1', priceId: 'price_1' };
const created = () =>
  new Response(JSON.stringify({ id: 'sub_1', status: 'active' }), { status: 200 });
const failed = (status: number, error: object = {}) =>
  new Response(JSON.stringify({ error }), { status });

function stripe(...answers: Array<Response | Error>) {
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => {
    const next = answers.shift()!;
    if (next instanceof Error) throw next;
    return next;
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    count: () => fetchMock.mock.calls.length,
    url: (n = 0) => fetchMock.mock.calls[n]![0],
    init: (n: number) => fetchMock.mock.calls[n]![1],
    key: (n: number) =>
      (fetchMock.mock.calls[n]![1].headers as Record<string, string>)['Idempotency-Key'],
  };
}

describe('Stripe adapter, checkout safety', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['the connection is lost', new Error('socket hang up'), false],
    ['Stripe fails', failed(500), true],
    ['something in front of Stripe fails', new Response('<html>', { status: 503 }), true],
    ['Stripe fails and says nothing', new Response('null', { status: 503 }), true],
    ['Stripe is still working on it', failed(409), false],
    ['the key was used with other values', failed(400, { type: 'idempotency_error' }), false],
  ])(
    'says the outcome is unknown when %s, and leaves asking again to checkout',
    async (_c, first, stripeFailed) => {
      const calls = stripe(first);
      const result = await adapter().sendSubscription('customer=cus_1', 'attempt_1');
      expect(result.error).toMatchObject({ code: 'STRIPE_CONNECTION_ERROR', stripeFailed });
      expect(calls.count()).toBe(1);
      expect(calls.key(0)).toBe('attempt_1');
    }
  );

  it.each(['null', '[]', '"ok"', '<html>'])(
    'says the outcome is unknown when Stripe took it and the answer is %s',
    async (body) => {
      stripe(new Response(body, { status: 200 }));
      const result = await adapter().sendSubscription('customer=cus_1', 'attempt_1');
      expect(result.error).toMatchObject({ code: 'STRIPE_CONNECTION_ERROR', stripeFailed: false });
    }
  );

  it('sends the kept form as it is, with the card on the subscription itself', async () => {
    const calls = stripe(created());
    const form = adapter().subscriptionForm({
      ...order,
      defaultPaymentMethodId: 'pm_1',
      metadata: { attemptId: 'a1' },
    });
    expect((await adapter().sendSubscription(form, 'a1')).value.id).toBe('sub_1');
    expect(calls.init(0).body).toBe(form);
    expect(Object.fromEntries(new URLSearchParams(form))).toMatchObject({
      customer: 'cus_1',
      default_payment_method: 'pm_1',
      'metadata[attemptId]': 'a1',
    });
  });

  it('reads every page of a customer, and refuses rather than cut the list short', async () => {
    const page = (id: string, more: boolean) =>
      new Response(JSON.stringify({ data: [{ id, status: 'active' }], has_more: more }));
    const calls = stripe(page('sub_1', true), page('sub_2', false));
    const all = await adapter().listSubscriptions('cus_1', { ended: true });
    expect(all.value.map((sub) => sub.id)).toEqual(['sub_1', 'sub_2']);
    expect(calls.url()).toContain('status=all');
    expect(calls.url(1)).toContain('starting_after=sub_1');
    // The list does end, on page 25: only the limit can make this fail.
    const long = stripe(...Array.from({ length: 25 }, (_, n) => page(`sub_${n}`, n < 24)));
    const refused = await adapter().listSubscriptions('cus_1');
    expect(refused.error).toMatchObject({ message: expect.stringContaining('Too many') });
    expect(long.count()).toBe(20);
  });

  it('sends the key it is given with each request for a customer, so Stripe makes one', async () => {
    const answer = () => new Response(JSON.stringify({ id: 'cus_1' }));
    const calls = stripe(answer(), answer(), answer());
    const ask = (key?: string) => adapter().createCustomer({ email: 'a@example.invalid' }, key);
    await Promise.all([ask('customer-1'), ask('customer-1'), ask()]);
    expect([0, 1, 2].map(calls.key)).toEqual(['customer-1', 'customer-1', undefined]);
  });

  it('never waits for an answer without a limit', async () => {
    const calls = stripe(created());
    await adapter().createSubscription(order);
    expect(calls.init(0).signal).toBeInstanceOf(AbortSignal);
  });

  it('voids an invoice, and passes on the refusal for a paid one', async () => {
    const calls = stripe(new Response(JSON.stringify({ id: 'in_1', status: 'void' })), failed(400));
    expect((await adapter().voidInvoice('in_1')).isSuccess).toBe(true);
    expect(calls.url()).toMatch(/\/invoices\/in_1\/void$/);
    expect((await adapter().voidInvoice('in_1')).isFailure).toBe(true);
  });

  it('names an unknown customer, and reads the newest invoice and its payment', async () => {
    const invoice = { id: 'in_1', status: 'open', payment_intent: { status: 'processing' } };
    const list = { data: [{ id: 'sub_1', status: 'incomplete', latest_invoice: invoice }] };
    stripe(failed(400, { code: 'resource_missing' }), new Response(JSON.stringify(list)));
    const unknown = await adapter().listSubscriptions('cus_gone');
    expect(unknown.error).toMatchObject({ reason: 'resource_missing' });
    const [found] = (await adapter().listSubscriptions('cus_1')).value;
    expect(found!.latestInvoice).toEqual({
      id: 'in_1',
      status: 'open',
      paymentStatus: 'processing',
    });
  });
});
