/**
 * @vitest-environment jsdom
 */
/**
 * Changing the plan on the Subscriptions and the Upgrade page (#1697): what the customer agrees to,
 * the bank's own step, a refused card, a smaller plan later, and buying the first plan.
 */
import type { ReactElement } from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ENDING_BLOCKS_PLAN_CHANGE_MESSAGE,
  PAYMENT_UNCONFIRMED_MESSAGE,
  PLAN_CARD_NOT_BACK_MESSAGE,
  PLAN_CHANGE_CARD_REFUSED_MESSAGE,
  PLAN_CHANGE_CARD_UNUSABLE_MESSAGE,
  PLAN_CHANGE_NOT_APPROVED_MESSAGE,
  PRICE_CHANGED_MESSAGE,
} from '@intelliflow/validators';
import { createMockSubscription } from '@/test/fixtures/billing-data';

const api = vi.hoisted(() => ({
  subscription: null as unknown,
  offer: {} as Record<string, unknown>,
  previewError: null as { message: string } | null,
  /** The price was read before, and asking for it again failed: the query then has both. */
  keepsOffer: false,
  asked: [] as unknown[],
  update: vi.fn(),
  finish: vi.fn(),
  keep: vi.fn(),
  keepError: null as { message: string } | null,
  invalidate: vi.fn(async () => undefined),
  addCard: vi.fn(),
  waiting: null as unknown,
  people: 1 as number | null,
  isCounting: false,
  ended: null as unknown,
  isFetching: false,
  bill: vi.fn(),
  search: '',
  push: vi.fn(),
  confirmCardPayment: vi.fn(),
  createPaymentMethod: vi.fn(),
}));

vi.mock('@/lib/auth/AuthContext', () => ({
  useAuth: () => ({ isAuthenticated: true, isLoading: false, user: { role: 'ADMIN' } }),
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(api.search),
  useRouter: () => ({ push: api.push }),
}));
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
  const idle = { isPending: false, error: null, reset: vi.fn() };
  const answer = (data: unknown) => ({ data, isLoading: false, isFetching: false, error: null });
  return {
    trpc: {
      useUtils: () => ({
        billing: {
          invalidate: api.invalidate,
          getPaymentMethods: { invalidate: api.invalidate },
          getWaitingPlanChange: {
            setData: (_input: unknown, data: unknown) => (api.waiting = data),
          },
        },
      }),
      billing: {
        getSubscription: {
          useQuery: () => ({ ...answer(api.subscription), refetch: api.invalidate }),
        },
        getPaymentMethods: { useQuery: () => answer([]) },
        listInvoices: { useQuery: () => answer({ invoices: [], total: 0, hasMore: false }) },
        getBillingInformation: { useQuery: () => answer(null) },
        getWaitingPlanChange: { useQuery: () => answer(api.waiting) },
        getEndedPlanChange: { useQuery: () => answer(api.ended) },
        getUsageMetrics: {
          useQuery: (_input: unknown, { enabled }: { enabled: boolean }) => ({
            ...answer(
              !enabled || api.people === null || api.isCounting
                ? undefined
                : { planLimits: { activeUsers: { current: api.people } } }
            ),
            isLoading: enabled && api.isCounting,
          }),
        },
        previewPause: { useQuery: () => answer(undefined) },
        pauseSubscription: { useMutation: () => ({ ...idle, mutate: vi.fn() }) },
        getUpcomingInvoice: { useQuery: () => api.bill() },
        previewPlanChange: {
          useQuery: (choice: unknown, { enabled }: { enabled: boolean }) => {
            if (enabled) api.asked.push(choice);
            const data = enabled && (!api.previewError || api.keepsOffer) ? api.offer : undefined;
            const error = enabled ? api.previewError : null;
            return { ...answer(data), isFetching: api.isFetching, error };
          },
        },
        updateSubscription: {
          useMutation: () => ({ ...idle, mutate: api.update, mutateAsync: api.update }),
        },
        finishPlanChange: { useMutation: () => ({ ...idle, mutateAsync: api.finish }) },
        keepPlan: { useMutation: () => ({ ...idle, error: api.keepError, mutate: api.keep }) },
        cancelSubscription: { useMutation: () => ({ ...idle, mutate: vi.fn() }) },
        updatePaymentMethod: { useMutation: () => ({ ...idle, mutateAsync: api.addCard }) },
        removePaymentMethod: { useMutation: () => ({ ...idle, mutateAsync: vi.fn() }) },
      },
    },
  };
});

