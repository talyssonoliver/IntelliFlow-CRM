// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const nav = vi.hoisted(() => ({
  params: new URLSearchParams(),
  push: vi.fn(),
}));
const api = vi.hoisted(() => ({
  getEmail: vi.fn(),
  resolveDefault: vi.fn(),
  utils: {
    email: {
      listEmails: { invalidate: vi.fn(async () => undefined) },
      getUnreadCounts: { invalidate: vi.fn(async () => undefined) },
    },
  },
}));
const compose = vi.hoisted(() => vi.fn());

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: nav.push }),
  useSearchParams: () => nav.params,
}));
vi.mock('next/link', () => ({
  default: ({ children, href }: { children: React.ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => api.utils,
    email: { getEmail: { useQuery: api.getEmail } },
    emailSignatures: { resolveDefault: { useQuery: api.resolveDefault } },
  },
}));
vi.mock('@/components/email/EmailCompose', () => ({
  EmailCompose: (props: Record<string, unknown>) => {
    compose(props);
    return <div data-testid="compose" />;
  },
}));

import { ComposeClient } from '../_compose-client';

const draft = {
  id: 'draft-9',
  isDraft: true,
  to: [{ address: 'sam@client.example.invalid' }],
  cc: [{ address: 'cc@client.example.invalid' }],
  bcc: [],
  subject: 'Draft to finish',
  htmlBody: '<p>Half written</p>',
  threadId: 'thread-3',
};

const queryOf = (data: unknown, isLoading = false) => ({ data, isLoading });
const lastProps = () => compose.mock.calls.at(-1)?.[0] as Record<string, any>;

beforeEach(() => {
  vi.clearAllMocks();
  nav.params = new URLSearchParams();
  api.getEmail.mockReturnValue(queryOf(null));
  api.resolveDefault.mockReturnValue(queryOf({ html: '<p>Signature</p>' }));
});

describe('ComposeClient drafts', () => {
  it('opens a saved draft for editing, with no signature added', () => {
    nav.params = new URLSearchParams('draftId=draft-9');
    api.getEmail.mockReturnValue(queryOf(draft));
    render(<ComposeClient />);
    expect(screen.getByRole('heading', { name: 'Draft' })).toBeInTheDocument();
    expect(lastProps().initialDraft).toEqual({
      id: 'draft-9',
      to: ['sam@client.example.invalid'],
      cc: ['cc@client.example.invalid'],
      bcc: [],
      subject: 'Draft to finish',
      htmlBody: '<p>Half written</p>',
      threadId: 'thread-3',
    });
    expect(lastProps().initialSignatureHtml).toBeUndefined();
  });

  it.each([
    ['the server says it is Aurora’s', '', true, 'block'],
    ['the server says it is not', '&aurora=1', false, undefined],
    ['an old server, opened with Fill in and edit', '&aurora=1', undefined, 'block'],
    ['an old server, opened any other way', '', undefined, 'ask'],
  ])('gaps in brackets (owner 25/12): %s', (_case, mark, isAuroraReply, rule) => {
    nav.params = new URLSearchParams(`draftId=draft-9${mark}`);
    api.getEmail.mockImplementation((_input: unknown, options: { enabled: boolean }) =>
      queryOf(options.enabled ? { ...draft, isAuroraReply } : undefined)
    );
    render(<ComposeClient />);
    expect(lastProps().gapRule).toBe(rule);
    // Only the server's word opens the preview of the design.
    expect(lastProps().isAuroraReply).toBe(isAuroraReply === true);
  });

  it('offers no design for an agent\u2019s email that has none, and still blocks its gaps', () => {
    nav.params = new URLSearchParams('draftId=draft-9');
    api.getEmail.mockImplementation((_input: unknown, options: { enabled: boolean }) =>
      queryOf(
        options.enabled ? { ...draft, isAuroraReply: true, hasReplyDesign: false } : undefined
      )
    );
    render(<ComposeClient />);
    expect(lastProps().isAuroraReply).toBe(false);
    expect(lastProps().gapRule).toBe('block');
  });

  it('scrolls the whole page below lg, so a long email is not cut off (owner 25/12)', () => {
    nav.params = new URLSearchParams('draftId=draft-9');
    api.getEmail.mockReturnValue(queryOf(draft));
    const { container } = render(<ComposeClient />);
    expect(container.firstElementChild).toHaveClass('overflow-y-auto', 'lg:overflow-hidden');
  });

  it('blocks forwarding an unsent Aurora reply from the bin (owner 25/12)', () => {
    nav.params = new URLSearchParams('mode=forward&emailId=binned-1');
    api.getEmail.mockImplementation((_input: unknown, options: { enabled: boolean }) =>
      queryOf(
        options.enabled
          ? { ...draft, id: 'binned-1', isDraft: false, status: 'PENDING', isAuroraReply: true }
          : undefined
      )
    );
    render(<ComposeClient />);
    expect(lastProps().gapRule).toBe('block');
  });

  it('still blocks after a save and a reload: the address keeps the Aurora mark', () => {
    window.history.replaceState(null, '', '/email/compose?draftId=draft-9&aurora=1');
    nav.params = new URLSearchParams(window.location.search);
    api.getEmail.mockImplementation((_input: unknown, options: { enabled: boolean }) =>
      queryOf(options.enabled ? draft : undefined)
    );
    const { unmount } = render(<ComposeClient />);
    lastProps().onDraftSaved('draft-9');
    unmount();
    nav.params = new URLSearchParams(window.location.search);
    render(<ComposeClient />);
    expect(lastProps().gapRule).toBe('block');
  });

  it('waits for the draft before opening Compose, which reads it only once', () => {
    nav.params = new URLSearchParams('draftId=draft-9');
    api.getEmail.mockReturnValue(queryOf(undefined, true));
    render(<ComposeClient />);
    expect(screen.queryByTestId('compose')).not.toBeInTheDocument();
    expect(screen.getByText('Preparing your message…')).toBeInTheDocument();
  });

  it('never treats a sent email as a draft', () => {
    nav.params = new URLSearchParams('draftId=sent-1');
    api.getEmail.mockReturnValue(queryOf({ ...draft, id: 'sent-1', isDraft: false }));
    render(<ComposeClient />);
    expect(lastProps().initialDraft).toBeUndefined();
  });

  it('starts empty when the draft is gone', () => {
    nav.params = new URLSearchParams('draftId=missing');
    render(<ComposeClient />);
    expect(lastProps().initialDraft).toBeUndefined();
  });

  it('starts a new message when Compose is opened again from a draft', () => {
    nav.params = new URLSearchParams('draftId=draft-9');
    api.getEmail.mockImplementation((_input: unknown, options: { enabled: boolean }) =>
      queryOf(options.enabled ? draft : undefined)
    );
    const { rerender } = render(<ComposeClient />);
    expect(lastProps().initialDraft?.id).toBe('draft-9');
    const mounts = compose.mock.calls.length;
    nav.params = new URLSearchParams();
    rerender(<ComposeClient />);
    expect(compose.mock.calls.length).toBeGreaterThan(mounts);
    expect(lastProps().initialDraft).toBeUndefined();
    expect(api.getEmail.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
  });

  it('opens another draft when the address changes to it', () => {
    nav.params = new URLSearchParams('draftId=draft-9');
    api.getEmail.mockReturnValue(queryOf(draft));
    const { rerender } = render(<ComposeClient />);
    nav.params = new URLSearchParams('draftId=draft-2');
    rerender(<ComposeClient />);
    expect(api.getEmail.mock.calls.at(-1)?.[0]).toEqual({ emailId: 'draft-2' });
  });

  it('does not reload when saving a new draft adds its id to the URL', () => {
    window.history.replaceState(null, '', '/email/compose');
    const { rerender } = render(<ComposeClient />);
    expect(api.getEmail.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
    lastProps().onDraftSaved('draft-1');
    nav.params = new URLSearchParams('draftId=draft-1');
    rerender(<ComposeClient />);
    expect(api.getEmail.mock.calls.at(-1)?.[1]).toMatchObject({ enabled: false });
    expect(screen.getByTestId('compose')).toBeInTheDocument();
  });

  it('records the saved draft in this history entry, so Back returns to it', () => {
    window.history.replaceState(null, '', '/email/compose?mode=new');
    render(<ComposeClient />);
    lastProps().onDraftSaved('draft-1');
    expect(window.location.search).toBe('?mode=new&draftId=draft-1');
  });

  it('refreshes the lists when leaving, so a sent or saved draft shows correctly', () => {
    const { unmount } = render(<ComposeClient />);
    expect(api.utils.email.listEmails.invalidate).not.toHaveBeenCalled();
    unmount();
    expect(api.utils.email.listEmails.invalidate).toHaveBeenCalled();
    expect(api.utils.email.getUnreadCounts.invalidate).toHaveBeenCalled();
  });

  it('leaves through the router', () => {
    render(<ComposeClient />);
    lastProps().onLeave('/email/email-settings');
    expect(nav.push).toHaveBeenCalledWith('/email/email-settings');
  });
});
