'use client';

/**
 * PG-084: the email list of a lead's or a contact's page, one component for both. The rows are the
 * CRM's own email records (`email.listEmails`, tenant-scoped on the server), not the activity
 * timeline: mail that was sent from Compose on this page, logged with "Log to contact" or synced
 * from the connected mailbox. Compose opens the shared sheet, pre-filled and linked to the person.
 * With no records the page says so (the shared empty state); nothing is made up, and a failed
 * load is an error with a retry, never an empty list.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Card, EmptyState } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';
import { formatRelativeTime } from '@/lib/leads/lead-format';
import {
  ENTITY_EMAIL_EXCLUDED_FOLDERS,
  entityEmailRows,
  type EntityEmail,
} from '@/lib/email/entity-email-rows';
import { EmailBody } from '@/components/email/EmailBody';
import { EntityComposeSheet } from '@/components/email/EntityComposeSheet';

const PAGE_SIZE = 50;

/** Where the next page of older mail starts: the last row the page before returned. */
interface EmailCursor {
  createdAt: string;
  id: string;
}

export interface EntityEmailsPanelProps {
  /** The lead or the contact whose mail this is. */
  entity: { leadId: string; contactId?: never } | { contactId: string; leadId?: never };
  name: string;
  /** Their address; Compose (header and empty state) is offered only when there is one. */
  address: string | null | undefined;
  timezone: string;
  /** Shows a mail's timeline entry on the lead's activity tab; offered for mail that has one. */
  onOpenActivity?: (activityId: string) => void;
  /** Shown above the list (the replies Aurora drafted, on a lead). */
  children?: ReactNode;
}

/** Blue for received, green for opened, red for mail that did not go, grey for sent. */
function badgeClass(label: string): string {
  if (label === 'Received') return 'bg-blue-50 text-blue-700';
  if (label === 'Opened') return 'bg-green-50 text-green-700';
  if (label === 'Bounced' || label === 'Not sent') return 'bg-red-50 text-red-700';
  return 'bg-slate-100 text-slate-600';
}

// Numbers every "Show older emails" request in this browser tab. It lives outside the
// component so a closed and reopened panel never reuses a key whose request is still pending.
let olderPageRequests = 0;
const nextOlderPageRequest = () => ++olderPageRequests;

