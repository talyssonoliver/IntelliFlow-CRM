/**
 * Tells the operator that a new workspace was created.
 *
 * One email per new account to the address in NEW_WORKSPACE_NOTIFY_EMAIL. It holds the
 * workspace id, when it was created (UTC), the sign-in method, whether the email is verified
 * and the email's domain: enough to notice and look the account up, no name, no full
 * address, no password or token. Without the setting nothing is sent, and one line says so the
 * first time in the process.
 * It never throws: the caller starts it after the user row exists and does not wait for it.
 */
import { escapeHtml } from '../../security/html-escape';
import { sendFailureReason } from '../calendar/booking-email';

export const NEW_WORKSPACE_NOTIFY_ENV = 'NEW_WORKSPACE_NOTIFY_EMAIL';

export interface NewWorkspaceFacts {
  tenantId: string;
  createdAt: Date;
  provider: string | null;
  emailVerified: boolean;
  email?: string;
}

interface NoticeMessage {
  to: string[];
  subject: string;
  textBody?: string;
  htmlBody?: string;
}

interface NoticeSender {
  sendEmail(message: NoticeMessage): Promise<{ isFailure: boolean; error?: unknown }>;
}

export type NewWorkspaceNoticeOutcome = 'sent' | 'not-configured' | 'no-sender' | 'failed';

/** The missing setting is said once per process, not once per new workspace. */
let notConfiguredLogged = false;

function emailDomain(email: string | undefined): string {
  const at = email?.lastIndexOf('@') ?? -1;
  return email && at > 0 && at < email.length - 1 ? email.slice(at + 1).toLowerCase() : 'none';
}

function utcStamp(date: Date): string {
  return `${date.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export function buildNewWorkspaceNotice(to: string, facts: NewWorkspaceFacts): NoticeMessage {
  const rows: Array<[string, string]> = [
    ['Workspace', facts.tenantId],
    ['Created', utcStamp(facts.createdAt)],
    ['Sign-in method', facts.provider || 'unknown'],
    ['Email verified', facts.emailVerified ? 'yes' : 'no'],
    ['Email domain', emailDomain(facts.email)],
  ];
  return {
    to: [to],
    subject: 'New Aurora workspace',
    textBody: [
      'A new workspace was created.',
      '',
      ...rows.map(([label, value]) => `${label}: ${value}`),
    ].join('\n'),
    htmlBody: [
      '<p>A new workspace was created.</p>',
      ...rows.map(([label, value]) => `<p><strong>${label}:</strong> ${escapeHtml(value)}</p>`),
    ].join('\n'),
  };
}

export async function notifyOperatorOfNewWorkspace(
  facts: NewWorkspaceFacts,
  deps: { env: Record<string, string | undefined>; sender: NoticeSender | undefined }
): Promise<NewWorkspaceNoticeOutcome> {
  const to = deps.env[NEW_WORKSPACE_NOTIFY_ENV]?.trim();
  if (!to) {
    if (!notConfiguredLogged) {
      notConfiguredLogged = true;
      console.info(
        `[new-workspace] ${NEW_WORKSPACE_NOTIFY_ENV} is not set, so no operator email is sent`
      );
    }
    return 'not-configured';
  }
  if (!deps.sender) {
    console.warn('[new-workspace] Operator email was not sent', { reason: 'no-sender' });
    return 'no-sender';
  }
  let failure: unknown;
  try {
    const result = await deps.sender.sendEmail(buildNewWorkspaceNotice(to, facts));
    if (!result.isFailure) return 'sent';
    failure = result.error;
  } catch (error) {
    failure = error;
  }
  console.warn('[new-workspace] Operator email was not sent', sendFailureReason(failure));
  return 'failed';
}
