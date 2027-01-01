'use client';

/**
 * MVP-012 (was IFC-312's read-only list): the replies Aurora drafted for a contact, for the user to
 * check. A waiting draft reads "Reply drafted by Aurora: waiting for you", shows its whole text,
 * and offers Send (from the user's connected mailbox, as Compose sends), Edit (opens it in
 * Compose as an ordinary email draft) and Dismiss. Nothing is sent without the Send click
 * (ADR-037): Aurora only ever writes drafts. Renders nothing when there is no draft to show.
 * Owner 25/12: a draft with nothing left to fill in is shown as the designed email it will be sent as.
 * MVP-012 PR B: the same panel shows a lead's drafts on its Emails tab (`leadId` instead).
 */
import { useEffect, useId, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { Button } from '@intelliflow/ui';
import { findUnfilledInPlainText } from '@intelliflow/domain';
import { trpc } from '@intelliflow/api-client';
import { DesignedMailFrame } from '@/components/email/DesignedMailFrame';
import { getEmailSendError } from '@/components/email/send-errors';

export const WAITING_TITLE = 'Reply drafted by Aurora: waiting for you';

const SETTLED: Record<string, string> = {
  SENDING: 'Being sent. If this stays, check your Sent folder: it may already have gone.',
  SENT: 'Sent from your mailbox.',
  EDITED: 'Opened in Compose. Find it in your email drafts.',
};

/** The drafts of one contact, or (MVP-012 PR B) of one lead. */
export type ReplyDraftsPanelProps = (
  | { readonly contactId: string; readonly leadId?: undefined }
  | { readonly leadId: string; readonly contactId?: undefined }
) & { readonly enabled: boolean };

interface Draft {
  id: string;
  draftSubject: string;
  draftBody: string;
  status: string;
}

function errorText(error: unknown, fallback: string): string {
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === 'string' && message ? message : fallback;
}

/** The draft's text with each gap to fill marked. */
function DraftText({ text, gaps }: Readonly<{ text: string; gaps: readonly string[] }>) {
  const parts: React.ReactNode[] = [];
  let rest = text;
  while (rest) {
    const next = gaps
      .map((gap) => ({ gap, at: rest.indexOf(gap) }))
      .filter((g) => g.at >= 0)
      .sort((a, b) => a.at - b.at)[0];
    if (!next) break;
    parts.push(
      rest.slice(0, next.at),
      <mark
        key={parts.length}
        className="rounded bg-amber-200 px-0.5 font-medium text-amber-950 dark:bg-amber-300"
      >
        {next.gap}
      </mark>
    );
    rest = rest.slice(next.at + next.gap.length);
  }
  return (
    <>
      {parts}
      {rest}
    </>
  );
}

/** The reply as it will arrive. Send waits for it, so nobody sends a mail they could not see. */
function useFinishedReply(draftId: string, complete: boolean) {
  const preview = trpc.replyDraft.preview.useQuery(
    { draftId },
    // Asked again each time: the signature or the text may have changed since.
    { enabled: complete, staleTime: 0, retry: false }
  );
  // Remembered while it is asked again, when the query itself forgets: "Try again" must not go away
  // under the person's finger.
  const problemRef = useRef<string | null>(null);
  if (preview.isError) problemRef.current = preview.error.message;
  else if (preview.data) problemRef.current = null;
  const problem = problemRef.current;
  // An API from before the design has no preview, and sends the text shown here.
  const oldApi = problem !== null && /no procedure/i.test(problem);
  const failed = complete && problem !== null && !oldApi;
  return {
    html: complete && !preview.isError ? preview.data?.html : undefined,
    failed,
    loading: complete && !oldApi && (preview.isFetching || (!preview.data && !preview.isError)),
    retry: () => void preview.refetch(),
  };
}

interface WaitingReplyProps {
  draft: Draft;
  gaps: readonly string[];
  finished: ReturnType<typeof useFinishedReply>;
  /** Id of the line that says why Send is off. */
  noteId: string;
}

/** The whole reply: as it will arrive, or its text while it has gaps or the design is not there. */
function WaitingReply({ draft, gaps, finished, noteId }: Readonly<WaitingReplyProps>) {
  const placeRef = useRef<HTMLDivElement>(null);
  const retriedRef = useRef(false);
  const { failed } = finished;
  useEffect(() => {
    if (failed || !retriedRef.current) return;
    retriedRef.current = false;
    // "Try again" went away because it worked: the keyboard goes on from the reply.
    if (document.activeElement === document.body) placeRef.current?.focus();
  }, [failed]);

  if (finished.html !== undefined) {
    return (
      <div ref={placeRef} tabIndex={-1} className="focus:outline-none">
        <DesignedMailFrame html={finished.html} className="mt-3 h-[26rem]" />
        {finished.loading && (
          <p id={noteId} className="mt-2 text-xs text-muted-foreground">
            Checking that this is still how it will arrive…
          </p>
        )}
      </div>
    );
  }
  return (
    <>
      <p className="mt-2 max-h-64 overflow-y-auto whitespace-pre-wrap text-foreground">
        <DraftText text={draft.draftBody} gaps={gaps} />
      </p>
      {finished.failed && (
        <div className="mt-2 flex flex-wrap items-center gap-2 text-xs">
          <p id={noteId} role="alert" className="text-red-700 dark:text-red-300">
            Only the text is shown: the finished email could not be loaded. Try again, or choose
            Edit to decide how it is sent.
          </p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            // Not `disabled`: that would take the keyboard's place on the page away.
            aria-disabled={finished.loading}
            className="aria-disabled:cursor-progress aria-disabled:opacity-50"
            onClick={() => {
              if (finished.loading) return;
              retriedRef.current = true;
              finished.retry();
            }}
          >
            Try again
          </Button>
        </div>
      )}
      {finished.loading && !finished.failed && (
        <p id={noteId} className="mt-2 text-xs text-muted-foreground">
          Loading the finished email…
        </p>
      )}
    </>
  );
}

function DraftItem({ draft, onChanged }: Readonly<{ draft: Draft; onChanged: () => void }>) {
  const router = useRouter();
  const titleId = useId();
  const send = trpc.replyDraft.send.useMutation();
  const openInCompose = trpc.replyDraft.openInCompose.useMutation();
  const dismiss = trpc.replyDraft.dismiss.useMutation();
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const busy = send.isPending || openInCompose.isPending || dismiss.isPending;
  const waiting = draft.status === 'DRAFT';
  const gapsId = useId();
  const gaps = waiting ? findUnfilledInPlainText(draft.draftSubject, draft.draftBody) : [];
  const finished = useFinishedReply(draft.id, waiting && gaps.length === 0);
  const unseen = finished.loading || finished.failed;
  // Shown before and only checked again (back from another window): Send keeps the keyboard's place.
  const rechecking = finished.loading && finished.html !== undefined;
  const noteId = useId();
  let sendNoteId: string | undefined;
  if (gaps.length > 0) sendNoteId = gapsId;
  else if (unseen) sendNoteId = noteId;

  const onSend = async () => {
    setError(null);
    try {
      const result = await send.mutateAsync({ draftId: draft.id });
      if (result.status === 'SENT') setNotice('Reply sent from your mailbox.');
      else setError(getEmailSendError(null).message);
    } catch (e) {
      const view = getEmailSendError(e);
      setError(view.code ? `${view.title}: ${view.message}` : errorText(e, view.message));
    }
    onChanged();
  };

  const onEdit = async () => {
    setError(null);
    try {
      const { emailDraftId } = await openInCompose.mutateAsync({ draftId: draft.id });
      router.push(`/email/compose?draftId=${encodeURIComponent(emailDraftId)}&aurora=1`);
    } catch (e) {
      setError(errorText(e, 'The draft could not be opened in Compose.'));
      onChanged();
    }
  };

  const onDismiss = async () => {
    setError(null);
    try {
      await dismiss.mutateAsync({ draftId: draft.id });
    } catch (e) {
      setError(errorText(e, 'The draft could not be dismissed.'));
    }
    onChanged();
  };

  return (
    <li
      aria-labelledby={titleId}
      className="rounded-lg border border-border bg-card p-4 text-sm"
      data-testid="reply-draft-item"
    >
      <p className="text-xs font-semibold text-amber-700 dark:text-amber-300">
        {waiting ? WAITING_TITLE : 'Reply drafted by Aurora'}
      </p>
      <p id={titleId} className="mt-1 font-medium text-foreground">
        {draft.draftSubject}
      </p>
      {waiting && <WaitingReply draft={draft} gaps={gaps} finished={finished} noteId={noteId} />}
      {gaps.length > 0 && (
        <div
          id={gapsId}
          role="note"
          className="mt-3 rounded-md border border-amber-300 bg-amber-50 p-3 text-amber-950 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
          data-testid="reply-draft-gaps"
        >
          <p className="font-medium">Fill these in before sending</p>
          <ul className="mt-1 list-disc pl-5">
            {gaps.map((gap) => (
              <li key={gap} className="break-words">
                {gap.slice(1, -1).trim()}
              </li>
            ))}
          </ul>
        </div>
      )}
      {!waiting && SETTLED[draft.status] && (
        <p className="mt-1 text-xs text-muted-foreground">{SETTLED[draft.status]}</p>
      )}
      {waiting && (
        <div className="mt-3 flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            disabled={busy || gaps.length > 0 || (unseen && !rechecking)}
            aria-disabled={rechecking || undefined}
            className="aria-disabled:cursor-progress aria-disabled:opacity-50"
            aria-describedby={sendNoteId}
            onClick={() => (rechecking ? undefined : void onSend())}
          >
            {send.isPending ? 'Sending…' : 'Send'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant={gaps.length > 0 ? 'default' : 'outline'}
            disabled={busy}
            aria-describedby={gaps.length > 0 ? gapsId : undefined}
            onClick={() => void onEdit()}
          >
            {gaps.length > 0 ? 'Fill in and edit' : 'Edit'}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void onDismiss()}
          >
            Dismiss
          </Button>
        </div>
      )}
      {notice && (
        <output className="mt-2 block text-xs text-foreground" data-testid="reply-draft-notice">
          {notice}
        </output>
      )}
      {error && (
        <p role="alert" className="mt-2 text-xs text-red-700 dark:text-red-300">
          {error}
        </p>
      )}
    </li>
  );
}

export function ReplyDraftsPanel({ contactId, leadId, enabled }: Readonly<ReplyDraftsPanelProps>) {
  const headingId = useId();
  const utils = trpc.useUtils();
  // Both hooks always run (rules of hooks); only the one for this panel's subject fetches.
  const contactQuery = trpc.contact.listReplyDrafts.useQuery(
    { contactId: contactId ?? '', limit: 5 },
    { enabled: enabled && Boolean(contactId) }
  );
  const leadQuery = trpc.replyDraft.listForLead.useQuery(
    { leadId: leadId ?? '', limit: 5 },
    { enabled: enabled && Boolean(leadId) }
  );
  const query = leadId ? leadQuery : contactQuery;
  if (!enabled) return null;

  if (query.isLoading) {
    return (
      <div className="text-xs text-muted-foreground" data-testid="reply-drafts-loading">
        Loading replies drafted by Aurora…
      </div>
    );
  }

  // Dismissed drafts are set aside: they are not shown again.
  const drafts = (query.data?.drafts ?? []).filter((d) => d.status !== 'DISMISSED');
  if (drafts.length === 0) return null;

  const refresh = () => {
    const invalidating = leadId
      ? utils.replyDraft.listForLead.invalidate({ leadId })
      : utils.contact.listReplyDrafts.invalidate({ contactId });
    invalidating.catch(() => undefined);
    // A sent reply lands on the lead's Emails tab and timeline, both read from the lead (codex).
    if (leadId) utils.lead.getById.invalidate({ id: leadId }).catch(() => undefined);
  };

  return (
    <section aria-labelledby={headingId} data-testid="reply-drafts-panel">
      <h3 id={headingId} className="mb-2 text-sm font-semibold">
        Replies drafted by Aurora
      </h3>
      <ul className="space-y-3">
        {drafts.map((d) => (
          <DraftItem key={d.id} draft={d} onChanged={refresh} />
        ))}
      </ul>
    </section>
  );
}
