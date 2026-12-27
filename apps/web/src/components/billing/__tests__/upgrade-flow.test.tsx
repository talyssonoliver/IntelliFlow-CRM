/**
 * @vitest-environment jsdom
 */
/**
 * UpgradeFlow Component Tests
 *
 * @implements PG-172 (Billing Ghost Pages — Upgrade)
 */

import { render, screen, fireEvent } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockSubscription } from '@/test/fixtures/billing-data';

const mockSubscription = createMockSubscription();

type MockQueryReturn<T> = {
  data: T | null | undefined;
  isLoading: boolean;
  error: Error | null;
};

const mockGetSubscription = vi.fn<() => MockQueryReturn<typeof mockSubscription>>(() => ({
  data: mockSubscription,
  isLoading: false,
  error: null,
}));

const mockMutate = vi.fn();
const shown = {
  ...{ amount: 19_900, currency: 'GBP', amountToday: 750, prorationDate: 1_798_200_000 },
  ...{ replaces: null, kind: 'now', at: null },
};
const offer = { ...shown, kind: 'now', credit: 0 };
let mockUpdateError: { message: string } | null = null;
const mockPush = vi.fn();

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({
      billing: { invalidate: async () => undefined, getWaitingPlanChange: { setData: vi.fn() } },
    }),
    billing: {
      getWaitingPlanChange: { useQuery: () => ({ data: null }) },
      getUsageMetrics: {
        useQuery: () => ({ data: { planLimits: { activeUsers: { current: 1 } } } }),
      },
      previewPlanChange: {
        useQuery: () => ({ data: offer, isFetching: false, error: mockUpdateError }),
      },
      finishPlanChange: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      getSubscription: { useQuery: () => mockGetSubscription() },
      updateSubscription: {
        useMutation: () => ({
          mutateAsync: async (...args: unknown[]) => {
            mockMutate(...args);
            return { status: 'changed' };
          },
        }),
      },
    },
  },
}));

vi.mock('@/lib/auth/AuthContext', () => ({
  useAuth: vi.fn(() => ({
    isAuthenticated: true,
    isLoading: false,
    user: { role: 'ADMIN' },
  })),
}));

