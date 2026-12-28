/**
 * What is sent to Stripe to skip bills, to take them again and to start a new month, and what is read
 * back (#1697). Only the network is replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StripeAdapter } from '../client';

const adapter = new StripeAdapter({ secretKey: 'x'.repeat(16), apiVersion: '2024-12-18.acacia' });

let sent: { path: string; form: Record<string, string>; key?: string }[];
let reply: [status: number, body: unknown] | Error;

beforeEach(() => {
  sent = [];
  reply = [200, { id: 'sub_1' }];
  vi.stubGlobal(
    'fetch',
    async (
      input: string,
      init: { method: string; body?: string; headers: Record<string, string> }
    ) => {
      const path = `${init.method} ${new URL(input).pathname.replace('/v1', '')}`;
      const form = Object.fromEntries(new URLSearchParams(init.body ?? ''));
      sent.push({ path, form, key: init.headers['Idempotency-Key'] });
      if (reply instanceof Error) throw reply;
      return new Response(JSON.stringify(reply[1]), { status: reply[0] });
    }
  );
});
afterEach(() => vi.unstubAllGlobals());

const path = 'POST /subscriptions/sub_1';
const until = new Date('2027-02-19T17:46:40Z');
const seconds = until.getTime() / 1_000;

describe('a pause', () => {
  it('skips the bills until a day and names itself on the plan', async () => {
    const options = { metadata: { pauseId: 'row_1', resumeId: '' }, idempotencyKey: 'row_1' };
    const paused = await adapter.pauseSubscription('sub_1', until, options);
    expect(paused.value.id).toBe('sub_1');
    expect(sent[0]).toMatchObject({ path, key: 'row_1' });
    expect(sent[0]!.form).toEqual({
      'pause_collection[behavior]': 'void',
      'pause_collection[resumes_at]': String(seconds),
      'metadata[pauseId]': 'row_1',
      'metadata[resumeId]': '',
    });
  });

  it('is taken off with an empty value, alone or together with its names and the plan', async () => {
    await adapter.endPause('sub_1');
    await adapter.endPause('sub_1', {
      ...{ metadata: { pauseId: '' }, cancelAtPeriodEnd: true, idempotencyKey: 'row_2' },
    });
    expect(sent.map(({ form }) => form)).toEqual([
      { pause_collection: '' },
      { pause_collection: '', cancel_at_period_end: 'true', 'metadata[pauseId]': '' },
    ]);
    expect(sent[1]!.key).toBe('row_2');
  });

  it('is read back with its end, without one, or not at all', async () => {
    const read = async (pause: unknown) => {
      reply = [200, { id: 'sub_1', pause_collection: pause, billing_cycle_anchor: seconds }];
      return (await adapter.getSubscription('sub_1')).value!;
    };
    const skipping = { behavior: 'void', resumes_at: seconds };
    expect(await read(skipping)).toMatchObject({
      pauseCollection: { resumesAt: until },
      billingCycleAnchor: until,
    });
    expect((await read({ behavior: 'void', resumes_at: null })).pauseCollection).toEqual({});
    expect((await read(null)).pauseCollection).toBeUndefined();
  });
});

describe('a bill', () => {
  it('says whether it is one of a renewal, which a pause skips', async () => {
    reply = [200, { id: 'in_1', status: 'void', billing_reason: 'subscription_cycle' }];
    const { value } = await adapter.getInvoice('in_1');
    expect(value).toMatchObject({ status: 'void', billingReason: 'subscription_cycle' });
  });
});

describe('a new month today', () => {
  it('is charged in full, and is on only when it is paid', async () => {
    await adapter.startNewPeriod('sub_1', { resumeId: 'row_3' }, 'row_3');
    expect(sent[0]).toEqual({
      path,
      key: 'row_3',
      form: {
        billing_cycle_anchor: 'now',
        proration_behavior: 'none',
        payment_behavior: 'pending_if_incomplete',
        'expand[0]': 'latest_invoice.payment_intent',
        'metadata[resumeId]': 'row_3',
      },
    });
  });

  it('is worked out before, without a change', async () => {
    reply = [200, { amount_due: 7_900, total: 7_900, currency: 'gbp' }];
    const month = await adapter.previewNewPeriod('sub_1');
    expect(month.value).toEqual({ amountDue: 7_900, total: 7_900, currency: 'GBP' });
    expect(sent[0]).toMatchObject({
      path: 'POST /invoices/create_preview',
      form: {
        subscription: 'sub_1',
        'subscription_details[billing_cycle_anchor]': 'now',
        'subscription_details[proration_behavior]': 'none',
      },
    });
  });
});

describe('without a good answer', () => {
  const requests: [string, () => Promise<{ isFailure: boolean }>][] = [
    ['a pause', () => adapter.pauseSubscription('sub_1', until)],
    ['the end of a pause', () => adapter.endPause('sub_1')],
    ['a new month', () => adapter.startNewPeriod('sub_1', {}, 'key')],
    ['the price of a new month', () => adapter.previewNewPeriod('sub_1')],
  ];
  it.each(requests)('%s is a failure, and no exception', async (_name, ask) => {
    reply = [400, { error: { type: 'invalid_request_error', message: 'No' } }];
    expect((await ask()).isFailure).toBe(true);
    reply = new Error('offline');
    expect((await ask()).isFailure).toBe(true);
  });
});
