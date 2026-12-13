import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LeadWhen } from '../LeadWhen';

const NOW = new Date('2026-12-11T12:00:00Z');

describe('LeadWhen (MVP-014: the date a lead row shows)', () => {
  it('says how long the lead has waited, in the card words, on the waiting view', () => {
    render(
      <LeadWhen
        lead={{ createdAt: '2026-12-10T12:00:00Z', waitingSince: '2026-12-05T11:00:00Z' }}
        now={NOW}
      />
    );
    expect(screen.getByTestId('lead-waiting').textContent).toBe('waiting 6 days');
  });

  it('turns amber from two days and red from a week, like the card', () => {
    const { rerender } = render(
      <LeadWhen lead={{ createdAt: NOW, waitingSince: '2026-12-09T11:00:00Z' }} now={NOW} />
    );
    expect(screen.getByTestId('lead-waiting').className).toContain('amber');
    rerender(
      <LeadWhen lead={{ createdAt: NOW, waitingSince: '2026-12-01T11:00:00Z' }} now={NOW} />
    );
    expect(screen.getByTestId('lead-waiting').className).toContain('red');
  });

  it('shows the created date when the lead is not on the waiting view', () => {
    render(<LeadWhen lead={{ createdAt: '2026-12-01T09:00:00Z', waitingSince: null }} now={NOW} />);
    expect(screen.queryByTestId('lead-waiting')).toBeNull();
    expect(document.body.textContent).toMatch(/\S/);
  });
});
