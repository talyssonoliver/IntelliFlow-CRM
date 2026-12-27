/**
 * A workspace never gets two plan subscriptions (#1697) — real database, real router, real Stripe
 * adapter, with Stripe faked at the network edge.
 *
 * Two checkouts sent at the same moment are the case that matters: each would find no subscription
 * and start one, and the customer would pay twice. Only a real database can show they cannot.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import { createIsolatedTestPrismaClient } from './setup';
import {
  billingRouter,
  clearBillingCache,
  workspacePlansInStripe,
} from '../../apps/api/src/modules/billing/billing.router';
import { settleLevel } from '../../apps/api/src/modules/billing/settle-plan';
import { settleAttemptOf } from '../../apps/api/src/modules/billing/one-subscription';
import { releaseByHand } from '../../apps/api/src/modules/billing/plan-change-release';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const TAG = `onesub_${Date.now()}`;

interface Sub {
  id: string;
  customer: string;
  status: string;
  metadata: Record<string, string>;
  price: string;
  card?: string;
  code?: string;
  invoice: 'open' | 'paid' | 'void';
  intent: { status: string; client_secret: string } | null;
}

type Answer = 'paid' | 'bank-approval' | 'declined';

/**
 * Stripe's side: customers and the subscriptions they have. Every answer takes a moment. As in
 * Stripe, an unpaid first invoice can still be paid later unless it is void, and a paid one cannot
 * be made void; the payment is only told when asked for, ended subscriptions are only listed when
 * asked for, and a key is refused with other values or while its first request runs.
 */
