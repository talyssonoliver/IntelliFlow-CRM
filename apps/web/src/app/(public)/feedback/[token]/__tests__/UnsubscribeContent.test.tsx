/**
 * @vitest-environment jsdom
 *
 * MVP-012 - the unsubscribe screen behind the link in a survey email. Opening the link changes
 * nothing (mail scanners open links); only the button does.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({
  unsubscribe: { mutateAsync: vi.fn(), isPending: false },
}));

vi.mock('@/lib/trpc', () => ({
  trpc: { publicSurvey: { unsubscribe: { useMutation: () => h.unsubscribe } } },
}));

import UnsubscribeContent from '../UnsubscribeContent';
import FeedbackAnswerPage from '../page';

const TOKEN = 'u'.repeat(43);

describe('UnsubscribeContent', () => {
  beforeEach(() => h.unsubscribe.mutateAsync.mockReset());

  it('does nothing until the button is pressed, then confirms', async () => {
    h.unsubscribe.mutateAsync.mockResolvedValue({ status: 'ok' });
    render(<UnsubscribeContent token={TOKEN} />);
    expect(h.unsubscribe.mutateAsync).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Stop survey emails' }));
    await waitFor(() => expect(h.unsubscribe.mutateAsync).toHaveBeenCalledWith({ token: TOKEN }));
    expect(await screen.findByText(/You will not get any more survey emails/)).toBeInTheDocument();
  });

  it('says so when the link is not valid', async () => {
    h.unsubscribe.mutateAsync.mockResolvedValue({ status: 'invalid' });
    render(<UnsubscribeContent token={TOKEN} />);
    fireEvent.click(screen.getByRole('button', { name: 'Stop survey emails' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('not valid');
  });

  it('the answer page opens the unsubscribe screen for ?unsubscribe=1 and the survey otherwise', async () => {
    const withFlag = await FeedbackAnswerPage({
      params: Promise.resolve({ token: TOKEN }),
      searchParams: Promise.resolve({ unsubscribe: '1' }),
    });
    expect(withFlag.type).toBe(UnsubscribeContent);
    const without = await FeedbackAnswerPage({
      params: Promise.resolve({ token: TOKEN }),
      searchParams: Promise.resolve({}),
    });
    expect(without.type).not.toBe(UnsubscribeContent);
  });
});
