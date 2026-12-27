/**
 * @vitest-environment jsdom
 */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const paid = vi.hoisted(() => ({ subscription: null as unknown, tier: 'STARTER' }));

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/lib/auth/AuthContext', () => ({
  useAuth: () => ({ user: { role: 'ADMIN' } }),
  useRequireAuth: () => ({ isLoading: false, isAuthenticated: true }),
}));
vi.mock('@/hooks/useEnabledModules', () => ({ useEnabledModules: () => ({ plan: paid.tier }) }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    moduleAccess: { getPlans: { useQuery: () => ({ data: undefined }) } },
    billing: { getSubscription: { useQuery: () => ({ data: paid.subscription }) } },
  },
}));
vi.mock('@/components/public/PublicFooter', () => ({ PublicFooter: () => null }));

import UpgradePage from '../page';

/** The Upgrade page behind a paywall (#1697). */
describe('choosing a plan on the Upgrade page', () => {
  const linkOf = (plan: string) =>
    screen.getByRole('link', { name: `Select ${plan}` }).getAttribute('href');
  beforeEach(() => Object.assign(paid, { subscription: null, tier: 'STARTER' }));

  it('leads to that plan and the period that is shown, so nobody chooses twice', async () => {
    render(<UpgradePage />);
    expect(linkOf('Professional')).toBe('/billing/upgrade?plan=professional&cycle=annual');
    await userEvent.click(screen.getByRole('button', { name: /monthly/i }));
    expect(linkOf('Professional')).toBe('/billing/upgrade?plan=professional&cycle=monthly');
    expect(linkOf('Enterprise')).toBe('/billing/upgrade?plan=enterprise&cycle=monthly');
  });

  it.each([
    ['monthly', 'annual', 'Switch to yearly'],
    ['annual', 'monthly', 'Switch to monthly'],
  ])('offers the plan in use in the other period: paid %s', async (billingCycle, other, label) => {
    paid.subscription = { status: 'active', planId: 'starter', billingCycle };
    render(<UpgradePage />);
    const show = (period: string) =>
      userEvent.click(screen.getByRole('button', { name: new RegExp(period, 'i') }));
    await show(billingCycle);
    expect(screen.getByRole('button', { name: 'Current Plan' })).toBeDisabled();
    await show(other);
    expect(screen.queryByRole('button', { name: 'Current Plan' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: label })).toHaveAttribute(
      'href',
      `/billing/upgrade?plan=starter&cycle=${other}`
    );
  });

  /** A new workspace has the Starter tier by default, during its trial and after it. */
  it.each([
    undefined,
    null,
    { status: 'canceled', planId: 'starter', billingCycle: 'monthly' },
    { status: 'incomplete', planId: 'starter', billingCycle: 'monthly' },
  ])('sells the plan that nobody pays for yet', (subscription) => {
    paid.subscription = subscription;
    render(<UpgradePage />);
    expect(linkOf('Starter')).toBe('/billing/upgrade?plan=starter&cycle=annual');
    expect(screen.queryByRole('button', { name: 'Current Plan' })).not.toBeInTheDocument();
    expect(screen.queryByText(/currently on the/i)).not.toBeInTheDocument();
  });

  it('goes by the plan that is paid, and not by the tier that follows it', () => {
    paid.subscription = { status: 'past_due', planId: 'professional', billingCycle: 'annual' };
    render(<UpgradePage />);
    expect(linkOf('Starter')).toBe('/billing/upgrade?plan=starter&cycle=annual');
    expect(screen.queryByRole('link', { name: 'Select Professional' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Current Plan' })).toBeDisabled();
    expect(screen.getByText(/currently on the/i)).toHaveTextContent('Professional');
  });

  it('shows a plan by contract as the current one, which has no subscription', () => {
    paid.tier = 'CUSTOM';
    render(<UpgradePage />);
    expect(screen.queryByRole('link', { name: 'Select Custom' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Current Plan' })).toBeDisabled();
    expect(screen.getByText(/currently on the/i)).toHaveTextContent('Custom');
  });

  it('leads to us for a plan by arrangement', () => {
    render(<UpgradePage />);
    expect(linkOf('Custom')).toBe('/contact?plan=custom');
  });

  it('promises no support beyond what every plan has', () => {
    const { container } = render(<UpgradePage />);
    expect(within(container).queryByText(/(dedicated|priority)\s+(email )?support/i)).toBeNull();
  });
});
