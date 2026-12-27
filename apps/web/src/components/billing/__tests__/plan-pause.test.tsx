/**
 * @vitest-environment jsdom
 */
/**
 * A paused plan on every page that shows the plan (#1697). Each page is opened anew, so what it says
 * comes from the server and not from the visit in which the pause was made.
 */
import type { ReactElement } from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  PLAN_CHANGE_CARD_UNUSABLE_MESSAGE,
  PLAN_MANAGERS_ONLY_MESSAGE,
  RESUME_CARD_REFUSED_MESSAGE,
  RESUME_NOT_APPROVED_MESSAGE,
} from '@intelliflow/validators';
import { createMockSubscription, createMockUsageMetrics } from '@/test/fixtures/billing-data';

const api = vi.hoisted(() => ({
  subscription: {} as Record<string, unknown>,
  role: 'ADMIN',
  search: '',
  bill: null as unknown,
  invoices: [] as unknown[],
  waiting: null as unknown,
  previewPause: undefined as unknown,
  previewResume: undefined as unknown,
  previewed: [] as unknown[],
  pause: vi.fn(),
  pauseError: null as { message: string } | null,
  remove: vi.fn(),
  removeError: null as { message: string } | null,
  resume: vi.fn(),
  finish: vi.fn(),
  cancel: vi.fn(),
  invalidate: vi.fn(async () => undefined),
  push: vi.fn(),
  confirmCardPayment: vi.fn(),
  createPaymentMethod: vi.fn(),
}));

vi.mock('@/lib/auth/AuthContext', () => {
  const session = () => ({ isAuthenticated: true, isLoading: false, user: { role: api.role } });
  return { useAuth: session, useRequireAuth: session };
});
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(api.search),
  useRouter: () => ({ push: api.push }),
}));
vi.mock('@/hooks/useEnabledModules', () => ({ useEnabledModules: () => ({ plan: 'STARTER' }) }));
vi.mock('@/components/public/PublicFooter', () => ({ PublicFooter: () => null }));
vi.mock('@/lib/billing/stripe-client', () => ({
  getStripePromise: () => Promise.resolve({ confirmCardPayment: api.confirmCardPayment }),
}));
vi.mock('@stripe/react-stripe-js', () => ({
  Elements: ({ children }: { children: ReactElement }) => children,
  CardNumberElement: () => null,
  CardExpiryElement: () => null,
  CardCvcElement: () => null,
  useStripe: () => ({ createPaymentMethod: api.createPaymentMethod }),
  useElements: () => ({ getElement: () => ({}) }),
}));
vi.mock('@/lib/trpc', () => {
  const idle = { isPending: false, isSuccess: false, error: null, reset: vi.fn() };
  const answer = (data: unknown) => ({ data, isLoading: false, isFetching: false, error: null });
  const nothing = { useQuery: () => answer(null) };
  const unused = { useMutation: () => ({ ...idle, mutate: vi.fn(), mutateAsync: vi.fn() }) };
  type Options = { onSuccess?: () => unknown };
  return {
    trpc: {
      useUtils: () => ({
        billing: {
          invalidate: api.invalidate,
          getWaitingPlanChange: {
            setData: (_input: unknown, data: unknown) => (api.waiting = data),
          },
        },
      }),
      moduleAccess: { getPlans: { useQuery: () => answer(undefined) } },
      billing: {
        getSubscription: {
          useQuery: () => ({ ...answer(api.subscription), refetch: api.invalidate }),
        },
        getUsageMetrics: { useQuery: () => answer(createMockUsageMetrics()) },
        getPaymentMethods: { useQuery: () => answer([]) },
        listInvoices: {
          useQuery: () => answer({ invoices: api.invoices, total: 1, hasMore: false }),
        },
        getBillingInformation: nothing,
        getEndedPlanChange: nothing,
        getWaitingPlanChange: { useQuery: () => answer(api.waiting) },
        getUpcomingInvoice: { useQuery: () => answer(api.bill) },
        previewPlanChange: {
          useQuery: (choice: unknown, { enabled }: { enabled: boolean }) => {
            if (enabled) api.previewed.push(choice);
            return answer(undefined);
          },
        },
        previewPause: { useQuery: () => answer(api.previewPause) },
        previewResume: {
          useQuery: (_input: unknown, { enabled }: { enabled: boolean }) =>
            answer(enabled ? api.previewResume : undefined),
        },
        pauseSubscription: {
          useMutation: ({ onSuccess }: Options = {}) => ({
            ...idle,
            error: api.pauseError,
            mutate: (input: unknown) => {
              api.pause(input);
              if (!api.pauseError) onSuccess?.();
            },
          }),
        },
        removePause: {
          useMutation: () => ({ ...idle, error: api.removeError, mutate: api.remove }),
        },
        resumePlan: { useMutation: () => ({ ...idle, mutateAsync: api.resume }) },
        finishPlanChange: { useMutation: () => ({ ...idle, mutateAsync: api.finish }) },
        cancelSubscription: { useMutation: () => ({ ...idle, mutate: api.cancel }) },
        updateSubscription: unused,
        keepPlan: unused,
        updatePaymentMethod: unused,
        removePaymentMethod: unused,
      },
    },
  };
});

