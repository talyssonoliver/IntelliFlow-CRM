/**
 * @vitest-environment jsdom
 * DealFilesCard (PG-074): lists the deal's real files and uploads new ones through the API.
 */
import * as React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

const mockMutate = vi.fn();
const mockInvalidateFiles = vi.fn();
const mockToast = vi.fn();
let capturedConfig: {
  onSuccess?: () => unknown;
  onError?: (err: { message: string }) => void;
  onSettled?: () => void;
} = {};
let pending = false;
const mockRefetch = vi.fn();
const filesQuery: { data: unknown; isLoading: boolean; isError: boolean; refetch: () => void } = {
  data: [],
  isLoading: false,
  isError: false,
  refetch: mockRefetch,
};

vi.mock('@/lib/api', () => ({
  api: {
    opportunity: {
      listFiles: { useQuery: () => filesQuery },
      attachFile: {
        useMutation: (config: typeof capturedConfig) => {
          capturedConfig = config;
          return { mutate: mockMutate, isPending: pending };
        },
      },
    },
    useUtils: () => ({ opportunity: { listFiles: { invalidate: mockInvalidateFiles } } }),
  },
}));

vi.mock('@/providers/TimezoneProvider', () => ({
  useTimezoneContext: () => ({ timezone: 'UTC' }),
}));

vi.mock('@intelliflow/ui', () => ({
  toast: (args: unknown) => mockToast(args),
  Card: ({ children }: Record<string, unknown>) => <div>{children as React.ReactNode}</div>,
  Skeleton: () => <div data-testid="skeleton" />,
  EmptyState: ({ entity }: Record<string, unknown>) => (
    <p data-testid="empty-state">No {entity as string} yet</p>
  ),
}));

import { DealFilesCard } from '../DealFilesCard';

const fileInput = () => screen.getByTestId('deal-file-input') as HTMLInputElement;

function pick(file: File) {
  fireEvent.change(fileInput(), { target: { files: [file] } });
}

