import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  processStripeWebhook,
  buildStripeWebhookHandler,
  type StripeWebhookDeps,
} from '../stripe-webhook';

const SECRET = 'whsec_test_123';

function stripeSignature(rawBody: string, secret = SECRET): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

/** What Stripe answers when it is asked for the subscription: the last event's state, unless a test differs. */
let inStripe: any;

function asCurrent(object: any) {
  return {
    customerId: object.customer,
    status: object.status,
    priceId: object.items?.data?.[0]?.price?.id,
    priceMetadata: object.items?.data?.[0]?.price?.metadata,
    metadata: object.metadata,
    currentPeriodEnd: new Date((object.current_period_end ?? 0) * 1000),
    cancelAtPeriodEnd: object.cancel_at_period_end ?? false,
  };
}

function subscriptionEvent(overrides: Record<string, unknown> = {}): string {
  const body = subscriptionEventBody(overrides);
  inStripe = asCurrent(JSON.parse(body).data.object);
  return body;
}

function subscriptionEventBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: 'evt_1',
    type: 'customer.subscription.updated',
    data: {
      object: {
        id: 'sub_1',
        customer: 'cus_1',
        status: 'active',
        current_period_end: 1_780_000_000,
        cancel_at_period_end: false,
        metadata: { tenantId: 'tenant_1', tenantSlug: 'acme' },
        items: { data: [{ price: { metadata: { planTier: 'professional' } } }] },
        ...overrides,
      },
    },
  });
}

function invoiceEvent(object: Record<string, unknown>): string {
  return JSON.stringify({ id: 'evt_inv', type: 'invoice.paid', data: { object } });
}

function makeDeps(overrides: Partial<StripeWebhookDeps> = {}) {
  const upsertFromWebhook = vi.fn().mockResolvedValue(undefined);
  const pushDelivery = vi.fn().mockResolvedValue({ isFailure: false });
  const syncModulesToPlan = vi.fn().mockResolvedValue([]);
  const markPaidByStripeInvoiceId = vi.fn().mockResolvedValue(undefined);
  const deps = {
    currentSubscription: vi.fn(async () => inStripe),
    plansOfWorkspace: vi.fn(async () => [inStripe]),
    workspaceExists: vi.fn(async () => true),
    settleAttempt: vi.fn(async () => undefined),
    workspaceIsGone: vi.fn(),
    workspaceIsChanged: vi.fn(),
    subscriptionRepository: { upsertFromWebhook } as any,
    portalSync: { pushDelivery } as any,
    moduleAccess: { syncModulesToPlan } as any,
    setupInstalments: { markPaidByStripeInvoiceId } as any,
    webhookSecret: SECRET,
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    ...overrides,
  };
  return { deps, upsertFromWebhook, pushDelivery, syncModulesToPlan, markPaidByStripeInvoiceId };
}

