/**
 * @vitest-environment jsdom
 */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams() }));
vi.mock('@/lib/auth/AuthContext', () => ({
  useAuth: () => ({ user: { role: 'ADMIN' } }),
  useRequireAuth: () => ({ isLoading: false, isAuthenticated: true }),
}));
vi.mock('@/hooks/useEnabledModules', () => ({ useEnabledModules: () => ({ plan: 'STARTER' }) }));
vi.mock('@/lib/trpc', () => ({
  trpc: { moduleAccess: { getPlans: { useQuery: () => ({ data: undefined }) } } },
}));
vi.mock('@/components/public/PublicFooter', () => ({ PublicFooter: () => null }));

import UpgradePage from '../page';

/** The Upgrade page behind a paywall (#1697). */
describe('choosing a plan on the Upgrade page', () => {
  const linkOf = (plan: string) =>
    screen.getByRole('link', { name: `Select ${plan}` }).getAttribute('href');

  it('leads to that plan and the period that is shown, so nobody chooses twice', async () => {
    render(<UpgradePage />);
    expect(linkOf('Professional')).toBe('/billing/upgrade?plan=professional&cycle=annual');
    await userEvent.click(screen.getByRole('button', { name: /monthly/i }));
    expect(linkOf('Professional')).toBe('/billing/upgrade?plan=professional&cycle=monthly');
    expect(linkOf('Enterprise')).toBe('/billing/upgrade?plan=enterprise&cycle=monthly');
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