import { BillingPortal } from '../billing-portal';
import { CancelFlow } from '../cancel-flow';
import { PaymentMethods } from '../payment-methods';
import { SubscriptionManager } from '../subscription-manager';
import { UpgradeFlow } from '../upgrade-flow';

/** What the server charges for the change, and what the page sends back with Confirm. */
const SHOWN = {
  ...{ amount: 19_900, currency: 'GBP', amountToday: 6_032 },
  ...{ prorationDate: 1_798_200_000, replaces: null, kind: 'now', at: null },
};
const TODAY = {
  ...SHOWN,
  ...{ credit: 0, fromCredit: 0, replacesPlanned: false, hasBackupCard: false },
};
const TO_ENTERPRISE = { planId: 'enterprise', billingCycle: 'monthly' };
/** What our server answers with: the message, and data beside it. */
const refusal = (message: string) => Object.assign(new Error(message), { data: { code: 'X' } });
const changed = { status: 'changed', subscription: {} };
const needsBank = { status: 'needs_approval', changeId: 'att_1', clientSecret: 'pi_1_secret' };

const backToBank = /go back to your bank's step/i;
const shown = vi.fn();
const user = userEvent.setup();
const press = (name: RegExp) => user.click(screen.getByRole('button', { name }));

/** Both pages, up to the moment the customer sees what they agree to. */
const pages: Array<[string, () => Promise<void>, () => void]> = [
  [
    'the Subscriptions page',
    async () => {
      render(<SubscriptionManager />);
      await press(/upgrade to enterprise/i);
    },
    () => expect(screen.getByText('Enterprise is your plan now.')).toBeInTheDocument(),
  ],
  [
    'the Upgrade page',
    async () => {
      api.search = 'plan=enterprise&cycle=monthly';
      render(<UpgradeFlow />);
    },
    () => expect(api.push).toHaveBeenCalledWith('/billing'),
  ],
];

beforeEach(() => {
  vi.resetAllMocks();
  Element.prototype.scrollIntoView = shown;
  api.invalidate.mockResolvedValue(undefined);
  api.createPaymentMethod.mockResolvedValue({ paymentMethod: { id: 'pm_typed' } });
  api.confirmCardPayment.mockResolvedValue({ paymentIntent: { status: 'succeeded' } });
  api.update.mockResolvedValue(changed);
  api.finish.mockResolvedValue(changed);
  api.bill.mockReturnValue({ data: { amountDue: 7_900, currency: 'GBP' }, error: null });
  Object.assign(api, { offer: TODAY, previewError: null, keepError: null, asked: [], search: '' });
  Object.assign(api, { waiting: null, ended: null, isFetching: false, people: 1 });
  Object.assign(api, { isCounting: false, keepsOffer: false });
  // Stripe's own price id, which no page can know: the server names the plan.
  api.subscription = {
    ...createMockSubscription({ priceId: 'price_1AbC', quantity: 1 }),
    ...{ planId: 'professional', billingCycle: 'monthly' },
  };
});

describe('a plan for fewer people than the workspace has', () => {
  it.each([
    [5, 0],
    [12, 1],
  ])('says what that means for them, and may be chosen: %d people', async (people, times) => {
    api.people = people;
    api.search = 'plan=starter&cycle=monthly';
    render(<UpgradeFlow />);
    const text =
      'Starter is for up to 5 people, and your workspace has 12. Everyone keeps access, but on that plan you cannot add anyone until there are fewer than 5.';
    expect(screen.queryAllByText(text)).toHaveLength(times);
    expect(screen.getByRole('button', { name: /confirm/i })).toBeEnabled();
  });
});

describe('the number of people before Confirm', () => {
  const open = () => {
    api.search = 'plan=starter&cycle=monthly';
    render(<UpgradeFlow />);
  };
  const confirmButton = () => screen.getByRole('button', { name: /confirm/i });

  it('is waited for', () => {
    api.isCounting = true;
    open();
    expect(screen.getByText('Checking how many people you have…')).toBeInTheDocument();
    expect(confirmButton()).toBeDisabled();
  });

  it('keeps nobody from the plan when it is not known, and the page says what may follow', async () => {
    api.people = null;
    open();
    expect(screen.getByText(/^We could not check how many people/)).toHaveTextContent(
      'We could not check how many people your workspace has. Starter is for up to 5. If you have more, everyone keeps access, but on that plan you cannot add anyone until there are fewer than 5.'
    );
    await press(/confirm/i);
    expect(api.update).toHaveBeenCalledOnce();
  });

  it('is not asked for a plan without a limit', async () => {
    Object.assign(api, { people: null, isCounting: true });
    render(<SubscriptionManager />);
    await press(/upgrade to enterprise/i);
    expect(screen.queryByText(/how many people/)).toBeNull();
    expect(confirmButton()).toBeEnabled();
  });
});

