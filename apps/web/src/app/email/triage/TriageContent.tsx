'use client';

/**
 * Enquiry triage lists (IFC-333): "Not an enquiry" (supplier, spam or automated, existing customer:
 * no lead was made) and "Needs a look" (the model was unsure, or could not read the mail). One click
 * sets the class a person says it is; an overrule to "New enquiry" makes the lead on the next sync.
 * The model's own class stays on the mail next to the person's, as a labelled example.
 */
import { useState } from 'react';
import { Badge, Button, Card, EmptyState, toast } from '@intelliflow/ui';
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

const BREADCRUMBS = [{ label: 'Email', href: '/email' }, { label: 'Enquiry triage' }];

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
}: Readonly<{ item: Item; busy: boolean; onSet: (id: string, c: TriageClass) => void }>) {
  const current = item.overrideClass ?? item.triageClass;
  return (
    <li className="space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-foreground">
          {item.subject || '(No subject)'}
        </span>
        {current && <Badge variant="secondary">{CLASS_LABEL[current]}</Badge>}
        {item.overrideClass && <Badge variant="outline">Set by you</Badge>}
        <span className="ml-auto text-xs text-muted-foreground">
          {new Date(item.receivedAt).toLocaleDateString('en-GB', { dateStyle: 'medium' })}
        </span>
      </div>
      <p className="text-xs text-muted-foreground">
        {item.fromName ? `${item.fromName} · ` : ''}
        {item.fromEmail}
      </p>
      {item.snippet && <p className="line-clamp-2 text-sm text-foreground/80">{item.snippet}</p>}
      <ReadLine item={item} />
      <fieldset className="flex flex-wrap gap-2 border-0 p-0">
        <legend className="sr-only">{`Set the class of ${item.subject}`}</legend>
        {TRIAGE_CLASSES.filter((c) => c !== current).map((c) => (
          <Button
            key={c}
            type="button"
            size="sm"
            variant={c === 'new_enquiry' ? 'default' : 'outline'}
            disabled={busy}
            onClick={() => onSet(item.id, c)}
          >
            {c === 'new_enquiry' ? 'It is an enquiry' : `Mark as ${CLASS_LABEL[c].toLowerCase()}`}
          </Button>
        ))}
      </fieldset>
    </li>
  );
}

export default function TriageContent() {
  const { isLoading: authLoading, isAuthenticated } = useRequireAuth();
  const enabled = isAuthenticated && !authLoading;
  const [bucket, setBucket] = useState<Bucket>('not_enquiry');
  const utils = trpc.useUtils();
  const counts = trpc.emailTriage.counts.useQuery(undefined, { enabled });
  const list = trpc.emailTriage.list.useQuery({ bucket, limit: 50 }, { enabled });
  const overrule = trpc.emailTriage.overrule.useMutation();

  if (authLoading || list.isLoading) {
    return <TypeSettingsLoading label="Loading enquiry triage" keyPrefix="triage" />;
  }

  const set = async (emailId: string, triageClass: TriageClass) => {
    try {
      await overrule.mutateAsync({ emailId, triageClass });
      toast({
        title: triageClass === 'new_enquiry' ? 'Marked as an enquiry' : 'Class changed',
        description:
          triageClass === 'new_enquiry'
            ? 'A lead is made from it within a few minutes.'
            : CLASS_LABEL[triageClass],
      });
      await Promise.all([
        utils.emailTriage.list.invalidate(),
        utils.emailTriage.counts.invalidate(),
      ]);
    } catch (error) {
      toast({
        title: 'Could not change it',
        description: errorText(error),
        variant: 'destructive',
      });
    }
  };

  const tab = TABS.find((t) => t.id === bucket) ?? TABS[0]!;
  const items = (list.data?.items ?? []) as Item[];
  const countOf = (id: Bucket) =>
    id === 'not_enquiry' ? counts.data?.notEnquiry : counts.data?.needsLook;

  return (
    <div className="h-full overflow-y-auto">
      <div className="p-4 sm:p-6">
        <PageHeader
          breadcrumbs={BREADCRUMBS}
          title="Enquiry triage"
          description="Aurora reads mail from people who are not yet leads. Only a new enquiry becomes a lead; the rest is listed here for you to overrule."
          className="mb-6"
        />
        <div role="tablist" aria-label="Triage lists" className="mb-4 flex flex-wrap gap-2">
          {TABS.map((t) => {
            const n = countOf(t.id);
            return (
              <Button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={t.id === bucket}
                size="sm"
                variant={t.id === bucket ? 'default' : 'outline'}
                onClick={() => setBucket(t.id)}
              >
                {t.label}
                {typeof n === 'number' ? ` (${n})` : ''}
              </Button>
            );
          })}
        </div>
        {list.error && (
          <Card className="p-4 text-sm text-destructive" role="alert">
            Could not load this list. {errorText(list.error)}
          </Card>
        )}
        {!list.error && items.length === 0 && (
          <EmptyState entity="emails" size="sm" title={tab.empty} description={tab.emptyBody} />
        )}
        {!list.error && items.length > 0 && (
          <Card className="p-0">
            <ul
              role="tabpanel"
              aria-label={tab.label}
              className="divide-y divide-border rounded-md border border-border"
            >
              {items.map((item) => (
                <MailRow key={item.id} item={item} busy={overrule.isPending} onSet={set} />
              ))}
            </ul>
          </Card>
        )}
      </div>
    </div>
  );
}
