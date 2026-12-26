/** @vitest-environment jsdom */
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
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

const NOTE = /Sent in your workspace.s design, with your default signature/;
let body = '<p>First</p>';
function Host() {
  const [ordinary, setOrdinary] = useState(false);
  return (
    <ReplyDesignPreview
      draftId="em-1"
      getBodyHtml={() => body}
      ordinary={ordinary}
      onOrdinaryChange={setOrdinary}
    />
  );
}
const open = () => render(<Host />);

describe('the design of an Aurora reply in Compose (owner 25/12)', () => {
  beforeEach(() => {
    build.mockReset();
    body = '<p>First</p>';
  });

  it('shows the email built from the text now in the editor', async () => {
    build.mockImplementation(async ({ htmlBody }: { htmlBody: string }) => ({
      html: `<div>Designed ${htmlBody}</div>`,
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
    build.mockResolvedValueOnce({ html: null });
    const ordinary = open();
    await waitFor(() => expect(build).toHaveBeenCalledTimes(1));
    expect(ordinary.container).toBeEmptyDOMElement();
    ordinary.unmount();
    build.mockRejectedValueOnce(new Error('No procedure found'));
    const old = open();
    await waitFor(() => expect(build).toHaveBeenCalledTimes(2));
    expect(old.container).toBeEmptyDOMElement();
  });

  it('says how it goes out when sent as an ordinary email, and can go back to the design', async () => {
    build.mockResolvedValue({ html: '<p>x</p>' });
    open();
    fireEvent.click(await screen.findByRole('button', { name: 'Send as ordinary email' }));
    expect(screen.getByRole('status')).toHaveTextContent(/as written. No design or signature/);
    expect(screen.queryByRole('button', { name: 'Preview email' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Use the design' }));
    expect(screen.getByText(NOTE)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview email' })).toBeInTheDocument();
  });

  it('says so when the preview cannot be loaded, and can be asked again', async () => {
    build.mockResolvedValueOnce({ html: '<p>x</p>' }).mockRejectedValueOnce(new Error('down'));
    open();
    const ask = await screen.findByRole('button', { name: 'Preview email' });
    fireEvent.click(ask);
    expect(await screen.findByRole('alert')).toHaveTextContent('could not be loaded');
    build.mockResolvedValueOnce({ html: '<p>Back</p>' });
    fireEvent.click(ask);
    expect(await screen.findByTitle('The email as it will arrive')).toBeInTheDocument();
  });
});
