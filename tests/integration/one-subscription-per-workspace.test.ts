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
} from '../../apps/api/src/modules/billing/billing.router';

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
 * be made void.
 */
function fakeStripe(firstPayment: Answer = 'paid') {
  const subs: Sub[] = [];
  const cards: Record<string, string> = {};
  const state = { next: firstPayment, unknownCustomers: new Set<string>(), customers: 0 };
  const shape = (sub: Sub) => ({
    ...sub,
    items: { data: [{ id: `si_${sub.id}`, quantity: 1, price: { id: sub.price } }] },
    current_period_end: 1_800_000_000,
    latest_invoice: { id: `in_${sub.id}`, status: sub.invoice, payment_intent: sub.intent },
  });
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const refuse = (message: string, code?: string) => reply({ error: { message, code } }, 400);

  const voidInvoice = (id: string) => {
    const sub = subs.find((one) => `in_${one.id}` === id)!;
    if (sub.invoice !== 'open') return refuse('You can only void open invoices');
    Object.assign(sub, { invoice: 'void', status: 'incomplete_expired' });
    return reply({ id, status: 'void' });
  };
  const list = (customer: string) =>
    state.unknownCustomers.has(customer)
      ? refuse(`No such customer: '${customer}'`, 'resource_missing')
      : reply({ data: subs.filter((sub) => sub.customer === customer).map(shape) });
  const subscribe = (form: Record<string, string>) => {
    const paid = state.next === 'paid';
    const waiting = state.next === 'bank-approval' ? 'requires_action' : 'requires_payment_method';
    const sub: Sub = {
      id: `sub_${subs.length + 1}`,
      customer: form.customer!,
      status: paid ? 'active' : 'incomplete',
      metadata: { tenantId: form['metadata[tenantId]']! },
      price: form['items[0][price]']!,
      card: cards[form.customer!],
      code: form['discounts[0][promotion_code]'],
      invoice: paid ? 'paid' : 'open',
      intent: { status: paid ? 'succeeded' : waiting, client_secret: `pi_${subs.length + 1}_s` },
    };
    subs.push(sub);
    return reply(shape(sub));
  };

  vi.stubGlobal('fetch', async (input: string, init: { method?: string; body?: string }) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    const url = new URL(input);
    const [, kind, id] = url.pathname.replace('/v1', '').split('/');
    const form = Object.fromEntries(new URLSearchParams(init.body ?? ''));
    const answers: Record<string, () => Response> = {
      customers: () => {
        if (!id) return reply({ id: `cus_${TAG}_${++state.customers}` });
        cards[id] = form['invoice_settings[default_payment_method]'] ?? cards[id]!;
        return reply({ id });
      },
      invoices: () => voidInvoice(id!),
      subscriptions: () =>
        init.method === 'GET' ? list(url.searchParams.get('customer')!) : subscribe(form),
      promotion_codes: () => reply({ data: [{ id: 'promo_1', active: true }] }),
      prices: () => reply({ id, product: 'prod_1' }),
      payment_methods: () => reply({ id, type: 'card' }),
    };
    return answers[kind!]!();
  });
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
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  /** A browser tab's checkout. The session is as old as the page: it knows of no customer yet. */
  const checkout = (
    userId = owner,
    planId = 'professional',
    card: { paymentMethodId?: string; promotionCode?: string } = {}
  ) =>
    billingRouter
      .createCaller({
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
      } as never)
      .createCheckoutSubscription({
        planId,
        billingCycle: 'monthly',
        paymentMethodId: 'pm_card',
        ...card,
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
});
