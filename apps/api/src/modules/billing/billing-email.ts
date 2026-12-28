/** Sends the emails of Billing: the receipt a customer asks for, and word of a bill given back. */
import { senderIdentityFromEnv } from '../../lib/sender-identity';
import type { ReceiptEmailContent } from './receipt-email';

export interface BillingEmail extends ReceiptEmailContent {
  to: string;
  tags: string[];
  metadata: Record<string, string>;
}

export type EmailSent =
  | { isFailure: false; messageId: string }
  | { isFailure: true; error?: { message: string } };

export async function sendBillingEmail({ to, ...email }: BillingEmail): Promise<EmailSent> {
  const { createEmailServiceAdapter } =
    (await import('@intelliflow/adapters')) as typeof import('@intelliflow/adapters');
  const sender = createEmailServiceAdapter({
    resendApiKey: process.env.RESEND_API_KEY,
    sendgridApiKey: process.env.SENDGRID_API_KEY,
  });
  // The sender of all our emails: Resend rejects a domain that is not verified.
  const { fromAddress, fromName = 'IntelliFlow CRM' } = senderIdentityFromEnv(
    process.env,
    process.env.BILLING_FROM_EMAIL || undefined
  );
  const sent = await sender.sendEmail({
    from: { email: fromAddress, name: fromName },
    recipients: [{ email: to, type: 'to' }],
    ...email,
  });
  return sent.isFailure
    ? { isFailure: true, error: sent.error }
    : { isFailure: false, messageId: sent.value.messageId };
}
