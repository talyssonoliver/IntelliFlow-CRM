/**
 * @vitest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/components/billing', () => ({ BillingPortal: () => null }));

import BillingPage from '../page';

describe('the Billing page', () => {
  it('speaks of your plan, whichever that is', () => {
    render(<BillingPage />);
    expect(
      screen.getByText('Manage your plan, payment methods, and invoice history.')
    ).toBeInTheDocument();
  });
});