describe('DealFilesCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    pending = false;
    capturedConfig = {};
    filesQuery.data = [];
    filesQuery.isLoading = false;
    filesQuery.isError = false;
  });

  it('shows the empty state when the deal has no files', () => {
    render(<DealFilesCard dealId="deal-1" />);
    expect(screen.getByTestId('empty-state')).toHaveTextContent('files');
  });

  it('says the files could not be loaded, instead of "No files attached", and can retry', () => {
    filesQuery.data = undefined;
    filesQuery.isError = true;
    render(<DealFilesCard dealId="deal-1" />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load the files.');
    expect(screen.queryByTestId('empty-state')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mockRefetch).toHaveBeenCalled();
  });

  it('shows skeletons while loading', () => {
    filesQuery.isLoading = true;
    render(<DealFilesCard dealId="deal-1" />);
    expect(screen.getAllByTestId('skeleton').length).toBeGreaterThan(0);
  });

  const storedFile = {
    id: 'f1',
    name: 'proposal.pdf',
    size: '2.4 MB',
    url: '/documents/doc-1',
    uploadedAt: '2026-12-01T10:00:00.000Z',
  };

  it('lists each stored file with its size and an Open link', () => {
    filesQuery.data = [
      storedFile,
      {
        id: 'f2',
        name: 'notes.txt',
        size: '1.0 KB',
        url: null,
        uploadedAt: '2026-12-02T10:00:00Z',
      },
    ];
    render(<DealFilesCard dealId="deal-1" />);
    expect(screen.getByText('proposal.pdf')).toBeInTheDocument();
    expect(screen.getByText(/2\.4 MB/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open proposal\.pdf/ })).toBeInTheDocument();
    // A file with no stored address is listed but has nothing to open.
    expect(screen.getByText('notes.txt')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Open notes\.txt/ })).toBeNull();
  });

  it('opens a file with a real link to the deal-scoped endpoint, not a script-opened tab', () => {
    filesQuery.data = [storedFile];
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    render(<DealFilesCard dealId="deal-1" />);

    const link = screen.getByRole('link', { name: /Open proposal\.pdf/ });

    // a plain link keeps the click's user activation: no pop-up blocker, nothing to await
    expect(link).toHaveAttribute('href', '/api/deals/deal-1/files/f1');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    fireEvent.click(link);
    expect(open).not.toHaveBeenCalled();
    open.mockRestore();
  });

  it('keeps the cached files and shows the error with Try again when a refresh fails', () => {
    filesQuery.data = [storedFile];
    filesQuery.isError = true;
    render(<DealFilesCard dealId="deal-1" />);
    expect(screen.getByText('proposal.pdf')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load the files.');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(mockRefetch).toHaveBeenCalled();
  });

  it('opens the file picker from the upload button', () => {
    render(<DealFilesCard dealId="deal-1" />);
    const click = vi.spyOn(fileInput(), 'click');
    fireEvent.click(screen.getByRole('button', { name: 'Upload file' }));
    expect(click).toHaveBeenCalled();
  });

  it('sends the chosen file as base64 to opportunity.attachFile', async () => {
    render(<DealFilesCard dealId="deal-1" />);
    pick(new File(['hello'], 'hello.txt', { type: 'text/plain' }));
    await waitFor(() => expect(mockMutate).toHaveBeenCalled());
    expect(mockMutate).toHaveBeenCalledWith({
      opportunityId: 'deal-1',
      filename: 'hello.txt',
      mimeType: 'text/plain',
      content: Buffer.from('hello').toString('base64'),
    });
  });

  it('falls back to a generic type when the browser gives none', async () => {
    render(<DealFilesCard dealId="deal-1" />);
    pick(new File(['x'], 'data.bin'));
    await waitFor(() => expect(mockMutate).toHaveBeenCalled());
    expect(mockMutate.mock.calls[0][0].mimeType).toBe('application/octet-stream');
  });

  it('refuses a file over 10 MB without calling the API', async () => {
    render(<DealFilesCard dealId="deal-1" />);
    const big = new File(['x'], 'big.bin');
    Object.defineProperty(big, 'size', { value: 10 * 1024 * 1024 + 1 });
    pick(big);
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({ variant: 'destructive', title: 'File is too large' })
    );
    expect(mockMutate).not.toHaveBeenCalled();
  });

  it('on success refreshes the list and confirms', async () => {
    render(<DealFilesCard dealId="deal-1" />);
    await capturedConfig.onSuccess?.();
    expect(mockInvalidateFiles).toHaveBeenCalledWith({ opportunityId: 'deal-1' });
    expect(mockToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'File uploaded' }));
  });

  it('on failure shows the server message', () => {
    render(<DealFilesCard dealId="deal-1" />);
    capturedConfig.onError?.({ message: 'Threat detected' });
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        variant: 'destructive',
        title: 'Upload failed',
        description: 'Threat detected',
      })
    );
  });

  it('disables the upload button while a file is uploading', () => {
    pending = true;
    render(<DealFilesCard dealId="deal-1" />);
    expect(screen.getByRole('button', { name: 'Upload file' })).toBeDisabled();
  });

  // PG-074 review (upload-concurrency-gap): the file is read before attachFile is called, and the
  // button used to wait for the mutation to start. One upload at a time, from the pick on.
  describe('one upload at a time', () => {
    const uploadButton = () => screen.getByRole('button', { name: 'Upload file' });

    it('is busy from the moment a file is picked, while it is still being read', async () => {
      render(<DealFilesCard dealId="deal-1" />);
      pick(new File(['hello'], 'hello.txt', { type: 'text/plain' }));
      expect(uploadButton()).toBeDisabled();
      expect(mockMutate).not.toHaveBeenCalled(); // still reading
      // let the read finish here, so it cannot call attachFile during the next test
      await waitFor(() => expect(mockMutate).toHaveBeenCalled());
    });

    it('ignores a second file picked while the first is being read', async () => {
      render(<DealFilesCard dealId="deal-1" />);
      pick(new File(['first'], 'first.txt', { type: 'text/plain' }));
      pick(new File(['second'], 'second.txt', { type: 'text/plain' }));

      await waitFor(() => expect(mockMutate).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mockMutate).toHaveBeenCalledTimes(1);
      expect(mockMutate.mock.calls[0][0].filename).toBe('first.txt');
    });

    it('is free again once the upload settles, whether it worked or not', async () => {
      render(<DealFilesCard dealId="deal-1" />);
      pick(new File(['hello'], 'hello.txt', { type: 'text/plain' }));
      await waitFor(() => expect(mockMutate).toHaveBeenCalled());
      expect(uploadButton()).toBeDisabled();

      act(() => {
        capturedConfig.onSettled?.();
      });

      expect(uploadButton()).toBeEnabled();
    });

    it('is free again when the file cannot be read', async () => {
      const read = vi.spyOn(FileReader.prototype, 'readAsDataURL').mockImplementation(function (
        this: FileReader
      ) {
        setTimeout(() => this.onerror?.(new ProgressEvent('error') as ProgressEvent<FileReader>));
      });
      render(<DealFilesCard dealId="deal-1" />);
      pick(new File(['hello'], 'hello.txt', { type: 'text/plain' }));

      await waitFor(() =>
        expect(mockToast).toHaveBeenCalledWith(
          expect.objectContaining({ description: 'The file could not be read.' })
        )
      );
      expect(uploadButton()).toBeEnabled();
      expect(mockMutate).not.toHaveBeenCalled();
      read.mockRestore();
    });
  });
});
