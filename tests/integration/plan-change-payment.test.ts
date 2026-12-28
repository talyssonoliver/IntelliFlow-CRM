/**
 * A plan change is charged once (#1697) — real database, real router, real Stripe adapter, with
 * Stripe faked at the network edge. Two people, two tabs, or a tab and the webhook at the same
 * moment: only a real database can show that they make one change.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHECKOUT_RUNNING_MESSAGE,
  PLAN_BEING_CHANGED_MESSAGE,
  PLAN_CHANGE_AT_BANK_MESSAGE,
} from '../../packages/validators/src/billing';
import { createIsolatedTestPrismaClient } from './setup';
import {
  billingRouter,
  clearBillingCache,
  followOpenPlanChange,
} from '../../apps/api/src/modules/billing/billing.router';
import { takeCustomer } from '../../apps/api/src/modules/billing/customer-lock';
import { lookAtOpenChanges } from '../../apps/api/src/modules/billing/open-changes-look';
import {
  fakeStripePlan,
  PRICE_ENV,
} from '../../apps/api/src/modules/billing/__tests__/stripe-plan-fake';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const TAG = `planpay_${Date.now()}`;
/** Of this file alone: the others run on the same database at the same time. */
const CUSTOMER = `cus_${TAG}`;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const toPro = { planId: 'professional', billingCycle: 'monthly' } as const;
const toProYear = { planId: 'professional', billingCycle: 'annual' } as const;
const toStarter = { planId: 'starter', billingCycle: 'monthly' } as const;
const toStarterYear = { planId: 'starter', billingCycle: 'annual' } as const;
const DAY_S = 24 * 3_600;

