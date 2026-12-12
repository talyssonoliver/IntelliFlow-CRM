// @vitest-environment jsdom
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';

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

  it('is a named region whose heading names it, and the details are a description list', () => {
    m.query.mockReturnValue({ data: { mail, details: { ...none, work: 'kitchen rewire' } } });
    render(<EnquiryDetailsCard leadId="lead-1" enabled />);
    const region = screen.getByRole('region', { name: 'Enquiry details' });
    expect(screen.getByTestId('enquiry-details-card')).toContainElement(region);
    expect(
      within(region).getByRole('heading', { level: 3, name: 'Enquiry details' })
    ).toBeInTheDocument();
    expect(region.querySelector('dl dt')).toHaveTextContent('Work');
    expect(region.querySelector('dl dd')).toHaveTextContent('kitchen rewire');
  });

  it('has an Open in Emails control that is a real button with a target of at least 24px', () => {
    m.query.mockReturnValue({ data: { mail, details: none } });
    render(<EnquiryDetailsCard leadId="lead-1" enabled onOpenEmails={() => undefined} />);
    const button = screen.getByRole('button', { name: 'Open in Emails' });
    expect(button).toHaveClass('min-h-6');
    expect(button).toHaveClass('underline');
  });

  it('does not rely on the grey-500 text that fails contrast on the dark card', () => {
    m.query.mockReturnValue({ data: { mail, details: { ...none, work: 'x' } } });
    render(<EnquiryDetailsCard leadId="lead-1" enabled onOpenEmails={() => undefined} />);
    const html = screen.getByTestId('enquiry-details-card').innerHTML;
    expect(html).not.toContain('text-slate-500');
    expect(html).not.toContain('#2a78f6');
  });
});
