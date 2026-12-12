'use client';

/**
 * Enquiry triage lists (IFC-333): "Not an enquiry" (supplier, spam or automated, existing customer:
 * no lead was made) and "Needs a look" (the model was unsure, or could not read the mail). One click
 * sets the class a person says it is; an overrule to "New enquiry" makes the lead on the next sync.
 * The model's own class stays on the mail next to the person's, as a labelled example.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Skeleton,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@intelliflow/ui';
import { TRIAGE_CLASSES, type TriageClass } from '@intelliflow/domain';
import { useRequireAuth } from '@/lib/auth/AuthContext';
import { trpc } from '@/lib/trpc';
import { PageHeader } from '@/components/shared/page-header';
import { TypeSettingsLoading } from '@/components/settings/TypeSettingsLoading';

type Bucket = 'not_enquiry' | 'needs_look';

export const CLASS_LABEL: Record<TriageClass, string> = {
  new_enquiry: 'New enquiry',
  existing_customer: 'Existing customer',
  supplier: 'Supplier',
  spam_automated: 'Spam or automated',
};

const PAGE_SIZE = 50;
const PAGE_TITLE = 'Enquiry triage';
const BREADCRUMBS = [{ label: 'Email', href: '/email' }, { label: PAGE_TITLE }];

const TABS: ReadonlyArray<{ id: Bucket; label: string; empty: string; emptyBody: string }> = [
  {
    id: 'not_enquiry',
    label: 'Not an enquiry',
    empty: 'Nothing here yet',
    emptyBody: 'Mail Aurora reads as a supplier, spam or an existing customer is listed here.',
  },
  {
    id: 'needs_look',
    label: 'Needs a look',
    empty: 'Nothing needs a look',
    emptyBody:
      'Mail Aurora was unsure about, or could not read, is listed here. Nothing is guessed.',
  },
];

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'Please try again.';
}

interface Item {
  id: string;
  fromEmail: string;
  fromName: string | null;
  subject: string;
  snippet: string;
  receivedAt: string;
  triageClass: TriageClass | null;
  overrideClass: TriageClass | null;
  confidence: number | null;
  reason: string | null;
  modelVersion: string | null;
}

function ReadLine({ item }: Readonly<{ item: Item }>) {
  if (!item.triageClass) {
    return (
      <p className="text-xs text-muted-foreground">
        Aurora could not decide{item.reason ? `: ${item.reason}` : ''}.
      </p>
    );
  }
  const pct = item.confidence === null ? '' : ` (${Math.round(item.confidence * 100)}%)`;
  return (
    <p className="text-xs text-muted-foreground">
      Aurora read it as {CLASS_LABEL[item.triageClass].toLowerCase()}
      {pct}
      {item.reason ? `: ${item.reason}` : ''}
    </p>
  );
}

function MailRow({
  item,
  busy,
  onSet,
  registerRow,
}: Readonly<{
  item: Item;
  busy: boolean;
  onSet: (item: Item, c: TriageClass) => void;
  registerRow: (id: string, el: HTMLLIElement | null) => void;
}>) {
  const current = item.overrideClass ?? item.triageClass;
  const subject = item.subject || '(No subject)';
  const subjectId = `triage-subject-${item.id}`;
  return (
    <li
      ref={(el) => registerRow(item.id, el)}
      tabIndex={-1}
      className="space-y-2 px-4 py-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <div className="flex flex-wrap items-center gap-2">
        <span id={subjectId} className="text-sm font-medium text-foreground">
          {subject}
        </span>
        {current && <Badge variant="secondary">{CLASS_LABEL[current]}</Badge>}
        {item.overrideClass && <Badge variant="outline">Set by you</Badge>}
        <time dateTime={item.receivedAt} className="ml-auto text-xs text-muted-foreground">
          {new Date(item.receivedAt).toLocaleDateString('en-GB', { dateStyle: 'medium' })}
        </time>
      </div>
      <p className="text-xs text-muted-foreground">
        {item.fromName ? `${item.fromName} · ` : ''}
        {item.fromEmail}
      </p>
      {item.snippet && <p className="line-clamp-2 text-sm text-foreground/80">{item.snippet}</p>}
      <ReadLine item={item} />
      <fieldset className="flex flex-wrap gap-2 border-0 p-0">
        <legend className="sr-only">{`Set the class of ${subject}`}</legend>
        {TRIAGE_CLASSES.filter((c) => c !== current).map((c) => (
          <Button
            key={c}
            type="button"
            size="sm"
            variant={c === 'new_enquiry' ? 'default' : 'outline'}
            aria-disabled={busy || undefined}
            aria-describedby={subjectId}
            className={busy ? 'cursor-wait opacity-60' : undefined}
            onClick={() => {
              if (!busy) onSet(item, c);
            }}
          >
            {c === 'new_enquiry' ? 'It is an enquiry' : `Mark as ${CLASS_LABEL[c].toLowerCase()}`}
          </Button>
        ))}
      </fieldset>
    </li>
  );
}

function ListLoading({ label }: Readonly<{ label: string }>) {
  return (
    <div aria-busy="true">
      <output className="sr-only">{label}</output>
      <Card className="space-y-3 p-4">
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
        <Skeleton className="h-16 w-full" />
      </Card>
    </div>
  );
}

type Notice = { kind: 'status'; text: string } | { kind: 'error'; title: string; text: string };

export default function TriageContent() {
  const { isLoading: authLoading, isAuthenticated } = useRequireAuth();
  const enabled = isAuthenticated && !authLoading;
  const [bucket, setBucket] = useState<Bucket>('not_enquiry');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [pendingFocus, setPendingFocus] = useState<{ rowId: string; nextId: string | null } | null>(
    null
  );
  const rows = useRef(new Map<string, HTMLLIElement>());
  const panel = useRef<HTMLDivElement>(null);
  const utils = trpc.useUtils();
  const counts = trpc.emailTriage.counts.useQuery(undefined, { enabled });
  const list = trpc.emailTriage.list.useInfiniteQuery(
    { bucket, limit: PAGE_SIZE },
    {
      enabled,
      getNextPageParam: (last: { nextCursor: string | null }) => last.nextCursor ?? undefined,
    }
  );
  const overrule = trpc.emailTriage.overrule.useMutation();
  const items = useMemo(
    () => (list.data?.pages ?? []).flatMap((page) => page.items) as Item[],
    [list.data]
  );

  // After an overrule the button that was clicked is gone (its row left the list, or the class it
  // set is no longer offered), so focus would fall to the page. Move it to the same row, else the
  // neighbouring row, else the list panel (WCAG 2.4.3).
  useEffect(() => {
    if (!pendingFocus || list.isFetching) return;
    const target =
      rows.current.get(pendingFocus.rowId) ??
      (pendingFocus.nextId ? rows.current.get(pendingFocus.nextId) : undefined) ??
      panel.current;
    target?.focus();
    setPendingFocus(null);
  }, [pendingFocus, list.isFetching, items]);

  if (authLoading) {
    return (
      <TypeSettingsLoading label="Loading enquiry triage" heading={PAGE_TITLE} keyPrefix="triage" />
    );
  }

  const registerRow = (id: string, el: HTMLLIElement | null) => {
    if (el) rows.current.set(id, el);
    else rows.current.delete(id);
  };

  const set = async (item: Item, triageClass: TriageClass) => {
    const at = items.findIndex((i) => i.id === item.id);
    const nextId = items[at + 1]?.id ?? items[at - 1]?.id ?? null;
    const subject = item.subject || '(No subject)';
    setNotice(null);
    try {
      await overrule.mutateAsync({ emailId: item.id, triageClass });
    } catch (error) {
      setNotice({ kind: 'error', title: 'Could not change it', text: errorText(error) });
      return;
    }
    setNotice({
      kind: 'status',
      text:
        triageClass === 'new_enquiry'
          ? `${subject}: marked as an enquiry. A lead is made from it within a few minutes.`
          : `${subject}: changed to ${CLASS_LABEL[triageClass].toLowerCase()}.`,
    });
    await Promise.all([utils.emailTriage.list.invalidate(), utils.emailTriage.counts.invalidate()]);
    setPendingFocus({ rowId: item.id, nextId });
  };

  // Appends the next page. Focus stays on the button, and the new rows are announced through the
  // status region; only when the button goes (no more pages) does focus move, to the first new row.
  const loadMore = async () => {
    if (list.isFetchingNextPage) return;
    const before = items.length;
    setNotice(null);
    const result = await list.fetchNextPage();
    if (result.isError || !result.data) {
      setNotice({
        kind: 'error',
        title: 'Could not load more',
        text: errorText(result.error),
      });
      return;
    }
    const all = result.data.pages.flatMap((page) => page.items) as Item[];
    const added = all.length - before;
    setNotice({
      kind: 'status',
      text: `Loaded ${added} more ${added === 1 ? 'message' : 'messages'}.${result.hasNextPage ? '' : ' That is all of them.'}`,
    });
    const firstNew = all[before]?.id;
    if (!result.hasNextPage && firstNew) setPendingFocus({ rowId: firstNew, nextId: null });
  };

  const countOf = (id: Bucket) =>
    id === 'not_enquiry' ? counts.data?.notEnquiry : counts.data?.needsLook;

  return (
    <div className="h-full overflow-y-auto">
      <div className="p-4 sm:p-6">
        <PageHeader
          breadcrumbs={BREADCRUMBS}
          title={PAGE_TITLE}
          description="Aurora reads mail from people who are not yet leads. Only a new enquiry becomes a lead; the rest is listed here for you to overrule."
          className="mb-6"
        />
        {/* Always mounted so a screen reader hears the result of an overrule (WCAG 4.1.3). */}
        <output
          aria-live="polite"
          className={
            notice?.kind === 'status'
              ? 'mb-4 flex items-start gap-2 rounded-md border border-border bg-muted p-3 text-sm text-foreground'
              : 'sr-only'
          }
        >
          {notice?.kind === 'status' && (
            <>
              <span className="material-symbols-outlined text-base" aria-hidden="true">
                check_circle
              </span>
              <span>{notice.text}</span>
            </>
          )}
        </output>
        {notice?.kind === 'error' && (
          <div
            role="alert"
            className="mb-4 flex items-start gap-2 rounded-md border border-destructive p-3 text-sm text-destructive"
          >
            <span className="material-symbols-outlined text-base" aria-hidden="true">
              error
            </span>
            <span>
              <strong className="font-semibold">{notice.title}.</strong> {notice.text}
            </span>
          </div>
        )}
        <Tabs
          value={bucket}
          onValueChange={(v) => {
            setBucket(v as Bucket);
            setNotice(null);
          }}
        >
          <TabsList aria-label="Triage lists" className="mb-4 h-auto flex-wrap justify-start gap-1">
            {TABS.map((t) => {
              const n = countOf(t.id);
              return (
                <TabsTrigger key={t.id} value={t.id} className="min-h-9 px-4">
                  {t.label}
                  {typeof n === 'number' ? ` (${n})` : ''}
                </TabsTrigger>
              );
            })}
          </TabsList>
          {TABS.map((t) => (
            <TabsContent key={t.id} value={t.id} ref={t.id === bucket ? panel : undefined}>
              <h2 className="sr-only">{t.label}</h2>
              {list.isLoading && <ListLoading label={`Loading ${t.label.toLowerCase()}`} />}
              {!list.isLoading && list.error && (
                <Card className="p-4 text-sm text-destructive" role="alert">
                  Could not load this list. {errorText(list.error)}
                </Card>
              )}
              {!list.isLoading && !list.error && items.length === 0 && (
                <EmptyState entity="emails" size="sm" title={t.empty} description={t.emptyBody} />
              )}
              {!list.isLoading && !list.error && items.length > 0 && (
                <Card className="p-0">
                  <ul className="divide-y divide-border rounded-md border border-border">
                    {items.map((item) => (
                      <MailRow
                        key={item.id}
                        item={item}
                        busy={overrule.isPending}
                        onSet={set}
                        registerRow={registerRow}
                      />
                    ))}
                  </ul>
                  {list.hasNextPage && (
                    <div className="border-t border-border p-3 text-center">
                      <Button
                        type="button"
                        variant="outline"
                        aria-disabled={list.isFetchingNextPage || undefined}
                        className={list.isFetchingNextPage ? 'cursor-wait opacity-60' : undefined}
                        onClick={loadMore}
                      >
                        Load more mail
                      </Button>
                    </div>
                  )}
                </Card>
              )}
            </TabsContent>
          ))}
        </Tabs>
      </div>
    </div>
  );
}
