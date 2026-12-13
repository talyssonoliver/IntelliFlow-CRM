/**
 * @vitest-environment jsdom
 *
 * Automatic-survey switches (MVP-012): both are OFF until the tenant turns them on, and a switch
 * saves the pair for the signed-in tenant. Names are invented.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const h = vi.hoisted(() => ({
  settings: { data: undefined as unknown },
  mutate: vi.fn(),
  invalidate: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ feedbackSurvey: { getSettings: { invalidate: h.invalidate } } }),
    feedbackSurvey: {
      getSettings: { useQuery: () => h.settings },
      updateSettings: { useMutation: () => ({ mutate: h.mutate, isPending: false }) },
    },
  },
}));

import { AutoSurveySettings } from '../AutoSurveySettings';

describe('AutoSurveySettings', () => {
  beforeEach(() => {
    h.mutate.mockClear();
    h.settings = { data: { autoSendOnDealWon: false, autoSendOnTicketResolved: false } };
  });

  it('shows both switches off for a tenant that has not enabled surveys', () => {
    render(<AutoSurveySettings />);
    expect(screen.getByRole('switch', { name: 'After a deal is won' })).not.toBeChecked();
    expect(
      screen.getByRole('switch', { name: 'After a ticket is resolved or closed' })
    ).not.toBeChecked();
    expect(screen.getByText(/Off until you turn it on/)).toBeInTheDocument();
  });

  it('saves the deal-won switch with the other one unchanged', () => {
    render(<AutoSurveySettings />);
    fireEvent.click(screen.getByRole('switch', { name: 'After a deal is won' }));
    expect(h.mutate).toHaveBeenCalledWith({
      autoSendOnDealWon: true,
      autoSendOnTicketResolved: false,
    });
  });

  it('saves the ticket switch turned back off', () => {
    h.settings = { data: { autoSendOnDealWon: true, autoSendOnTicketResolved: true } };
    render(<AutoSurveySettings />);
    fireEvent.click(screen.getByRole('switch', { name: 'After a ticket is resolved or closed' }));
    expect(h.mutate).toHaveBeenCalledWith({
      autoSendOnDealWon: true,
      autoSendOnTicketResolved: false,
    });
  });
});
