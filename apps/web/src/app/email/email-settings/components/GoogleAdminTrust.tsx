'use client';

/**
 * MVP-011: reading a Google mailbox needs gmail.readonly, which Google grants a Google Workspace
 * account once the domain's admin trusts Aurora's OAuth client (admin-trusted apps need no paid
 * assessment); MVP-013: the calendar permission is held back the same way. Until then the mailbox
 * sends only. This card says so plainly, with the client ID
 * and the four Admin console steps, and offers the next sign-in: Check again (the read permission
 * only, after the admin trusted Aurora) or connect for sending only. A personal @gmail.com address has
 * no admin to ask, so it gets PersonalGmailNotice instead.
 */
import { Button } from '@intelliflow/ui';
import { CopyField } from '@/components/shared/copy-field';

export const ADMIN_TRUST_STEPS = [
  'Sign in to admin.google.com as a super admin.',
  'Open Security, then Access and data control, then API controls, and choose Manage Third-Party App Access.',
  'Choose Configure new app, search for the client ID below and select Aurora.',
  'Choose who it applies to, set its access to Trusted, and confirm.',
] as const;

export interface GoogleAdminTrustProps {
  /** The Google OAuth client id the admin trusts; null when Google is not set up here. */
  clientId: string | null;
  /** What happened, in one sentence (connected for sending only, or Google blocked the sign-in). */
  lead: string;
  /** Re-test reading, once the admin trusted Aurora: asks Google for the read permission only. */
  onCheckAgain?: () => void;
  /** Connect for sending only, when Google blocks the sign-in with reading. */
  onSendOnly?: () => void;
  pending: boolean;
  idPrefix: string;
}

export function GoogleAdminTrust({
  clientId,
  lead,
  onCheckAgain,
  onSendOnly,
  pending,
  idPrefix,
}: Readonly<GoogleAdminTrustProps>) {
  const titleId = `${idPrefix}-admin-trust-title`;
  return (
    <section
      aria-labelledby={titleId}
      className="space-y-3 rounded-lg border border-border bg-muted/40 p-3 text-sm"
      data-testid="google-admin-trust"
    >
      <h3 id={titleId} className="font-medium text-foreground">
        Ask your Google Workspace admin to trust Aurora
      </h3>
      <p className="text-muted-foreground">
        {lead} Aurora logs the email leads and contacts send you, and syncs your Google Calendar,
        once your Google Workspace admin trusts it. Until then, email you send still leaves from
        this mailbox.
      </p>
      {onCheckAgain && (
        <p className="text-muted-foreground">
          Once your admin has done this, choose Check again: Google asks only for the reading
          permission, and your mailbox keeps sending in the meantime.
        </p>
      )}
      <ol className="list-decimal space-y-1 pl-5 text-foreground">
        {ADMIN_TRUST_STEPS.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      {clientId && (
        <CopyField id={`${idPrefix}-google-client-id`} label="Aurora client ID" value={clientId} />
      )}
      {(onCheckAgain || onSendOnly) && (
        <div className="flex flex-wrap gap-2">
          {onCheckAgain && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={onCheckAgain}
            >
              Check again
            </Button>
          )}
          {onSendOnly && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={onSendOnly}
            >
              Connect for sending only
            </Button>
          )}
        </div>
      )}
    </section>
  );
}

/**
 * A personal @gmail.com mailbox: sending works, and Aurora does not read its replies yet. Google
 * grants reading mail only to an app it has reviewed, or to a Workspace domain whose admin trusts
 * it, and a personal account has neither: there is no admin to ask, so this says so instead.
 */
export function PersonalGmailNotice({ idPrefix }: Readonly<{ idPrefix: string }>) {
  const titleId = `${idPrefix}-personal-gmail-title`;
  return (
    <section
      aria-labelledby={titleId}
      className="space-y-2 rounded-lg border border-border bg-muted/40 p-3 text-sm"
      data-testid="personal-gmail-notice"
    >
      <h3 id={titleId} className="font-medium text-foreground">
        Sending works. Reading your replies is not available for personal Gmail yet.
      </h3>
      <p className="text-muted-foreground">
        Email you send from this Gmail address leaves from it as usual. Aurora cannot yet log the
        replies that leads and contacts send back to a personal Gmail address, and there is no
        administrator who can change that. For replies to land in Aurora, connect a Google
        Workspace, Microsoft or Zoho Mail address.
      </p>
    </section>
  );
}
