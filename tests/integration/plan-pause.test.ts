/**
 * One pause and one payment for the way back (#1697) — real database, real router, real Stripe
 * adapter, with Stripe faked at the network edge. Two tabs, two administrators, a webhook or the
 * hourly look at the same moment: only a real database can show that they make one of each.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIsolatedTestPrismaClient } from './setup';
import {
  billingRouter,
  clearBillingCache,
  followOpenPlanChange,
} from '../../apps/api/src/modules/billing/billing.router';
import {
  fakeStripePlan,
  PRICE_ENV,
} from '../../apps/api/src/modules/billing/__tests__/stripe-plan-fake';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const TAG = `planpause_${Date.now()}`;
/** Of this file alone: the others run on the same database at the same time. */
const CUSTOMER = `cus_${TAG}`;
const moment = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const on = (day: string, time = '17:46:40') => new Date(`${day}T${time}Z`);
const seconds = (date: Date) => date.getTime() / 1_000;

describeDb('a pause is made once and ended once (real database)', () => {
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
    // Only the day is ours: requests and the database take the time they take.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(on('2027-01-05', '12:00:00'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    clearBillingCache();
    for (const [name, value] of Object.entries(PRICE_ENV)) vi.stubEnv(name, value);
    vi.stubEnv('BILLING_PAUSE_ENABLED', 'true');
    await prisma.billingCheckoutAttempt.deleteMany({ where: { tenantId } });
    await prisma.billingCustomerLock.deleteMany({ where: { stripeCustomerId: CUSTOMER } });
    stripe = fakeStripePlan({ price: 'price_pro', quantity: 1 }, CUSTOMER);
    stripe.metadata = { tenantId };
    stripe.anchor = seconds(on('2026-11-20'));
    stripe.periodStart = seconds(on('2026-12-20'));
    stripe.periodEnd = seconds(on('2027-01-20'));
    // Every answer takes a moment, so that requests really cross.
    stripe.before = () => moment(20);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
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
  const said = (error: Error) => error.message;
  async function pause(person = 0) {
    const [choice] = (await tab(person).previewPause()).choices;
    const { until } = choice!;
    return () => tab(person).pauseSubscription({ durationMonths: 1, until }).catch(said);
  }
  async function resume(person = 0) {
    const { amount, currency } = (await tab(person).previewResume()).month!;
    return () => tab(person).resumePlan({ expected: { amount, currency } }).catch(said);
  }
  const goTo = async (date: Date) => {
    vi.setSystemTime(date);
    clearBillingCache();
    return tab().getSubscription();
  };
  /** A pause that has been running for two weeks. */
  async function running() {
    expect(await (await pause())()).toMatchObject({ pause: { state: 'planned' } });
    const plan = await goTo(on('2027-02-05', '12:00:00'));
    expect(plan).toMatchObject({ pause: { state: 'running' } });
    stripe.asked.length = 0;
  }
  const states = async (): Promise<string[]> =>
    (
      await prisma.billingCheckoutAttempt.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'asc' },
      })
    ).map(({ state }: { state: string }) => state);
  const settled = async () => (await states()).filter((state) => state === 'SETTLED').length;

  it('when two administrators pause twice each at once', async () => {
    const [first, second] = [await pause(0), await pause(1)];
    const answers = await Promise.all([first(), first(), second(), second()]);
    expect(answers).toContainEqual(
      expect.objectContaining({ pause: expect.objectContaining({ state: 'planned' }) })
    );
    expect(await settled()).toBe(1);
    expect(await states()).not.toContain('ASKING');
    expect(stripe.paid).toEqual([]);
    // It counts for the twelve months, also once it has been and gone.
    await goTo(on('2027-06-05', '12:00:00'));
    expect((await tab().previewPause()).reason).toContain('20 January 2028');
  });

  it('when a pause and a bigger plan cross', async () => {
    const paused = await pause(0);
    const toProYear = { planId: 'professional', billingCycle: 'annual' } as const;
    const offer = await tab(1).previewPlanChange(toProYear);
    const { amount, currency, amountToday, prorationDate, replaces, kind, at } = offer;
    const expected = { amount, currency, amountToday, prorationDate, replaces, kind, at };
    const answers = await Promise.all([
      paused(),
      tab(1)
        .updateSubscription({ ...toProYear, expected })
        .catch(said),
    ]);
    expect(answers.filter((answer) => typeof answer === 'string')).toHaveLength(1);
    const isPaused = !!(await goTo(on('2027-01-06')))?.pause;
    expect(stripe.paid.length + (isPaused ? 1 : 0)).toBe(1);
    expect(await states()).not.toContain('ASKING');
  });

  it('when two administrators resume twice each at once', async () => {
    await running();
    const [first, second] = [await resume(0), await resume(1)];
    const answers = await Promise.all([first(), first(), second(), second()]);
    expect(answers).toContainEqual(expect.objectContaining({ status: 'changed' }));
    expect(stripe.paid).toHaveLength(1);
    expect((await goTo(on('2027-02-05', '12:10:00')))?.pause).toBeNull();
    expect(await states()).not.toContain('ASKING');
  });

  it('when the page, the webhook and the hourly look hear of the bank at once', async () => {
    await running();
    stripe.cards.pm_plan = 'asks the bank';
    const waiting = await (await resume())();
    expect(waiting).toMatchObject({ status: 'needs_approval' });
    expect(await tab(1).getWaitingPlanChange()).toMatchObject({ isMine: false, resumes: true });
    expect(await tab(1).getSubscription()).toMatchObject({ pause: { state: 'running' } });
    stripe.approve();
    const { changeId } = (await tab().getWaitingPlanChange()) ?? {
      changeId: (waiting as { changeId: string }).changeId,
    };
    await Promise.all([
      tab().finishPlanChange({ changeId }).catch(said),
      followOpenPlanChange(prisma, tenantId),
      followOpenPlanChange(prisma, tenantId),
    ]);
    expect(stripe.paid).toHaveLength(1);
    expect((await goTo(on('2027-02-05', '12:10:00')))?.pause).toBeNull();
    expect(await states()).toEqual(['SETTLED', 'SETTLED']);
  });

  it('when the card is refused, and the pause is back for everybody', async () => {
    await running();
    stripe.cards.pm_plan = 'refused';
    const [first, second] = [await resume(0), await resume(1)];
    const answers = await Promise.all([first(), second()]);
    expect(answers.every((answer) => typeof answer === 'string')).toBe(true);
    expect(stripe.paid).toEqual([]);
    expect(await goTo(on('2027-02-05', '12:10:00'))).toMatchObject({
      pause: { state: 'running', until: on('2027-02-20') },
    });
    expect(stripe.pausedUntil).not.toBeNull();
    expect(await states()).not.toContain('ASKING');
  });
});
