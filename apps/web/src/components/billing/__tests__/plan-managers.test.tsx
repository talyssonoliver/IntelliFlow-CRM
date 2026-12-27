/**
 * @vitest-environment jsdom
 */
/**
 * Who is offered what in Billing (#1697): anyone may buy a plan while the workspace has none, and
 * only its admins change, pause, cancel or resume the one it has.
 */
import type { ReactElement } from 'react';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PLAN_MANAGERS_ONLY_MESSAGE } from '@intelliflow/validators';
import { createMockSubscription, createMockUsageMetrics } from '@/test/fixtures/billing-data';

const seen = vi.hoisted(() => ({
  role: 'USER',
  subscription: null as unknown,
  usage: null as unknown,
  search: '',
  push: vi.fn(),
}));

vi.mock('@/lib/auth/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, isLoading: false, user: { role: seen.role } }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(seen.search),
  useRouter: () => ({ push: seen.push, replace: vi.fn() }),
}));
vi.mock('@/lib/trpc', () => {
  const query = (data: () => unknown) => ({
    useQuery: () => ({ data: data(), isLoading: false, error: null, refetch: vi.fn() }),
  });
  const mutation = {
    useMutation: () => ({
      ...{ mutate: vi.fn(), mutateAsync: vi.fn(), reset: vi.fn(), isPending: false, error: null },
    }),
  };
  return {
    trpc: {
      useUtils: () => ({
        billing: { invalidate: vi.fn(), getWaitingPlanChange: { setData: vi.fn() } },
      }),
      billing: {
        getWaitingPlanChange: query(() => null),
        getEndedPlanChange: query(() => null),
        getUpcomingInvoice: query(() => null),
        previewPlanChange: query(() => ({
          ...{ kind: 'now', amount: 19_900, currency: 'GBP', amountToday: 750, credit: 0 },
          prorationDate: 1,
        })),
        finishPlanChange: mutation,
        keepPlan: mutation,
        getSubscription: query(() => seen.subscription),
        getUsageMetrics: query(() => seen.usage),
        getPaymentMethods: query(() => []),
        listInvoices: query(() => ({ invoices: [], total: 0, page: 1, limit: 5, hasMore: false })),
        getBillingInformation: query(() => null),
        updateSubscription: mutation,
        cancelSubscription: mutation,
        previewPause: query(() => undefined),
        pauseSubscription: mutation,
      },
    },
  };
});

import { BillingPortal } from '../billing-portal';
import { CancelFlow } from '../cancel-flow';
import { PlanComparison } from '../plan-comparison';
import { SubscriptionManager } from '../subscription-manager';
import { UpgradeFlow } from '../upgrade-flow';
import { UsageDashboard } from '../usage-dashboard';

const CHANGES = /upgrade|downgrade|cancel|pause|reactivate|confirm |subscribe/i;
/** Every button and link that would change the plan and can be used. */
const offered = () =>
  [...screen.queryAllByRole('button'), ...screen.queryAllByRole('link')].filter(
    (control) =>
      CHANGES.test(control.textContent ?? '') &&
      !control.hasAttribute('disabled') &&
      // A question of the FAQ.
      !control.hasAttribute('aria-expanded')
  );
const notice = () => screen.queryAllByText(PLAN_MANAGERS_ONLY_MESSAGE);

const screens: Array<[string, () => ReactElement, string]> = [
  ['the billing page', () => <BillingPortal />, ''],
  ['the subscription page', () => <SubscriptionManager />, ''],
  ['the plans page', () => <PlanComparison />, ''],
  ['the upgrade page', () => <UpgradeFlow />, ''],
  ['the upgrade confirmation', () => <UpgradeFlow />, 'plan=enterprise'],
  ['the cancel page', () => <CancelFlow />, ''],
  ['the usage page near a limit', () => <UsageDashboard />, ''],
];

describe('changing the plan is offered to its managers only', () => {
  beforeEach(() => {
    seen.role = 'USER';
    seen.search = '';
    seen.push.mockClear();
    seen.subscription = createMockSubscription();
    // 8,500 of 10,000 AI predictions: near the limit.
    seen.usage = createMockUsageMetrics();
  });

  describe.each(screens)('%s', (_name, page, search) => {
    it.each(['USER', 'MANAGER', 'SALES_REP'])('tells %s who can, and offers nothing', (role) => {
      seen.role = role;
      seen.search = search;
      render(page());
      expect(notice().length).toBeGreaterThan(0);
      expect(offered().map((control) => control.textContent)).toEqual([]);
    });

    it('offers it to an admin, without the note', () => {
      seen.role = 'ADMIN';
      seen.search = search;
      render(page());
      expect(notice()).toEqual([]);
      expect(offered().length).toBeGreaterThan(0);
    });
  });

  it('does not offer to resume a plan that is set to end', () => {
    seen.subscription = createMockSubscription({ cancelAtPeriodEnd: true });
    const pages = [<SubscriptionManager key="s" />, <CancelFlow key="c" />];
    for (const page of pages) {
      const { unmount } = render(page);
      expect(notice()).toHaveLength(1);
      expect(screen.queryByRole('button', { name: /reactivate/i })).not.toBeInTheDocument();
      unmount();
    }
  });

  it('tells only a manager that a removed change can be planned again', () => {
    const removedChange = { planId: 'starter' };
    seen.subscription = {
      ...createMockSubscription({ cancelAtPeriodEnd: true }),
      removedChange,
    };
    const pages = [<SubscriptionManager key="s" />, <CancelFlow key="c" />];
    for (const role of ['USER', 'ADMIN']) {
      seen.role = role;
      for (const page of pages) {
        const { container, unmount } = render(page);
        const text = container.textContent ?? '';
        expect(text.includes('You can plan it again once you have reactivated')).toBe(
          role === 'ADMIN'
        );
        expect(text).not.toContain('Plan it again if you still want it');
        unmount();
      }
    }
  });

  it.each([
    ['there is no plan', null],
    ['the last plan has ended', createMockSubscription({ status: 'canceled' })],
  ])('lets anyone buy when %s', (_case, subscription) => {
    seen.subscription = subscription;
    render(<PlanComparison />);
    expect(notice()).toEqual([]);
    expect(offered().length).toBeGreaterThan(0);
  });

  it('sends the first purchase of anyone to checkout', () => {
    seen.subscription = null;
    seen.search = 'plan=professional';
    render(<UpgradeFlow />);
    screen.getByRole('button', { name: /confirm plan change/i }).click();
    expect(seen.push).toHaveBeenCalledWith(expect.stringContaining('/billing/checkout?plan='));
  });
});
