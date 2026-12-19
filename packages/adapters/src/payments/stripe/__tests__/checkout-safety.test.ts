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
    url: () => fetchMock.mock.calls[0]![0],
    init: (n: number) => fetchMock.mock.calls[n]![1],
    key: (n: number) =>
      (fetchMock.mock.calls[n]![1].headers as Record<string, string>)['Idempotency-Key'],
  };
}

describe('Stripe adapter, checkout safety', () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ['the connection is lost', new Error('socket hang up')],
    ['Stripe fails', failed(500)],
    ['Stripe is still working on it', failed(409)],
  ])('asks again with the same key when %s, so the card is charged once', async (_case, first) => {
    const calls = stripe(first, created());
    const result = await adapter().createSubscription(order);
    expect(result.value.id).toBe('sub_1');
    expect(calls.count()).toBe(2);
    expect(calls.key(0)).toBeTruthy();
    expect(calls.key(1)).toBe(calls.key(0));
  });

  it('says the outcome is unknown when Stripe stays silent', async () => {
    stripe(new Error('timeout'), new Error('timeout'));
    const result = await adapter().createSubscription(order);
    expect(result.error.code).toBe('STRIPE_CONNECTION_ERROR');
  });

  it('asks once when the card is refused, and uses a new key for the next attempt', async () => {
    const calls = stripe(failed(402, { message: 'declined' }), created());
    expect((await adapter().createSubscription(order)).error.code).toBe('STRIPE_CARD_ERROR');
    expect(calls.count()).toBe(1);
    await adapter().createSubscription(order);
    expect(calls.key(1)).not.toBe(calls.key(0));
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