describeDb('a plan change is charged once (real database)', () => {
  let prisma: any;
  let tenantId = '';
  let people: string[] = [];
  let stripe: ReturnType<typeof fakeStripePlan>;

  beforeAll(async () => {
    prisma = createIsolatedTestPrismaClient();
    tenantId = (await prisma.tenant.create({ data: { name: TAG, slug: TAG } })).id;
    const user = (name: string) =>
      prisma.user.create({
        data: { email: `${name}_${TAG}@example.invalid`, name, tenantId, role: 'ADMIN' },
      });
    people = [(await user('owner')).id, (await user('colleague')).id];
  });
  afterAll(async () => {
    if (!prisma) return;
    await prisma.user.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await prisma.$disconnect();
  });
  beforeEach(async () => {
    clearBillingCache();
    for (const [name, value] of Object.entries(PRICE_ENV)) vi.stubEnv(name, value);
    await prisma.billingCheckoutAttempt.deleteMany({ where: { tenantId } });
    await prisma.billingCustomerLock.deleteMany({ where: { stripeCustomerId: CUSTOMER } });
    stripe = fakeStripePlan({ price: 'price_starter', quantity: 1 }, CUSTOMER);
    // Today is in the middle of the paid period.
    const now = Math.floor(Date.now() / 1_000);
    Object.assign(stripe, { periodStart: now - 15 * DAY_S, periodEnd: now + 15 * DAY_S });
    stripe.metadata = { tenantId };
    // Every answer takes a moment, so that requests really cross.
    stripe.before = () => pause(20);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const tab = (person = 0) =>
    billingRouter.createCaller({
      user: {
        userId: people[person],
        email: 'person@example.invalid',
        role: 'ADMIN',
        tenantId,
        stripeCustomerId: CUSTOMER,
        emailVerified: true,
      },
      prisma,
      container: { get: () => ({ syncModulesToPlan: async () => [] }) },
    } as never);
  type Choice = { planId: string; billingCycle: 'monthly' | 'annual' };
  async function confirm(
    choice: Choice,
    person = 0,
    more: { otherCardFirst?: boolean; paymentMethodId?: string } = {}
  ) {
    const offer = await tab(person).previewPlanChange(choice);
    const { amount, currency, amountToday, prorationDate, replaces, kind, at } = offer;
    const expected = { amount, currency, amountToday, prorationDate, replaces, kind, at };
    return () =>
      tab(person)
        .updateSubscription({ ...choice, ...more, expected })
        .catch((error: Error) => error.message);
  }
  const attempts = (): Promise<{ id: string; state: string }[]> =>
    prisma.billingCheckoutAttempt.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } });
  const states = async () => (await attempts()).map(({ state }) => state);

  it('when one person confirms twice at once', async () => {
    const confirmed = await confirm(toPro);
    const answers = await Promise.all([confirmed(), confirmed(), confirmed()]);
    expect(answers).toContainEqual(expect.objectContaining({ status: 'changed' }));
    expect(stripe.paid).toHaveLength(1);
    expect(stripe.invoices).toBe(1);
    expect((await states()).filter((state) => state === 'SETTLED')).toHaveLength(1);
  });

  it('when two administrators choose different changes at once', async () => {
    const [first, second] = [await confirm(toPro, 0), await confirm(toProYear, 1)];
    const answers = await Promise.all([first(), second()]);
    expect(answers).toContainEqual(expect.objectContaining({ status: 'changed' }));
    expect(answers).toContainEqual(expect.any(String));
    expect(stripe.paid).toHaveLength(1);
  });

  it('when a bigger and a smaller change cross', async () => {
    stripe.plan = { price: 'price_pro', quantity: 1 };
    const [bigger, smaller] = [await confirm(toProYear, 0), await confirm(toStarter, 1)];
    const answers = await Promise.all([bigger(), smaller()]);
    // One of them is made. The other is refused, and leaves nothing behind.
    expect(answers.filter((answer) => typeof answer === 'string')).toHaveLength(1);
    expect(stripe.paid.length + (stripe.schedule ? 1 : 0)).toBe(1);
    expect(await states()).not.toContain('ASKING');
  });

  it('and everything it asks of Stripe is asked under the lock of whoever pays', async () => {
    stripe.cards.pm_plan = 'refused';
    const typed = { paymentMethodId: 'pm_typed', otherCardFirst: true };
    const wasFree: string[] = [];
    let writes = 0;
    stripe.before = async (request) => {
      if (request.startsWith('GET ') || request.endsWith('/create_preview')) return;
      writes++;
      const lock = await takeCustomer(prisma, CUSTOMER);
      if (lock) wasFree.push(request);
      await lock?.release();
    };
    await (
      await confirm(toPro)
    )();
    expect(await (await confirm(toPro, 0, typed))()).toMatchObject({ status: 'changed' });
    await (
      await confirm(toStarter)
    )();
    await tab().keepPlan();
    await tab().updatePaymentMethod({ paymentMethodId: 'pm_admin', setAsDefault: true });
    await tab().removePaymentMethod({ paymentMethodId: 'pm_plan' });
    await tab().cancelSubscription({ atPeriodEnd: true });
    expect(writes).toBeGreaterThan(12);
    expect(wasFree).toEqual([]);
    expect(await prisma.billingCustomerLock.count({ where: { stripeCustomerId: CUSTOMER } })).toBe(
      0
    );
  });

  it.each([0, 60, 150, 400])(
    'and a default card chosen %d ms into it is the one the plan has at the end',
    async (ms) => {
      const confirmed = await confirm(toPro, 1);
      const choose = pause(ms).then(() =>
        tab().updatePaymentMethod({ paymentMethodId: 'pm_admin', setAsDefault: true })
      );
      const [changed] = await Promise.all([confirmed(), choose]);
      expect(changed).toMatchObject({ status: 'changed' });
      expect(stripe.defaultCard).toBe('pm_admin');
      expect(stripe.planCard).toBe('pm_admin');
      expect(stripe.paid).toHaveLength(1);
    }
  );

  it('when two servers look at a paid change at once that no event told of', async () => {
    stripe.cards.pm_plan = 'asks the bank';
    await (
      await confirm(toPro)
    )();
    stripe.approve();
    const look = () =>
      lookAtOpenChanges(prisma, async (workspace) => {
        // Other tests may leave rows of their own in this database.
        if (workspace === tenantId) await followOpenPlanChange(prisma, workspace);
      });
    await Promise.all([look(), look()]);
    expect(await states()).toEqual(['SETTLED']);
    expect(stripe.paid).toHaveLength(1);
  });

  it('when the page and the webhook hear of the bank at once', async () => {
    stripe.cards.pm_plan = 'asks the bank';
    const waiting = await (await confirm(toPro))();
    expect(waiting).toMatchObject({ status: 'needs_approval' });
    expect(await states()).toEqual(['ASKING']);
    stripe.approve();
    const [{ id: changeId }] = await attempts();
    const [finished] = await Promise.all([
      tab().finishPlanChange({ changeId: changeId! }),
      followOpenPlanChange(prisma, tenantId),
    ]);
    expect(finished).toMatchObject({ status: 'changed' });
    expect(await states()).toEqual(['SETTLED']);
    expect(stripe.paid).toHaveLength(1);
  });

  it('when the other card is pressed twice after the bank did not approve', async () => {
    stripe.cards.pm_plan = 'asks the bank';
    stripe.defaultCard = 'pm_admin';
    await (
      await confirm(toPro)
    )();
    const [{ id: changeId }] = await attempts();
    stripe.leaveBank();
    await expect(tab().finishPlanChange({ changeId: changeId! })).rejects.toThrow();
    const pressed = await confirm(toPro, 0, { otherCardFirst: true });
    const answers = await Promise.all([pressed(), pressed()]);
    expect(answers).toContainEqual(expect.objectContaining({ status: 'changed' }));
    expect(stripe.paid).toEqual([expect.stringContaining('pm_admin in_2')]);
    expect(stripe.planCard).toBe('pm_plan');
    expect(await states()).toEqual(['FAILED', 'SETTLED']);
  });

  it('when a colleague comes while a payment waits for the bank, and it is approved', async () => {
    stripe.cards.pm_plan = 'asks the bank';
    const first = await (await confirm(toPro))();
    const { changeId } = (await tab(1).getWaitingPlanChange())!;
    expect(await tab(1).getWaitingPlanChange()).toMatchObject({ isMine: false });
    const theirs = await Promise.all([
      (await confirm(toProYear, 1))(),
      tab(1)
        .finishPlanChange({ changeId })
        .catch((error: Error) => error.message),
    ]);
    expect(theirs).toContain(PLAN_CHANGE_AT_BANK_MESSAGE);
    expect(theirs).not.toContainEqual(expect.objectContaining({ status: expect.anything() }));
    expect(stripe.invoice).toMatchObject({ status: 'open', payment: 'requires_action' });
    // The person who pays goes on with it from another tab.
    expect(await tab().finishPlanChange({ changeId })).toEqual(first);
    stripe.approve();
    expect(await tab().finishPlanChange({ changeId })).toMatchObject({ status: 'changed' });
    expect(stripe.paid).toHaveLength(1);
    expect(await states()).toEqual(['SETTLED']);
  });

  it('when two administrators end a waiting payment at once', async () => {
    stripe.cards.pm_plan = 'asks the bank';
    await (
      await confirm(toPro)
    )();
    const { changeId } = (await tab(1).getWaitingPlanChange())!;
    const end = (person: number) =>
      tab(person)
        .finishPlanChange({ changeId, gaveUp: true })
        .catch((error: Error) => error.message);
    const answers = await Promise.all([end(0), end(1)]);
    expect(answers).toContainEqual(expect.objectContaining({ status: 'cancelled' }));
    expect(stripe.invoice.status).toBe('void');
    expect(stripe.paid).toEqual([]);
    expect(await states()).toEqual(['FAILED']);
    expect(await tab().getWaitingPlanChange()).toBeNull();
  });

  it('when a typed card could not be taken off, and two events try again at once', async () => {
    stripe.cards.pm_plan = 'refused';
    await (
      await confirm(toPro)
    )();
    const typed = { paymentMethodId: 'pm_typed', otherCardFirst: true };
    stripe.loseRequest = (request) => request.endsWith('/detach');
    expect(await (await confirm(toPro, 0, typed))()).toMatchObject({ status: 'changed' });
    expect(await states()).toEqual(['FAILED', 'ASKING']);
    expect(await tab(1).getPaymentMethods()).not.toContainEqual(
      expect.objectContaining({ id: 'pm_typed' })
    );
    stripe.loseRequest = () => false;
    await Promise.all([
      followOpenPlanChange(prisma, tenantId),
      followOpenPlanChange(prisma, tenantId),
    ]);
    expect(stripe.savedBy.pm_typed).toBeNull();
    expect(stripe.planCard).toBe('pm_plan');
    expect(await states()).toEqual(['FAILED', 'SETTLED']);
    expect(stripe.paid).toHaveLength(1);
  });

  it('when two administrators plan a smaller plan at the same moment', async () => {
    stripe.plan = { price: 'price_pro', quantity: 1 };
    const [first, second] = [await confirm(toStarter, 0), await confirm(toStarterYear, 1)];
    const answers = await Promise.all([first(), second()]);
    expect(answers).toContainEqual(expect.objectContaining({ status: 'planned' }));
    expect(answers).toContain(PLAN_BEING_CHANGED_MESSAGE);
    expect(stripe.schedules).toBe(1);
    expect(stripe.paid).toEqual([]);
  });

  it('and nobody buys a second plan while a change is open', async () => {
    stripe.cards.pm_plan = 'asks the bank';
    await (
      await confirm(toPro)
    )();
    await expect(
      tab(1).createCheckoutSubscription({
        ...toPro,
        paymentMethodId: 'pm_typed',
        expected: { amount: 7_900, currency: 'GBP' },
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(stripe.paid).toEqual([]);
    expect(await states()).toEqual(['ASKING']);
  });

  describe('goes by the clock of the database', () => {
    afterEach(() => vi.useRealTimers());
    const ourClockIsOffBy = (minutes: number) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + minutes * 60_000);
    };
    /** A change that waits at the bank. `from` moves the time until which someone works on it. */
    const waiting = async (from: number) => {
      stripe.cards.pm_plan = 'asks the bank';
      await (
        await confirm(toPro)
      )();
      stripe.approve();
      await prisma.$executeRaw`UPDATE "billing_checkout_attempts"
        SET "workedOnUntil" = (now() at time zone 'utc') + ${from}::int * interval '1 second'
        WHERE "tenantId" = ${tenantId}`;
    };

    it.each([-10, 10])('and leaves someone else to it, with ours %i minutes off', async (off) => {
      await waiting(50);
      ourClockIsOffBy(off);
      await followOpenPlanChange(prisma, tenantId).catch(() => {});
      expect(await states()).toEqual(['ASKING']);
    });

    it.each([-10, 10])('and takes it over when they are gone, %i minutes off', async (off) => {
      await waiting(-60);
      ourClockIsOffBy(off);
      await lookAtOpenChanges(prisma, async (workspace) => {
        if (workspace === tenantId) await followOpenPlanChange(prisma, workspace);
      });
      expect(await states()).toEqual(['SETTLED']);
    });

    it.each([-10, 10])('and gives it back for now, with ours %i minutes off', async (off) => {
      stripe.cards.pm_plan = 'asks the bank';
      ourClockIsOffBy(off);
      const confirmed = await confirm(toPro);
      await confirmed();
      const rows = await prisma.$queryRaw`SELECT
        "workedOnUntil" <= (now() at time zone 'utc') AS "isFree",
        "askedAt" BETWEEN (now() at time zone 'utc') - interval '1 minute'
          AND (now() at time zone 'utc') + interval '1 second' AS "isNow"
        FROM "billing_checkout_attempts" WHERE "tenantId" = ${tenantId}`;
      expect(rows).toEqual([{ isFree: true, isNow: true }]);
    });
  });

  it('and a change waits for a checkout that is open', async () => {
    const confirmed = await confirm(toPro);
    await prisma.billingCheckoutAttempt.create({
      data: {
        ...{ id: `att_${TAG}`, tenantId, userId: people[1], stripeCustomerId: 'cus_2' },
        ...{ request: 'customer=cus_2', workedOnUntil: new Date(Date.now() + 60_000) },
      },
    });
    expect(await confirmed()).toBe(CHECKOUT_RUNNING_MESSAGE);
    expect(stripe.asked).toEqual([]);
  });
});