import UpgradePage from '@/app/upgrade/page';
import { BillingPortal } from '../billing-portal';
import { CancelFlow } from '../cancel-flow';
import { PlanComparison } from '../plan-comparison';
import { SubscriptionManager } from '../subscription-manager';
import { UpgradeFlow } from '../upgrade-flow';
import { UsageDashboard } from '../usage-dashboard';

const JANUARY = new Date('2027-01-20T10:00:00Z');
const FEBRUARY = new Date('2027-02-20T10:00:00Z');
const PLANNED = { state: 'planned', from: JANUARY, until: FEBRUARY };
const RUNNING = { ...PLANNED, state: 'running' };
const BY_HAND = { state: 'running', from: null, until: null };
const MONTH = {
  reason: null,
  month: {
    amount: 7_900,
    fromCredit: 0,
    currency: 'GBP',
    nextBillAt: new Date('2027-03-05T10:00:00Z'),
    hasBackupCard: false,
  },
};
const WITH_BACKUP = { ...MONTH, month: { ...MONTH.month, hasBackupCard: true } };
const TYPED = {
  ...{ expected: { amount: 7_900, currency: 'GBP' } },
  ...{ paymentMethodId: 'pm_typed', otherCardFirst: true },
};
const RESUMED = {
  status: 'changed',
  subscription: { currentPeriodEnd: new Date('2027-03-05T10:00:00Z') },
};
const OTHER_PRICE = {
  status: 'price_changed',
  month: { amount: 6_320, fromCredit: 0, currency: 'GBP' },
};
const refusal = (message: string) => Object.assign(new Error(message), { data: { code: 'X' } });

const user = userEvent.setup();
const shown = vi.fn();
const button = (name: RegExp) => screen.queryByRole('button', { name });
const press = async (name: RegExp) => user.click(await screen.findByRole('button', { name }));
const notice = () => screen.getByRole('region', { name: 'Pause of your plan' });

const pages: Record<string, () => ReactElement> = {
  Billing: () => <BillingPortal />,
  Subscriptions: () => <SubscriptionManager />,
  Usage: () => <UsageDashboard />,
  Plans: () => <PlanComparison />,
  Upgrade: () => <UpgradeFlow />,
  'the Upgrade page behind a paywall': () => <UpgradePage />,
  Cancel: () => <CancelFlow />,
};
const everyPage = Object.entries(pages);
/** Where the pause itself is ended. The other pages lead to Billing. */
const withButtons = everyPage.filter(([name]) => !/Usage|Plans|paywall/.test(name));

function plan(changes: Record<string, unknown> = {}) {
  api.subscription = {
    ...createMockSubscription({ priceId: 'price_1AbC', quantity: 1, currentPeriodEnd: JANUARY }),
    ...{ planId: 'professional', billingCycle: 'monthly', pause: null },
    ...changes,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  Element.prototype.scrollIntoView = shown;
  api.invalidate.mockResolvedValue(undefined);
  api.confirmCardPayment.mockResolvedValue({ paymentIntent: { status: 'succeeded' } });
  api.createPaymentMethod.mockResolvedValue({ paymentMethod: { id: 'pm_typed' } });
  api.resume.mockResolvedValue(RESUMED);
  api.finish.mockResolvedValue(RESUMED);
  Object.assign(api, { role: 'ADMIN', search: '', waiting: null, previewed: [], invoices: [] });
  Object.assign(api, { previewPause: undefined, previewResume: MONTH });
  Object.assign(api, { pauseError: null, removeError: null });
  api.bill = { amountDue: 7_900, currency: 'GBP', at: FEBRUARY };
  plan();
});