function fakeStripe(firstPayment: Answer = 'paid') {
  const subs: Sub[] = [];
  const answered = new Map<string, { sent: string; again: () => Response }>();
  const running = new Set<string>();
  const state = {
    next: firstPayment,
    unknownCustomers: new Set<string>(),
    customers: 0,
    /** Requests to make a subscription, also those a key answers again. */
    asked: 0,
    /** Answers that get lost on their way back: Stripe did the work. */
    lostAnswers: 0,
    onSubscribe: async (_sub: Sub) => {},
  };
  const shape = (sub: Sub, withPayment = true) => ({
    ...sub,
    items: { data: [{ id: `si_${sub.id}`, quantity: 1, price: { id: sub.price } }] },
    current_period_end: 1_800_000_000,
    latest_invoice: withPayment
      ? { id: `in_${sub.id}`, status: sub.invoice, payment_intent: sub.intent }
      : `in_${sub.id}`,
  });
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const refuse = (message: string, code?: string) => reply({ error: { message, code } }, 400);

  const voidInvoice = (id: string) => {
    const sub = subs.find((one) => `in_${one.id}` === id)!;
    if (sub.invoice !== 'open') return refuse('You can only void open invoices');
    Object.assign(sub, { invoice: 'void', status: 'incomplete_expired' });
    return reply({ id, status: 'void' });
  };
  const list = (customer: string, ended: boolean, withPayment: boolean) =>
    state.unknownCustomers.has(customer)
      ? refuse(`No such customer: '${customer}'`, 'resource_missing')
      : reply({
          data: subs
            .filter((sub) => sub.customer === customer && (ended || sub.status !== 'canceled'))
            .map((sub) => shape(sub, withPayment)),
        });
  const subscribe = (form: Record<string, string>) => {
    const paid = state.next === 'paid';
    const waiting = state.next === 'bank-approval' ? 'requires_action' : 'requires_payment_method';
    const sub: Sub = {
      id: `sub_${subs.length + 1}`,
      customer: form.customer!,
      status: paid ? 'active' : 'incomplete',
      metadata: Object.fromEntries(
        Object.entries(form).flatMap(([key, value]) => {
          const name = /^metadata\[(.+)\]$/.exec(key)?.[1];
          return name ? [[name, value]] : [];
        })
      ),
      price: form['items[0][price]']!,
      card: form.default_payment_method,
      code: form['discounts[0][promotion_code]'],
      invoice: paid ? 'paid' : 'open',
      intent: { status: paid ? 'succeeded' : waiting, client_secret: `pi_${subs.length + 1}_s` },
    };
    subs.push(sub);
    return reply(shape(sub));
  };

  type Init = { method?: string; body?: string; headers?: Record<string, string> };
  const wait = () => new Promise((resolve) => setTimeout(resolve, 40));
  vi.stubGlobal('fetch', async (input: string, init: Init) => {
    const key = init.headers?.['Idempotency-Key'];
    if (!key) return answerTo(input, init);
    if (init.method === 'POST' && new URL(input).pathname.endsWith('/subscriptions')) state.asked++;
    if (running.has(key)) {
      await wait();
      return reply({ error: { type: 'idempotency_error', message: 'in use' } }, 409);
    }
    running.add(key);
    return answerTo(input, init, key).finally(() => running.delete(key));
  });
  async function answerTo(input: string, init: Init, key?: string): Promise<Response> {
    await wait();
    const url = new URL(input);
    const [, kind, id] = url.pathname.replace('/v1', '').split('/');
    const form = Object.fromEntries(new URLSearchParams(init.body ?? ''));
    const answers: Record<string, () => Response> = {
      customers: () => {
        return reply({ id: id ?? `cus_${TAG}_${++state.customers}` });
      },
      invoices: () => voidInvoice(id!),
      subscriptions: () => {
        if (init.method !== 'GET') return subscribe(form);
        const asked = url.searchParams;
        const withPayment = (asked.get('expand[]') ?? '').endsWith('latest_invoice.payment_intent');
        const one = subs.find((sub) => sub.id === id);
        if (one) return reply(shape(one, withPayment));
        return list(asked.get('customer')!, asked.get('status') === 'all', withPayment);
      },
      promotion_codes: () => reply({ data: [{ id: 'promo_1', active: true }] }),
      prices: () => {
        const recurring = { interval: 'month', interval_count: 1 };
        return reply({ id, product: 'prod_1', unit_amount: 100, currency: 'gbp', recurring });
      },
      payment_methods: () => reply({ id, type: 'card' }),
      invoiceitems: () => reply({ data: [] }),
    };
    // Once per key, however often it is asked.
    const before = key ? answered.get(key) : undefined;
    if (before && before.sent !== init.body) {
      return reply({ error: { type: 'idempotency_error', message: 'other values' } }, 400);
    }
    if (before) return before.again();
    const had = subs.length;
    const answer = answers[kind!]!();
    if (key) {
      const body = await answer.clone().text();
      const again = () => new Response(body, { status: answer.status });
      answered.set(key, { sent: init.body ?? '', again });
    }
    if (subs.length > had) {
      await state.onSubscribe(subs.at(-1)!);
      if (state.lostAnswers-- > 0) throw new TypeError('fetch failed');
    }
    return answer;
  }
  return {
    subs,
    state,
    customers: () => state.customers,
    /** Someone pays the first invoice of an unfinished subscription, as "Pay Now" would. */
    payLater(sub: Sub) {
      if (sub.invoice !== 'open') return false;
      Object.assign(sub, { invoice: 'paid', status: 'active' });
      return true;
    },
    active: () => subs.filter((sub) => sub.status === 'active'),
  };
}

