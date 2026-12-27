/**
 * @vitest-environment jsdom
 */
/**
 * CancelFlow Component Tests
 *
 * Tests the 3-step cancellation flow with stepper, dynamic feature
 * loss cards, radio button survey, and 3-button confirmation step.
 *
 * @implements PG-172 (Billing Ghost Pages — Cancel)
 */

import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockSubscription } from '@/test/fixtures/billing-data';

const futureDate = new Date();
futureDate.setUTCDate(futureDate.getUTCDate() + 20);
const mockSubscription = createMockSubscription({ currentPeriodEnd: futureDate });

type MockQueryReturn<T> = {
  data: T | null | undefined;
  isLoading: boolean;
  error: Error | null;
};

const mockRefetch = vi.fn();
const mockGetSubscription = vi.fn<
  () => MockQueryReturn<typeof mockSubscription> & { refetch: ReturnType<typeof vi.fn> }
>(() => ({
  data: mockSubscription,
  isLoading: false,
  error: null,
  refetch: mockRefetch,
}));

const mockCancelMutate = vi.fn();
const mockCancelIsSuccess = { value: false };
const problem: { cancel: Error | null; reactivate: Error | null } = {
  cancel: null,
  reactivate: null,
};
const mockReactivateMutate = vi.fn();
const mockPauseMutate = vi.fn();
const mockInvalidate = vi.fn(async () => undefined);
const JANUARY = new Date('2027-01-20T10:00:00Z');
const MARCH = new Date('2027-03-20T10:00:00Z');
/** What the server offers instead of the end of the plan. */
const mockPauseOffer = {
  ...{ isOffered: true, reason: null, currency: 'GBP' },
  choices: [
    { months: 1, from: JANUARY, until: new Date('2027-02-20T10:00:00Z'), amountDue: 7_900 },
    { months: 2, from: JANUARY, until: MARCH, amountDue: 7_900 },
    { months: 3, from: JANUARY, until: new Date('2027-04-20T10:00:00Z'), amountDue: 7_900 },
  ],
};