describe.each(everyPage)('a pause on %s, opened anew', (name, page) => {
  it('says when a planned pause starts, when it ends and what is paid then', () => {
    plan({ pause: PLANNED });
    render(page());
    expect(notice()).toHaveTextContent(
      'Your plan pauses on 20 January 2027 and starts again on 20 February 2027 for £79.00.'
    );
  });

  it('says until when the plan is paused', () => {
    plan({ pause: RUNNING });
    render(page());
    expect(notice()).toHaveTextContent(
      'Your plan is paused until 20 February 2027. Then it starts again for £79.00.'
    );
  });

  it('says nothing of a pause that never comes, because the plan ends before it', () => {
    plan({ pause: PLANNED, cancelAtPeriodEnd: true });
    render(page());
    expect(screen.queryByRole('region', { name: 'Pause of your plan' })).not.toBeInTheDocument();
  });

  it('names no amount when nobody can say it yet', () => {
    plan({ pause: RUNNING });
    api.bill = { amountDue: null, currency: 'GBP', at: FEBRUARY };
    render(page());
    expect(notice()).toHaveTextContent(
      'Your plan is paused until 20 February 2027. Then it starts again. We cannot show the price of that bill yet.'
    );
    if (name === 'Billing') expect(screen.getByText('Amount due: --')).toBeInTheDocument();
  });

  it('sends the customer to us when nobody here knows how the pause ends', () => {
    plan({ pause: BY_HAND, status: 'paused' });
    api.bill = null;
    render(page());
    expect(screen.getByText(PAUSED_BLOCKS_PLAN_CHANGE_MESSAGE)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Contact us' })).toHaveAttribute('href', '/contact');
    expect(button(/resume now/i)).not.toBeInTheDocument();
  });

  it('offers no other plan and asks for no price meanwhile', () => {
    api.search = name === 'Upgrade' ? 'plan=enterprise&cycle=monthly' : '';
    plan({ pause: RUNNING });
    const { container } = render(page());
    expect(api.previewed).toEqual([]);
    expect(container.querySelector('a[href^="/billing/upgrade"]')).toBeNull();
    expect(screen.queryByRole('link', { name: /^upgrade plan$/i })).not.toBeInTheDocument();
    expect(button(/^(upgrade|downgrade) to/i)).not.toBeInTheDocument();
  });

  it('says nothing of a pause when there is none', () => {
    render(page());
    expect(screen.queryByRole('region', { name: 'Pause of your plan' })).not.toBeInTheDocument();
  });

  it('gives a colleague the sentence without the buttons', () => {
    api.role = 'USER';
    plan({ pause: RUNNING });
    render(page());
    if (name === 'Cancel') {
      expect(screen.getByRole('note')).toHaveTextContent(PLAN_MANAGERS_ONLY_MESSAGE);
      return;
    }
    expect(notice()).toHaveTextContent('Your plan is paused until 20 February 2027.');
    expect(within(notice()).queryByRole('button')).not.toBeInTheDocument();
    expect(within(notice()).queryByRole('link')).not.toBeInTheDocument();
  });
});

describe('a pause on the pages that only show it', () => {
  it.each(everyPage.filter(([name]) => /Usage|Plans|paywall/.test(name)))(
    'leads from %s to Billing',
    (_name, page) => {
      plan({ pause: PLANNED });
      render(page());
      const link = within(notice()).getByRole('link', { name: 'Go to Billing' });
      expect(link).toHaveAttribute('href', '/billing');
    }
  );
});

describe.each(withButtons)('ending a pause on %s', (_name, page) => {
  it('takes a planned one off, and says before that nothing is charged', async () => {
    plan({ pause: PLANNED });
    render(page());
    expect(notice()).toHaveTextContent(
      'Nothing is charged today. Your next bill then comes on 20 January 2027 as usual.'
    );
    await press(/remove the pause/i);
    expect(api.remove).toHaveBeenCalledOnce();
    expect(api.resume).not.toHaveBeenCalled();
  });

  it('explains that before the button', () => {
    plan({ pause: PLANNED });
    render(page());
    const text = screen.getByText(/your next bill then comes on/i);
    const remove = screen.getByRole('button', { name: /remove the pause/i });
    expect(text.compareDocumentPosition(remove)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(remove).toHaveAccessibleDescription(text.textContent!);
  });

  it('moves to the terms, reads the amount out, and comes back to the button', async () => {
    plan({ pause: RUNNING });
    render(page());
    await press(/resume now/i);
    const terms = screen.getByRole('region', { name: 'Resume your plan' });
    expect(terms).toHaveFocus();
    expect(within(terms).getByRole('status')).toHaveTextContent('You pay £79.00 today');
    await press(/not now/i);
    expect(button(/resume now/i)).toHaveFocus();
  });

  it('says why a planned one is still there', () => {
    plan({ pause: PLANNED });
    api.removeError = { message: 'Your pause is about to start.' };
    render(page());
    expect(within(notice()).getByRole('alert')).toHaveTextContent('Your pause is about to start.');
  });

  it('says what is paid today before anybody pays it', async () => {
    plan({ pause: RUNNING });
    render(page());
    await press(/resume now/i);
    expect(notice()).toHaveTextContent(
      'You pay £79.00 today for a full month, your billing day moves to today (next bill on 5 March 2027), and your plan is on again as soon as this is paid.'
    );
    expect(api.resume).not.toHaveBeenCalled();
    await press(/pay £79.00 and resume/i);
    expect(api.resume).toHaveBeenCalledExactlyOnceWith({
      expected: { amount: 7_900, currency: 'GBP' },
    });
    expect(
      await screen.findByText('Your plan is on again. Your next bill is on 5 March 2027.')
    ).toBeInTheDocument();
    expect(api.invalidate).toHaveBeenCalled();
  });

  it('can be left without paying', async () => {
    plan({ pause: RUNNING });
    render(page());
    await press(/resume now/i);
    await press(/not now/i);
    expect(button(/pay £79.00/i)).not.toBeInTheDocument();
    expect(button(/resume now/i)).toBeInTheDocument();
  });

  it('gives the reason when the plan cannot be resumed now', async () => {
    plan({ pause: RUNNING });
    api.previewResume = { reason: 'Try again in about an hour.', month: null };
    render(page());
    await press(/resume now/i);
    expect(notice()).toHaveTextContent('Try again in about an hour.');
    expect(button(/and resume/i)).not.toBeInTheDocument();
  });

  it('is still paused after a refused card, and takes another one for this payment', async () => {
    plan({ pause: RUNNING });
    api.resume.mockRejectedValueOnce(refusal(RESUME_CARD_REFUSED_MESSAGE));
    render(page());
    await press(/resume now/i);
    expect(button(/another card/i)).not.toBeInTheDocument();
    await press(/and resume/i);
    const reason = await screen.findByRole('alert');
    expect(reason).toHaveTextContent(RESUME_CARD_REFUSED_MESSAGE);
    // The red of the dark theme is for areas: as text on a dark page nobody can read it.
    expect(reason).toHaveClass('dark:text-red-300');
    // The reason comes first, in view, and before every way to pay.
    expect(notice().firstElementChild).toBe(reason);
    expect(shown.mock.contexts).toContain(reason);
    await press(/pay with another card/i);
    // One way to pay at a time.
    expect(button(/and resume/i)).not.toBeInTheDocument();
    await press(/^cancel$/i);
    expect(button(/pay £79.00 and resume/i)).toBeEnabled();
    await press(/pay with another card/i);
    expect(notice()).toHaveTextContent(
      `This card pays today's amount only: £79.00. The card on your plan stays for renewals.`
    );
    await press(/pay with this card/i);
    await waitFor(() => expect(api.resume).toHaveBeenLastCalledWith(TYPED));
    expect(await screen.findByText(/your plan is on again\./i)).toBeInTheDocument();
  });

  it('says that their default card is charged when the card on the plan is refused', async () => {
    plan({ pause: RUNNING });
    api.previewResume = WITH_BACKUP;
    render(page());
    await press(/resume now/i);
    expect(notice()).toHaveTextContent(
      `If it is refused, we charge your own default card for today's payment only.`
    );
  });

  it('says after two refused cards that a new try charges the same two', async () => {
    plan({ pause: RUNNING });
    api.previewResume = WITH_BACKUP;
    api.resume.mockRejectedValueOnce(refusal(RESUME_CARD_REFUSED_MESSAGE));
    render(page());
    await press(/resume now/i);
    await press(/and resume/i);
    await screen.findByRole('alert');
    expect(notice()).not.toHaveTextContent('We charge the card on your plan.');
    expect(notice()).toHaveTextContent(
      'To try the card on your plan again, press Pay £79.00 and resume. If it is refused, we charge your other card.'
    );
  });

  it('offers the other cards after the bank did not approve, with the terms still open', async () => {
    plan({ pause: RUNNING });
    api.previewResume = WITH_BACKUP;
    api.resume.mockResolvedValueOnce({
      ...{ status: 'needs_approval', changeId: 'att_1', clientSecret: 'pi_1_secret' },
    });
    api.finish.mockRejectedValue(refusal(RESUME_NOT_APPROVED_MESSAGE));
    render(page());
    await press(/resume now/i);
    await press(/and resume/i);
    expect(await screen.findByRole('alert')).toHaveTextContent(RESUME_NOT_APPROVED_MESSAGE);
    expect(screen.getAllByText(RESUME_NOT_APPROVED_MESSAGE)).toHaveLength(1);
    // What was said before the press is over. What another press does is said instead.
    expect(notice()).not.toHaveTextContent('We charge the card on your plan.');
    expect(notice()).toHaveTextContent('If it is refused, we charge your other card.');
    expect(notice()).toHaveTextContent('You can pay the £79.00 for today with your other card');
    // The window may only have been closed, so the same card can be tried again, too.
    expect(notice()).toHaveTextContent(
      'To try the card on your plan again, press Pay £79.00 and resume.'
    );
    // One main way to pay. The other card is a plain choice below it.
    expect(button(/pay £79.00 and resume/i)).toBeEnabled();
    expect(button(/pay £79.00 and resume/i)).toHaveClass('bg-primary');
    expect(button(/pay with my other card/i)).not.toHaveClass('bg-primary');
    await press(/pay with my other card/i);
    expect(api.resume).toHaveBeenLastCalledWith({
      ...{ expected: TYPED.expected, otherCardFirst: true },
    });
    expect(await screen.findByText(/your plan is on again\./i)).toBeInTheDocument();
  });

  it('pays the new price with the card that was typed, without asking for it again', async () => {
    plan({ pause: RUNNING });
    api.resume.mockRejectedValueOnce(refusal(RESUME_CARD_REFUSED_MESSAGE));
    api.resume.mockResolvedValueOnce(OTHER_PRICE);
    render(page());
    await press(/resume now/i);
    await press(/and resume/i);
    await press(/pay with another card/i);
    await press(/pay with this card/i);
    const news = await screen.findByText(/the price for today is £63.20/i);
    // The form has closed above the button, so the page brings the reason back into view.
    expect(shown.mock.contexts).toContain(news);
    expect(notice()).toHaveTextContent(
      'The card you typed pays this. The card on your plan stays for renewals.'
    );
    expect(button(/pay with this card|another card/i)).not.toBeInTheDocument();
    const atNewPrice = { ...TYPED, expected: { amount: 6_320, currency: 'GBP' } };
    // The connection is lost: the next press still names that card, and never another one.
    api.resume.mockRejectedValueOnce(new Error('offline'));
    await press(/pay £63.20 and resume/i);
    expect(api.resume).toHaveBeenLastCalledWith(atNewPrice);
    expect(await screen.findByText(PAYMENT_UNCONFIRMED_MESSAGE)).toBeInTheDocument();
    // Refused, it is not offered any more.
    api.resume.mockRejectedValueOnce(refusal(RESUME_CARD_REFUSED_MESSAGE));
    await press(/pay £63.20 and resume/i);
    expect(api.resume).toHaveBeenLastCalledWith(atNewPrice);
    expect(await screen.findByText(RESUME_CARD_REFUSED_MESSAGE)).toBeInTheDocument();
    expect(notice()).not.toHaveTextContent('The card you typed pays this.');
    expect(button(/pay with this card/i)).toBeInTheDocument();
  });

  it('asks for the card again in plain words when Stripe takes it no second time', async () => {
    plan({ pause: RUNNING });
    api.resume.mockRejectedValueOnce(refusal(RESUME_CARD_REFUSED_MESSAGE));
    api.resume.mockResolvedValueOnce(OTHER_PRICE);
    api.resume.mockRejectedValueOnce(refusal(PLAN_CHANGE_CARD_UNUSABLE_MESSAGE));
    render(page());
    await press(/resume now/i);
    await press(/and resume/i);
    await press(/pay with another card/i);
    await press(/pay with this card/i);
    await press(/pay £63.20 and resume/i);
    expect(
      await screen.findByText(
        'The card you typed cannot be used a second time. Nothing was charged and your plan is still paused. Please type the card again.'
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(PLAN_CHANGE_CARD_UNUSABLE_MESSAGE)).not.toBeInTheDocument();
    expect(notice()).toHaveTextContent(`This card pays today's amount only: £63.20.`);
    api.createPaymentMethod.mockResolvedValue({ paymentMethod: { id: 'pm_again' } });
    await press(/pay with this card/i);
    await waitFor(() =>
      expect(api.resume).toHaveBeenLastCalledWith({
        ...TYPED,
        ...{ expected: { amount: 6_320, currency: 'GBP' }, paymentMethodId: 'pm_again' },
      })
    );
    expect(await screen.findByText(/your plan is on again\./i)).toBeInTheDocument();
  });

  it('shows the new price when it is another one today, and charges that after a second yes', async () => {
    plan({ pause: RUNNING });
    api.resume.mockResolvedValueOnce(OTHER_PRICE);
    render(page());
    await press(/resume now/i);
    await press(/pay £79.00 and resume/i);
    expect(await screen.findByText(/the price for today is £63.20/i)).toHaveTextContent(
      'The price for today is £63.20, not £79.00. Nothing was charged. Your plan is still paused.'
    );
    expect(notice()).toHaveTextContent('You pay £63.20 today for a full month');
    expect(notice()).not.toHaveTextContent('You pay £79.00');
    expect(screen.queryByText(/your plan is on again\./i)).not.toBeInTheDocument();
    await press(/pay £63.20 and resume/i);
    expect(api.resume).toHaveBeenLastCalledWith({
      expected: { amount: 6_320, currency: 'GBP' },
    });
    expect(await screen.findByText(/your plan is on again\./i)).toBeInTheDocument();
  });

  it.each([
    [
      ...([5_900, 2_000, 'Your credit pays £20.00 and your card pays £59.00.'] as const),
      ...(['on again as soon as this is paid.', /pay £59.00 and resume/i] as const),
    ],
    [
      ...([0, 7_900, 'Your credit pays £79.00 and your card is not charged.'] as const),
      ...(['on again at once.', /^resume my plan/i] as const),
    ],
  ])('says what the card pays: %d', async (amount, fromCredit, text, when, label) => {
    plan({ pause: RUNNING });
    api.previewResume = { reason: null, month: { ...MONTH.month, amount, fromCredit } };
    render(page());
    await press(/resume now/i);
    expect(notice()).toHaveTextContent(text);
    expect(notice()).toHaveTextContent(when);
    expect(notice()).toHaveTextContent(
      'If another of your plans uses your credit first, your card pays that part.'
    );
    await press(label);
    expect(api.resume).toHaveBeenCalledExactlyOnceWith({ expected: { amount, currency: 'GBP' } });
  });

  it('asks for a price when there is none to show, and charges nothing for that', async () => {
    plan({ pause: RUNNING });
    api.previewResume = { reason: null, month: { ...MONTH.month, amount: null } };
    api.resume.mockResolvedValueOnce(OTHER_PRICE);
    render(page());
    await press(/resume now/i);
    expect(notice()).toHaveTextContent('Nothing is charged before you have seen it.');
    expect(button(/^pay/i)).not.toBeInTheDocument();
    await press(/show the price/i);
    expect(api.resume).toHaveBeenCalledExactlyOnceWith({ expected: null });
    expect(await screen.findByRole('button', { name: /pay £63.20 and resume/i })).toBeEnabled();
    expect(notice()).toHaveTextContent('You pay £63.20 today for a full month');
    expect(notice()).not.toHaveTextContent(', not £');
  });

  it('is over only after the bank approved the payment', async () => {
    plan({ pause: RUNNING });
    api.resume.mockResolvedValue({
      ...{ status: 'needs_approval', changeId: 'att_1', clientSecret: 'pi_1_secret' },
    });
    let approve = (_answer: object) => {};
    api.confirmCardPayment.mockReturnValue(new Promise((resolve) => (approve = resolve)));
    render(page());
    await press(/resume now/i);
    await press(/and resume/i);
    expect(await screen.findByText(/your bank asks you to approve/i)).toHaveTextContent(
      'Your plan is on again once it is approved.'
    );
    expect(button(/resume now|and resume/i)).not.toBeInTheDocument();
    expect(api.finish).not.toHaveBeenCalled();
    await act(async () => approve({ paymentIntent: { status: 'succeeded' } }));
    expect(api.finish).toHaveBeenCalledExactlyOnceWith({ changeId: 'att_1', gaveUp: false });
    expect(await screen.findByText(/your plan is on again/i)).toBeInTheDocument();
  });

  it.each([
    [true, 'The payment to resume your plan still waits for your bank.'],
    [false, 'A payment to resume the plan, started by Ana, is waiting for the bank.'],
  ])('says what waits at the bank after a reload, own payment: %s', async (isMine, text) => {
    plan({ pause: RUNNING });
    api.waiting = {
      ...{ changeId: 'att_1', isMine, startedBy: isMine ? null : 'Ana', resumes: true },
      ...{ planId: 'professional', billingCycle: 'monthly' },
    };
    api.finish.mockResolvedValue({ status: 'cancelled' });
    render(page());
    expect(screen.getByText(new RegExp(text))).toBeInTheDocument();
    expect(button(/resume now/i)).not.toBeInTheDocument();
    await press(isMine ? /cancel this payment/i : /end this payment/i);
    expect(api.finish).toHaveBeenCalledExactlyOnceWith({ changeId: 'att_1', gaveUp: true });
    expect(
      await screen.findByText(
        'The payment was cancelled. Nothing was charged, and your plan is still paused.'
      )
    ).toBeInTheDocument();
  });
});

describe('why the plan cannot be paused, on the last step of Cancel', () => {
  const CHANGE_OPEN = 'A change to your plan is still waiting for its payment.';
  async function lastStep() {
    api.previewPause = { isOffered: true, reason: CHANGE_OPEN, choices: [], currency: null };
    render(<CancelFlow />);
    await press(/continue cancellation/i);
    await user.click(screen.getAllByRole('radio')[0]!);
    await press(/next step/i);
    return screen.getByRole('note', { name: 'Your plan cannot be paused now' });
  }

  it('stands apart from the cancellation, and leads to the change that waits', async () => {
    api.waiting = {
      ...{ changeId: 'att_1', isMine: true, startedBy: null, resumes: false },
      ...{ planId: 'enterprise', billingCycle: 'monthly' },
    };
    const note = await lastStep();
    expect(note).toHaveTextContent(CHANGE_OPEN);
    expect(note).not.toHaveTextContent('Confirm Cancellation');
    const link = within(note).getByRole('link', { name: /^Finish or cancel the plan change/ });
    expect(link).toHaveAttribute('href', '/billing');
    // On a narrow phone the long text would push the note out of its box.
    expect(within(link).getByText('Finish or cancel the plan change')).toHaveClass(
      'max-[374px]:hidden'
    );
    expect(within(link).getByText('Go to the plan change')).toHaveClass(
      'hidden',
      'max-[374px]:inline'
    );
  });

  it('leads nowhere when no change waits', async () => {
    expect(within(await lastStep()).queryByRole('link')).not.toBeInTheDocument();
  });
});

describe('what Billing and Subscriptions show of the plan', () => {
  const both = everyPage.filter(([name]) => /Billing|Subscriptions/.test(name));

  it.each(both)('%s calls a running pause Paused, whatever Stripe calls it', (_name, page) => {
    plan({ pause: RUNNING, status: 'active' });
    render(page());
    expect(screen.getByText('Paused')).toBeInTheDocument();
    expect(screen.queryByText('Active')).not.toBeInTheDocument();
  });

  it.each(both)('%s gives the day of the first bill after the pause', (name, page) => {
    plan({ pause: PLANNED });
    render(page());
    const label = screen.getByText(name === 'Billing' ? 'Next Billing Date' : 'Next Invoice');
    expect(label.parentElement).toHaveTextContent('20 Feb 2027');
    expect(screen.getByText('Active')).toBeInTheDocument();
  });

  it.each(everyPage.filter(([name]) => /Plans|Upgrade$/.test(name)))(
    '%s says on each plan why it cannot be chosen now',
    (_name, page) => {
      plan({ pause: PLANNED });
      const { unmount } = render(page());
      const onCards = () =>
        screen.queryAllByText(/^(remove the pause|resume your plan) to change/i);
      expect(onCards().length).toBeGreaterThan(1);
      expect(onCards()[0]).toHaveTextContent('Remove the pause to change your plan.');
      unmount();
      plan({ pause: RUNNING });
      render(page());
      expect(onCards()[0]).toHaveTextContent('Resume your plan to change it.');
      cleanup();
      // There is no pause to remove any more: the plan ends before it.
      plan({ pause: PLANNED, cancelAtPeriodEnd: true });
      render(page());
      expect(onCards()).toEqual([]);
      const ending = screen.getAllByText('Your plan is set to end. Keep it first to change it.');
      expect(ending.length).toBeGreaterThan(1);
    }
  );

  it('gives no such reason without a pause', () => {
    render(<PlanComparison />);
    expect(screen.queryByText(/to change (your plan|it)\.$/i)).not.toBeInTheDocument();
  });

  it.each(both)('%s gives no day when nobody knows it', (name, page) => {
    plan({ pause: BY_HAND, status: 'paused' });
    render(page());
    const label = screen.getByText(name === 'Billing' ? 'Next Billing Date' : 'Next Invoice');
    expect(label.nextElementSibling).toHaveTextContent('--');
  });

  it.each(both)('%s says when a pause is over and the bill is being taken', (_name, page) => {
    plan({ pause: { ...PLANNED, state: 'ended' } });
    render(page());
    expect(notice()).toHaveTextContent(
      'Your pause ended on 20 February 2027. Your bill for the new month is being taken.'
    );
    expect(within(notice()).queryByRole('button')).not.toBeInTheDocument();
  });

  it.each(both)('%s speaks of the end of a paused plan, not of a new start', (_name, page) => {
    plan({ pause: RUNNING, cancelAtPeriodEnd: true });
    render(page());
    expect(screen.queryByText(/starts again/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/remain active/i)).not.toBeInTheDocument();
    expect(screen.getByText(/will end on 20 Jan 2027/i)).toBeInTheDocument();
  });

  it('shows a bill that the pause skipped as skipped', () => {
    const bill = {
      ...{ id: 'in_1', customerId: 'cus_1', amountDue: 7_900, amountPaid: 0, currency: 'GBP' },
      ...{ amountRemaining: 0, created: JANUARY, status: 'void' },
    };
    api.invoices = [
      { ...bill, billingReason: 'subscription_cycle', isSkipped: true },
      { ...bill, id: 'in_2', billingReason: 'subscription_cycle' },
    ];
    render(<BillingPortal />);
    expect(screen.getByText('Skipped (pause)')).toBeInTheDocument();
    expect(screen.getByText('Void')).toBeInTheDocument();
  });

  it('says how to reach us, also after the plan has ended', async () => {
    render(<SubscriptionManager />);
    await press(/cancel subscription/i);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).queryByText('Email support')).not.toBeInTheDocument();
    expect(dialog).toHaveTextContent(
      'You can still write to us after that. We reply by email within one working day, UK time.'
    );
  });
});

describe('pausing instead of cancelling', () => {
  const choice = (months: number, until: string, amountDue: number | null = 7_900) => ({
    ...{ months, from: JANUARY, until: new Date(until), amountDue },
  });
  const CHOICES = {
    ...{ isOffered: true, reason: null, currency: 'GBP' },
    choices: [
      choice(1, '2027-02-20T10:00:00Z', 6_320),
      choice(2, '2027-03-20T10:00:00Z', null),
      choice(3, '2027-04-20T10:00:00Z'),
    ],
  };
  async function toTheEnd() {
    render(<CancelFlow />);
    await press(/continue cancellation/i);
    await user.click(screen.getByDisplayValue('too_expensive'));
    await press(/next step/i);
  }

  it('shows each choice with its days and its price before anybody confirms', async () => {
    api.previewPause = CHOICES;
    await toTheEnd();
    await press(/confirm cancellation/i);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByRole('button', { name: /^1 month/i })).toHaveTextContent(
      'No bill on 20 January 2027. Your plan starts again on 20 February 2027 for £63.20.'
    );
    expect(within(dialog).getByRole('button', { name: /^recommended/i })).toHaveTextContent(
      /Your plan starts again on 20 March 2027\. We cannot show the price of that bill yet\.$/
    );
    expect(within(dialog).getByRole('button', { name: /^3 months/i })).toHaveTextContent(
      'No bills for 3 months from 20 January 2027. Your plan starts again on 20 April 2027 for £79.00.'
    );
    expect(dialog).toHaveTextContent(
      'You keep full access until 20 January 2027. Your data stays safe during the pause.'
    );
    expect(dialog).toHaveTextContent('You can pause once in 12 months.');
    expect(dialog).not.toHaveTextContent(/suspended|30 days|60 days|90 days/i);
    expect(api.cancel).not.toHaveBeenCalled();
  });

  it('pauses for what was shown, and says the days again', async () => {
    api.previewPause = CHOICES;
    await toTheEnd();
    await press(/confirm cancellation/i);
    await press(/^3 months/i);
    await press(/pause subscription/i);
    expect(api.pause).toHaveBeenCalledExactlyOnceWith({
      ...{ durationMonths: 3, until: new Date('2027-04-20T10:00:00Z') },
    });
    expect(await screen.findByText('Your pause is planned')).toBeInTheDocument();
    expect(
      screen.getByText(
        'Your plan pauses on 20 January 2027 and starts again on 20 April 2027 for £79.00. You keep full access until 20 January 2027.'
      )
    ).toBeInTheDocument();
    expect(api.invalidate).toHaveBeenCalled();
    expect(api.cancel).not.toHaveBeenCalled();
  });

  it('does not ask again once the customer has gone on to cancel', async () => {
    api.previewPause = CHOICES;
    await toTheEnd();
    await press(/confirm cancellation/i);
    await press(/continue to cancel/i);
    await press(/confirm cancellation/i);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.cancel).toHaveBeenCalledTimes(2);
  });

  it('says why the plan was not paused', async () => {
    api.previewPause = CHOICES;
    api.pauseError = { message: 'Your last bill is not paid yet.' };
    await toTheEnd();
    await press(/confirm cancellation/i);
    await press(/pause subscription/i);
    expect(screen.getByRole('alert')).toHaveTextContent('Your last bill is not paid yet.');
    expect(screen.queryByText('Your pause is planned')).not.toBeInTheDocument();
  });

  it.each([
    ['a yearly plan', { isOffered: false, reason: 'Only monthly plans can be paused.' }, false],
    ['a second pause', { isOffered: true, reason: 'The next one is possible from May.' }, true],
  ])('cancels at once for %s', async (_name, answer, isSaid) => {
    api.previewPause = { ...answer, choices: [], currency: null };
    await toTheEnd();
    expect(!!screen.queryByText(answer.reason)).toBe(isSaid);
    await press(/confirm cancellation/i);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.cancel).toHaveBeenCalledExactlyOnceWith({
      ...{ atPeriodEnd: true, reason: 'too_expensive' },
    });
  });

  it('offers no second pause while one is on, and lets the plan end', async () => {
    api.previewPause = CHOICES;
    plan({ pause: RUNNING });
    await toTheEnd();
    expect(
      screen.getByText(/your subscription is paused and will end on 20 Jan 2027/i)
    ).toBeVisible();
    await press(/confirm cancellation/i);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.cancel).toHaveBeenCalledOnce();
  });

  it('shows the state of the plan on the first step', () => {
    plan({ pause: RUNNING });
    render(<CancelFlow />);
    expect(screen.getByText('Paused')).toBeInTheDocument();
    expect(screen.queryByText(/active until/i)).not.toBeInTheDocument();
  });
});
