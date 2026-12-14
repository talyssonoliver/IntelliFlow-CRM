/**
 * @vitest-environment jsdom
 * ForecastAdjustments (PG-079): system forecast next to the manual adjustment, and the form
 * managers use to record one.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';

const mutate = vi.fn();
const invalidate = vi.fn().mockResolvedValue(undefined);
let mutationOptions: {
  onSuccess?: () => Promise<void>;
  onError?: (e: { message: string }) => void;
} = {};
let isPending = false;

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ opportunity: { forecast: { invalidate } } }),
    opportunity: {
      recordForecastAdjustment: {
        useMutation: (options: typeof mutationOptions) => {
          mutationOptions = options;
          return { mutate, isPending };
        },
      },
    },
  },
}));

const toast = vi.fn();
vi.mock('@intelliflow/ui', () => ({
  Card: ({ children, ...props }: Readonly<{ children: React.ReactNode }>) => (
    <div {...props}>{children}</div>
  ),
  Button: ({
    children,
    ...props
  }: Readonly<{ children: React.ReactNode } & React.ButtonHTMLAttributes<HTMLButtonElement>>) => (
    <button {...props}>{children}</button>
  ),
  toast: (...args: unknown[]) => toast(...args),
}));

import { ForecastAdjustments, type PeriodForecastRow } from '../forecast/ForecastAdjustments';

const money = (n: number) => `£${n.toLocaleString('en-GB')}`;

const periods: PeriodForecastRow[] = [
  {
    period: '2026-12',
    systemForecast: 40000,
    committed: 25000,
    openDeals: 3,
    adjustment: {
      adjustedValue: 52000,
      reason: 'Renewal signed early',
      createdAt: '2026-12-10T09:00:00.000Z',
    },
  },
  { period: '2027-01', systemForecast: 10000, committed: 0, openDeals: 1, adjustment: null },
];

describe('ForecastAdjustments', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isPending = false;
  });

  it('renders nothing without months', () => {
    const { container } = render(
      <ForecastAdjustments periods={[]} canAdjust={false} formatMoney={money} />
    );
    expect(container.innerHTML).toBe('');
  });

  it('shows the system forecast next to the adjustment and its reason', () => {
    render(<ForecastAdjustments periods={periods} canAdjust={false} formatMoney={money} />);

    const december = screen.getByRole('row', { name: /Dec 2026/ });
    expect(december).toHaveTextContent('£40,000');
    expect(december).toHaveTextContent('£52,000');
    expect(december).toHaveTextContent('Renewal signed early');
    expect(december).toHaveTextContent('Recorded 10 Dec 2026');
    expect(december).toHaveTextContent('3 open deals');
  });

  it('says there is no adjustment for a month without one', () => {
    render(<ForecastAdjustments periods={periods} canAdjust={false} formatMoney={money} />);
    const january = screen.getByRole('row', { name: /Jan 2027/ });
    expect(january).toHaveTextContent('No adjustment');
    expect(january).toHaveTextContent('1 open deal');
  });

  it('hides the form from people who cannot adjust', () => {
    render(<ForecastAdjustments periods={periods} canAdjust={false} formatMoney={money} />);
    expect(screen.queryByRole('form', { name: 'Adjust forecast' })).not.toBeInTheDocument();
    expect(screen.getByText(/Managers and admins can adjust/)).toBeInTheDocument();
  });

  it('records an adjustment for the chosen month', () => {
    render(<ForecastAdjustments periods={periods} canAdjust={true} formatMoney={money} />);

    fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2027-01' } });
    fireEvent.change(screen.getByLabelText('Adjusted forecast'), { target: { value: '15000' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: '  Pilot extended  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record adjustment' }));

    expect(mutate).toHaveBeenCalledWith({
      period: '2027-01',
      adjustedValue: 15000,
      reason: 'Pilot extended',
    });
  });

  it('asks for a value before sending', () => {
    render(<ForecastAdjustments periods={periods} canAdjust={true} formatMoney={money} />);
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'because' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record adjustment' }));

    expect(screen.getByRole('alert')).toHaveTextContent(/enter the forecast you believe/i);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('refuses a negative value', () => {
    render(<ForecastAdjustments periods={periods} canAdjust={true} formatMoney={money} />);
    fireEvent.change(screen.getByLabelText('Adjusted forecast'), { target: { value: '-5' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'because' } });
    // The browser's own min=0 check would also stop a click; submit directly to reach ours.
    fireEvent.submit(screen.getByRole('form', { name: 'Adjust forecast' }));

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(mutate).not.toHaveBeenCalled();
  });

  it('asks for a reason before sending', () => {
    render(<ForecastAdjustments periods={periods} canAdjust={true} formatMoney={money} />);
    fireEvent.change(screen.getByLabelText('Adjusted forecast'), { target: { value: '100' } });
    fireEvent.click(screen.getByRole('button', { name: 'Record adjustment' }));

    expect(screen.getByRole('alert')).toHaveTextContent(/say why/i);
    expect(mutate).not.toHaveBeenCalled();
  });

  it('shows the server error, for example a refused permission', () => {
    render(<ForecastAdjustments periods={periods} canAdjust={true} formatMoney={money} />);
    React.act(() => mutationOptions.onError?.({ message: 'Insufficient permissions' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Insufficient permissions');
  });

  it('clears the form, says so and refreshes the forecast after a save', async () => {
    render(<ForecastAdjustments periods={periods} canAdjust={true} formatMoney={money} />);
    fireEvent.change(screen.getByLabelText('Adjusted forecast'), { target: { value: '100' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'because' } });

    await React.act(async () => {
      await mutationOptions.onSuccess?.();
    });

    expect(toast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Adjustment recorded' }));
    expect(invalidate).toHaveBeenCalled();
    expect(screen.getByLabelText('Adjusted forecast')).toHaveValue(null);
    expect(screen.getByLabelText('Reason')).toHaveValue('');
  });

  it('disables the button while saving', () => {
    isPending = true;
    render(<ForecastAdjustments periods={periods} canAdjust={true} formatMoney={money} />);
    expect(screen.getByRole('button', { name: 'Record adjustment' })).toBeDisabled();
  });

  describe('month rollover while the form is open', () => {
    const rolled: PeriodForecastRow[] = [
      { period: '2027-01', systemForecast: 10000, committed: 0, openDeals: 1, adjustment: null },
      { period: '2027-02', systemForecast: 0, committed: 0, openDeals: 0, adjustment: null },
    ];

    function rolloverWithDraft() {
      const view = render(
        <ForecastAdjustments periods={periods} canAdjust={true} formatMoney={money} />
      );
      fireEvent.change(screen.getByLabelText('Adjusted forecast'), { target: { value: '900' } });
      fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'december draft' } });
      view.rerender(<ForecastAdjustments periods={rolled} canAdjust={true} formatMoney={money} />);
      return view;
    }

    it('clears the draft and says the month has closed', () => {
      rolloverWithDraft();

      expect(screen.getByLabelText('Adjusted forecast')).toHaveValue(null);
      expect(screen.getByLabelText('Reason')).toHaveValue('');
      expect(screen.getByLabelText('Month')).toHaveValue('');
      expect(screen.getByRole('status')).toHaveTextContent(
        'December 2026 has closed. Pick a month and enter the adjustment again.'
      );
    });

    it('cannot send the old draft after the rollover', () => {
      rolloverWithDraft();

      fireEvent.submit(screen.getByRole('form', { name: 'Adjust forecast' }));
      expect(mutate).not.toHaveBeenCalled();
      expect(screen.getByRole('alert')).toHaveTextContent(/pick a month/i);
    });

    it('does not bring the old draft back once a month is picked', () => {
      rolloverWithDraft();

      fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2027-01' } });
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Adjusted forecast')).toHaveValue(null);
      expect(screen.getByLabelText('Reason')).toHaveValue('');

      fireEvent.change(screen.getByLabelText('Adjusted forecast'), { target: { value: '700' } });
      fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'new month' } });
      fireEvent.click(screen.getByRole('button', { name: 'Record adjustment' }));
      expect(mutate).toHaveBeenCalledWith({
        period: '2027-01',
        adjustedValue: 700,
        reason: 'new month',
      });
    });
  });

  it('keeps typing, the draft and the month untouched when there is no rollover', () => {
    const { rerender } = render(
      <ForecastAdjustments periods={periods} canAdjust={true} formatMoney={money} />
    );
    fireEvent.change(screen.getByLabelText('Adjusted forecast'), { target: { value: '900' } });
    fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'still december' } });
    rerender(<ForecastAdjustments periods={[...periods]} canAdjust={true} formatMoney={money} />);

    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Adjusted forecast')).toHaveValue(900);
    expect(screen.getByLabelText('Reason')).toHaveValue('still december');
    fireEvent.click(screen.getByRole('button', { name: 'Record adjustment' }));
    expect(mutate).toHaveBeenCalledWith({
      period: '2026-12',
      adjustedValue: 900,
      reason: 'still december',
    });
  });

  it('keeps the chosen month when it is still offered after the periods refresh', () => {
    const { rerender } = render(
      <ForecastAdjustments periods={periods} canAdjust={true} formatMoney={money} />
    );
    fireEvent.change(screen.getByLabelText('Month'), { target: { value: '2027-01' } });

    rerender(<ForecastAdjustments periods={[...periods]} canAdjust={true} formatMoney={money} />);

    expect(screen.getByLabelText('Month')).toHaveValue('2027-01');
  });

  it('labels every cell so the phone layout can stack a month without losing a column', () => {
    render(<ForecastAdjustments periods={periods} canAdjust={false} formatMoney={money} />);
    const row = screen.getAllByRole('row').find((r) => /Dec 2026/.test(r.textContent ?? ''));
    const labels = Array.from(row?.children ?? []).map((cell) => cell.getAttribute('data-label'));
    expect(labels).toEqual(['Month', 'System forecast', 'Adjusted', 'Reason']);
  });
});