describe.each(pages)('a bigger plan on %s', (_name, open, expectDone) => {
  it('is confirmed at the price the server worked out', async () => {
    await open();
    expect(api.asked).toContainEqual(TO_ENTERPRISE);
    expect(screen.getByText('To pay today').parentElement).toHaveTextContent('£60.32');
    expect(screen.getByText(/after that you pay £199.00 a month/i)).toBeInTheDocument();
    await press(/confirm/i);
    expect(api.update).toHaveBeenCalledExactlyOnceWith({ ...TO_ENTERPRISE, expected: SHOWN });
    expectDone();
    expect(api.invalidate).toHaveBeenCalled();
  });

  it('cannot be confirmed before there is a price', async () => {
    api.previewError = { message: 'Stripe did not answer' };
    await open();
    expect(screen.getByRole('alert')).toHaveTextContent('Stripe did not answer');
    expect(screen.getByText('No amount can be shown right now.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /confirm/i })).toBeDisabled();
  });

  it('cannot be confirmed at an earlier price that is no longer shown', async () => {
    Object.assign(api, { previewError: { message: 'Stripe did not answer' }, keepsOffer: true });
    await open();
    expect(screen.getByText('No amount can be shown right now.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /confirm/i })).toBeDisabled();
  });

  it('says which card pays when the first is refused, before Confirm', async () => {
    api.offer = { ...TODAY, hasBackupCard: true, replacesPlanned: true, credit: 500 };
    await open();
    expect(screen.getByText(/your own default card for today's payment only/i)).toHaveTextContent(
      'The card on your plan stays for renewals.'
    );
    expect(screen.getByText(/replaces the change you had planned/i)).toBeInTheDocument();
    expect(screen.getByText(/£5.00 is left from your current plan/i)).toBeInTheDocument();
  });

  it.each([
    [1_000, 1],
    [0, 0],
  ])(
    'says what the credit pays, and that another plan may use it first: %d',
    async (fromCredit, times) => {
      api.offer = { ...TODAY, fromCredit };
      await open();
      expect(screen.getByText('To pay today').parentElement).toHaveTextContent('£60.32');
      const text =
        '£10.00 more comes from the credit of the person who pays for this plan. If another plan of theirs uses it first, their card pays that part.';
      expect(screen.queryAllByText(text)).toHaveLength(times);
    }
  );

  it('is on only after the bank approved the payment, in a window nothing covers', async () => {
    api.update.mockResolvedValue(needsBank);
    let approve = (_answer: object) => {};
    api.confirmCardPayment.mockReturnValue(new Promise((resolve) => (approve = resolve)));
    await open();
    await press(/confirm/i);
    expect(api.confirmCardPayment).toHaveBeenCalledWith('pi_1_secret');
    expect(screen.getByText(/your bank asks you to approve/i)).toBeInTheDocument();
    // The customer chose a plan far down the page, and sees the step all the same.
    expect(shown).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(api.finish).not.toHaveBeenCalled();
    await act(async () => approve({ paymentIntent: { status: 'succeeded' } }));
    expect(api.finish).toHaveBeenCalledExactlyOnceWith({ changeId: 'att_1', gaveUp: false });
    expectDone();
  });

  it('is off when Stripe says that it was not approved', async () => {
    api.update.mockResolvedValue(needsBank);
    api.confirmCardPayment.mockResolvedValue({ error: { message: 'no' } });
    api.finish.mockRejectedValue(refusal(PLAN_CHANGE_NOT_APPROVED_MESSAGE));
    await open();
    await press(/confirm/i);
    // The page never says that the customer gave up: what came of it is read from Stripe.
    expect(api.finish).toHaveBeenCalledExactlyOnceWith({ changeId: 'att_1', gaveUp: false });
    expect(await screen.findByRole('alert')).toHaveTextContent(PLAN_CHANGE_NOT_APPROVED_MESSAGE);
    expect(screen.queryByRole('button', { name: backToBank })).not.toBeInTheDocument();
    expect(api.push).not.toHaveBeenCalled();
  });

  describe('when the bank has not answered', () => {
    /** The window is gone, and Stripe says that the payment still waits. */
    async function leaveTheBank(window: () => Promise<unknown>) {
      api.update.mockResolvedValue(needsBank);
      api.confirmCardPayment.mockImplementationOnce(window);
      api.finish.mockResolvedValueOnce(needsBank);
      await open();
      await press(/confirm/i);
      expect(await screen.findByText(/still waits for your bank/i)).toBeInTheDocument();
    }

    it.each([
      ['the connection was lost', async () => ({ error: { message: 'lost' } })],
      ['its window breaks', () => Promise.reject(new Error('no window'))],
    ])('the payment stays open: %s', async (_case, window) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      await leaveTheBank(window);
      expect(api.finish).toHaveBeenCalledExactlyOnceWith({ changeId: 'att_1', gaveUp: false });
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(api.push).not.toHaveBeenCalled();
      log.mockRestore();
    });

    it('goes back to the same step, and is on once the bank approves', async () => {
      await leaveTheBank(async () => ({ error: { message: 'closed' } }));
      api.finish.mockResolvedValueOnce(needsBank);
      await press(backToBank);
      await waitFor(expectDone);
      expect(api.confirmCardPayment.mock.calls).toEqual([['pi_1_secret'], ['pi_1_secret']]);
      expect(api.finish.mock.calls).toEqual(
        Array.from({ length: 3 }, () => [{ changeId: 'att_1', gaveUp: false }])
      );
      expect(api.update).toHaveBeenCalledOnce();
    });

    it('is cancelled only by the press that says so', async () => {
      await leaveTheBank(async () => ({ error: { message: 'closed' } }));
      api.finish.mockResolvedValueOnce({ status: 'cancelled', subscription: {} });
      await user.dblClick(screen.getByRole('button', { name: /cancel this change/i }));
      expect(api.finish).toHaveBeenCalledTimes(2);
      expect(api.finish).toHaveBeenLastCalledWith({ changeId: 'att_1', gaveUp: true });
      expect(await screen.findByText(/the change was cancelled/i)).toBeInTheDocument();
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: backToBank })).not.toBeInTheDocument();
      expect(api.push).not.toHaveBeenCalled();
    });

    it('still waits when the connection was lost on the way back', async () => {
      api.update.mockResolvedValue(needsBank);
      api.finish.mockRejectedValue(new TypeError('Failed to fetch'));
      await open();
      await press(/confirm/i);
      expect(await screen.findByRole('alert')).toHaveTextContent(PAYMENT_UNCONFIRMED_MESSAGE);
      expect(screen.getByRole('button', { name: backToBank })).toBeEnabled();
    });
  });

  it('says that a plan set to end has to be resumed first', async () => {
    api.offer = { ...TODAY, isEnding: true };
    await open();
    expect(screen.getByRole('note')).toHaveTextContent(ENDING_BLOCKS_PLAN_CHANGE_MESSAGE);
    expect(screen.queryByText('To pay today')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /confirm/i })).toBeDisabled();
  });

  it('says that a trial goes on, and when the first bill comes', async () => {
    api.offer = { ...TODAY, amountToday: 0, trialEnd: '2027-01-08' };
    await open();
    expect(screen.getByText(/your trial goes on until 8 Jan 2027/i)).toHaveTextContent(
      'you pay £199.00 a month from then on.'
    );
  });

  it('offers nothing to press while the price is asked for again', async () => {
    api.update.mockRejectedValueOnce(refusal(PLAN_CHANGE_CARD_REFUSED_MESSAGE));
    api.invalidate.mockImplementation(async () => {
      api.isFetching = true;
    });
    await open();
    await press(/confirm/i);
    expect(await screen.findByRole('alert')).toHaveTextContent('did not go through');
    expect(screen.queryByRole('button', { name: /another card/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /^confirm/i })).toBeDisabled();
  });

  it('is on, and says so when the card that paid is still on the plan', async () => {
    api.update.mockResolvedValue({ ...changed, cardNotBack: true });
    await open();
    await press(/confirm/i);
    expect(await screen.findByText(/enterprise is your plan now/i)).toHaveTextContent(
      PLAN_CARD_NOT_BACK_MESSAGE
    );
    expect(api.push).not.toHaveBeenCalled();
  });

  it('can be paid with another card after a refusal', async () => {
    api.update.mockRejectedValueOnce(refusal(PLAN_CHANGE_CARD_REFUSED_MESSAGE));
    await open();
    await press(/confirm/i);
    expect(await screen.findByRole('alert')).toHaveTextContent('did not go through');
    await press(/pay with another card/i);
    expect(screen.getByText(/this card pays today's amount only/i)).toBeInTheDocument();
    await press(/pay with this card/i);
    await waitFor(() =>
      expect(api.update).toHaveBeenLastCalledWith({
        ...{ ...TO_ENTERPRISE, expected: SHOWN },
        // The card they typed is the one that is charged, and no other.
        ...{ paymentMethodId: 'pm_typed', otherCardFirst: true },
      })
    );
    await waitFor(expectDone);
  });

  describe('after the bank did not approve it, or its window was closed', () => {
    const otherCard = /pay with my other card/i;
    /** Up to the page's answer when Stripe has no approval. */
    async function bankSaysNo(hasBackupCard: boolean) {
      api.offer = { ...TODAY, hasBackupCard };
      api.update.mockResolvedValueOnce(needsBank);
      api.confirmCardPayment.mockResolvedValue({ error: { message: 'no' } });
      api.finish.mockRejectedValue(refusal(PLAN_CHANGE_NOT_APPROVED_MESSAGE));
      await open();
      await press(/confirm/i);
      expect(await screen.findByRole('alert')).toHaveTextContent(PLAN_CHANGE_NOT_APPROVED_MESSAGE);
      expect(api.update).toHaveBeenCalledOnce();
    }

    it('charges their own other card only when they press for it, at the amount shown', async () => {
      await bankSaysNo(true);
      expect(shown.mock.contexts).toContain(screen.getByRole('alert'));
      expect(screen.queryByText(/we charge your own default card/i)).not.toBeInTheDocument();
      const ways = screen.getByText(/pay the £60.32 for today with your other card/i);
      expect(ways).toHaveTextContent('The card on your plan stays for renewals.');
      // The window may only have been closed, so the same card can be tried again, too.
      expect(ways).toHaveTextContent('To try the card on your plan again, confirm once more.');
      const main = screen.getByRole('button', { name: /^confirm/i });
      expect(main).toBeEnabled();
      // One main way to pay. The other card is a plain choice below it.
      const other = screen.getByRole('button', { name: otherCard });
      expect(other).not.toHaveClass('bg-primary');
      expect(main.compareDocumentPosition(other)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
      let answer = (_value: unknown) => {};
      api.update.mockReturnValue(new Promise((resolve) => (answer = resolve)));
      await user.dblClick(screen.getByRole('button', { name: otherCard }));
      expect(api.update).toHaveBeenCalledTimes(2);
      expect(api.update).toHaveBeenLastCalledWith({
        ...{ ...TO_ENTERPRISE, expected: SHOWN },
        otherCardFirst: true,
      });
      await act(async () => answer(changed));
      expectDone();
    });

    it('does not offer their other card again once that one is refused too', async () => {
      await bankSaysNo(true);
      api.update.mockRejectedValueOnce(refusal(PLAN_CHANGE_CARD_REFUSED_MESSAGE));
      await press(otherCard);
      expect(await screen.findByRole('alert')).toHaveTextContent('did not go through');
      expect(screen.queryByRole('button', { name: otherCard })).not.toBeInTheDocument();
      await press(/type another card/i);
      expect(screen.getByRole('button', { name: /pay with this card/i })).toBeInTheDocument();
    });

    it('takes another card when the first one cannot be used', async () => {
      await bankSaysNo(true);
      api.update.mockRejectedValueOnce(refusal(PLAN_CHANGE_CARD_UNUSABLE_MESSAGE));
      await press(otherCard);
      const alert = await screen.findByRole('alert');
      expect(alert).toHaveTextContent(PLAN_CHANGE_CARD_UNUSABLE_MESSAGE);
      expect(alert).not.toHaveTextContent('did not go through');
      await press(/type another card/i);
      expect(screen.getByRole('button', { name: /pay with this card/i })).toBeInTheDocument();
    });

    it.each([true, false])('takes a card they type (has another one: %s)', async (hasOther) => {
      await bankSaysNo(hasOther);
      const own = screen.queryByRole('button', { name: otherCard });
      // Only somebody who has another card is told so.
      expect(own !== null).toBe(hasOther);
      await press(/type another card/i);
      await press(/pay with this card/i);
      await waitFor(() =>
        expect(api.update).toHaveBeenLastCalledWith({
          ...{ ...TO_ENTERPRISE, expected: SHOWN },
          ...{ paymentMethodId: 'pm_typed', otherCardFirst: true },
        })
      );
      await waitFor(expectDone);
    });

    it('stays with the other card when that one is refused, until Confirm is pressed', async () => {
      await bankSaysNo(false);
      api.update.mockRejectedValueOnce(refusal(PLAN_CHANGE_CARD_REFUSED_MESSAGE));
      await press(/type another card/i);
      await press(/pay with this card/i);
      await waitFor(() =>
        expect(screen.getAllByRole('alert')[0]).toHaveTextContent('did not go through')
      );
      expect(screen.getByRole('button', { name: /pay with this card/i })).toBeInTheDocument();
      // One way to pay at a time.
      expect(screen.queryByRole('button', { name: /^confirm/i })).not.toBeInTheDocument();
      await press(/^cancel$/i);
      await press(/^confirm/i);
      expect(api.update).toHaveBeenLastCalledWith({ ...TO_ENTERPRISE, expected: SHOWN });
    });

    it.each([
      ['an unclear answer', refusal(PAYMENT_UNCONFIRMED_MESSAGE)],
      ['a lost one', new TypeError('Failed to fetch')],
    ])('is not offered after %s', async (_case, unclear) => {
      api.offer = { ...TODAY, hasBackupCard: true };
      api.update.mockResolvedValue(needsBank);
      let decide = (_answer: object) => {};
      api.confirmCardPayment.mockReturnValue(new Promise((resolve) => (decide = resolve)));
      api.finish.mockRejectedValue(unclear);
      await open();
      await press(/confirm/i);
      // The bank's question is still open.
      expect(screen.queryByRole('button', { name: otherCard })).not.toBeInTheDocument();
      await act(async () => decide({ error: { message: 'no' } }));
      expect(await screen.findByRole('alert')).toHaveTextContent(PAYMENT_UNCONFIRMED_MESSAGE);
      expect(screen.queryByRole('button', { name: otherCard })).not.toBeInTheDocument();
    });
  });

  it('offers no other card when the card was not the problem', async () => {
    api.update.mockRejectedValue(refusal(PRICE_CHANGED_MESSAGE));
    await open();
    await press(/confirm/i);
    expect(await screen.findByRole('alert')).toHaveTextContent(PRICE_CHANGED_MESSAGE);
    expect(screen.queryByRole('button', { name: /another card/i })).not.toBeInTheDocument();
    // The price is asked for again, so that the customer sees the new one.
    expect(api.invalidate).toHaveBeenCalled();
  });

  it('says not to pay again when the answer got lost', async () => {
    api.update.mockRejectedValue(new TypeError('Failed to fetch'));
    await open();
    await press(/confirm/i);
    expect(await screen.findByRole('alert')).toHaveTextContent(PAYMENT_UNCONFIRMED_MESSAGE);
    expect(screen.queryByRole('button', { name: /another card/i })).not.toBeInTheDocument();
  });

  it('is sent once, however often Confirm is pressed', async () => {
    api.update.mockReturnValue(new Promise(() => {}));
    await open();
    const confirm = screen.getByRole('button', { name: /confirm/i });
    await user.dblClick(confirm);
    expect(api.update).toHaveBeenCalledOnce();
    expect(confirm).toBeDisabled();
  });
});

describe('a smaller plan', () => {
  const LATER = { ...TODAY, kind: 'later', amount: 2_900, amountToday: 0, at: '2027-01-31' };
  const planned = { planId: 'starter', billingCycle: 'monthly', quantity: 1, at: '2027-01-31' };

  it('costs nothing today and starts when the paid period ends', async () => {
    api.offer = LATER;
    api.update.mockResolvedValue({ status: 'planned', subscription: {} });
    render(<SubscriptionManager />);
    await press(/downgrade to starter/i);
    expect(screen.getByText('To pay today').parentElement).toHaveTextContent('£0.00');
    expect(screen.getByText(/your current plan stays until 31 Jan 2027/i)).toHaveTextContent(
      'After that you pay £29.00 a month.'
    );
    await press(/confirm downgrade/i);
    expect(
      screen.getByText('Starter starts at the end of the period you paid for.')
    ).toBeInTheDocument();
  });

  it('is not called a gain: its limits are what is left', async () => {
    api.offer = LATER;
    render(<SubscriptionManager />);
    await press(/downgrade to starter/i);
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('What Starter includes')).toBeInTheDocument();
    expect(dialog.getByText('Up to 5 users')).toBeInTheDocument();
    expect(dialog.queryByText(/gain/i)).not.toBeInTheDocument();
  });

  it('is not marked as new on the Upgrade page', () => {
    api.offer = LATER;
    api.search = 'plan=starter&cycle=monthly';
    render(<UpgradeFlow />);
    expect(screen.queryByText('New')).not.toBeInTheDocument();
    expect(screen.getAllByText('Included').length).toBeGreaterThan(0);
  });

  it.each([
    ['the Subscriptions page', () => <SubscriptionManager />],
    ['the billing page', () => <BillingPortal />],
  ])('is shown on %s with a way back', async (_name, page) => {
    api.subscription = { ...(api.subscription as object), plannedChange: planned };
    api.keepError = { message: 'It could not be removed.' };
    render(page());
    expect(
      screen.getByText(/your plan changes to Starter, paid by the month, on 31 Jan 2027/i)
    ).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('It could not be removed.');
    await press(/keep my plan/i);
    expect(api.keep).toHaveBeenCalledOnce();
  });
});

describe('a payment that waits for the bank, on a page loaded later', () => {
  const waiting = {
    ...{ changeId: 'att_7', isMine: true, startedBy: null },
    ...{ planId: 'enterprise', billingCycle: 'monthly' },
  };
  const everyPage: Array<[string, () => ReactElement, RegExp | null]> = [
    ['the billing page', () => <BillingPortal />, /your new plan is on/i],
    ['the Subscriptions page', () => <SubscriptionManager />, /enterprise is your plan now/i],
    ['the plan list', () => <UpgradeFlow />, null],
    ['the cancel page', () => <CancelFlow />, /your new plan is on/i],
  ];
  const ofAna = { ...waiting, isMine: false, startedBy: 'Ana Souza' };

  it.each(everyPage)('can be finished on %s', async (_name, page, done) => {
    api.waiting = waiting;
    api.finish.mockResolvedValueOnce({ ...needsBank, changeId: 'att_7' });
    render(page());
    await press(backToBank);
    expect(api.confirmCardPayment).toHaveBeenCalledExactlyOnceWith('pi_1_secret');
    expect(api.finish.mock.calls).toEqual([
      [{ changeId: 'att_7', gaveUp: false }],
      [{ changeId: 'att_7', gaveUp: false }],
    ]);
    if (done) expect(await screen.findByText(done)).toBeInTheDocument();
    else await waitFor(() => expect(api.push).toHaveBeenCalledWith('/billing'));
  });

  it('says on Billing when the card that paid is still on the plan', async () => {
    api.waiting = waiting;
    api.finish.mockResolvedValueOnce({ ...changed, cardNotBack: true });
    render(<BillingPortal />);
    await press(backToBank);
    expect(await screen.findByText(/your new plan is on/i)).toHaveTextContent(
      PLAN_CARD_NOT_BACK_MESSAGE
    );
  });

  it('opens no window when the bank has answered in the meantime', async () => {
    api.waiting = waiting;
    render(<BillingPortal />);
    await press(backToBank);
    expect(api.confirmCardPayment).not.toHaveBeenCalled();
    expect(await screen.findByText(/your new plan is on/i)).toBeInTheDocument();
  });

  it.each(everyPage)(
    'can be ended, and not finished, by a colleague on %s',
    async (_name, page) => {
      api.waiting = ofAna;
      api.finish.mockResolvedValueOnce({ status: 'cancelled', subscription: {} });
      render(page());
      expect(
        screen.getByText(
          /a payment for enterprise paid by the month, started by ana souza, is waiting for the bank. end it first to change the plan/i
        )
      ).toBeVisible();
      expect(screen.queryByRole('button', { name: backToBank })).not.toBeInTheDocument();
      await press(/end this payment/i);
      expect(api.finish).toHaveBeenCalledExactlyOnceWith({ changeId: 'att_7', gaveUp: true });
      expect(await screen.findByText(/the change was cancelled/i)).toBeInTheDocument();
    }
  );

  it('is said to be ended by a colleague, on the page that was open and on Billing', async () => {
    const byLima = 'Ana Lima ended this payment. Your plan has not changed.';
    api.waiting = waiting;
    api.finish.mockRejectedValue(refusal(byLima));
    const { unmount } = render(<SubscriptionManager />);
    await press(backToBank);
    expect(await screen.findByRole('alert')).toHaveTextContent(byLima);
    unmount();
    Object.assign(api, {
      waiting: null,
      ended: { by: 'Ana Lima', planId: 'enterprise', billingCycle: 'annual' },
    });
    render(<BillingPortal />);
    expect(
      screen.getByText(
        'Ana Lima ended your payment for Enterprise paid by the year. Your plan has not changed.'
      )
    ).toBeVisible();
  });

  it('keeps everyone from another change until it has ended', async () => {
    api.waiting = ofAna;
    api.search = 'plan=enterprise&cycle=monthly';
    render(<UpgradeFlow />);
    expect(screen.getByRole('button', { name: /confirm/i })).toBeDisabled();
  });
});

describe('the plan in use', () => {
  it('is named by the server, on every page', () => {
    render(<BillingPortal />);
    expect(screen.getByText('Professional')).toBeInTheDocument();
  });

  // Never worked out from the price list: seats, discounts and a planned change count too.
  it.each([
    ['as Stripe works it out', { data: { amountDue: 6_320, currency: 'GBP' } }, '£63.20'],
    ['when nobody can say it yet', { data: { amountDue: null, currency: 'GBP' } }, '--'],
    ['while it is asked for', {}, 'working it out'],
    ['when it cannot be read', { error: { message: 'x' } }, 'we could not read it'],
  ])('has a next bill, %s', (_case, bill, text) => {
    api.bill.mockReturnValue({ data: undefined, error: null, ...bill });
    render(<BillingPortal />);
    expect(screen.getByText(/amount due/i)).toHaveTextContent(text);
    if (!text.startsWith('£')) expect(screen.getByText(/amount due/i)).not.toHaveTextContent('£');
  });

  it('can be paid by the year instead of the month', async () => {
    render(<SubscriptionManager />);
    expect(screen.queryByRole('button', { name: /switch to/i })).not.toBeInTheDocument();
    await press(/annual/i);
    await press(/switch to yearly/i);
    expect(api.asked).toContainEqual({ planId: 'professional', billingCycle: 'annual' });
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText(/you keep professional/i)).toBeInTheDocument();
    await press(/confirm switch/i);
    expect(screen.getByText('You pay by the year now.')).toBeInTheDocument();
  });

  it('keeps its period until the customer chooses another', async () => {
    api.subscription = { ...(api.subscription as object), billingCycle: 'annual' };
    render(<SubscriptionManager />);
    await press(/upgrade to enterprise/i);
    expect(api.asked).toContainEqual({ planId: 'enterprise', billingCycle: 'annual' });
  });
});