describe('processStripeWebhook', () => {
  let h: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    h = makeDeps();
  });

  it('verifies the signature and processes a subscription event', async () => {
    const body = subscriptionEvent();
    const res = await processStripeWebhook(
      body,
      { 'stripe-signature': stripeSignature(body) },
      h.deps
    );

    expect(res.statusCode).toBe(200);
    expect(res.success).toBe(true);
    expect(h.upsertFromWebhook).toHaveBeenCalledWith(
      expect.objectContaining({
        stripeSubscriptionId: 'sub_1',
        status: 'ACTIVE',
        tenantSlug: 'acme',
      })
    );
    expect(h.pushDelivery).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'acme', subscriptionStatus: 'active' })
    );
    // It is a client portal's subscription: the workspace that sells it keeps its own plan.
    expect(h.syncModulesToPlan).not.toHaveBeenCalled();
  });

  it('marks a setup-fee instalment paid on invoice.paid (uses status_transitions.paid_at)', async () => {
    const body = invoiceEvent({ id: 'in_42', status_transitions: { paid_at: 1_780_000_000 } });
    const res = await processStripeWebhook(
      body,
      { 'stripe-signature': stripeSignature(body) },
      h.deps
    );
    expect(res.statusCode).toBe(200);
    expect(h.markPaidByStripeInvoiceId).toHaveBeenCalledWith({
      stripeInvoiceId: 'in_42',
      paidAt: new Date(1_780_000_000 * 1000),
      amountPaidCents: null,
      currency: null,
      paymentRef: null,
    });
    // an invoice event must not be treated as a subscription
    expect(h.upsertFromWebhook).not.toHaveBeenCalled();
  });

  it('re-pushes the paid instalment set to the portal so it reflects immediately', async () => {
    const pushDelivery = vi.fn().mockResolvedValue({ isFailure: false });
    const markPaidByStripeInvoiceId = vi
      .fn()
      .mockResolvedValue({ opportunityId: 'opp_1', tenantId: 'ten_1', tenantSlug: 'acme' });
    const findByOpportunity = vi.fn().mockResolvedValue([
      {
        n: 1,
        amountCents: 16700,
        currency: 'GBP',
        status: 'paid',
        dueAt: null,
        paidAt: new Date(1_780_000_000 * 1000),
        hostedInvoiceUrl: 'https://invoice.stripe.com/i/in_42',
      },
      {
        n: 2,
        amountCents: 16700,
        currency: 'GBP',
        status: 'due',
        dueAt: null,
        paidAt: null,
        hostedInvoiceUrl: 'https://invoice.stripe.com/i/in_43',
      },
    ]);
    const { deps } = makeDeps({
      portalSync: { pushDelivery } as any,
      setupInstalments: { markPaidByStripeInvoiceId, findByOpportunity } as any,
    });
    const body = invoiceEvent({ id: 'in_42', status_transitions: { paid_at: 1_780_000_000 } });
    const res = await processStripeWebhook(
      body,
      { 'stripe-signature': stripeSignature(body) },
      deps
    );
    expect(res.statusCode).toBe(200);
    expect(findByOpportunity).toHaveBeenCalledWith('opp_1', 'ten_1');
    // The paid instalment carries NO payment URL (contract: null once paid);
    // a still-due instalment keeps its hosted invoice URL.
    expect(pushDelivery).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: 'acme',
        setupInstalments: expect.arrayContaining([
          expect.objectContaining({ n: 1, status: 'paid', paymentUrl: null }),
          expect.objectContaining({
            n: 2,
            status: 'due',
            paymentUrl: expect.stringContaining('invoice.stripe.com'),
          }),
        ]),
      })
    );
  });

  it('invokes findByOpportunity bound to its repository (preserves `this`)', async () => {
    // Regression guard: rePushPaidToPortal must call findByOpportunity as a
    // method, not an extracted bare reference. A class-based reader that reads
    // `this` throws if called unbound — which the try/catch would silently
    // swallow, killing the paid re-push in production.
    const pushDelivery = vi.fn().mockResolvedValue({ isFailure: false });
    class Reader {
      private readonly rows = [
        {
          n: 1,
          amountCents: 16700,
          currency: 'GBP',
          status: 'paid' as const,
          dueAt: null,
          paidAt: new Date(1_780_000_000 * 1000),
          hostedInvoiceUrl: 'https://invoice.stripe.com/i/in_42',
        },
      ];
      markPaidByStripeInvoiceId() {
        return Promise.resolve({ opportunityId: 'opp_1', tenantId: 'ten_1', tenantSlug: 'acme' });
      }
      findByOpportunity() {
        // Touch `this`: throws "Cannot read properties of undefined" if unbound.
        return Promise.resolve(this.rows);
      }
    }
    const { deps } = makeDeps({
      portalSync: { pushDelivery } as any,
      setupInstalments: new Reader() as any,
    });
    const body = invoiceEvent({ id: 'in_42', status_transitions: { paid_at: 1_780_000_000 } });
    const res = await processStripeWebhook(
      body,
      { 'stripe-signature': stripeSignature(body) },
      deps
    );
    expect(res.statusCode).toBe(200);
    // The re-push actually ran (would be skipped/swallowed if `this` were lost).
    expect(pushDelivery).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: 'acme',
        setupInstalments: expect.arrayContaining([
          expect.objectContaining({ n: 1, status: 'paid', paymentUrl: null }),
        ]),
      })
    );
  });

  it('skips the paid re-push when the portal slug is unknown', async () => {
    const pushDelivery = vi.fn().mockResolvedValue({ isFailure: false });
    const markPaidByStripeInvoiceId = vi
      .fn()
      .mockResolvedValue({ opportunityId: 'opp_1', tenantId: 'ten_1', tenantSlug: null });
    const findByOpportunity = vi.fn();
    const { deps } = makeDeps({
      portalSync: { pushDelivery } as any,
      setupInstalments: { markPaidByStripeInvoiceId, findByOpportunity } as any,
    });
    const body = invoiceEvent({ id: 'in_42', status_transitions: { paid_at: 1_780_000_000 } });
    await processStripeWebhook(body, { 'stripe-signature': stripeSignature(body) }, deps);
    expect(findByOpportunity).not.toHaveBeenCalled();
    expect(pushDelivery).not.toHaveBeenCalled();
  });

  it('does not log "marked paid" when the invoice matches no setup-fee instalment', async () => {
    // invoice.paid also fires for subscription-renewal invoices (ctx === null).
    const markPaidByStripeInvoiceId = vi.fn().mockResolvedValue(null);
    const info = vi.fn();
    const { deps } = makeDeps({
      setupInstalments: { markPaidByStripeInvoiceId } as any,
      logger: { info, warn: vi.fn(), error: vi.fn() },
    });
    const body = invoiceEvent({ id: 'in_renewal', status_transitions: { paid_at: 1_780_000_000 } });
    const res = await processStripeWebhook(
      body,
      { 'stripe-signature': stripeSignature(body) },
      deps
    );
    expect(res.statusCode).toBe(200);
    expect(markPaidByStripeInvoiceId).toHaveBeenCalled();
    expect(info.mock.calls.some((c) => String(c[1]).includes('instalment marked paid'))).toBe(
      false
    );
  });

  it('invoice.paid without setupInstalments dep is a safe no-op', async () => {
    const { deps } = makeDeps({ setupInstalments: null });
    const body = invoiceEvent({ id: 'in_99', status_transitions: { paid_at: 1_780_000_000 } });
    const res = await processStripeWebhook(
      body,
      { 'stripe-signature': stripeSignature(body) },
      deps
    );
    expect(res.statusCode).toBe(200);
  });

  it('invoice.paid without an invoice id warns and does not mark paid', async () => {
    const body = invoiceEvent({ status_transitions: { paid_at: 1_780_000_000 } });
    await processStripeWebhook(body, { 'stripe-signature': stripeSignature(body) }, h.deps);
    expect(h.markPaidByStripeInvoiceId).not.toHaveBeenCalled();
  });

  it('rejects an invalid signature with 401 and does NOT process', async () => {
    const body = subscriptionEvent();
    const res = await processStripeWebhook(body, { 'stripe-signature': 't=1,v1=deadbeef' }, h.deps);
    expect(res.statusCode).toBe(401);
    expect(h.upsertFromWebhook).not.toHaveBeenCalled();
  });

  it('rejects a missing signature with 401', async () => {
    const body = subscriptionEvent();
    const res = await processStripeWebhook(body, {}, h.deps);
    expect(res.statusCode).toBe(401);
    expect(h.upsertFromWebhook).not.toHaveBeenCalled();
  });

  it('fails CLOSED (503) when the webhook secret is unset', async () => {
    const body = subscriptionEvent();
    const { webhookSecret: _omit, ...rest } = h.deps;
    const res = await processStripeWebhook(
      body,
      { 'stripe-signature': stripeSignature(body) },
      { ...rest, webhookSecret: undefined }
    );
    expect(res.statusCode).toBe(503);
    expect(h.upsertFromWebhook).not.toHaveBeenCalled();
  });

  it('ignores a non-subscription event type (allowed-events filter, 200)', async () => {
    const body = JSON.stringify({
      id: 'evt_2',
      type: 'invoice.paid',
      data: { object: { id: 'in_1' } },
    });
    const res = await processStripeWebhook(
      body,
      { 'stripe-signature': stripeSignature(body) },
      h.deps
    );
    expect(res.statusCode).toBe(200);
    expect(h.upsertFromWebhook).not.toHaveBeenCalled();
  });

  it('dedupes a replayed event id (processes once)', async () => {
    const body = subscriptionEvent();
    const sig = stripeSignature(body);
    // Same handler instance across both calls so the event log persists.
    const handler = buildStripeWebhookHandler(h.deps);
    const first = await handler.handleRequest('stripe', body, { 'stripe-signature': sig });
    const second = await handler.handleRequest('stripe', body, { 'stripe-signature': sig });
    expect(first.statusCode).toBe(200);
    expect(second.message).toMatch(/duplicate/i);
    expect(h.upsertFromWebhook).toHaveBeenCalledTimes(1);
  });

  it('asks for a resend when a paid plan has no service to switch it on', async () => {
    const deps = { ...h.deps, moduleAccess: null };
    const body = subscriptionEvent({ metadata: { tenantId: 'tenant_1' } });
    const res = await processStripeWebhook(
      body,
      { 'stripe-signature': stripeSignature(body) },
      deps
    );
    expect(res.statusCode).toBe(500);
    expect(h.upsertFromWebhook).toHaveBeenCalled();
  });
});

