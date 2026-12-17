import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

// The panel has its own tests; here it only shows what the lead page gave it.
vi.mock('@/components/email/EntityEmailsPanel', () => ({
  EntityEmailsPanel: ({
    entity,
    name,
    address,
    timezone,
    onOpenActivity,
    children,
  }: Readonly<{
    entity: object;
    name: string;
    address?: string | null;
    timezone: string;
    onOpenActivity?: (id: string) => void;
    children?: React.ReactNode;
  }>) => (
    <div data-testid="panel">
      <span data-testid="entity">{JSON.stringify(entity)}</span>
      <span data-testid="name">{name}</span>
      <span data-testid="address">{address ?? 'none'}</span>
      <span data-testid="tz">{timezone}</span>
      <button type="button" onClick={() => onOpenActivity?.('act-1')}>
        open
      </button>
      {children}
    </div>
  ),
}));

// The drafted-replies panel has its own tests; here it only shows which lead it was given.
vi.mock('@/components/contacts/ReplyDraftsPanel', () => ({
  ReplyDraftsPanel: ({ leadId }: Readonly<{ leadId?: string }>) => (
    <div data-testid="reply-drafts-for-lead">{leadId}</div>
  ),
}));

import { LeadEmailsTab } from '../LeadEmailsTab';

describe('LeadEmailsTab (PG-084)', () => {
  it('lists the mail of this lead, to their address, in their timezone', () => {
    render(
      <LeadEmailsTab
        leadId="lead-1"
        leadName="Ada Lovelace"
        timezone="Europe/London"
        leadEmail="ada@example.invalid"
        onOpenActivity={vi.fn()}
      />
    );
    expect(screen.getByTestId('entity')).toHaveTextContent('{"leadId":"lead-1"}');
    expect(screen.getByTestId('name')).toHaveTextContent('Ada Lovelace');
    expect(screen.getByTestId('address')).toHaveTextContent('ada@example.invalid');
    expect(screen.getByTestId('tz')).toHaveTextContent('Europe/London');
  });

  it('hands the timeline opener to the list', () => {
    const onOpenActivity = vi.fn();
    render(
      <LeadEmailsTab
        leadId="lead-1"
        leadName="Ada"
        timezone="UTC"
        leadEmail={null}
        onOpenActivity={onOpenActivity}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'open' }));
    expect(onOpenActivity).toHaveBeenCalledWith('act-1');
  });

  it('shows the replies Aurora drafted to this lead above the emails (MVP-012)', () => {
    render(
      <LeadEmailsTab
        leadId="lead-1"
        leadName="Ada"
        timezone="UTC"
        leadEmail={null}
        onOpenActivity={vi.fn()}
      />
    );
    expect(screen.getByTestId('reply-drafts-for-lead')).toHaveTextContent('lead-1');
    expect(screen.getByTestId('address')).toHaveTextContent('none');
  });
});
