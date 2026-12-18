/**
 * The deal page's Clone, Archive and Unarchive mutations (PG-074).
 *
 * Clone opens the copy; Archive and Unarchive refresh this deal and the deals list. The server-cache
 * refresh is the page's own best-effort helper, so it is passed in.
 */

import { useRouter } from 'next/navigation';
import { toast } from '@intelliflow/ui';
import { api } from '@/lib/api';

interface UseDealCloneArchiveOptions {
  dealId: string;
  revalidateServerCaches: () => Promise<void>;
  /** Runs when archiving ends, so the page can close its confirmation. */
  onArchived: () => void;
}

export function useDealCloneArchive({
  dealId,
  revalidateServerCaches,
  onArchived,
}: Readonly<UseDealCloneArchiveOptions>) {
  const router = useRouter();
  const utils = api.useUtils();

  const refreshThisDeal = () =>
    Promise.all([
      revalidateServerCaches(),
      utils.opportunity.getById.invalidate({ id: dealId }),
      utils.opportunity.list.invalidate(),
    ]);

  const cloneMutation = api.opportunity.clone.useMutation({
    onSuccess: (clone) => {
      // A contact that moved to another account since is left off the copy: say so.
      const description = clone.contactDropped
        ? `Opened "${clone.name}", without its contact: they no longer belong to this deal's account.`
        : `Opened "${clone.name}".`;
      toast({ title: 'Deal cloned', description });
      router.push(`/deals/${clone.id}`);
      return Promise.all([revalidateServerCaches(), utils.opportunity.list.invalidate()]);
    },
    onError: (err) => {
      toast({ title: 'Failed to clone deal', description: err.message, variant: 'destructive' });
    },
  });

  const archiveMutation = api.opportunity.archive.useMutation({
    onSuccess: () => {
      onArchived();
      toast({ title: 'Deal archived', description: 'It no longer shows in the deals list.' });
      return refreshThisDeal();
    },
    onError: (err) => {
      onArchived();
      toast({ title: 'Failed to archive deal', description: err.message, variant: 'destructive' });
    },
  });

  const unarchiveMutation = api.opportunity.unarchive.useMutation({
    onSuccess: () => {
      toast({ title: 'Deal unarchived' });
      return refreshThisDeal();
    },
    onError: (err) => {
      toast({
        title: 'Failed to unarchive deal',
        description: err.message,
        variant: 'destructive',
      });
    },
  });

  return { cloneMutation, archiveMutation, unarchiveMutation };
}