vi.mock('next/link', () => ({
  default: ({
    children,
    href,
    ...props
  }: Readonly<{ children: React.ReactNode; href: string; [key: string]: unknown }>) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

vi.mock('next/navigation', () => ({
  useSearchParams: vi.fn(() => new URLSearchParams('plan=enterprise')),
  useRouter: vi.fn(() => ({ push: mockPush, replace: vi.fn() })),
}));

import { UpgradeFlow } from '../upgrade-flow';

describe('UpgradeFlow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockUpdateError = null;
    mockGetSubscription.mockReturnValue({
      data: mockSubscription,
      isLoading: false,
      error: null,
    });
  });

  // --- Guard states ---

  it('shows loading skeleton when data is loading', () => {
    mockGetSubscription.mockReturnValue({ data: undefined, isLoading: true, error: null });
    render(<UpgradeFlow />);
    expect(screen.queryByText('What you pay')).not.toBeInTheDocument();
  });

  it('shows error state when query fails', () => {
    mockGetSubscription.mockReturnValue({
      data: null,
      isLoading: false,
      error: new Error('fail'),
    });
    render(<UpgradeFlow />);
    expect(screen.getByText(/failed to load/i)).toBeInTheDocument();
  });

  // --- Mode 1: No ?plan= → full plan cards ---

  it('shows full plan cards when no ?plan= param', async () => {
    const { useSearchParams } = await import('next/navigation');
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams('') as unknown as ReturnType<typeof useSearchParams>
    );
    render(<UpgradeFlow />);
    expect(screen.getAllByText('Starter').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Professional').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Enterprise').length).toBeGreaterThanOrEqual(1);
  });

  it('shows Custom tier card when no ?plan= param', async () => {
    const { useSearchParams } = await import('next/navigation');
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams('') as unknown as ReturnType<typeof useSearchParams>
    );
    render(<UpgradeFlow />);
    expect(screen.getAllByText('Custom').length).toBeGreaterThanOrEqual(1);
  });

  it('shows plan cards with features (non-compact) when no ?plan= param', async () => {
    const { useSearchParams } = await import('next/navigation');
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams('') as unknown as ReturnType<typeof useSearchParams>
    );
    render(<UpgradeFlow />);
    // Features should be visible (non-compact cards)
    expect(screen.getAllByText(/users/i).length).toBeGreaterThan(0);
  });

  it('shows plan cards when no subscription (new user)', async () => {
    const { useSearchParams } = await import('next/navigation');
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams('') as unknown as ReturnType<typeof useSearchParams>
    );
    mockGetSubscription.mockReturnValue({ data: null, isLoading: false, error: null });
    render(<UpgradeFlow />);
    expect(screen.getAllByText('Upgrade').length).toBe(3);
  });

  it('does not show Compare Plans or FAQ', async () => {
    const { useSearchParams } = await import('next/navigation');
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams('') as unknown as ReturnType<typeof useSearchParams>
    );
    render(<UpgradeFlow />);
    expect(screen.queryByText('Compare Plans')).not.toBeInTheDocument();
    expect(screen.queryByText('Frequently Asked Questions')).not.toBeInTheDocument();
  });

  // --- Mode 2: ?plan=X → confirmation ---

  it('shows confirmation view with ?plan= param', () => {
    render(<UpgradeFlow />);
    expect(screen.getByText('What you pay')).toBeInTheDocument();
    expect(screen.getByText('To pay today').parentElement).toHaveTextContent('£7.50');
  });

  it('shows current plan summary when switching plans', () => {
    render(<UpgradeFlow />);
    expect(screen.getAllByText('Professional').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('Current Plan')).toBeInTheDocument();
  });

  it('shows new plan card with features', () => {
    render(<UpgradeFlow />);
    expect(screen.getByText('New Plan')).toBeInTheDocument();
  });

  it('shows direction indicator', () => {
    render(<UpgradeFlow />);
    expect(screen.getByText('Upgrade')).toBeInTheDocument();
  });

  it('calls updateSubscription on confirm', () => {
    render(<UpgradeFlow />);
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }));
    expect(mockMutate).toHaveBeenCalled();
  });

  it('shows downgrade direction for lower plan', async () => {
    const { useSearchParams } = await import('next/navigation');
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams('plan=starter') as unknown as ReturnType<typeof useSearchParams>
    );
    render(<UpgradeFlow />);
    expect(screen.getByText('Downgrade')).toBeInTheDocument();
  });

  it('shows no amount that it worked out itself', () => {
    render(<UpgradeFlow />);
    expect(screen.queryByText(/price difference/i)).not.toBeInTheDocument();
  });

  it('has Cancel link back to /billing/plans', () => {
    render(<UpgradeFlow />);
    const cancelLink = screen.getByRole('link', { name: /cancel/i });
    expect(cancelLink).toHaveAttribute('href', '/billing/plans');
  });

  it('shows Subscribe button for new subscriptions', () => {
    mockGetSubscription.mockReturnValue({ data: null, isLoading: false, error: null });
    render(<UpgradeFlow />);
    expect(screen.getByText(/Subscribe to Enterprise/)).toBeInTheDocument();
  });

  it('sends a workspace with no subscription to checkout, not to updateSubscription (#1220)', async () => {
    const { useSearchParams } = await import('next/navigation');
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams('plan=professional') as unknown as ReturnType<typeof useSearchParams>
    );
    mockGetSubscription.mockReturnValue({ data: null, isLoading: false, error: null });
    render(<UpgradeFlow />);

    fireEvent.click(screen.getByRole('button', { name: /confirm plan change/i }));

    expect(mockPush).toHaveBeenCalledWith('/billing/checkout?plan=professional&cycle=monthly');
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('keeps the billing period chosen on the plan cards through to checkout (#1220)', async () => {
    const { useSearchParams } = await import('next/navigation');
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams('plan=professional&cycle=annual') as unknown as ReturnType<
        typeof useSearchParams
      >
    );
    mockGetSubscription.mockReturnValue({ data: null, isLoading: false, error: null });
    render(<UpgradeFlow />);

    fireEvent.click(screen.getByRole('button', { name: /confirm plan change/i }));

    expect(mockPush).toHaveBeenCalledWith('/billing/checkout?plan=professional&cycle=annual');
  });

  it('shows the annual price and billing for an annual choice, not the monthly one (#1220)', async () => {
    const { useSearchParams } = await import('next/navigation');
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams('plan=professional&cycle=annual') as unknown as ReturnType<
        typeof useSearchParams
      >
    );
    mockGetSubscription.mockReturnValue({ data: null, isLoading: false, error: null });
    render(<UpgradeFlow />);

    expect(screen.getByText(/\/year$/)).toBeInTheDocument();
    expect(screen.getByText(/^Billed annually \(/)).toBeInTheDocument();
  });

  it('says a monthly choice is billed monthly', async () => {
    const { useSearchParams } = await import('next/navigation');
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams('plan=professional&cycle=monthly') as unknown as ReturnType<
        typeof useSearchParams
      >
    );
    mockGetSubscription.mockReturnValue({ data: null, isLoading: false, error: null });
    render(<UpgradeFlow />);

    expect(screen.getByText('Billed monthly')).toBeInTheDocument();
  });

  it.each(['canceled', 'incomplete_expired', 'incomplete'])(
    'sends a customer whose subscription is %s to checkout, since it cannot be changed',
    async (status) => {
      const { useSearchParams } = await import('next/navigation');
      vi.mocked(useSearchParams).mockReturnValue(
        new URLSearchParams('plan=professional&cycle=monthly') as unknown as ReturnType<
          typeof useSearchParams
        >
      );
      mockGetSubscription.mockReturnValue({
        data: { ...mockSubscription, status } as typeof mockSubscription,
        isLoading: false,
        error: null,
      });
      render(<UpgradeFlow />);

      fireEvent.click(screen.getByRole('button', { name: /confirm plan change/i }));

      expect(mockPush).toHaveBeenCalledWith('/billing/checkout?plan=professional&cycle=monthly');
      expect(mockMutate).not.toHaveBeenCalled();
    }
  );

  it.each(['past_due', 'unpaid'])(
    'asks a %s subscriber to update the payment method, never starting a second subscription (#1239)',
    async (status) => {
      const { useSearchParams } = await import('next/navigation');
      vi.mocked(useSearchParams).mockReturnValue(
        new URLSearchParams('plan=enterprise&cycle=monthly') as unknown as ReturnType<
          typeof useSearchParams
        >
      );
      mockGetSubscription.mockReturnValue({
        data: { ...mockSubscription, status } as typeof mockSubscription,
        isLoading: false,
        error: null,
      });
      render(<UpgradeFlow />);

      expect(
        screen.getByText('Update your payment method before changing plans.')
      ).toBeInTheDocument();
      expect(screen.getByRole('link', { name: /update payment method/i })).toHaveAttribute(
        'href',
        '/billing/payment-methods'
      );
      expect(screen.queryByRole('button', { name: /confirm plan change/i })).toBeNull();
      expect(mockMutate).not.toHaveBeenCalled();
      expect(mockPush).not.toHaveBeenCalled();
    }
  );

  it('sends a paused subscriber to contact us, since a new payment method does not resume it', async () => {
    const { useSearchParams } = await import('next/navigation');
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams('plan=enterprise&cycle=monthly') as unknown as ReturnType<
        typeof useSearchParams
      >
    );
    mockGetSubscription.mockReturnValue({
      // Stripe calls it active: our server says that it is paused, and that nobody knows for how long.
      data: {
        ...mockSubscription,
        pause: { state: 'running', from: null, until: null },
      } as typeof mockSubscription,
      isLoading: false,
      error: null,
    });
    render(<UpgradeFlow />);

    expect(
      screen.getByText(
        'Your subscription is paused. Contact us to resume it before changing plans.'
      )
    ).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /contact us/i })).toHaveAttribute('href', '/contact');
    expect(screen.queryByRole('link', { name: /update payment method/i })).toBeNull();
    expect(mockMutate).not.toHaveBeenCalled();
  });
  it('sends the plan and period for the server to price (#1239)', async () => {
    const { useSearchParams } = await import('next/navigation');
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams('plan=enterprise&cycle=annual') as unknown as ReturnType<
        typeof useSearchParams
      >
    );
    render(<UpgradeFlow />);

    fireEvent.click(screen.getByRole('button', { name: /confirm plan change/i }));

    expect(mockMutate).toHaveBeenCalledWith({
      ...{ planId: 'enterprise', billingCycle: 'annual' },
      expected: shown,
    });
  });
  it('shows why a plan change was refused', () => {
    mockUpdateError = { message: 'Update your payment method before changing plans.' };
    render(<UpgradeFlow />);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'Update your payment method before changing plans.'
    );
  });
  it('does not show proration for new subscriptions', () => {
    mockGetSubscription.mockReturnValue({ data: null, isLoading: false, error: null });
    render(<UpgradeFlow />);
    expect(screen.queryByText('What you pay')).not.toBeInTheDocument();
    expect(screen.queryByText('Current Plan')).not.toBeInTheDocument();
  });
});