describe('a paid subscription switches the plan on (#1237)', () => {
  /** The CRM's own plan subscription: our prices carry iflow_plan, never planTier. */
  const planEvent = (over: Record<string, unknown> = {}, type = 'customer.subscription.updated') =>
    subscriptionEvent({
      metadata: { tenantId: 'tenant_1' },
      items: {
        data: [{ price: { id: 'price_pro', metadata: { iflow_plan: 'professional' } } }],
      },
      ...over,
    }).replace('customer.subscription.updated', type);
  const send = (body: string, deps: StripeWebhookDeps) =>
    processStripeWebhook(body, { 'stripe-signature': stripeSignature(body) }, deps);

  beforeEach(() => {
    vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_pro');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(['active', 'trialing'])('reads the plan from the price id when %s', async (status) => {
    const { deps, syncModulesToPlan } = makeDeps();
    expect((await send(planEvent({ status }), deps)).statusCode).toBe(200);
    expect(syncModulesToPlan).toHaveBeenCalledWith('tenant_1', 'PROFESSIONAL');
  });

  it.each(['incomplete', 'incomplete_expired', 'past_due', 'unpaid', 'canceled', 'paused'])(
    'never switches a plan on when the subscription is %s',
    async (status) => {
      const { deps, syncModulesToPlan } = makeDeps();
      const labelled = { price: { id: 'price_pro', metadata: { planTier: 'professional' } } };
      await send(planEvent({ status, items: { data: [labelled] } }), deps);
      expect(syncModulesToPlan).not.toHaveBeenCalled();
    }
  );

  it('never switches a plan on from a deleted subscription', async () => {
    const { deps, syncModulesToPlan } = makeDeps();
    const labelled = { price: { id: 'price_pro', metadata: { planTier: 'professional' } } };
    const body = planEvent({ items: { data: [labelled] } }, 'customer.subscription.deleted');
    inStripe = { ...inStripe, status: 'canceled' };
    await send(body, deps);
    expect(syncModulesToPlan).not.toHaveBeenCalled();
  });

  it('asks Stripe to send it again when the plan could not be switched on', async () => {
    const syncModulesToPlan = vi.fn().mockRejectedValue(new Error('db down'));
    const { deps } = makeDeps({ moduleAccess: { syncModulesToPlan } as any });
    expect((await send(planEvent(), deps)).statusCode).toBe(500);
  });

  it('asks for a resend, and logs it, when a paid price belongs to no plan', async () => {
    const { deps, syncModulesToPlan } = makeDeps();
    const items = { data: [{ price: { id: 'price_unknown' } }] };
    expect((await send(planEvent({ items }), deps)).statusCode).toBe(500);
    expect(syncModulesToPlan).not.toHaveBeenCalled();
    expect(deps.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant_1', subscriptionId: 'sub_1' }),
      expect.stringContaining('no plan')
    );
  });

  it('knows the plan of a price that is no longer sold', async () => {
    vi.stubEnv('STRIPE_PRICE_STARTER_OLD', 'price_2024, price_2025');
    inStripe = { ...inStripe, priceId: 'price_2025' };
    const { deps, syncModulesToPlan } = makeDeps();
    const items = { data: [{ price: { id: 'price_2025' } }] };
    expect((await send(planEvent({ items }), deps)).statusCode).toBe(200);
    expect(syncModulesToPlan).toHaveBeenCalledWith('tenant_1', 'STARTER');
  });

  it('settles the checkout attempt that made the subscription', async () => {
    const { deps } = makeDeps();
    await send(planEvent({ metadata: { tenantId: 'tenant_1', attemptId: 'a1' } }), deps);
    expect(deps.settleAttempt).toHaveBeenCalledWith('tenant_1', {
      id: 'sub_1',
      attemptId: 'a1',
      status: 'active',
    });
  });

  it.each([
    'customer.subscription.updated',
    'customer.subscription.pending_update_applied',
    'customer.subscription.pending_update_expired',
  ])('ends an open plan change once the state is stored, on %s', async (type) => {
    const followPlanChange = vi.fn(async () => undefined);
    const { deps, upsertFromWebhook } = makeDeps({ followPlanChange });
    const body = JSON.stringify({ ...JSON.parse(subscriptionEvent()), type });
    const headers = { 'stripe-signature': stripeSignature(body) };
    expect((await processStripeWebhook(body, headers, deps)).statusCode).toBe(200);
    expect(followPlanChange).toHaveBeenCalledWith('tenant_1');
    expect(upsertFromWebhook.mock.invocationCallOrder[0]).toBeLessThan(
      followPlanChange.mock.invocationCallOrder[0]!
    );
  });

  it('asks for a resend when an open plan change could not be ended', async () => {
    const { deps } = makeDeps({ followPlanChange: vi.fn().mockRejectedValue(new Error('no')) });
    const body = subscriptionEvent();
    const headers = { 'stripe-signature': stripeSignature(body) };
    expect((await processStripeWebhook(body, headers, deps)).statusCode).toBe(500);
  });

  it('never switches our plan on from a client portal, even at one of our prices', async () => {
    const { deps, syncModulesToPlan } = makeDeps();
    await send(planEvent({ metadata: { tenantId: 't', tenantSlug: 'acme' } }), deps);
    expect(syncModulesToPlan).not.toHaveBeenCalled();
  });

  it('leaves a client-portal subscription alone: its price is not one of our plans', async () => {
    const { deps, syncModulesToPlan } = makeDeps();
    const items = { data: [{ price: { id: 'price_portal' } }] };
    await send(planEvent({ items, metadata: { tenantId: 't', tenantSlug: 'acme' } }), deps);
    expect(syncModulesToPlan).not.toHaveBeenCalled();
    expect(deps.logger.error).not.toHaveBeenCalled();
  });

  describe('follows Stripe, not the event', () => {
    let h: ReturnType<typeof makeDeps>;
    const send = (body: string, deps = h.deps) =>
      processStripeWebhook(body, { 'stripe-signature': stripeSignature(body) }, deps);
    beforeEach(() => {
      h = makeDeps();
      vi.stubEnv('STRIPE_PRICE_STARTER_MONTHLY', 'price_starter');
      vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_pro');
    });
    afterEach(() => vi.unstubAllEnvs());
    const priced = (id: string) => ({ items: { data: [{ price: { id } }] } });
    const own = { metadata: { tenantId: 'tenant_1' } };

    it('a late event of the old plan leaves the new one on', async () => {
      const late = subscriptionEvent({ ...own, ...priced('price_starter') });
      inStripe = { ...inStripe, priceId: 'price_pro' };
      expect((await send(late)).statusCode).toBe(200);
      expect(h.syncModulesToPlan.mock.calls).toEqual([['tenant_1', 'PROFESSIONAL']]);
    });

    it('a late event of a plan cancelled since switches nothing on', async () => {
      const late = subscriptionEvent({ ...own, ...priced('price_pro') });
      inStripe = { ...inStripe, status: 'canceled' };
      await send(late);
      expect(h.syncModulesToPlan).not.toHaveBeenCalled();
      expect(h.upsertFromWebhook).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'CANCELED' })
      );
    });

    it('follows a change that lands while it stores the state', async () => {
      const body = subscriptionEvent({ ...own, ...priced('price_starter') });
      const before = inStripe;
      const after = { ...before, priceId: 'price_pro' };
      const currentSubscription = vi.fn().mockResolvedValueOnce(before).mockResolvedValue(after);
      const plansOfWorkspace = async () => [after];
      await send(body, { ...h.deps, currentSubscription, plansOfWorkspace });
      expect(h.syncModulesToPlan).toHaveBeenLastCalledWith('tenant_1', 'PROFESSIONAL');
    });

    it('a late event of a plan that ends meanwhile leaves the next plan on', async () => {
      const late = subscriptionEvent({ ...own, ...priced('price_pro') });
      const old = inStripe;
      const currentSubscription = vi.fn().mockResolvedValueOnce(old);
      currentSubscription.mockResolvedValue({ ...old, status: 'canceled' });
      const plansOfWorkspace = async () => [{ ...old, priceId: 'price_starter' }];
      expect(
        (await send(late, { ...h.deps, currentSubscription, plansOfWorkspace })).statusCode
      ).toBe(200);
      expect(h.syncModulesToPlan.mock.calls).toEqual([
        ['tenant_1', 'PROFESSIONAL'],
        ['tenant_1', 'STARTER'],
      ]);
    });

    it('a paid plan is on when the other plans cannot be read, and the event comes again', async () => {
      const followPlanChange = vi.fn(async () => undefined);
      const plansOfWorkspace = vi.fn().mockRejectedValue(new Error('no'));
      const deps = { ...h.deps, plansOfWorkspace, followPlanChange };
      const body = subscriptionEvent({ ...own, ...priced('price_pro') });
      expect((await send(body, deps)).statusCode).toBe(500);
      expect(h.syncModulesToPlan.mock.calls).toEqual([['tenant_1', 'PROFESSIONAL']]);
      expect(followPlanChange).not.toHaveBeenCalled();
    });

    it('a client portal does not ask for the plans of the workspace that sells it', async () => {
      await send(subscriptionEvent(priced('price_portal')));
      expect(h.deps.plansOfWorkspace).not.toHaveBeenCalled();
    });

    /** What Stripe adds to an event: the values from before it. */
    const changedFrom = (body: string, before: object) => {
      const event = JSON.parse(body);
      return JSON.stringify({ ...event, data: { ...event.data, previous_attributes: before } });
    };

    it('settles the card of a purchase once the bank has approved it, and only then', async () => {
      const settleCard = vi.fn(async () => undefined);
      const deps = { ...h.deps, settleCard };
      const paid = subscriptionEvent({ ...own, ...priced('price_pro') });
      await send(paid, deps);
      await send(changedFrom(paid, { status: 'past_due' }), deps);
      expect(settleCard).not.toHaveBeenCalled();
      expect((await send(changedFrom(paid, { status: 'incomplete' }), deps)).statusCode).toBe(200);
      expect(settleCard.mock.calls).toEqual([['sub_1']]);
      // It has ended since: there is no card to settle any more.
      inStripe = { ...inStripe, status: 'canceled' };
      await send(changedFrom(paid, { status: 'incomplete' }), deps);
      expect(settleCard).toHaveBeenCalledTimes(1);
    });

    it('asks for a resend when that card cannot be settled, and the plan is on all the same', async () => {
      const settleCard = vi.fn().mockRejectedValue(new Error('no'));
      const paid = subscriptionEvent({ ...own, ...priced('price_pro') });
      const body = changedFrom(paid, { status: 'incomplete' });
      expect((await send(body, { ...h.deps, settleCard })).statusCode).toBe(500);
      expect(h.syncModulesToPlan).toHaveBeenCalledWith('tenant_1', 'PROFESSIONAL');
    });

    it('a first payment that expired is not a customer who left', async () => {
      const onSubscriptionEnded = vi.fn();
      const body = subscriptionEvent({ ...own, status: 'incomplete_expired' }).replace(
        'customer.subscription.updated',
        'customer.subscription.deleted'
      );
      await send(body, { ...h.deps, onSubscriptionEnded });
      expect(onSubscriptionEnded).not.toHaveBeenCalled();
      expect(h.upsertFromWebhook).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'INCOMPLETE_EXPIRED' })
      );
    });

    it('accepts an event of a workspace that is gone, so Stripe stops sending it', async () => {
      const body = subscriptionEvent({ ...own, ...priced('price_pro') });
      const onSubscriptionEnded = vi.fn().mockRejectedValue(new Error('no such workspace'));
      const workspaceExists = async () => false;
      const result = await send(body, { ...h.deps, workspaceExists, onSubscriptionEnded });
      expect(result.statusCode).toBe(200);
      expect(h.syncModulesToPlan).not.toHaveBeenCalled();
      expect(h.upsertFromWebhook).toHaveBeenCalled();
    });

    it('reports the plan of a workspace that is gone, and no other', async () => {
      const metadata = { ...own.metadata, attemptId: 'attempt_1' };
      const body = subscriptionEvent({ ...own, ...priced('price_pro'), metadata });
      await send(body);
      expect(h.deps.workspaceIsGone).not.toHaveBeenCalled();
      await send(body, { ...h.deps, workspaceExists: async () => false });
      expect(h.deps.workspaceIsGone).toHaveBeenCalledWith({
        tenantId: 'tenant_1',
        stripeSubscriptionId: 'sub_1',
        stripeCustomerId: 'cus_1',
        attemptId: 'attempt_1',
        status: 'active',
      });
    });

    it.each([
      ['another workspace', { tenantId: 'tenant_2' }, 'tenant_2'],
      ['no workspace', {}, undefined],
    ])('reports a plan whose label was changed by hand to %s', async (_to, metadata, tenantId) => {
      const body = subscriptionEvent({ ...priced('price_pro'), metadata });
      const event = JSON.parse(body);
      event.data.previous_attributes = { metadata: { tenantId: 'tenant_1' } };
      expect((await send(JSON.stringify(event))).statusCode).toBe(200);
      expect(vi.mocked(h.deps.workspaceIsChanged).mock.calls).toEqual([
        [
          {
            before: 'tenant_1',
            tenantId,
            stripeSubscriptionId: 'sub_1',
            stripeCustomerId: 'cus_1',
          },
        ],
      ]);
    });

    it('reports no other change of the labels', async () => {
      const event = JSON.parse(subscriptionEvent({ ...own, ...priced('price_pro') }));
      event.data.previous_attributes = { metadata: { pauseId: null } };
      await send(JSON.stringify(event));
      expect(h.deps.workspaceIsChanged).not.toHaveBeenCalled();
    });

    it('gives a plan to the workspace Stripe names now, not the one in a late event', async () => {
      const late = { metadata: { tenantId: 'tenant_1', attemptId: 'attempt_1' } };
      const body = subscriptionEvent({ ...late, ...priced('price_pro') });
      inStripe = { ...inStripe, metadata: { tenantId: 'tenant_2', attemptId: 'attempt_2' } };
      const followPlanChange = vi.fn(async () => undefined);
      expect((await send(body, { ...h.deps, followPlanChange })).statusCode).toBe(200);
      expect(h.syncModulesToPlan.mock.calls).toEqual([['tenant_2', 'PROFESSIONAL']]);
      expect(h.upsertFromWebhook.mock.calls).toEqual([
        [expect.objectContaining({ tenantId: 'tenant_2' })],
      ]);
      expect(h.deps.settleAttempt).toHaveBeenCalledWith('tenant_2', {
        ...{ id: 'sub_1', attemptId: 'attempt_2', status: 'active' },
      });
      expect(followPlanChange.mock.calls).toEqual([['tenant_2']]);
    });

    it('gives the plan to the right workspace when that changes while it stores the state', async () => {
      const body = subscriptionEvent({ ...own, ...priced('price_pro') });
      const before = inStripe;
      const after = { ...before, metadata: { tenantId: 'tenant_2' } };
      const currentSubscription = vi.fn().mockResolvedValueOnce(before).mockResolvedValue(after);
      await send(body, { ...h.deps, currentSubscription });
      expect(h.syncModulesToPlan).toHaveBeenLastCalledWith('tenant_2', 'PROFESSIONAL');
    });

    it('treats a plan as that of a client portal when Stripe names it so now', async () => {
      const body = subscriptionEvent({ ...own, ...priced('price_pro') });
      inStripe = { ...inStripe, metadata: { tenantId: 'tenant_1', tenantSlug: 'acme' } };
      expect((await send(body)).statusCode).toBe(200);
      expect(h.syncModulesToPlan).not.toHaveBeenCalled();
      expect(h.pushDelivery).toHaveBeenCalledWith(expect.objectContaining({ slug: 'acme' }));
    });

    it('reads the label of the current price when a late event has another price', async () => {
      const body = subscriptionEvent({ ...own, ...priced('price_starter') });
      inStripe = {
        ...{ ...inStripe, priceId: 'price_by_hand' },
        priceMetadata: { planTier: 'enterprise' },
      };
      expect((await send(body)).statusCode).toBe(200);
      expect(h.syncModulesToPlan.mock.calls).toEqual([['tenant_1', 'ENTERPRISE']]);
    });

    it('stops the events of a workspace that is gone also when Stripe does not know the plan', async () => {
      const body = subscriptionEvent({ ...own, ...priced('price_pro') });
      const unknown = { currentSubscription: async () => null, workspaceExists: async () => false };
      expect((await send(body, { ...h.deps, ...unknown })).statusCode).toBe(200);
      expect(h.syncModulesToPlan).not.toHaveBeenCalled();
    });

    it.each([
      ['Stripe cannot be asked', { currentSubscription: vi.fn().mockRejectedValue(new Error()) }],
      ['this Stripe account does not know it', { currentSubscription: async () => null }],
      ['the plan cannot be switched on', { moduleAccess: null }],
    ])('asks Stripe to send it again when %s, and the resend works', async (_case, broken) => {
      const body = subscriptionEvent({ ...own, ...priced('price_pro') });
      expect((await send(body, { ...h.deps, ...broken } as any)).statusCode).toBe(500);
      expect(h.syncModulesToPlan).not.toHaveBeenCalled();
      expect((await send(body)).statusCode).toBe(200);
      expect(h.syncModulesToPlan).toHaveBeenCalledWith('tenant_1', 'PROFESSIONAL');
    });
  });
});
