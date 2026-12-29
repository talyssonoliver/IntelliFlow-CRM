/**
 * Payments with the real services: real database, router, HTTP route, container and request scope.
 * Only Stripe is made up, at the network edge.
 *
 * one-subscription-per-workspace.test.ts covers how a checkout runs, with a made-up module service.
 * Here is what that leaves out: that the paid plan is really stored, for the right workspace.
 */
import { createHmac, randomBytes } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getModulesForPlan } from '../../packages/domain/src/platform/modules/ModuleRegistry';
import { createIsolatedTestPrismaClient } from './setup';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const TAG = `payreal${Date.now()}`;
const HOUR = 60 * 60_000;

interface Workspace {
  tenantId: string;
  userId: string;
  customer: string;
  attemptId: string;
}

describeDb('a paid plan with the real services (real database)', () => {
  let prisma: any;
  let appRouter: any;
  let container: any;
  let apiPrisma: any;
  let server: Server;
  let address = '';
  let operators: Workspace;
  let buyers: Workspace;
  const secret = randomBytes(24).toString('hex');
  const operatorEmail = `${TAG}-operators@example.invalid`;

  async function seedWorkspace(name: string): Promise<Workspace> {
    const slug = `${TAG}-${name}`;
    const tenant = await prisma.tenant.create({ data: { name: slug, slug } });
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, tenantId: tenant.id, role: 'ADMIN' },
    });
    return {
      tenantId: tenant.id,
      userId: user.id,
      customer: `cus_${slug}`,
      attemptId: `attempt_${slug}`,
    };
  }

  /** A checkout that is held since an hour ago. */
  async function hold({ tenantId, userId, customer, attemptId }: Workspace): Promise<void> {
    const anHourAgo = new Date(Date.now() - HOUR);
    await prisma.billingCheckoutAttempt.create({
      data: {
        ...{ id: attemptId, tenantId, userId, stripeCustomerId: customer, request: 'form' },
        ...{ workedOnUntil: anHourAgo, askedAt: anHourAgo, stripeFailedAt: anHourAgo },
      },
    });
  }

  /** All that a payment may change in a workspace. */
  async function stored({ tenantId }: Workspace) {
    const where = { tenantId };
    return {
      tenant: await prisma.tenant.findUnique({ where: { id: tenantId } }),
      modules: await prisma.tenantModule.findMany({ where, orderBy: { id: 'asc' } }),
      subscriptions: await prisma.stripeSubscription.findMany({ where }),
      attempts: await prisma.billingCheckoutAttempt.findMany({ where }),
    };
  }

  /** The same without the times of the last write, which a repeated write moves. */
  const withoutWriteTimes = (state: Awaited<ReturnType<typeof stored>>) =>
    JSON.parse(
      JSON.stringify(state, (key, value) =>
        key === 'updatedAt' || key === 'enabledAt' ? undefined : value
      )
    );

  const enabledModules = ({ modules }: Awaited<ReturnType<typeof stored>>) =>
    modules
      .filter((row: any) => row.enabled)
      .map((row: any) => row.moduleId)
      .sort();

  /** The paid subscription that the held checkout of a workspace made. */
  const paidBy = ({ tenantId, customer, attemptId }: Workspace) => ({
    id: `sub_${TAG}`,
    customer,
    status: 'active',
    current_period_end: 1_900_000_000,
    cancel_at_period_end: false,
    metadata: { tenantId, attemptId },
    items: { data: [{ id: 'si_1', quantity: 1, price: { id: 'price_pro' } }] },
    latest_invoice: { id: 'in_1', status: 'paid', payment_intent: { status: 'succeeded' } },
  });

  /** Stripe has this one subscription and is only read. No other address but our own is reached. */
  function stripeHas(subscription: ReturnType<typeof paidBy>): void {
    const network = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
      const url = new URL(input);
      if (url.origin === address) return network(input, init);
      if (url.host !== 'api.stripe.com' || init?.method !== 'GET') {
        throw new Error(`unexpected request: ${init?.method} ${url.host}${url.pathname}`);
      }
      const isOne = url.pathname.endsWith(`/subscriptions/${subscription.id}`);
      const isTheirs = url.searchParams.get('customer') === subscription.customer;
      return Response.json(isOne ? subscription : { data: isTheirs ? [subscription] : [] });
    });
  }

  beforeAll(async () => {
    prisma = createIsolatedTestPrismaClient();
    const [routerModule, containerModule, serverModule] = await Promise.all([
      import('../../apps/api/src/router'),
      import('../../apps/api/src/container'),
      import('../../apps/api/src/http-server'),
    ]);
    await containerModule.containerReady;
    appRouter = routerModule.appRouter;
    container = containerModule.container;
    apiPrisma = containerModule.apiPrisma;
    server = serverModule.createApiServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 180_000);

  beforeEach(async () => {
    vi.stubEnv('STRIPE_SECRET_KEY', 'x'.repeat(16));
    vi.stubEnv('STRIPE_WEBHOOK_SECRET', secret);
    vi.stubEnv('STRIPE_PRICE_PROFESSIONAL_MONTHLY', 'price_pro');
    vi.stubEnv('PLATFORM_ADMIN_EMAILS', operatorEmail);
    // The tenant-scoped client steps aside under Vitest; these tests need the real one.
    vi.stubEnv('VITEST', 'false');
    vi.stubEnv('NODE_ENV', 'development');
    operators = await seedWorkspace('operators');
    buyers = await seedWorkspace('buyers');
    await hold(operators);
    await hold(buyers);
    stripeHas(paidBy(buyers));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    const tenants = await prisma.tenant.findMany({ where: { slug: { startsWith: TAG } } });
    const tenantId = { in: tenants.map((tenant: any) => tenant.id) };
    await prisma.stripeSubscription.deleteMany({ where: { tenantId } });
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.deleteMany({ where: { id: tenantId } });
  });

  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    await prisma?.$disconnect();
  });

  it('stores the plan of the workspace an operator names when its held payment went through', async () => {
    const before = await stored(operators);
    expect((await stored(buyers)).tenant.plan).toBe('STARTER');
    const operator = appRouter.createCaller({
      ...{ prisma: apiPrisma, container, adapters: container.adapters },
      user: {
        userId: operators.userId,
        email: operatorEmail,
        role: 'ADMIN',
        tenantId: operators.tenantId,
        emailVerified: true,
      },
    });

    const { tenantId, attemptId } = buyers;
    await expect(
      operator.billing.releaseHeldCheckout({ tenantId, attemptId })
    ).resolves.toMatchObject({ released: false, status: 'active', planSwitchedOn: true });

    const after = await stored(buyers);
    expect(after.tenant.plan).toBe('PROFESSIONAL');
    expect(enabledModules(after)).toEqual([...getModulesForPlan('PROFESSIONAL')].sort());
    expect(after.attempts).toMatchObject([
      { id: attemptId, state: 'SETTLED', stripeSubscriptionId: `sub_${TAG}` },
    ]);
    expect(await stored(operators)).toEqual(before);
  });

  it('stores the plan of a signed Stripe event, and the same when it is sent again', async () => {
    const before = { buyers: await stored(buyers), operators: await stored(operators) };
    const body = JSON.stringify({
      id: `evt_${TAG}`,
      type: 'customer.subscription.updated',
      created: Math.floor(Date.now() / 1000),
      data: { object: paidBy(buyers) },
    });
    const send = (signedWith: string) => {
      const at = Math.floor(Date.now() / 1000);
      const signature = createHmac('sha256', signedWith).update(`${at}.${body}`).digest('hex');
      const headers = { 'stripe-signature': `t=${at},v1=${signature}` };
      return fetch(`${address}/api/webhooks/stripe`, { method: 'POST', headers, body });
    };

    expect((await send(randomBytes(24).toString('hex'))).status).toBe(401);
    expect(await stored(buyers)).toEqual(before.buyers);

    expect((await send(secret)).status).toBe(200);
    const once = await stored(buyers);
    expect(once.tenant.plan).toBe('PROFESSIONAL');
    expect(enabledModules(once)).toEqual([...getModulesForPlan('PROFESSIONAL')].sort());
    expect(once.subscriptions).toMatchObject([
      { stripeSubscriptionId: `sub_${TAG}`, status: 'ACTIVE', stripeCustomerId: buyers.customer },
    ]);
    expect(once.attempts).toMatchObject([{ state: 'SETTLED', stripeSubscriptionId: `sub_${TAG}` }]);

    expect((await send(secret)).status).toBe(200);
    expect(withoutWriteTimes(await stored(buyers))).toEqual(withoutWriteTimes(once));
    expect(await stored(operators)).toEqual(before.operators);
  });
});
