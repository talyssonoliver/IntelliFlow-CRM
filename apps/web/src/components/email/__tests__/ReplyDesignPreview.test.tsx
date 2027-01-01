/** @vitest-environment jsdom */
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const build = vi.hoisted(() => vi.fn());
vi.mock('@/lib/trpc', () => ({
  trpc: {
    replyDraft: {
      previewComposed: { useMutation: () => ({ mutateAsync: build, isPending: false }) },
    },
  },
}));

import { ReplyDesignPreview } from '../ReplyDesignPreview';

const NOTE = /Sent in your workspace.s design, with the default signature/;
let body = '<p>First</p>';
const onLook = vi.fn();
function Host({ disabled = false }: Readonly<{ disabled?: boolean }>) {
  return (
    <ReplyDesignPreview
      draftId="em-1"
      getBodyHtml={() => body}
      onLook={onLook}
      disabled={disabled}
    />
  );
}
const open = () => render(<Host />);

describe('the design of an Aurora reply in Compose (owner 25/12)', () => {
  beforeEach(() => {
    build.mockReset();
    onLook.mockReset();
    body = '<p>First</p>';
  });

  it('shows the email built from the text now in the editor', async () => {
    build.mockImplementation(async ({ htmlBody }: { htmlBody: string }) => ({
      html: `<div>Designed ${htmlBody}</div>`,
      signed: true,
    }));
    open();
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
    body = '<p>Changed since</p>';
    fireEvent.click(screen.getByRole('button', { name: 'Preview email' }));
    const frame = await screen.findByTitle('The email as it will arrive');
    expect(frame.getAttribute('srcdoc')).toContain('Changed since');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-scripts');
    expect(build).toHaveBeenLastCalledWith({
      emailDraftId: 'em-1',
      htmlBody: '<p>Changed since</p>',
    });
  });

  it('shows nothing for an ordinary draft, or on a server without the design', async () => {
    build.mockResolvedValueOnce({ html: null, signed: false, missing: false });
    const ordinary = open();
    await waitFor(() => expect(build).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(ordinary.container).toBeEmptyDOMElement());
    ordinary.unmount();
    build.mockRejectedValueOnce(new Error('No procedure found'));
    const old = open();
    await waitFor(() => expect(old.container).toBeEmptyDOMElement());
    expect(build).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(onLook).toHaveBeenLastCalledWith('none'));
  });

  it('says how it goes out when sent as an ordinary email, and can go back to the design', async () => {
    build.mockResolvedValue({ html: '<p>x</p>', signed: true });
    open();
    await screen.findByText(NOTE);
    fireEvent.click(screen.getByRole('button', { name: 'Send as ordinary email' }));
    expect(screen.getByRole('status')).toHaveTextContent(/as written. No design or signature/);
    expect(screen.queryByRole('button', { name: 'Preview email' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use the design' }));
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview email' })).toBeInTheDocument();
  });

  it('says so when the preview cannot be loaded, and can be asked again', async () => {
    build
      .mockResolvedValueOnce({ html: '<p>x</p>', signed: true })
      .mockRejectedValueOnce(new Error('down'));
    open();
    const ask = await screen.findByRole('button', { name: 'Preview email' });
    fireEvent.click(ask);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    await waitFor(() => expect(onLook).toHaveBeenLastCalledWith('undecided'));
    build.mockResolvedValueOnce({ html: '<p>Back</p>', signed: true });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByTitle('The email as it will arrive')).toBeInTheDocument();
    expect(onLook).toHaveBeenLastCalledWith('designed');
  });

  it('says it is checking, and holds the send, until the first answer', async () => {
    let answer: (value: object) => void = () => undefined;
    build.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    open();
    expect(screen.getByRole('status')).toHaveTextContent(/Checking how this email will look/);
    expect(onLook).toHaveBeenLastCalledWith('undecided');
    // A slow server never traps the person: an ordinary email can be chosen at once.
    expect(screen.getByRole('button', { name: 'Send as ordinary email' })).toBeEnabled();
    answer({ html: '<p>x</p>', signed: true });
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
    await waitFor(() => expect(onLook).toHaveBeenLastCalledWith('designed'));
  });

  it.each([
    ['Use the design', 'designed'],
    ['Send as ordinary email', 'ordinary'],
  ])(
    'holds the send when the first check fails, until the person picks "%s"',
    async (choice, look) => {
      build.mockRejectedValue(new Error('down'));
      open();
      expect(await screen.findByRole('alert')).toHaveTextContent(/choose how to send it/);
      await waitFor(() => expect(onLook).toHaveBeenLastCalledWith('undecided'));
      fireEvent.click(screen.getByRole('button', { name: choice }));
      expect(onLook).toHaveBeenLastCalledWith(look);
      expect(screen.queryByRole('alert')).toBeNull();
      // Nobody saw the mail: nothing is claimed about its signature.
      expect(screen.getByRole('status')).not.toHaveTextContent(/default signature/);
    }
  );

  it('does not promise a signature when the person has none', async () => {
    build.mockResolvedValue({ html: '<p>x</p>', signed: false });
    open();
    expect(await screen.findByText(/No default signature is set/)).toBeInTheDocument();
  });

  it('says so when the draft is gone by the time it is previewed', async () => {
    build
      .mockResolvedValueOnce({ html: '<p>x</p>', signed: true })
      .mockResolvedValueOnce({ html: null, signed: false, missing: true });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Preview email' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/draft was removed/);
    expect(screen.queryByTitle('The email as it will arrive')).toBeNull();
    await waitFor(() => expect(onLook).toHaveBeenLastCalledWith('undecided'));
    fireEvent.click(screen.getByRole('button', { name: 'Send as ordinary email' }));
    expect(onLook).toHaveBeenLastCalledWith('ordinary');
    expect(screen.queryByRole('button', { name: 'Use the design' })).toBeNull();
  });

  it.each([
    ['Use the design', 'designed'],
    ['Send as ordinary email', 'ordinary'],
  ])(
    'a retry that never answers holds nobody: "%s" still works, and a late answer changes nothing',
    async (choice, look) => {
      build.mockRejectedValueOnce(new Error('down'));
      open();
      const again = await screen.findByRole('button', { name: 'Try again' });
      let fail: (error: Error) => void = () => undefined;
      build.mockReturnValueOnce(new Promise((_resolve, reject) => (fail = reject)));
      fireEvent.click(again);
      // Still there for the keyboard, and one click asks once.
      expect(again).toBeEnabled();
      expect(again).toHaveAttribute('aria-disabled', 'true');
      fireEvent.click(again);
      expect(build).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole('button', { name: choice }));
      expect(onLook).toHaveBeenLastCalledWith(look);
      await act(async () => fail(new Error('late')));
      expect(onLook).toHaveBeenLastCalledWith(look);
      expect(screen.queryByRole('alert')).toBeNull();
    }
  );

  it('builds the mail again when the text changed while it was loading', async () => {
    build.mockResolvedValueOnce({ html: '<p>x</p>', signed: true });
    open();
    const ask = await screen.findByRole('button', { name: 'Preview email' });
    build.mockImplementation(async ({ htmlBody }: { htmlBody: string }) => {
      body = '<p>Typed meanwhile</p>';
      return { html: `<div>${htmlBody}</div>`, signed: true };
    });
    fireEvent.click(ask);
    const frame = await screen.findByTitle('The email as it will arrive');
    expect(frame.getAttribute('srcdoc')).toContain('Typed meanwhile');
    expect(build).toHaveBeenCalledTimes(3);
  });

  it('says so when the draft was already gone at the first check: never plain in silence', async () => {
    build.mockResolvedValueOnce({ html: null, signed: false, missing: true });
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent(/draft was removed/);
    expect(onLook).toHaveBeenLastCalledWith('undecided');
  });

  it('gives the keyboard back to "Preview email" when the preview closes', async () => {
    build.mockResolvedValue({ html: '<p>x</p>', signed: true });
    open();
    const ask = await screen.findByRole('button', { name: 'Preview email' });
    ask.focus();
    fireEvent.click(ask);
    const dialog = await screen.findByRole('dialog');
    // Not in the mail's frame, where Escape would not close it.
    await waitFor(() => expect(dialog).toHaveFocus());
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(ask).toHaveFocus());
  });

  it('keeps the keyboard\u2019s place when the button pressed goes away', async () => {
    build
      .mockResolvedValueOnce({ html: '<p>x</p>', signed: true })
      .mockResolvedValueOnce({ html: null, signed: false, missing: true });
    open();
    const ask = await screen.findByRole('button', { name: 'Preview email' });
    ask.focus();
    fireEvent.click(ask);
    const alert = await screen.findByRole('alert');
    await waitFor(() => expect(alert.parentElement).toHaveFocus());
    const ordinary = screen.getByRole('button', { name: 'Send as ordinary email' });
    ordinary.focus();
    fireEvent.click(ordinary);
    await waitFor(() => expect(screen.getByRole('status').parentElement).toHaveFocus());
  });

  it('opens nothing over a mail that is being sent meanwhile', async () => {
    build.mockResolvedValueOnce({ html: '<p>x</p>', signed: true });
    const { rerender } = open();
    const ask = await screen.findByRole('button', { name: 'Preview email' });
    let answer: (value: object) => void = () => undefined;
    build.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    fireEvent.click(ask);
    rerender(<Host disabled />);
    await act(async () => answer({ html: '<p>late</p>', signed: true, missing: false }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('cannot be changed while the mail is being sent', async () => {
    build.mockResolvedValue({ html: '<p>x</p>', signed: true });
    render(<Host disabled />);
    expect(await screen.findByText(NOTE)).toBeInTheDocument();
    for (const button of screen.getAllByRole('button')) expect(button).toBeDisabled();
  });
});
