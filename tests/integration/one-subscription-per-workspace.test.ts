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
  intent: { status: string; client_secret: string } | null;
}

/** Stripe's side: customers and the subscriptions they have. Every answer takes a moment. */
function fakeStripe(firstPayment: 'paid' | 'bank-approval' = 'paid') {
  const subs: Sub[] = [];
  let customers = 0;
  const shape = (sub: Sub) => ({
    ...sub,
    items: { data: [{ id: `si_${sub.id}`, quantity: 1, price: { id: sub.price } }] },
    current_period_end: 1_800_000_000,
    latest_invoice: { id: 'in_1', payment_intent: sub.intent },
  });
  vi.stubGlobal('fetch', async (input: string, init: { method?: string; body?: string }) => {
    await new Promise((resolve) => setTimeout(resolve, 40));
    const url = new URL(input);
    const path = url.pathname.replace('/v1', '');
    const form = Object.fromEntries(new URLSearchParams(init.body ?? ''));
    const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/customers') return reply({ id: `cus_${TAG}_${++customers}` });
    if (path === '/subscriptions' && init.method === 'GET') {
      const of = url.searchParams.get('customer');
      return reply({ data: subs.filter((sub) => sub.customer === of).map(shape) });
    }
    if (path === '/subscriptions') {
      const paid = firstPayment === 'paid';
      const sub: Sub = {
        id: `sub_${subs.length + 1}`,
        customer: form.customer,
        status: paid ? 'active' : 'incomplete',
        metadata: { tenantId: form['metadata[tenantId]'] },
        price: form['items[0][price]'],
        intent: { status: paid ? 'succeeded' : 'requires_action', client_secret: 'pi_s' },
      };
      subs.push(sub);
      return reply(shape(sub));
    }
    return reply({ id: path.split('/')[2], type: 'card' });
  });
  return { subs, customers: () => customers };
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
  const checkout = (userId = owner, planId = 'professional') =>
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

  it('continues a payment the bank has not approved yet, instead of starting another', async () => {
    const stripe = fakeStripe('bank-approval');
    const first = await checkout();
    const again = await checkout();
    expect(again).toMatchObject({ subscriptionId: first.subscriptionId, clientSecret: 'pi_s' });
    await expect(checkout(owner, 'starter')).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(stripe.subs).toHaveLength(1);
  });

  it('lets the customer try again after a refused card or an ended plan', async () => {
    const stripe = fakeStripe();
    await checkout();
    stripe.subs[0].status = 'incomplete';
    stripe.subs[0].intent = { status: 'requires_payment_method', client_secret: 'pi_s' };
    await checkout();
    stripe.subs[1].status = 'canceled';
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
