// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const m = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@/lib/api', () => ({ api: { emailTriage: { forLead: { useQuery: m.query } } } }));

import { EnquiryDetailsCard } from '../EnquiryDetailsCard';

const mail = {
  id: 'e1',
  subject: 'Rewire quote',
  confidence: 0.92,
  reason: 'asks for a quote',
};
const none = { work: null, address: null, postcode: null, when: null, budget: null, phone: null };

describe('EnquiryDetailsCard', () => {
  it('shows only the details the email stated, with the source email', () => {
    m.query.mockReturnValue({
      data: { mail, details: { ...none, work: 'kitchen rewire', phone: '07700 900123' } },
    });
    const onOpen = vi.fn();
    render(<EnquiryDetailsCard leadId="lead-1" enabled onOpenEmails={onOpen} />);
    expect(m.query).toHaveBeenCalledWith({ leadId: 'lead-1' }, { enabled: true });
    expect(screen.getByText('kitchen rewire')).toBeInTheDocument();
    expect(screen.getByText('07700 900123')).toBeInTheDocument();
    expect(screen.queryByText('Budget')).toBeNull();
    expect(screen.getByText(/92% sure it is an enquiry/)).toBeInTheDocument();
    expect(screen.getByText('Rewire quote')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open in Emails' }));
    expect(onOpen).toHaveBeenCalled();
  });

  it('says the email stated no details when none were read', () => {
    m.query.mockReturnValue({ data: { mail: { ...mail, confidence: null }, details: none } });
    render(<EnquiryDetailsCard leadId="lead-1" enabled />);
    expect(screen.getByText('The email does not state any job details.')).toBeInTheDocument();
  });

  it('renders nothing for a lead that did not come from a triaged email', () => {
    m.query.mockReturnValue({ data: null });
    const { container } = render(<EnquiryDetailsCard leadId="lead-1" enabled />);
    expect(container).toBeEmptyDOMElement();
  });
});
