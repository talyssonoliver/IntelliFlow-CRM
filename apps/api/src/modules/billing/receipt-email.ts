/**
 * Brand-matched content for billing receipt emails.
 *
 * Builds the subject, plain-text body, and the IntelliFlow-branded HTML body (same dark
 * palette as the Supabase Auth templates + the notification-email brand shell in
 * apps/ai-worker/src/workers/notification-email-template.ts, folded from the former
 * notifications-worker, #230) so receipts match the rest of the system's email
 * instead of bare `<p>` tags. Pure function — easy to test.
 *
 * @module billing/receipt-email
 */

/** The name and address that our other emails end with. */
const PRODUCT = 'IntelliFlow CRM';
const CONTACT = 'crm@leangency.com';
const SUPPORT = `Questions? Write to ${CONTACT}. We reply by email within one working day, UK time.`;

/** The receipt/invoice fields the email needs (a subset of the Stripe invoice). */
export interface ReceiptInvoice {
  status: string;
  paidAt?: Date | null;
  hostedInvoiceUrl?: string | null;
}

interface ReceiptEmailInput {
  receiptNumber: string;
  amountFormatted: string;
  status: string;
  paidAt?: Date;
  hostedInvoiceUrl?: string;
}

export interface ReceiptEmailContent {
  subject: string;
  textBody: string;
  htmlBody: string;
}

/** Escape the five HTML-significant characters for safe interpolation. */
function esc(input: string): string {
  return input
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function formatPaidDate(paidAt?: Date): string | undefined {
  if (!paidAt) return undefined;
  return paidAt.toLocaleDateString('en-GB', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'Europe/London',
  });
}

function row(label: string, value: string): string {
  return (
    '<tr>' +
    `<td style="padding:8px 0;color:#94a3b8;font-size:14px;">${esc(label)}</td>` +
    `<td style="padding:8px 0;color:#ffffff;font-size:14px;font-weight:600;text-align:right;">${esc(value)}</td>` +
    '</tr>'
  );
}

/** What differs between our billing emails. All of it is escaped here. */
interface Page {
  title: string;
  /** Shown beside the subject in a list of emails. */
  preview: string;
  intro: string[];
  rows: [label: string, value: string][];
  button?: { label: string; url: string };
}

function pageOf({ title, preview, intro, rows, button: link }: Page): string {
  const button = link
    ? '<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin:24px 0 0 0;"><tr><td style="text-align:center;">' +
      `<a href="${esc(link.url)}" style="display:inline-block;padding:14px 32px;background-color:#137fec;color:#ffffff;font-size:16px;font-weight:600;text-decoration:none;border-radius:8px;">${esc(link.label)}</a>` +
      '</td></tr></table>'
    : '';

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${esc(title)}</title>
</head>
<body style="margin:0;padding:0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;background-color:#0f172a;">
  <span style="display:none!important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;mso-hide:all;">${esc(preview)}</span>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:600px;margin:0 auto;padding:40px 20px;">
    <tr><td>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-bottom:32px;"><tr><td style="text-align:center;">
        <span style="display:inline-block;padding:8px 16px;background:linear-gradient(135deg,#137fec 0%,#7cc4ff 100%);border-radius:8px;color:#ffffff;font-size:14px;font-weight:600;letter-spacing:1px;">INTELLIFLOW</span>
      </td></tr></table>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#1e293b;border-radius:16px;padding:32px;">
        <tr><td>
          <h1 style="margin:0 0 8px 0;color:#ffffff;font-size:22px;font-weight:600;">${esc(title)}</h1>
          ${intro.map((text) => `<p style="margin:0 0 24px 0;color:#94a3b8;font-size:16px;line-height:1.6;">${esc(text)}</p>`).join('')}
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-top:1px solid #334155;border-bottom:1px solid #334155;">
            ${rows.map(([label, value]) => row(label, value)).join('')}
          </table>
          ${button}
          <p style="margin:24px 0 0 0;color:#94a3b8;font-size:14px;line-height:1.6;">${SUPPORT}</p>
        </td></tr>
      </table>
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="margin-top:32px;"><tr><td style="text-align:center;color:#64748b;font-size:12px;">
        <p style="margin:0;">&copy; 2026 ${PRODUCT}. All rights reserved.</p>
        <p style="margin:8px 0 0 0;">Sent by ${PRODUCT} &middot; ${CONTACT}</p>
      </td></tr></table>
    </td></tr>
  </table>
</body>
</html>`;
}

function buildHtml(data: ReceiptEmailInput, paidDate?: string): string {
  const { receiptNumber, amountFormatted, status, hostedInvoiceUrl: url } = data;
  return pageOf({
    title: `Receipt ${receiptNumber}`,
    preview: `Your ${PRODUCT} receipt ${receiptNumber} — ${amountFormatted}`,
    intro: [`Thanks for your payment. Here's your receipt from ${PRODUCT}.`],
    rows: [
      ['Receipt', receiptNumber],
      ['Amount', amountFormatted],
      ['Status', status],
      ...(paidDate ? [['Paid', paidDate] as [string, string]] : []),
    ],
    button: url ? { label: 'View receipt online', url } : undefined,
  });
}

