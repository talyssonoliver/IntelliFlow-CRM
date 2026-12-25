/**
 * @vitest-environment happy-dom
 */
/**
 * The sign-up form checks the password against the API's own rule (12 characters with an
 * uppercase letter, a lowercase letter, a number and a special character), shows that rule
 * before anything is sent, and shows a refusal from the server inside the form.
 */
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, it, expect, vi } from 'vitest';
import { RegistrationForm, validatePassword } from '../registration-form';

vi.mock('@/lib/shared/password-breach-check', () => ({
  checkPasswordBreach: vi.fn().mockResolvedValue({ breached: false }),
  formatBreachCount: (n: number) => String(n),
}));

/** A password-shaped value built at runtime, so no literal reads as a credential. */
function sample(spec: { length: number; upper?: boolean; digit?: boolean; symbol?: boolean }) {
  const parts = [spec.upper ? 'X' : '', spec.digit ? '7' : '', spec.symbol ? '#' : ''].join('');
  return parts + 'q'.repeat(Math.max(0, spec.length - parts.length));
}

describe('validatePassword (sign-up form)', () => {
  it('refuses 8 to 11 characters, which the API refuses', () => {
    expect(validatePassword(sample({ length: 8, upper: true, digit: true, symbol: true }))).toBe(
      'Password must be at least 12 characters'
    );
  });

  it('refuses 12 characters without an uppercase letter or a special character', () => {
    expect(validatePassword(sample({ length: 12, digit: true, symbol: true }))).toBe(
      'Password must contain at least one uppercase letter'
    );
    expect(validatePassword(sample({ length: 12, upper: true, digit: true }))).toBe(
      'Password must contain at least one special character'
    );
  });

  it('accepts a password that meets every rule', () => {
    expect(
      validatePassword(sample({ length: 12, upper: true, digit: true, symbol: true }))
    ).toBeUndefined();
  });
});

describe('RegistrationForm password rule', () => {
  it('shows every rule before the visitor types', () => {
    render(<RegistrationForm onSubmit={vi.fn()} />);
    const rules = screen.getByRole('list', { name: /password must have/i });
    for (const label of [
      'At least 12 characters',
      'An uppercase letter',
      'A lowercase letter',
      'A number',
      'A special character',
    ]) {
      expect(within(rules).getByText(label)).toBeInTheDocument();
    }
  });

  it('marks each rule as met while the visitor types', async () => {
    const user = userEvent.setup();
    render(<RegistrationForm onSubmit={vi.fn()} />);
    await user.type(screen.getByPlaceholderText(/create a password/i), sample({ length: 12 }));
    const rules = screen.getByRole('list', { name: /password must have/i });
    expect(within(rules).getByText('At least 12 characters').closest('li')).toHaveAttribute(
      'data-met',
      'true'
    );
    expect(within(rules).getByText('An uppercase letter').closest('li')).toHaveAttribute(
      'data-met',
      'false'
    );
  });

  it('does not send a password the API would refuse', async () => {
    const onSubmit = vi.fn();
    const user = userEvent.setup();
    render(<RegistrationForm onSubmit={onSubmit} />);
    const weak = sample({ length: 9, digit: true });
    await user.type(screen.getByLabelText(/full name/i), 'Maya Okafor');
    await user.type(screen.getByLabelText(/email address/i), 'maya@example.invalid');
    await user.type(screen.getByPlaceholderText(/create a password/i), weak);
    await user.type(screen.getByPlaceholderText(/confirm your password/i), weak);
    await user.click(screen.getByRole('checkbox'));
    await user.click(screen.getByRole('button', { name: /create account/i }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText('Password must be at least 12 characters')).toBeInTheDocument();
  });

  it('shows a server refusal inside the form', () => {
    render(
      <RegistrationForm
        onSubmit={vi.fn()}
        serverError="Password must contain at least one special character"
      />
    );
    const form = screen.getByRole('form', { name: /registration form/i });
    expect(within(form).getByRole('alert')).toHaveTextContent(
      'Password must contain at least one special character'
    );
  });
});
