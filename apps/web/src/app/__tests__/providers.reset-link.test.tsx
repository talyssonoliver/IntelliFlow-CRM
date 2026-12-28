/**
 * @vitest-environment happy-dom
 *
 * A refused password reset must stay on the page, so the person can read that the link expired.
 * Real query client and real form. The suite stubs tRPC, so the two calls below are plain
 * mutations with the key that tRPC gives them: [['auth', 'resetPassword']].
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';

vi.mock('@/lib/trpc', async () => {
  const { useMutation } = await import('@tanstack/react-query');
  const refused = (name: string) => ({
    useMutation: () =>
      useMutation({
        mutationKey: [['auth', name]],
        mutationFn: async () => {
          throw Object.assign(new Error('refused'), { data: { code: 'UNAUTHORIZED' } });
        },
      }),
  });
  return {
    trpc: {
      Provider: ({ children }: Readonly<{ children: React.ReactNode }>) => <>{children}</>,
      createClient: () => ({}),
      auth: { resetPassword: refused('resetPassword'), logout: refused('logout') },
    },
  };
});
vi.mock('@/providers/TimezoneProvider', () => ({
  TimezoneProvider: ({ children }: Readonly<{ children: React.ReactNode }>) => <>{children}</>,
}));
vi.mock('@/lib/cases/reminders-context', () => ({
  RemindersProvider: ({ children }: Readonly<{ children: React.ReactNode }>) => <>{children}</>,
}));
vi.mock('@trpc/client', () => ({
  httpBatchLink: vi.fn(),
  splitLink: vi.fn(),
  createWSClient: vi.fn(() => null),
  wsLink: vi.fn(),
}));

import { trpc } from '@/lib/trpc';
import { PasswordResetForm } from '@/components/shared/password-reset';
import { Providers } from '../providers';

function OtherCall() {
  const logout = trpc.auth.logout.useMutation();
  return <button onClick={() => logout.mutate()}>other call</button>;
}

describe('Providers: a refused password reset', () => {
  let location: { pathname: string; href: string };

  beforeEach(() => {
    location = { pathname: '/reset-password/token', href: '/reset-password/token' };
    vi.stubGlobal('location', location);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows that the link has expired and does not go to sign-in', async () => {
    render(
      <Providers>
        <PasswordResetForm token="link-token" />
      </Providers>
    );
    const typed = `Aa1!${'x'.repeat(12)}`;
    fireEvent.change(screen.getByLabelText('New password'), { target: { value: typed } });
    fireEvent.change(screen.getByLabelText('Confirm new password'), {
      target: { value: typed },
    });
    fireEvent.click(screen.getByRole('button', { name: /reset password/i }));

    expect(await screen.findByText(/reset link has expired or is invalid/i)).toBeInTheDocument();
    expect(location.href).toBe('/reset-password/token');
  });

  it('still goes to sign-in when any other call is refused', async () => {
    render(
      <Providers>
        <OtherCall />
      </Providers>
    );
    fireEvent.click(screen.getByText('other call'));

    await waitFor(() => expect(location.href).toBe('/login'));
  });
});