describeDb('one subscription per workspace (real database)', () => {
  let prisma: any;
  let tenantId = '';
  let owner = '';
  let colleague = '';

  beforeAll(async () => {
    prisma = createIsolatedTestPrismaClient();
    const tenant = await prisma.tenant.create({ data: { name: TAG, slug: TAG } });
    tenantId = tenant.id;
    const user = (name: string) =>
      prisma.user.create({
        data: { email: `${name}_${TAG}@example.invalid`, name, tenantId, role: 'ADMIN' },
      });
    owner = (await user('owner')).id;
    colleague = (await user('colleague')).id;
  });

  afterAll(async () => {
    if (!prisma) return;
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await prisma.$disconnect();
  });

  beforeEach(async () => {
    clearBillingCache();
    vi.stubEnv('STRIPE_SECRET_KEY', 'x'.repeat(16));
    vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_pro');
    vi.stubEnv('STRIPE_PRICE_STARTER_MONTHLY', 'price_starter');
    await prisma.user.updateMany({ where: { tenantId }, data: { stripeCustomerId: null } });
    await prisma.billingCheckoutAttempt.deleteMany({ where: { tenantId } });
    await prisma.stripeSubscription.deleteMany({ where: { tenantId } });
    // Every test starts with a new Stripe, whose customers have the same names again.
    await prisma.billingCustomerLock.deleteMany({ where: { stripeCustomerId: { contains: TAG } } });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** A browser tab. The session is as old as the page: it knows of no customer yet. */
  const tab = (userId: string) =>
    billingRouter.createCaller({
      user: {
        userId,
        email: `${userId}@example.invalid`,
        name: 'Buyer',
        role: 'ADMIN',
        tenantId,
        emailVerified: true,
      },
      prisma,
      container: { get: () => ({ syncModulesToPlan: async () => [] }) },
    } as never);
  const checkout = (
    userId = owner,
    planId = 'professional',
    card: { paymentMethodId?: string; promotionCode?: string } = {}
  ) =>
    tab(userId).createCheckoutSubscription({
      planId,
      billingCycle: 'monthly',
      paymentMethodId: 'pm_card',
      expected: { amount: 100, currency: 'GBP' },
      ...card,
    });

  it('shows a colleague the plan of the workspace, and no payment someone left unfinished', async () => {
    const stripe = fakeStripe();
    stripe.state.next = 'bank-approval';
    await checkout();
    expect(await tab(colleague).getSubscription()).toBeNull();
    stripe.payLater(stripe.subs[0]!);
    expect(await tab(colleague).getSubscription()).toMatchObject({ id: 'sub_1', status: 'active' });
  });

  it('keeps the level of the new plan when an event of the old one was written late', async () => {
    const stripe = fakeStripe();
    await checkout();
    stripe.subs[0]!.status = 'canceled';
    // A colleague buys the next one: another customer pays for the workspace now.
    await checkout(colleague, 'starter');
    let level = 'STARTER';
    const syncModulesToPlan = async (_tenant: string, tier: string) => void (level = tier);
    // The late event was read before the old plan ended, and is written only now.
    await syncModulesToPlan(tenantId, 'PROFESSIONAL');
    const readAll = () => workspacePlansInStripe(prisma, tenantId);
    await settleLevel({ syncModulesToPlan }, tenantId, 'PROFESSIONAL', readAll);
    expect(level).toBe('STARTER');
  });

  it('starts one subscription and one customer when two tabs pay at the same moment', async () => {
    const stripe = fakeStripe();
    const results = await Promise.allSettled([checkout(), checkout()]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(stripe.subs).toHaveLength(1);
    expect(stripe.customers()).toBe(1);
  });

  it('starts one subscription when two people of the workspace pay at the same moment', async () => {
    const stripe = fakeStripe();
    const results = await Promise.allSettled([checkout(owner), checkout(colleague)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(stripe.subs).toHaveLength(1);
  });

  it('refuses a later checkout, by the same person or a colleague, and says what to do', async () => {
    const stripe = fakeStripe();
    await checkout(owner);
    for (const who of [owner, colleague]) {
      await expect(checkout(who)).rejects.toMatchObject({
        code: 'CONFLICT',
        message: expect.stringContaining('already has a plan'),
      });
    }
    expect(stripe.subs).toHaveLength(1);
  });

  it('charges the new card, with its code, when the first one was left at bank approval', async () => {
    const stripe = fakeStripe('bank-approval');
    await checkout(owner, 'professional', { paymentMethodId: 'pm_first' });
    stripe.state.next = 'paid';
    await checkout(owner, 'professional', { paymentMethodId: 'pm_second', promotionCode: 'SAVE' });
    expect(stripe.subs[1]).toMatchObject({ status: 'active', card: 'pm_second', code: 'promo_1' });
    expect(stripe.subs[0]).toMatchObject({ status: 'incomplete_expired', invoice: 'void' });
  });

  it('lets a colleague buy another plan while a bank approval was left open', async () => {
    const stripe = fakeStripe('bank-approval');
    await checkout(owner);
    stripe.state.next = 'paid';
    await checkout(colleague, 'starter');
    expect(stripe.active().map((sub) => sub.price)).toEqual(['price_starter']);
  });

  it('leaves a refused first try unpayable, so it cannot become a second plan', async () => {
    const stripe = fakeStripe('declined');
    await expect(checkout()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    stripe.state.next = 'paid';
    await checkout();
    expect(stripe.payLater(stripe.subs[0]!)).toBe(false);
    expect(stripe.active()).toHaveLength(1);
  });

  it('starts nothing when the first try is paid at that very moment', async () => {
    const stripe = fakeStripe('declined');
    await expect(checkout()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    // Paid after it was listed: Stripe still calls the subscription incomplete.
    stripe.subs[0]!.invoice = 'paid';
    stripe.state.next = 'paid';
    await expect(checkout()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(stripe.subs).toHaveLength(1);
  });

  it('treats a payment Stripe is still settling as taken', async () => {
    const stripe = fakeStripe('bank-approval');
    await checkout();
    stripe.subs[0]!.intent!.status = 'processing';
    await expect(checkout()).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(stripe.subs).toHaveLength(1);
  });

  it('counts a plan bought by a member whose home is another workspace, also after they left', async () => {
    const stripe = fakeStripe();
    const home = await prisma.tenant.create({ data: { name: 'home', slug: `${TAG}-home` } });
    const member = await prisma.user.create({
      data: { email: `m_${TAG}@example.invalid`, tenantId: home.id, stripeCustomerId: 'cus_m' },
    });
    await prisma.tenantMembership.create({
      data: { userId: member.id, tenantId, source: 'OWNER_INVITE', revokedAt: new Date() },
    });
    stripe.subs.push({
      id: 'sub_m',
      customer: 'cus_m',
      status: 'active',
      metadata: { tenantId },
      price: 'price_pro',
      invoice: 'paid',
      intent: null,
    });
    try {
      await expect(checkout(owner)).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(stripe.subs).toHaveLength(1);
    } finally {
      await prisma.user.delete({ where: { id: member.id } });
      await prisma.tenant.delete({ where: { id: home.id } });
    }
  });

  it('still sells when a colleague has a customer id Stripe does not know', async () => {
    const stripe = fakeStripe();
    await prisma.user.update({ where: { id: colleague }, data: { stripeCustomerId: 'cus_gone' } });
    stripe.state.unknownCustomers.add('cus_gone');
    await checkout(owner);
    expect(stripe.active()).toHaveLength(1);
  });

  it('keeps the database answering while many checkouts run, with the production client', async () => {
    fakeStripe();
    // The tenant-scoped client steps aside under Vitest; this test needs the one customers get.
    vi.stubEnv('VITEST', 'false');
    vi.stubEnv('NODE_ENV', 'production');
    const started = Date.now();
    const all = Promise.allSettled(Array.from({ length: 15 }, () => checkout()));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await prisma.$queryRaw`SELECT 1`;
    expect(Date.now() - started).toBeLessThan(5_000);
    const results = await all;
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(Date.now() - started).toBeLessThan(20_000);
  }, 90_000);

  it('lets the customer buy again after an ended plan', async () => {
    const stripe = fakeStripe();
    await checkout();
    stripe.subs[0]!.status = 'canceled';
    await checkout();
    stripe.subs[1]!.status = 'incomplete_expired';
    await checkout();
    expect(stripe.subs).toHaveLength(3);
  });

  it("ignores a client portal's subscription and one for another workspace", async () => {
    const stripe = fakeStripe();
    await checkout();
    stripe.subs[0].metadata = { tenantId, tenantSlug: 'acme' };
    await checkout();
    stripe.subs[1].metadata = { tenantId: 'another-workspace' };
    await checkout();
    expect(stripe.subs).toHaveLength(3);
  });

  it('charges the entered card, also when the customer pays for another workspace too', async () => {
    const stripe = fakeStripe();
    await checkout(owner, 'professional', { paymentMethodId: 'pm_thisWorkspace' });
    expect(stripe.subs[0]!.card).toBe('pm_thisWorkspace');
  });

  it('refuses when Stripe has a plan nobody can place, and ignores one our table places elsewhere', async () => {
    const stripe = fakeStripe();
    await checkout();
    stripe.subs[0]!.metadata = {};
    await expect(checkout()).rejects.toMatchObject({
      message: expect.stringContaining('cannot match'),
    });
    const row = await prisma.stripeSubscription.create({
      data: {
        stripeSubscriptionId: 'sub_1',
        stripeCustomerId: stripe.subs[0]!.customer,
        status: 'ACTIVE',
        tenantId: `${TAG}_elsewhere`,
      },
    });
    try {
      await checkout();
      expect(stripe.subs).toHaveLength(2);
    } finally {
      await prisma.stripeSubscription.delete({ where: { id: row.id } });
    }
  });

  describe('an attempt whose end nobody saw', () => {
    const MINUTE = 60_000;
    const attempts = () =>
      prisma.billingCheckoutAttempt.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'asc' },
      });

    /** What a crash leaves behind: the row, and the subscription when Stripe had been reached. */
    async function crashed(
      stripe: ReturnType<typeof fakeStripe>,
      left: { askedAgo?: number; failedAgo?: number; reached?: boolean; workedOn?: boolean }
    ) {
      const { StripeAdapter } = await import('../../packages/adapters/src/payments/stripe/adapter');
      const id = `attempt_${TAG}_${Math.random()}`;
      const customerId = `cus_${TAG}_crash`;
      await prisma.user.update({ where: { id: owner }, data: { stripeCustomerId: customerId } });
      const adapter = new StripeAdapter({ secretKey: 'x'.repeat(16) } as never);
      const now = Date.now();
      const metadata = { userId: owner, tenantId, planTier: 'PROFESSIONAL', attemptId: id };
      const request = adapter.subscriptionForm({
        customerId,
        priceId: 'price_pro',
        defaultPaymentMethodId: 'pm_card',
        metadata,
      });
      await prisma.billingCheckoutAttempt.create({
        data: {
          id,
          tenantId,
          userId: owner,
          stripeCustomerId: customerId,
          request,
          workedOnUntil: new Date(now + (left.workedOn ? MINUTE : -MINUTE)),
          askedAt: left.askedAgo === undefined ? null : new Date(now - left.askedAgo),
          stripeFailedAt: left.failedAgo === undefined ? null : new Date(now - left.failedAgo),
        },
      });
      if (left.reached) await adapter.sendSubscription(request, id);
      return { id, stripe };
    }

    it('charges once when the answer is lost, and still tells the customer it worked', async () => {
      const stripe = fakeStripe();
      stripe.state.lostAnswers = 1;
      await expect(checkout()).resolves.toMatchObject({ status: 'active' });
      expect(stripe.subs).toHaveLength(1);
      expect(await attempts()).toMatchObject([
        { state: 'SETTLED', stripeSubscriptionId: stripe.subs[0]!.id },
      ]);
    });

    it('never sends the old choice after a crash before Stripe was asked', async () => {
      const { stripe } = await crashed(fakeStripe(), {});
      await checkout(owner, 'starter');
      expect(stripe.subs.map((sub) => sub.price)).toEqual(['price_starter']);
      expect((await attempts()).map((row: any) => row.state)).toEqual(['FAILED', 'SETTLED']);
    });

    it('gives the first result when the same thing is bought again after a crash', async () => {
      const { stripe, id } = await crashed(fakeStripe(), { askedAgo: 1_000, reached: true });
      await expect(checkout()).resolves.toMatchObject({ subscriptionId: 'sub_1' });
      expect(stripe.subs).toHaveLength(1);
      expect(await attempts()).toMatchObject([{ id, state: 'SETTLED' }]);
    });

    it('gives the first result also when the card was typed again', async () => {
      const { stripe } = await crashed(fakeStripe(), { askedAgo: 1_000, reached: true });
      const again = checkout(owner, 'professional', { paymentMethodId: 'pm_typedAgain' });
      await expect(again).resolves.toMatchObject({ subscriptionId: 'sub_1' });
      expect(stripe.subs).toHaveLength(1);
    });

    it('starts no second plan when the one who paid is gone before we heard of it', async () => {
      const { stripe } = await crashed(fakeStripe(), { askedAgo: 1_000, reached: true });
      await prisma.user.update({ where: { id: owner }, data: { stripeCustomerId: null } });
      // The first try finds the paid attempt. After it, only the attempt still names the customer.
      for (const plan of ['starter', 'professional']) {
        await expect(checkout(colleague, plan)).rejects.toMatchObject({
          message: expect.stringContaining('already has a plan'),
        });
      }
      expect(stripe.subs).toHaveLength(1);
    });

    it('still asks the bank when the webhook settled an attempt whose answer was lost', async () => {
      const stripe = fakeStripe('bank-approval');
      stripe.state.lostAnswers = 1;
      stripe.state.onSubscribe = (sub) =>
        settleAttemptOf(prisma, tenantId, { id: sub.id, attemptId: sub.metadata.attemptId });
      await expect(checkout()).resolves.toMatchObject({
        status: 'incomplete',
        clientSecret: 'pi_1_s',
      });
      expect(stripe.subs).toHaveLength(1);
    });

    it('does not charge another plan when the first one was paid', async () => {
      const { stripe } = await crashed(fakeStripe(), { askedAgo: 1_000, reached: true });
      await expect(checkout(owner, 'starter')).rejects.toMatchObject({
        message: expect.stringContaining('already has a plan'),
      });
      expect(stripe.subs).toHaveLength(1);
    });

    it('waits while the first request may still arrive and the choice is another one', async () => {
      const { stripe } = await crashed(fakeStripe(), { askedAgo: 1_000 });
      await expect(checkout(owner, 'starter')).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(stripe.subs).toHaveLength(0);
      expect(await attempts()).toMatchObject([{ state: 'ASKING' }]);
    });

    it('starts afresh when the first request can no longer arrive', async () => {
      const { stripe } = await crashed(fakeStripe(), { askedAgo: 6 * MINUTE });
      await checkout(owner, 'starter');
      expect(stripe.subs.map((sub) => sub.price)).toEqual(['price_starter']);
    });

    it('holds a workspace for a day after Stripe failed, until it is released by hand', async () => {
      const ago = { askedAgo: 60 * MINUTE, failedAgo: 60 * MINUTE };
      const { stripe, id } = await crashed(fakeStripe(), ago);
      await expect(checkout(colleague, 'starter')).rejects.toMatchObject({
        message: expect.stringContaining('up to a day'),
      });
      expect(stripe.subs).toHaveLength(0);

      const { StripeAdapter } = await import('../../packages/adapters/src/payments/stripe/adapter');
      const adapter = new StripeAdapter({ secretKey: 'x'.repeat(16) } as never);
      const release = (workspace: string) =>
        releaseByHand(
          prisma,
          adapter as never,
          { tenantId: workspace, attemptId: id },
          async () => undefined
        );
      await expect(release('another-workspace')).rejects.toMatchObject({ code: 'NOT_FOUND' });
      // Two operators at once: one of them ends it.
      const both = await Promise.allSettled([release(tenantId), release(tenantId)]);
      expect(both.filter((result) => result.status === 'fulfilled')).toHaveLength(1);

      await checkout(colleague, 'starter');
      expect(stripe.subs.map((sub) => sub.price)).toEqual(['price_starter']);
    });

    it('is released through the router by an operator only, in the workspace they name', async () => {
      const ago = { askedAgo: 60 * MINUTE, failedAgo: 60 * MINUTE };
      const { stripe, id } = await crashed(fakeStripe(), ago);
      // The operator's own workspace has a held checkout too.
      const home = await prisma.tenant.create({ data: { name: 'home', slug: `${TAG}-operator` } });
      const [row] = await attempts();
      const homeId = `${id}_home`;
      await prisma.billingCheckoutAttempt.create({
        data: { ...row, id: homeId, tenantId: home.id, stripeCustomerId: `cus_${TAG}_home` },
      });
      const stored = (attemptId: string) =>
        prisma.billingCheckoutAttempt.findUnique({ where: { id: attemptId } });
      const homeRow = await stored(homeId);

      const operator = `operator_${TAG}@example.invalid`;
      vi.stubEnv('PLATFORM_ADMIN_EMAILS', operator);
      // The tenant-scoped client steps aside under Vitest; this test needs the real one.
      vi.stubEnv('VITEST', 'false');
      vi.stubEnv('NODE_ENV', 'production');
      const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const syncModulesToPlan = vi.fn();
      const release = (email: string, from: string, workspace: string, attemptId: string) =>
        billingRouter
          .createCaller({
            user: { userId: 'u', email, role: 'ADMIN', tenantId: from, emailVerified: true },
            prisma,
            container: { get: () => ({ syncModulesToPlan }) },
          } as never)
          .releaseHeldCheckout({ tenantId: workspace, attemptId });
      try {
        // An admin of the held workspace, and one of another.
        for (const from of [tenantId, home.id]) {
          await expect(
            release(`admin_${TAG}@example.invalid`, from, tenantId, id)
          ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        }
        // A checkout and a workspace that do not belong together.
        for (const [workspace, attemptId] of [
          [home.id, id],
          [tenantId, homeId],
        ]) {
          await expect(release(operator, home.id, workspace, attemptId)).rejects.toMatchObject({
            code: 'NOT_FOUND',
          });
        }
        expect(await stored(id)).toEqual(row);
        expect(await stored(homeId)).toEqual(homeRow);

        await expect(release(operator, home.id, tenantId, id)).resolves.toMatchObject({
          released: true,
        });
        expect(await stored(id)).toMatchObject({ state: 'FAILED' });
        expect(await stored(homeId)).toEqual(homeRow);

        // The workspace buys, and then someone releases the old checkout once more.
        await checkout(colleague, 'starter');
        const bought = await attempts();
        expect(bought.map((one: any) => one.state)).toEqual(['FAILED', 'SETTLED']);
        await expect(release(operator, home.id, tenantId, id)).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
        expect(await attempts()).toEqual(bought);
        expect(stripe.active().map((sub) => sub.price)).toEqual(['price_starter']);
        expect(await stored(homeId)).toEqual(homeRow);
        expect(syncModulesToPlan).not.toHaveBeenCalled();
      } finally {
        log.mockRestore();
        await prisma.tenant.delete({ where: { id: home.id } });
      }
    });

    it('is settled, not released, when the payment had gone through, and asks for its plan', async () => {
      const ago = { askedAgo: 60 * MINUTE, failedAgo: 60 * MINUTE };
      const { stripe, id } = await crashed(fakeStripe(), { ...ago, reached: true });
      const email = `operator_${TAG}@example.invalid`;
      vi.stubEnv('PLATFORM_ADMIN_EMAILS', email);
      // The tenant-scoped client steps aside under Vitest; this test needs the real one.
      vi.stubEnv('VITEST', 'false');
      vi.stubEnv('NODE_ENV', 'production');
      const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const syncModulesToPlan = vi.fn(async () => []);
      const operator = billingRouter.createCaller({
        user: { userId: 'u', email, role: 'ADMIN', tenantId: 'operators', emailVerified: true },
        prisma,
        container: { get: () => ({ syncModulesToPlan }) },
      } as never);
      try {
        await expect(
          operator.releaseHeldCheckout({ tenantId, attemptId: id })
        ).resolves.toMatchObject({
          released: false,
          stripeSubscriptionId: 'sub_1',
          status: 'active',
          planSwitchedOn: true,
        });
      } finally {
        log.mockRestore();
      }
      expect(syncModulesToPlan).toHaveBeenCalledExactlyOnceWith(tenantId, 'PROFESSIONAL');
      expect(await attempts()).toMatchObject([
        { id, state: 'SETTLED', stripeSubscriptionId: 'sub_1' },
      ]);
      await expect(checkout(colleague, 'starter')).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(stripe.subs).toHaveLength(1);
    });

    it('holds a workspace whose payment nobody saw the end of, and tells us once', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const ago = { askedAgo: 60 * MINUTE, failedAgo: 60 * MINUTE };
      const { stripe } = await crashed(fakeStripe(), ago);
      for (const who of [owner, colleague]) {
        await expect(checkout(who, 'starter')).rejects.toMatchObject({
          message: expect.stringContaining('up to a day'),
        });
      }
      const told = log.mock.calls.filter(([text]) => String(text).includes('checkout is held'));
      log.mockRestore();
      expect(told).toHaveLength(1);
      expect(stripe.subs).toHaveLength(0);
    });

    it('reports a late payment once when its events come at the same moment', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      const { id } = await crashed(fakeStripe(), { askedAgo: 60 * MINUTE });
      await prisma.billingCheckoutAttempt.update({ where: { id }, data: { state: 'FAILED' } });
      const event = () =>
        settleAttemptOf(prisma, tenantId, { id: 'sub_9', attemptId: id, status: 'active' });
      await Promise.allSettled([event(), event(), event(), event()]);
      await event();
      const told = log.mock.calls.filter(([text]) => String(text).includes('went through'));
      log.mockRestore();
      expect(told).toHaveLength(1);
      expect(await attempts()).toMatchObject([{ state: 'FAILED', stripeSubscriptionId: 'sub_9' }]);
    });

    it('leaves an attempt alone while someone works on it', async () => {
      const { stripe } = await crashed(fakeStripe(), { askedAgo: 1_000, workedOn: true });
      await expect(checkout()).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(stripe.subs).toHaveLength(0);
    });

    it('charges once when several people finish the same attempt', async () => {
      const { stripe } = await crashed(fakeStripe(), { askedAgo: 1_000 });
      await Promise.allSettled([checkout(), checkout(), checkout(colleague), checkout()]);
      expect(stripe.subs).toHaveLength(1);
      // One of them took it over. The key alone would also give one subscription, so count requests.
      expect(stripe.state.asked).toBe(1);
    });

    it('keeps what the webhook wrote when it arrives before our own answer', async () => {
      const stripe = fakeStripe();
      const byWebhook = new Date('2026-01-01T00:00:00Z');
      stripe.state.onSubscribe = async (sub) => {
        const { attemptId } = sub.metadata;
        // Written down before Stripe is asked, or a crash here would look like "never asked".
        const [row] = await attempts();
        expect(row.askedAt).not.toBeNull();
        // Held already, or a crash after a failure of Stripe would look like a plain timeout.
        expect(row.stripeFailedAt).toEqual(row.askedAt);
        await settleAttemptOf(prisma, tenantId, { id: sub.id, attemptId });
        await prisma.billingCheckoutAttempt.update({
          where: { id: attemptId },
          data: { settledAt: byWebhook },
        });
      };
      await expect(checkout()).resolves.toMatchObject({ status: 'active' });
      expect(await attempts()).toMatchObject([
        { state: 'SETTLED', stripeSubscriptionId: 'sub_1', settledAt: byWebhook },
      ]);
    });

    it('goes with the workspace when that is deleted', async () => {
      const gone = await prisma.tenant.create({ data: { name: 'gone', slug: `${TAG}-gone` } });
      const row = {
        tenantId: gone.id,
        userId: 'u',
        stripeCustomerId: 'c',
        request: 'r',
        workedOnUntil: new Date(Date.now() - 60_000),
      };
      await prisma.billingCheckoutAttempt.create({ data: { id: `${TAG}_1`, ...row } });
      // The database itself allows one open attempt per workspace.
      await expect(
        prisma.billingCheckoutAttempt.create({ data: { id: `${TAG}_2`, ...row } })
      ).rejects.toMatchObject({ code: 'P2002' });
      await prisma.tenant.delete({ where: { id: gone.id } });
      expect(await prisma.billingCheckoutAttempt.count({ where: { tenantId: gone.id } })).toBe(0);
    });
  });
});
