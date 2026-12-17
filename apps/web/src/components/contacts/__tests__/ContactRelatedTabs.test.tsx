// @vitest-environment jsdom
/**
 * ContactRelatedTabs tests (IFC-256)
 *
 * The dispatcher that normalises the contact's raw tickets/documents and renders
 * the active Contact 360 tab. Covers each tab branch, the "other tab" no-op, and
 * a null contact.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';

vi.mock('next/link', () => ({
  default: ({ children, href, ...props }: any) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

// The email list has its own tests; here it only shows what the contact page gave it.
vi.mock('@/components/email/EntityEmailsPanel', () => ({
  EntityEmailsPanel: ({
    entity,
    name,
    address,
  }: Readonly<{ entity: object; name: string; address?: string | null }>) => (
    <div data-testid="contact-emails-panel">{`${JSON.stringify(entity)}|${name}|${address ?? ''}`}</div>
  ),
}));

import { ContactRelatedTabs } from '../ContactRelatedTabs';

const contact = {
  tickets: [
    {
      id: 'tk-1',
      ticketNumber: 'T-00001',
      subject: 'Integration API question',
      status: 'OPEN',
      priority: 'HIGH',
      createdAt: '2025-01-10T09:00:00.000Z',
      resolvedAt: null,
    },
  ],
  documents: [
    {
      id: 'doc-1',
      name: 'Enterprise License Proposal',
      fileType: 'application/pdf',
      fileSize: 2_400_000,
      category: 'CONTRACT',
      createdAt: '2025-01-09T09:00:00.000Z',
    },
  ],
};

describe('ContactRelatedTabs', () => {
  it('renders the Tickets tab with normalised data when active', () => {
    render(
      <ContactRelatedTabs
        activeTab="tickets"
        contact={contact}
        timezone="UTC"
        contactId="contact-1"
      />
    );
    expect(screen.getByTestId('contact-tickets-tab')).toBeInTheDocument();
    expect(screen.getByText('Integration API question')).toBeInTheDocument();
    expect(screen.queryByTestId('contact-documents-tab')).not.toBeInTheDocument();
  });

  it('renders the Documents tab with normalised data when active', () => {
    render(
      <ContactRelatedTabs
        activeTab="documents"
        contact={contact}
        timezone="UTC"
        contactId="contact-1"
      />
    );
    expect(screen.getByTestId('contact-documents-tab')).toBeInTheDocument();
    expect(screen.getByText('Enterprise License Proposal')).toBeInTheDocument();
    expect(screen.queryByTestId('contact-tickets-tab')).not.toBeInTheDocument();
  });

  it("renders the contact's email list on the Emails tab (PG-084)", () => {
    render(
      <ContactRelatedTabs
        activeTab="emails"
        contact={contact}
        timezone="UTC"
        contactId="contact-1"
        contactName="Jane Smith"
        contactEmail="jane@example.invalid"
      />
    );
    expect(screen.getByTestId('contact-emails-panel')).toHaveTextContent(
      '{"contactId":"contact-1"}|Jane Smith|jane@example.invalid'
    );
  });

  it('names the contact generically when the page has no name for them', () => {
    render(<ContactRelatedTabs activeTab="emails" contact={null} timezone="UTC" contactId="c-2" />);
    expect(screen.getByTestId('contact-emails-panel')).toHaveTextContent('this contact');
  });

  it('renders nothing for any other tab', () => {
    const { container } = render(
      <ContactRelatedTabs
        activeTab="overview"
        contact={contact}
        timezone="UTC"
        contactId="contact-1"
      />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the empty state when the contact has no tickets (null contact)', () => {
    render(
      <ContactRelatedTabs activeTab="tickets" contact={null} timezone="UTC" contactId="contact-1" />
    );
    expect(screen.getByTestId('contact-tickets-empty')).toBeInTheDocument();
  });
});