export function EntityEmailsPanel({
  entity,
  name,
  address,
  timezone,
  onOpenActivity,
  children,
}: Readonly<EntityEmailsPanelProps>) {
  const to = address?.trim();
  const utils = trpc.useUtils();
  const [composeOpen, setComposeOpen] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const query = trpc.email.listEmails.useQuery(
    { ...entity, excludeFolders: ENTITY_EMAIL_EXCLUDED_FOLDERS, limit: PAGE_SIZE, offset: 0 },
    { refetchOnMount: 'always' }
  );

  // Older mail is read a page at a time, behind the cursor the last page returned (the server pages
  // the rows it returns, drafts, trash and spam already left out, so mail that left the list
  // meanwhile cannot make a page skip mail). A refreshed first page replaces what was loaded below it.
  const [more, setMore] = useState<{
    emails: EntityEmail[];
    nextCursor: EmailCursor | null;
    hasMore: boolean;
  } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  // Every request for older mail is tied to the entity and to a first-page generation. The
  // generation goes up on each reset (a refreshed first page) and on each entity change; a
  // response whose entity or generation is no longer current is thrown away, so it cannot append
  // rows past ones it never saw or move the offset. `inFlight` stops a second click loading the
  // same page twice before the button has re-rendered as disabled.
  const entityKey =
    entity.leadId === undefined ? `contact:${entity.contactId}` : `lead:${entity.leadId}`;
  const scope = useRef({ key: entityKey, generation: 0 });
  const inFlight = useRef(false);
  const queryClient = useQueryClient();
  useEffect(() => {
    scope.current = { key: entityKey, generation: scope.current.generation + 1 };
    inFlight.current = false;
    setMore(null);
    setMoreFailed(false);
    setLoadingMore(false);
  }, [query.dataUpdatedAt, entityKey]);
  const first = query.data;
  const hasMore = more ? more.hasMore : (first?.hasMore ?? false);
  const nextCursor = more ? more.nextCursor : (first?.nextCursor ?? null);
  const loadMore = async () => {
    // No cursor means the server said there is nothing behind the last page.
    if (inFlight.current || !nextCursor) return;
    inFlight.current = true;
    const { key, generation } = scope.current;
    const isCurrent = () => scope.current.key === key && scope.current.generation === generation;
    setLoadingMore(true);
    setMoreFailed(false);
    try {
      // Each click gets its own query key, so a cached or still-pending answer for the same
      // cursor (perhaps started before the first page refreshed) never answers it. It still runs
      // through the app's query cache, whose error handler sends an expired sign-in to log in
      // and clears a workspace the user was removed from.
      const request = nextOlderPageRequest();
      const input = {
        ...entity,
        excludeFolders: ENTITY_EMAIL_EXCLUDED_FOLDERS,
        limit: PAGE_SIZE,
        ...(nextCursor ? { before: nextCursor } : {}),
      };
      const page = await queryClient.fetchQuery({
        queryKey: ['entity-emails-older', key, nextCursor, request],
        queryFn: () => utils.client.email.listEmails.query(input),
        staleTime: 0,
        gcTime: 0,
        retry: false,
      });
      if (!isCurrent()) return;
      setMore((prev) => ({
        emails: [...(prev?.emails ?? []), ...(page.emails as EntityEmail[])],
        nextCursor: page.nextCursor ?? null,
        hasMore: page.hasMore,
      }));
    } catch {
      if (isCurrent()) setMoreFailed(true);
    } finally {
      if (isCurrent()) {
        inFlight.current = false;
        setLoadingMore(false);
      }
    }
  };
  const rows = useMemo(() => {
    const all = [...(first?.emails ?? []), ...(more?.emails ?? [])] as EntityEmail[];
    // A mail that arrived while older pages were read moves the pages by one: show it once.
    const seen = new Set<string>();
    return entityEmailRows(all.filter((e) => !seen.has(e.id) && seen.add(e.id)));
  }, [first, more]);

  let list: ReactNode;
  if (query.isLoading) {
    list = <output className="block text-sm text-slate-500">Loading emails...</output>;
  } else if (query.isError) {
    list = (
      <div role="alert" className="flex items-center justify-between gap-3 text-sm text-slate-600">
        <span>Could not load the emails.</span>
        <button
          type="button"
          onClick={() => query.refetch()}
          className="px-3 py-1.5 font-medium text-[#2a78f6] hover:bg-[#2a78f6]/10 rounded-lg"
        >
          Try again
        </button>
      </div>
    );
  } else if (rows.length === 0) {
    list = (
      <EmptyState
        entity="emails"
        {...(to
          ? { ctaLabel: 'Compose email', onCtaClick: () => setComposeOpen(true) }
          : { showCta: false })}
      />
    );
  } else {
    list = rows.map((row) => (
      <div key={row.id} className="p-3 max-sm:p-2 bg-slate-50 dark:bg-slate-800 rounded-lg">
        <div className="flex items-center gap-4">
          <div className="w-10 h-10 rounded-full bg-orange-100 dark:bg-orange-900/30 flex items-center justify-center">
            <span
              aria-hidden="true"
              className="material-symbols-outlined !text-[20px] text-orange-600"
            >
              mail
            </span>
          </div>
          <div className="flex-1 min-w-0">
            <p className="font-medium text-slate-900 dark:text-white truncate">{row.subject}</p>
            <div className="flex items-center gap-2 mt-0.5">
              <span
                data-testid="email-row-label"
                className={`inline-flex items-center px-2 py-0.5 rounded text-xs font-medium ${badgeClass(row.label)}`}
              >
                {row.label}
              </span>
              <span className="text-xs text-slate-500">
                {formatRelativeTime(row.sentAt, timezone)}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setOpenId(openId === row.id ? null : row.id)}
            aria-expanded={openId === row.id}
            aria-label={`${openId === row.id ? 'Hide' : 'Read'} "${row.subject}"`}
            className="p-2 text-slate-500 hover:text-slate-700 hover:bg-slate-200 dark:hover:bg-slate-600 rounded-lg"
          >
            <span aria-hidden="true" className="material-symbols-outlined !text-[18px]">
              {openId === row.id ? 'expand_less' : 'expand_more'}
            </span>
          </button>
          {/* Opens in place: no ?activityId= navigation, which would re-run the deep-link tab switch. */}
          {row.activityId && onOpenActivity && (
            <button
              type="button"
              onClick={() => onOpenActivity(row.activityId as string)}
              aria-label={`Open "${row.subject}" in the activity timeline`}
              className="p-2 text-slate-500 hover:text-slate-700 hover:bg-slate-200 dark:hover:bg-slate-600 rounded-lg"
            >
              <span aria-hidden="true" className="material-symbols-outlined !text-[18px]">
                open_in_new
              </span>
            </button>
          )}
        </div>
        {openId === row.id && (
          <div className="mt-3 rounded-lg border border-slate-200 bg-white p-3 max-sm:px-1.5 dark:border-slate-700 dark:bg-slate-900">
            <EmailBody
              emailId={row.id}
              htmlBody={row.htmlBody}
              textBody={row.textBody}
              attachments={row.attachments}
            />
          </div>
        )}
      </div>
    ));
  }

  const olderMail = hasMore && (
    <div className="pt-1 text-center">
      <button
        type="button"
        onClick={loadMore}
        disabled={loadingMore}
        aria-busy={loadingMore}
        className="px-3 py-1.5 text-sm font-medium text-[#2a78f6] hover:bg-[#2a78f6]/10 rounded-lg disabled:opacity-50"
      >
        {loadingMore ? 'Loading...' : 'Show older emails'}
      </button>
      {moreFailed && (
        <p role="alert" className="mt-1 text-sm text-slate-600">
          Could not load older emails. Try again.
        </p>
      )}
    </div>
  );

  return (
    <Card className="p-6 max-sm:p-3">
      <div className="flex items-center justify-between mb-4">
        <h3 className="text-lg font-semibold text-slate-900 dark:text-white">Emails</h3>
        {to && (
          <button
            type="button"
            onClick={() => setComposeOpen(true)}
            className="inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-[#2a78f6] hover:bg-[#2a78f6]/10 rounded-lg transition-colors"
          >
            <span aria-hidden="true" className="material-symbols-outlined !text-[18px]">
              send
            </span>{' '}
            Compose
          </button>
        )}
      </div>
      {children && <div className="mb-4">{children}</div>}
      <div className="space-y-3">
        {list}
        {rows.length > 0 && olderMail}
      </div>
      {to && (
        <EntityComposeSheet
          open={composeOpen}
          onOpenChange={setComposeOpen}
          name={name}
          email={to}
          link={entity}
          onSent={() => {
            utils.email.listEmails.invalidate().catch(() => undefined);
          }}
        />
      )}
    </Card>
  );
}