describe('the first plan', () => {
  it.each([
    ['during the trial and after it', null],
    ['after the last plan has ended', { status: 'canceled' }],
  ])('is bought at checkout %s, and says so', async (_case, last) => {
    api.subscription = last && { ...(api.subscription as object), ...last };
    render(<SubscriptionManager />);
    if (!last) await press(/view plans/i);
    await press(/upgrade to professional/i);
    const dialog = within(screen.getByRole('dialog'));
    expect(dialog.getByText('£79.00/mo')).toBeInTheDocument();
    expect(dialog.getByText(/nothing is charged before that/i)).toBeInTheDocument();
    await press(/confirm/i);
    expect(api.push).toHaveBeenCalledWith('/billing/checkout?plan=professional&cycle=monthly');
    expect(api.asked).toEqual([]);
    expect(api.update).not.toHaveBeenCalled();
  });
});

describe('adding a card', () => {
  it('says inside the dialog why the card was not saved', async () => {
    api.addCard.mockRejectedValue(refusal('Your card was declined.'));
    render(<PaymentMethods />);
    await press(/add payment method/i);
    await press(/add card/i);
    const dialog = within(screen.getByRole('dialog'));
    expect(await dialog.findByRole('alert')).toHaveTextContent('Your card was declined.');
  });
});
