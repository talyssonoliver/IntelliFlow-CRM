'use client';

/**
 * IFC-333: what Aurora read from the enquiry email this lead was made from: the job details the
 * email states (a detail the email does not state is not shown, never guessed), the model's reason,
 * and the source email. Shown only for a lead made from a triaged enquiry.
 */
import { useId } from 'react';
import { Card } from '@intelliflow/ui';
import { api } from '@/lib/api';

const ROWS: ReadonlyArray<readonly [key: string, label: string]> = [
  ['work', 'Work'],
  ['address', 'Address'],
  ['postcode', 'Postcode'],
  ['when', 'When'],
  ['budget', 'Budget'],
  ['phone', 'Phone'],
];

interface EnquiryDetailsCardProps {
  leadId: string;
  enabled: boolean;
  /** Opens the lead's Emails tab, where the source email is. */
  onOpenEmails?: () => void;
}

export function EnquiryDetailsCard({
  leadId,
  enabled,
  onOpenEmails,
}: Readonly<EnquiryDetailsCardProps>) {
  const titleId = useId();
  const { data } = api.emailTriage.forLead.useQuery({ leadId }, { enabled });
  if (!data) return null;
  const { mail, details } = data;
  const read = ROWS.filter(([key]) => details[key as keyof typeof details]);
  const pct = mail.confidence === null ? null : Math.round(mail.confidence * 100);
  return (
    <Card className="p-6 max-sm:p-3" data-testid="enquiry-details-card">
      <section aria-labelledby={titleId}>
        <h3 id={titleId} className="mb-1 text-lg font-semibold text-slate-900 dark:text-white">
          Enquiry details
        </h3>
        <p className="mb-4 text-xs text-slate-600 dark:text-slate-300">
          Read by Aurora from the sender&apos;s email
          {pct === null ? '' : ` (${pct}% sure it is an enquiry)`}. Only what the email says is
          shown.
        </p>
        {read.length > 0 ? (
          <dl className="space-y-2 text-sm">
            {read.map(([key, label]) => (
              <div key={key} className="grid grid-cols-[6rem_1fr] gap-x-4">
                <dt className="text-slate-600 dark:text-slate-300">{label}</dt>
                <dd className="break-words font-medium text-slate-900 dark:text-white">
                  {details[key as keyof typeof details]}
                </dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className="text-sm text-slate-600 dark:text-slate-300">
            The email does not state any job details.
          </p>
        )}
        <div className="mt-4 border-t border-slate-200 pt-3 text-xs text-slate-600 dark:border-slate-700 dark:text-slate-300">
          Source email: <span className="font-medium">{mail.subject || '(No subject)'}</span>
          {onOpenEmails && (
            <>
              {' · '}
              <button
                type="button"
                onClick={onOpenEmails}
                className="inline-flex min-h-6 items-center text-blue-700 underline hover:no-underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 dark:text-blue-300"
              >
                Open in Emails
              </button>
            </>
          )}
          {mail.reason && <p className="mt-1">Why: {mail.reason}</p>}
        </div>
      </section>
    </Card>
  );
}
