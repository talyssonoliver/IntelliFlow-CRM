/**
 * Send-survey dialog (MVP-012): the contact a survey goes to is always the one shown as chosen.
 * A new search or closing the dialog clears the choice, because a sent email cannot be recalled.
 * Names are invented.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const mockMutate = vi.fn();
const mockSearches: Array<string | undefined> = [];
const CONTACTS = [
  { id: 'c1', firstName: 'Mara', lastName: 'Quill', email: 'mara@example.invalid' },
  { id: 'c2', firstName: 'Orin', lastName: 'Vale', email: 'orin@example.invalid' },
];

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ feedbackSurvey: { getDashboardStats: { invalidate: vi.fn() } } }),
    feedbackSurvey: {
      // The server matches every word of a search against first name, last name or email.
      searchContacts: {
        useQuery: (input: { search?: string }) => {
          mockSearches.push(input.search);
          const words = (input.search ?? '').toLowerCase().split(/\s+/).filter(Boolean);
          return {
            isLoading: false,
            data: CONTACTS.filter((c) =>
              words.every((w) =>
                `${c.firstName} ${c.lastName} ${c.email}`.toLowerCase().includes(w)
              )
            ),
          };
        },
      },
      send: { useMutation: () => ({ mutate: mockMutate, isPending: false }) },
    },
  },
}));

const { SendSurveyDialog } = await import('../SendSurveyDialog');

function sendButton() {
  return screen.getByRole('button', { name: 'Send survey' });
}

describe('SendSurveyDialog', () => {
  beforeEach(() => mockMutate.mockClear());

  it('sends to the contact chosen on screen', () => {
    render(<SendSurveyDialog open onOpenChange={vi.fn()} />);
    expect(sendButton()).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Mara Quill/ }));
    fireEvent.click(sendButton());
    expect(mockMutate).toHaveBeenCalledWith({ contactId: 'c1', surveyType: 'NPS' });
  });

  it('finds a contact by the full name shown on screen', () => {
    render(<SendSurveyDialog open onOpenChange={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Contact'), { target: { value: ' Mara Quill ' } });
    expect(screen.getByRole('button', { name: /Mara Quill/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Orin Vale/ })).toBeNull();
    expect(mockSearches.at(-1)).toBe('Mara Quill');
  });

  it('clears the choice when a new search hides the chosen contact', () => {
    render(<SendSurveyDialog open onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /Mara Quill/ }));
    fireEvent.change(screen.getByLabelText('Contact'), { target: { value: 'Orin' } });
    expect(screen.queryByRole('button', { name: /Mara Quill/ })).toBeNull();
    expect(sendButton()).toBeDisabled();
    fireEvent.click(sendButton());
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('forgets the choice after Cancel, so reopening starts empty', () => {
    const onOpenChange = vi.fn();
    const { rerender } = render(<SendSurveyDialog open onOpenChange={onOpenChange} />);
    fireEvent.click(screen.getByRole('button', { name: /Mara Quill/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    rerender(<SendSurveyDialog open={false} onOpenChange={onOpenChange} />);
    rerender(<SendSurveyDialog open onOpenChange={onOpenChange} />);
    expect(sendButton()).toBeDisabled();
    expect(screen.getByRole('button', { name: /Mara Quill/ })).toHaveAttribute(
      'aria-pressed',
      'false'
    );
  });
});
