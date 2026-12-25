/**
 * @vitest-environment happy-dom
 */
/**
 * The reset form shows the API's password rule before anything is sent, refuses what the API
 * refuses, and shows the server's own refusal in the form. Uses the real validation module.
 */
import { render, screen, within, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mutateAsync = vi.fn();
vi.mock('@/lib/trpc', () => ({
  trpc: { auth: { resetPassword: { useMutation: () => ({ mutateAsync }) } } },
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));

import { PasswordResetForm } from '../password-reset';

/** A password-shaped value built at runtime, so no literal reads as a credential. */
function sample(spec: { length: number; upper?: boolean; digit?: boolean; symbol?: boolean }) {
  const parts = [spec.upper ? 'X' : '', spec.digit ? '7' : '', spec.symbol ? '#' : ''].join('');
  return parts + 'q'.repeat(Math.max(0, spec.length - parts.length));
}

const TOKEN = 'reset-token-' + 'y'.repeat(24);

async function fillAndSubmit(value: string) {
  const user = userEvent.setup();
  await user.type(screen.getByPlaceholderText('Enter new password'), value);
  await user.type(screen.getByPlaceholderText('Confirm new password'), value);
  await user.click(screen.getByRole('button', { name: /reset password/i }));
}

describe('PasswordResetForm password rule', () => {
  beforeEach(() => {
    mutateAsync.mockReset();
  });

  it('shows every rule before the visitor types', () => {
    render(<PasswordResetForm token={TOKEN} />);
    const rules = screen.getByRole('list', { name: /password must have/i });
    expect(within(rules).getAllByRole('listitem')).toHaveLength(5);
    expect(within(rules).getByText('A special character')).toBeInTheDocument();
  });

  it('does not send 12 characters without a special character', async () => {
    render(<PasswordResetForm token={TOKEN} />);
    await fillAndSubmit(sample({ length: 12, upper: true, digit: true }));
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(
      screen.getByText('Password must contain at least one special character')
    ).toBeInTheDocument();
  });

  it("shows the server's password refusal in the form", async () => {
    mutateAsync.mockRejectedValue({
      message: 'Validation failed',
      data: {
        code: 'BAD_REQUEST',
        zodError: {
          formErrors: [],
          fieldErrors: { password: ['Password must contain at least one number'] },
        },
      },
    });
    render(<PasswordResetForm token={TOKEN} />);
    await fillAndSubmit(sample({ length: 12, upper: true, digit: true, symbol: true }));
    await waitFor(() =>
      expect(screen.getByText('Password must contain at least one number')).toBeInTheDocument()
    );
    expect(screen.queryByText('Failed to reset password. Please try again.')).toBeNull();
  });
});
