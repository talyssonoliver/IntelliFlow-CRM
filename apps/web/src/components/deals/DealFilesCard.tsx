/**
 * DealFilesCard (PG-074)
 *
 * The Files card on the deal page: the deal's stored files, and an Upload action that sends the
 * chosen file to `opportunity.attachFile` (virus scan, storage and the tenant's document policies
 * run on the server). Each stored file opens through a deal-scoped link (opportunity.fileUrl), so it
 * works on a plan with no LEGAL module, whose document page the file used to link to.
 */

'use client';

import * as React from 'react';
import { useRef } from 'react';
import { Card, Skeleton, EmptyState, toast } from '@intelliflow/ui';
import { DEAL_FILE_MAX_BYTES } from '@intelliflow/validators/opportunity';
import { api } from '@/lib/api';
import { useTimezoneContext } from '@/providers/TimezoneProvider';
import { formatRelativeTime } from '@/lib/leads/lead-format';

interface DealFilesCardProps {
  readonly dealId: string;
}

/** Base64 of a file's bytes, without the data-URL prefix. */
function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error ?? new Error('The file could not be read'));
    reader.readAsDataURL(file);
  });
}

function uploadedAtLabel(value: Date | string, timezone: string): string {
  return formatRelativeTime(typeof value === 'string' ? value : value.toISOString(), timezone);
}

type DealFileRow = {
  id: string;
  name: string;
  size: string;
  url: string | null;
  uploadedAt: Date | string;
};

function DealFilesList({
  files,
  timezone,
  onOpen,
}: Readonly<{
  files: readonly DealFileRow[];
  timezone: string;
  onOpen: (file: DealFileRow) => void;
}>) {
  return (
    <ul className="space-y-3">
      {files.map((file) => (
        <li key={file.id} className="flex items-center gap-3 text-sm">
          <span className="material-symbols-outlined text-xl text-slate-400" aria-hidden="true">
            description
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium text-slate-900 dark:text-white">{file.name}</p>
            <p className="text-xs text-slate-500">
              {file.size} • {uploadedAtLabel(file.uploadedAt, timezone)}
            </p>
          </div>
          {file.url?.startsWith('/') && (
            <button
              type="button"
              onClick={() => onOpen(file)}
              aria-label={`Open ${file.name}`}
              className="flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-ds-primary"
            >
              <span className="material-symbols-outlined text-xl" aria-hidden="true">
                open_in_new
              </span>
            </button>
          )}
        </li>
      ))}
    </ul>
  );
}

export function DealFilesCard({ dealId }: Readonly<DealFilesCardProps>) {
  const { timezone } = useTimezoneContext();
  const utils = api.useUtils();
  const inputRef = useRef<HTMLInputElement>(null);
  const {
    data: files,
    isLoading,
    isError,
    refetch,
  } = api.opportunity.listFiles.useQuery({ opportunityId: dealId });

  const attachFile = api.opportunity.attachFile.useMutation({
    onSuccess: async () => {
      toast({ title: 'File uploaded' });
      await utils.opportunity.listFiles.invalidate({ opportunityId: dealId });
    },
    onError: (err) => {
      toast({ title: 'Upload failed', description: err.message, variant: 'destructive' });
    },
  });

  const onOpen = async (file: DealFileRow) => {
    try {
      const { url } = await utils.opportunity.fileUrl.fetch({
        opportunityId: dealId,
        fileId: file.id,
      });
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch {
      toast({
        title: 'Could not open the file',
        description: 'Try again in a moment.',
        variant: 'destructive',
      });
    }
  };

  const onPick = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    // Reset so choosing the same file again still fires a change.
    event.target.value = '';
    if (!file) return;

    if (file.size > DEAL_FILE_MAX_BYTES) {
      toast({
        title: 'File is too large',
        description: `Files can be up to ${DEAL_FILE_MAX_BYTES / 1024 / 1024} MB.`,
        variant: 'destructive',
      });
      return;
    }

    try {
      attachFile.mutate({
        opportunityId: dealId,
        filename: file.name,
        mimeType: file.type || 'application/octet-stream',
        content: await readAsBase64(file),
      });
    } catch {
      toast({
        title: 'Upload failed',
        description: 'The file could not be read.',
        variant: 'destructive',
      });
    }
  };

  return (
    <Card className="p-5">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-sm font-bold text-slate-900 dark:text-white uppercase tracking-wider">
          Files
        </h3>
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          disabled={attachFile.isPending}
          aria-label="Upload file"
          className="w-6 h-6 flex items-center justify-center rounded bg-primary/10 hover:bg-primary/20 text-primary transition-colors disabled:opacity-50"
        >
          <span className="material-symbols-outlined text-base" aria-hidden="true">
            {attachFile.isPending ? 'progress_activity' : 'upload'}
          </span>
        </button>
        <input
          ref={inputRef}
          type="file"
          className="hidden"
          data-testid="deal-file-input"
          tabIndex={-1}
          onChange={onPick}
        />
      </div>

      {isLoading && (
        <div className="space-y-3">
          <Skeleton className="h-10 w-full" />
          <Skeleton className="h-10 w-full" />
        </div>
      )}
      {!isLoading && isError && (
        <div role="alert" className="mb-3 flex items-center justify-between gap-3 text-sm">
          <p className="text-destructive">Could not load the files.</p>
          <button
            type="button"
            onClick={() => refetch()}
            className="min-h-11 shrink-0 rounded-md border border-input bg-background px-3 text-sm font-medium hover:bg-accent hover:text-accent-foreground"
          >
            Try again
          </button>
        </div>
      )}
      {!isLoading && files && files.length > 0 && (
        <DealFilesList files={files} timezone={timezone} onOpen={onOpen} />
      )}
      {!isLoading && !isError && (!files || files.length === 0) && (
        <EmptyState entity="files" showCta={false} className="py-2" />
      )}
    </Card>
  );
}