/** What the server says about a pause, and whether it has answered yet. */
const pauseQuery: { data?: object; isLoading: boolean } = {
  data: mockPauseOffer,
  isLoading: false,
};

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({
      billing: { invalidate: mockInvalidate, getWaitingPlanChange: { setData: vi.fn() } },
    }),
    billing: {
      getSubscription: { useQuery: () => mockGetSubscription() },
      getWaitingPlanChange: { useQuery: () => ({ data: null }) },
      getUsageMetrics: { useQuery: () => ({ data: undefined, isLoading: false }) },
      previewPlanChange: { useQuery: () => ({ data: undefined, error: null }) },
      finishPlanChange: { useMutation: () => ({ mutateAsync: vi.fn() }) },
      cancelSubscription: {
        useMutation: (opts?: Record<string, unknown>) => ({
          mutate: (...args: unknown[]) => {
            mockCancelMutate(...args);
            if (opts && typeof (opts as Record<string, unknown>).onSuccess === 'function')
              (opts as { onSuccess: () => void }).onSuccess();
          },
          isPending: false,
          isSuccess: mockCancelIsSuccess.value,
          error: problem.cancel,
        }),
      },
      updateSubscription: {
        useMutation: (opts?: Record<string, unknown>) => ({
          mutate: (...args: unknown[]) => {
            mockReactivateMutate(...args);
            if (opts && typeof (opts as Record<string, unknown>).onSuccess === 'function')
              (opts as { onSuccess: () => void }).onSuccess();
          },
          isPending: false,
          isSuccess: false,
          error: problem.reactivate,
        }),
      },
      previewPause: { useQuery: () => pauseQuery },
      pauseSubscription: {
        useMutation: (opts?: Record<string, unknown>) => ({
          mutate: (...args: unknown[]) => {
            mockPauseMutate(...args);
            if (opts && typeof (opts as Record<string, unknown>).onSuccess === 'function')
              (opts as { onSuccess: () => void }).onSuccess();
          },
          isPending: false,
          isSuccess: false,
          error: null,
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

import { CancelFlow } from '../cancel-flow';

describe('CancelFlow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockRefetch.mockResolvedValue(undefined);
    mockInvalidate.mockResolvedValue(undefined);
    mockCancelIsSuccess.value = false;
    Object.assign(pauseQuery, { data: mockPauseOffer, isLoading: false });
    Object.assign(problem, { cancel: null, reactivate: null });
    mockGetSubscription.mockReturnValue({
      data: mockSubscription,
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });
  });

  // --- Guard States ---

  it('shows loading skeleton when data is loading', () => {
    mockGetSubscription.mockReturnValue({
      data: undefined,
      isLoading: true,
      error: null,
      refetch: mockRefetch,
    });
    render(<CancelFlow />);
    expect(screen.queryByText('Your Current Plan')).not.toBeInTheDocument();
  });

  it('shows error state when query fails', () => {
    mockGetSubscription.mockReturnValue({
      data: null,
      isLoading: false,
      error: new Error('fail'),
      refetch: mockRefetch,
    });
    render(<CancelFlow />);
    expect(screen.getByText(/failed to load/i)).toBeInTheDocument();
  });

  it('shows enhanced empty state when no subscription', () => {
    mockGetSubscription.mockReturnValue({
      data: null,
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });
    render(<CancelFlow />);
    // Canonical EmptyState copy (entity="subscriptions"): sentence-case
    // 'No active subscription' (packages/ui entity-empty-state-config).
    expect(screen.getByText('No active subscription')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /back to billing/i })).toHaveAttribute(
      'href',
      '/billing'
    );
    expect(screen.getByRole('link', { name: /view plans/i })).toHaveAttribute(
      'href',
      '/billing/plans'
    );
  });

  // --- Stepper ---

  it('renders 3-step stepper with correct labels', () => {
    render(<CancelFlow />);
    expect(screen.getByText('Your Plan')).toBeInTheDocument();
    expect(screen.getByText('Feedback')).toBeInTheDocument();
    expect(screen.getByText('Confirm')).toBeInTheDocument();
  });

  // --- Step 1: Your Plan ---

  it('step 1: shows current plan name', () => {
    render(<CancelFlow />);
    expect(screen.getByText('Professional')).toBeInTheDocument();
  });

  it('step 1: promises no discount that nothing gives', () => {
    render(<CancelFlow />);
    expect(screen.queryByText(/% off/i)).not.toBeInTheDocument();
  });

  it('says why the plan was not cancelled', () => {
    problem.cancel = new Error('A payment is waiting for the bank.');
    render(<CancelFlow />);
    expect(screen.getByRole('alert')).toHaveTextContent('A payment is waiting for the bank.');
  });

  it('says why the plan was not resumed', () => {
    problem.reactivate = new Error('Stripe did not answer.');
    mockGetSubscription.mockReturnValue({
      data: createMockSubscription({ cancelAtPeriodEnd: true }),
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });
    render(<CancelFlow />);
    expect(screen.getByRole('alert')).toHaveTextContent('Stripe did not answer.');
  });

  it('step 1: shows dynamic feature loss cards for plan', () => {
    render(<CancelFlow />);
    expect(screen.getByText("What you'll lose access to:")).toBeInTheDocument();
    expect(screen.getByText('Up to 25 users')).toBeInTheDocument();
    // Everyone can write to us, with or without a plan.
    expect(screen.queryByText('Email support')).not.toBeInTheDocument();
    expect(
      screen.getByText(
        'You can still write to us after that. We reply by email within one working day, UK time.'
      )
    ).toBeInTheDocument();
    // Planned, so nobody can lose it.
    expect(screen.queryByText(/workflow automation/i)).not.toBeInTheDocument();
  });

  it('step 1: "Back to Billing" link goes to /billing', () => {
    render(<CancelFlow />);
    const backLink = screen.getByRole('link', { name: /back to billing/i });
    expect(backLink).toHaveAttribute('href', '/billing');
  });

  it('step 1: "Continue Cancellation" button advances to step 2', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    expect(screen.getByText('Why are you canceling?')).toBeInTheDocument();
  });

  // --- Step 2: Feedback ---

  it('step 2: renders all cancellation reason radio buttons', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    const radios = screen.getAllByRole('radio');
    expect(radios).toHaveLength(6);
  });

  it('step 2: shows labels matching design system', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    expect(screen.getByText("It's too expensive")).toBeInTheDocument();
    expect(screen.getByText('Switching to another CRM')).toBeInTheDocument();
    expect(screen.getByText('Missing necessary features')).toBeInTheDocument();
  });

  it('step 2: allows selecting a reason via radio', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    const radio = screen.getByDisplayValue('too_expensive');
    fireEvent.click(radio);
    expect(radio).toBeChecked();
  });

  it('step 2: shows additional feedback textarea', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    expect(screen.getByPlaceholderText(/additional feedback/i)).toBeInTheDocument();
  });

  it('step 2: allows typing feedback', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    const textarea = screen.getByPlaceholderText(/additional feedback/i);
    fireEvent.change(textarea, { target: { value: 'too slow' } });
    expect(textarea).toHaveValue('too slow');
  });

  it('step 2: "Next Step" disabled until reason selected', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    const nextBtn = screen.getByText('Next Step').closest('button');
    expect(nextBtn).toBeDisabled();
  });

  it('step 2: "Next Step" enabled after selecting reason', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    fireEvent.click(screen.getByDisplayValue('too_expensive'));
    const nextBtn = screen.getByText('Next Step').closest('button');
    expect(nextBtn).not.toBeDisabled();
  });

  it('step 2: "Previous" button returns to step 1', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    fireEvent.click(screen.getByText('Previous'));
    expect(screen.getByText('Your Current Plan')).toBeInTheDocument();
  });

  // --- Step 3: Confirm ---

  it('step 3: shows confirmation warning with plan name', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    fireEvent.click(screen.getByDisplayValue('too_expensive'));
    fireEvent.click(screen.getByText('Next Step'));
    expect(screen.getByText(/will remain active until/i)).toBeInTheDocument();
    expect(screen.getByText(/Professional features/i)).toBeInTheDocument();
  });

  it('step 3: shows selected reason in summary', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    fireEvent.click(screen.getByDisplayValue('too_expensive'));
    fireEvent.click(screen.getByText('Next Step'));
    expect(screen.getByText("It's too expensive")).toBeInTheDocument();
  });

  it('step 3: has 3 action buttons (Previous + Confirm + Keep)', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    fireEvent.click(screen.getByDisplayValue('too_expensive'));
    fireEvent.click(screen.getByText('Next Step'));
    expect(screen.getByText('Previous')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /confirm cancellation/i })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /keep my plan/i })).toBeInTheDocument();
  });

  it('step 3: "Keep My Plan" link goes to /billing', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    fireEvent.click(screen.getByDisplayValue('too_expensive'));
    fireEvent.click(screen.getByText('Next Step'));
    const keepLink = screen.getByRole('link', { name: /keep my plan/i });
    expect(keepLink).toHaveAttribute('href', '/billing');
  });

  it('step 3: first "Confirm Cancellation" shows pause modal instead of cancelling directly', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    fireEvent.click(screen.getByDisplayValue('too_expensive'));
    fireEvent.click(screen.getByText('Next Step'));
    fireEvent.click(screen.getByRole('button', { name: /confirm cancellation/i }));
    // Should NOT call cancel yet — pause modal intercepts
    expect(mockCancelMutate).not.toHaveBeenCalled();
    expect(screen.getByText('Pause Your Subscription')).toBeInTheDocument();
  });

  describe('with a smaller plan planned for the end of the period', () => {
    const show = (more: Partial<typeof mockSubscription>) =>
      mockGetSubscription.mockReturnValue({
        ...{ isLoading: false, error: null, refetch: mockRefetch },
        data: { ...mockSubscription, planId: 'professional', billingCycle: 'monthly', ...more },
      });
    const LOST = /The change you had planned .* was removed.*Professional is £79(\.00)? a month/;

    it('says before the last click that the change goes too', () => {
      show({ plannedChange: { planId: 'starter', billingCycle: 'monthly', at: futureDate } });
      render(<CancelFlow />);
      fireEvent.click(screen.getByRole('button', { name: /continue cancellation/i }));
      fireEvent.click(screen.getAllByRole('radio')[0]!);
      fireEvent.click(screen.getByRole('button', { name: /next step/i }));
      expect(
        screen.getByText(/Your change to Starter, paid by the month, on .* will be removed/)
      ).toBeInTheDocument();
    });

    it('names the period when that is what would have changed', () => {
      show({ plannedChange: { planId: 'professional', billingCycle: 'annual', at: futureDate } });
      render(<CancelFlow />);
      fireEvent.click(screen.getByRole('button', { name: /continue cancellation/i }));
      fireEvent.click(screen.getAllByRole('radio')[0]!);
      fireEvent.click(screen.getByRole('button', { name: /next step/i }));
      expect(
        screen.getByText(/Your change to Professional, paid by the year, on .* will be removed/)
      ).toBeInTheDocument();
    });

    it('says it again, with the price, before and after the customer keeps the plan', () => {
      show({ cancelAtPeriodEnd: true, removedChange: { planId: 'starter' } });
      const { rerender } = render(<CancelFlow />);
      // While the plan is to end, no change can be planned for it.
      expect(screen.getByText(LOST)).toHaveTextContent('again once you have reactivated your plan');
      expect(screen.queryByText(/Plan it again if/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /reactivate/i }));
      show({ cancelAtPeriodEnd: false });
      rerender(<CancelFlow />);
      expect(screen.getByText(LOST)).toHaveTextContent('Plan it again if you still want it.');
    });

    it('says nothing of it when no change was planned', () => {
      show({ cancelAtPeriodEnd: true });
      render(<CancelFlow />);
      expect(screen.queryByText(LOST)).toBeNull();
    });
  });

  it('reads everything of Billing again once the plan is cancelled or kept', () => {
    render(<CancelFlow />).unmount();
    expect(mockInvalidate).not.toHaveBeenCalled();
    pauseQuery.data = { isOffered: false, reason: null, choices: [], currency: null };
    const { unmount } = render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    fireEvent.click(screen.getByDisplayValue('too_expensive'));
    fireEvent.click(screen.getByText('Next Step'));
    fireEvent.click(screen.getByRole('button', { name: /confirm cancellation/i }));
    expect(mockInvalidate).toHaveBeenCalledTimes(1);
    unmount();
    mockGetSubscription.mockReturnValue({
      data: { ...mockSubscription, cancelAtPeriodEnd: true },
      ...{ isLoading: false, error: null, refetch: mockRefetch },
    });
    render(<CancelFlow />);
    fireEvent.click(screen.getByRole('button', { name: /reactivate/i }));
    expect(mockInvalidate).toHaveBeenCalledTimes(2);
  });

  // --- Reactivation ---

  it('shows reactivation option when cancelAtPeriodEnd is true', () => {
    mockGetSubscription.mockReturnValue({
      data: createMockSubscription({ cancelAtPeriodEnd: true, currentPeriodEnd: futureDate }),
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });
    render(<CancelFlow />);
    expect(screen.getByRole('button', { name: /reactivate/i })).toBeInTheDocument();
  });

  it('calls updateSubscription on reactivate click', () => {
    mockGetSubscription.mockReturnValue({
      data: createMockSubscription({ cancelAtPeriodEnd: true, currentPeriodEnd: futureDate }),
      isLoading: false,
      error: null,
      refetch: mockRefetch,
    });
    render(<CancelFlow />);
    fireEvent.click(screen.getByRole('button', { name: /reactivate/i }));
    expect(mockReactivateMutate).toHaveBeenCalledWith(
      expect.objectContaining({ cancelAtPeriodEnd: false })
    );
  });

  // --- Pause Modal ---

  it('step 3: shows pause modal on first "Confirm Cancellation" click', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    fireEvent.click(screen.getByDisplayValue('too_expensive'));
    fireEvent.click(screen.getByText('Next Step'));
    fireEvent.click(screen.getByRole('button', { name: /confirm cancellation/i }));
    // Modal should appear
    expect(screen.getByText('Pause Your Subscription')).toBeInTheDocument();
    expect(screen.getByText('1 Month')).toBeInTheDocument();
    expect(screen.getByText('2 Months')).toBeInTheDocument();
    expect(screen.getByText('3 Months')).toBeInTheDocument();
  });

  it('step 3: "Continue to cancel" dismisses modal and cancels', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    fireEvent.click(screen.getByDisplayValue('too_expensive'));
    fireEvent.click(screen.getByText('Next Step'));
    fireEvent.click(screen.getByRole('button', { name: /confirm cancellation/i }));
    // Click "Continue to cancel" in modal
    fireEvent.click(screen.getByText('Continue to cancel'));
    expect(mockCancelMutate).toHaveBeenCalledWith(
      expect.objectContaining({ atPeriodEnd: true, reason: 'too_expensive' })
    );
  });

  it('step 3: "Pause Subscription" button calls pauseSubscription', () => {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    fireEvent.click(screen.getByDisplayValue('too_expensive'));
    fireEvent.click(screen.getByText('Next Step'));
    fireEvent.click(screen.getByRole('button', { name: /confirm cancellation/i }));
    // Click "Pause Subscription" in modal
    fireEvent.click(screen.getByRole('button', { name: /pause subscription/i }));
    expect(mockPauseMutate).toHaveBeenCalledWith({ durationMonths: 2, until: MARCH });
  });

  describe('while pausing is switched off', () => {
    const off = { isOffered: false, reason: null, choices: [], currency: null };

    it('cancels with the first click and says nothing of a pause', () => {
      pauseQuery.data = off;
      const { container } = render(<CancelFlow />);
      const saysNothing = () => expect(container.ownerDocument.body).not.toHaveTextContent(/paus/i);
      saysNothing();
      fireEvent.click(screen.getByText('Continue Cancellation'));
      saysNothing();
      fireEvent.click(screen.getByDisplayValue('too_expensive'));
      fireEvent.click(screen.getByText('Next Step'));
      saysNothing();
      fireEvent.click(screen.getByRole('button', { name: /confirm cancellation/i }));
      saysNothing();
      expect(mockCancelMutate).toHaveBeenCalledWith({ atPeriodEnd: true, reason: 'too_expensive' });
    });
  });

  function openPauseModalAndPause() {
    render(<CancelFlow />);
    fireEvent.click(screen.getByText('Continue Cancellation'));
    fireEvent.click(screen.getByDisplayValue('too_expensive'));
    fireEvent.click(screen.getByText('Next Step'));
    fireEvent.click(screen.getByRole('button', { name: /confirm cancellation/i }));
    fireEvent.click(screen.getByRole('button', { name: /pause subscription/i }));
  }

  it('refreshes the subscription and shows the paused state after a successful pause', async () => {
    openPauseModalAndPause();

    expect(mockInvalidate).toHaveBeenCalledTimes(1);
    expect(await screen.findByText('Your pause is planned')).toBeInTheDocument();
  });

  it('logs the failure when refreshing the subscription after a pause rejects', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const failure = new Error('refetch failed');
    mockInvalidate.mockRejectedValue(failure);

    openPauseModalAndPause();

    await waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith(
        '[CancelFlow] Failed to refresh subscription after pause:',
        failure
      )
    );
    errorSpy.mockRestore();
  });
});
