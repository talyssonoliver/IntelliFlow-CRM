/**
 * @vitest-environment jsdom
 * ForecastAccuracyCard (PG-079): closed months behind the accuracy figure, or the honest empty
 * state. Never a made-up number.
 */
import { describe, it, expect, vi } from 'vitest';
import * as React from 'react';
import { render, screen } from '@testing-library/react';

vi.mock('@intelliflow/ui', () => ({
  Card: ({ children, ...props }: Readonly<{ children: React.ReactNode }>) => (
    <div {...props}>{children}</div>
  ),
}));

import { ForecastAccuracyCard, type AccuracyRow } from '../forecast/ForecastAccuracyCard';

const money = (n: number) => `£${n.toLocaleString('en-GB')}`;

const rows: AccuracyRow[] = [
  { period: '2026-10', forecast: 12000, actual: 10000, errorPct: 20, adjusted: null },
  {
    period: '2026-11',
    forecast: 8000,
    actual: 10000,
    errorPct: -20,
    adjusted: { value: 9500, errorPct: -5 },
  },
];

describe('ForecastAccuracyCard', () => {
  it('renders nothing before a month has closed (the KPI carries the message)', () => {
    const { container } = render(<ForecastAccuracyCard accuracy={null} formatMoney={money} />);
    expect(container.innerHTML).toBe('');
  });

  it('lists each closed month: forecast, won and signed error', () => {
    render(
      <ForecastAccuracyCard
        accuracy={{ leadTime: 'thirtyDays', biasPct: 0, rows }}
        formatMoney={money}
      />
    );
    const october = screen.getByRole('row', { name: /Oct 2026/ });
    expect(october).toHaveTextContent('£12,000');
    expect(october).toHaveTextContent('£10,000');
    expect(october).toHaveTextContent('+20%');
    expect(screen.getByRole('row', { name: /Nov 2026/ })).toHaveTextContent('-20%');
  });

  it('says when part of a month was already won before the forecast was captured', () => {
    render(
      <ForecastAccuracyCard
        accuracy={{
          leadTime: 'first',
          biasPct: 0,
          rows: [
            {
              period: '2026-10-01',
              forecast: 15000,
              alreadyWon: 10000,
              actual: 15000,
              errorPct: 0,
              adjusted: null,
            },
          ],
        }}
        formatMoney={money}
      />
    );
    const october = screen.getByRole('row', { name: /Oct 2026/ });
    expect(october).toHaveTextContent('£15,000');
    expect(october).toHaveTextContent('incl. £10,000 already won');
  });

  it('adds no note when nothing was won before the capture', () => {
    render(
      <ForecastAccuracyCard
        accuracy={{ leadTime: 'first', biasPct: 0, rows }}
        formatMoney={money}
      />
    );
    expect(screen.queryByText(/already won/)).not.toBeInTheDocument();
  });

  it('names the lead time and which way the forecast leaned', () => {
    render(
      <ForecastAccuracyCard
        accuracy={{ leadTime: 'thirtyDays', biasPct: 12, rows }}
        formatMoney={money}
      />
    );
    expect(screen.getByText(/forecast 30 days before month end/)).toBeInTheDocument();
    expect(screen.getByText(/Ran 12% high overall/)).toBeInTheDocument();
  });

  it('shows the adjusted column only when some month was adjusted', () => {
    const { rerender } = render(
      <ForecastAccuracyCard
        accuracy={{ leadTime: 'first', biasPct: null, rows }}
        formatMoney={money}
      />
    );
    expect(screen.getByRole('columnheader', { name: 'Adjusted' })).toBeInTheDocument();
    expect(screen.getByRole('row', { name: /Nov 2026/ })).toHaveTextContent('£9,500 (-5%)');

    rerender(
      <ForecastAccuracyCard
        accuracy={{ leadTime: 'first', biasPct: null, rows: [rows[0]] }}
        formatMoney={money}
      />
    );
    expect(screen.queryByRole('columnheader', { name: 'Adjusted' })).not.toBeInTheDocument();
  });

  it('shows a dash when nothing was won, so there is no percentage', () => {
    render(
      <ForecastAccuracyCard
        accuracy={{
          leadTime: 'first',
          biasPct: null,
          rows: [{ period: '2026-09', forecast: 500, actual: 0, errorPct: null, adjusted: null }],
        }}
        formatMoney={money}
      />
    );
    expect(screen.getByRole('row', { name: /Sep/ })).toHaveTextContent('—');
  });

  it('labels every cell so the phone layout can stack a month without losing a column', () => {
    render(
      <ForecastAccuracyCard
        accuracy={{ leadTime: 'thirtyDays', biasPct: 0, rows }}
        formatMoney={money}
      />
    );
    const november = screen.getByRole('row', { name: /Nov 2026/ });
    const labels = Array.from(november.children).map((cell) => cell.getAttribute('data-label'));
    expect(labels).toEqual(['Month', 'Forecast', 'Adjusted', 'Won', 'Error']);
  });
});