/** Build the subject, plain-text, and branded HTML for a receipt email. */
export function buildReceiptEmail(
  receiptNumber: string,
  amountFormatted: string,
  invoice: ReceiptInvoice
): ReceiptEmailContent {
  const data: ReceiptEmailInput = {
    receiptNumber,
    amountFormatted,
    status: invoice.status,
    paidAt: invoice.paidAt ?? undefined,
    hostedInvoiceUrl: invoice.hostedInvoiceUrl ?? undefined,
  };
  const paidDate = formatPaidDate(data.paidAt);
  const subject = `Your Receipt ${data.receiptNumber} from ${PRODUCT}`;
  const textBody = [
    `Receipt: ${data.receiptNumber}`,
    `Amount: ${data.amountFormatted}`,
    `Status: ${data.status}`,
    paidDate ? `Paid: ${paidDate}` : '',
    data.hostedInvoiceUrl ? `\nView receipt: ${data.hostedInvoiceUrl}` : '',
    `\n${SUPPORT}`,
  ]
    .filter(Boolean)
    .join('\n');
  return { subject, textBody, htmlBody: buildHtml(data, paidDate) };
}

/** A bill in minor units. What no card paid of it came from the customer's credit with us. */
interface GivenBackBill {
  id: string;
  total: number;
  paidByCard: number;
  currency: string;
  number?: string;
}

/** For a customer whose plan was charged during its pause, and who has the money back. */
export function buildGivenBackEmail(bill: GivenBackBill): ReceiptEmailContent {
  const money = (amount: number) =>
    new Intl.NumberFormat('en-GB', {
      style: 'currency',
      currency: bill.currency.toUpperCase(),
    }).format(amount / 100);
  const name = bill.number ?? bill.id;
  const total = money(bill.total);
  const toCard = Math.min(bill.paidByCard, bill.total);
  const toCredit = bill.total - toCard;
  const intro = [
    `We charged ${total} for bill ${name} while your plan was paused. A paused month costs nothing, so we have refunded it in full.`,
    ...(toCard > 0
      ? [
          `${money(toCard)} goes back to your card. Your bank may need 5 to 10 working days to show it.`,
        ]
      : []),
    ...(toCredit > 0
      ? [`${money(toCredit)} is back in your credit with us and pays for your next bills.`]
      : []),
    'You do not need to do anything.',
  ];
  const title = `We refunded ${total}`;
  return {
    subject: `${title} for bill ${name} - ${PRODUCT}`,
    textBody: [...intro, SUPPORT].join('\n\n'),
    htmlBody: pageOf({
      title,
      preview: `Bill ${name} was charged while your plan was paused.`,
      intro,
      rows: [
        ['Bill', name],
        ['Refunded', total],
      ],
    }),
  };
}
