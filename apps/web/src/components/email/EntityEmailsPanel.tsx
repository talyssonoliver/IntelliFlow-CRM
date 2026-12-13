'use client';

/**
 * PG-084: the email list of a lead's or a contact's page, one component for both. The rows are the
 * CRM's own email records (`email.listEmails`, tenant-scoped on the server), not the activity
 * timeline: mail that was sent from Compose on this page, logged with "Log to contact" or synced
 * from the connected mailbox. Compose opens the shared sheet, pre-filled and linked to the person.
 * With no records the page says so (the shared empty state); nothing is made up, and a failed
 * load is an error with a retry, never an empty list.
 */
import { useMemo, useState, type ReactNode } from 'react';
import { Card, EmptyState } from '@intelliflow/ui';
import { trpc } from '@/lib/trpc';
import { formatRelativeTime } from '@/lib/leads/lead-format';
import { entityEmailRows, type EntityEmail } from '@/lib/email/entity-email-rows';
import { EmailBody } from '@/components/email/EmailBody';
import { EntityComposeSheet } from '@/components/email/EntityComposeSheet';

const PAGE_SIZE = 50;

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
    { ...entity, limit: PAGE_SIZE, offset: 0 },
    { refetchOnMount: 'always' }
  );
  const rows = useMemo(
    () => entityEmailRows((query.data?.emails ?? []) as EntityEmail[], to),
    [query.data, to]
  );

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
      <div className="space-y-3">{list}</div>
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
