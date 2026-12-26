/**
 * The look of a reply Aurora drafted (MVP-012, owner 25/12: "it must be fully designed email").
 *
 * One function builds the mail for both ways of sending it (Send on the panel, and Compose) and for
 * the preview shown before either, so what the person sees is what goes out. The person edits only
 * the message; the workspace's name above it and their own default signature below it (above a mail quoted at
 * its end) are added here, at sending. A saved draft therefore never holds them, and a mail never carries two.
 *
 * Ordinary emails do not come here. Tables and inline styles only, because mail programs drop
 * <style>; every text has its own colour on its own background, so a dark mode that recolours one
 * and not the other cannot hide it, and nothing depends on a picture being shown.
 */
import { resolveDefaultSignature } from '@intelliflow/domain';
import { escapeHtml, stripLineBreaks } from '../../security/html-escape';
import type { EmailRouterCtx } from './email-access';
import { sanitizeEmailHtml } from './email-html-sanitizer';
import { cleanSignatureHtml, htmlToText, signatureText } from './photo-signature';

const PAGE = '#f1f2f4';
const PAPER = '#ffffff';
const INK = '#1b1f24';
const BODY = '#343a41';
const RULE = '#e2e5e9';
const FONT = 'font-family:Arial,Helvetica,sans-serif;';
const TABLE = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';

/** What surrounds the message: whose workspace it is from and who signs it. */
export interface ReplyDesign {
  workspaceName: string | null;
  /** Cleaned; null when the person has no default signature: then nothing is added. */
  signatureHtml: string | null;
}

export interface DesignedEmail {
  html: string;
  text: string;
}

/** The caller's own default signature, else the organisation's, else null. */
export async function defaultSignature(
  c: EmailRouterCtx
): Promise<{ id: string; html: string } | null> {
  const rows: Array<{ id: string; scope: string; html: string; isDefault: boolean }> =
    await c.prismaWithTenant.emailSignature.findMany({
      where: {
        tenantId: c.tenant.tenantId,
        isDefault: true,
        OR: [{ scope: 'USER', userId: c.tenant.userId }, { scope: 'ORG' }],
      },
    });
  const chosen = resolveDefaultSignature(
    rows.filter((r) => r.scope === 'USER'),
    rows.filter((r) => r.scope === 'ORG')
  );
  return chosen ? { id: chosen.id, html: cleanSignatureHtml(chosen.html) } : null;
}

export async function loadReplyDesign(c: EmailRouterCtx): Promise<ReplyDesign> {
  const [tenant, signature]: [{ name: string } | null, { html: string } | null] = await Promise.all(
    [
      c.prismaWithTenant.tenant.findUnique({
        where: { id: c.tenant.tenantId },
        select: { name: true },
      }),
      defaultSignature(c),
    ]
  );
  return {
    workspaceName: stripLineBreaks(tenant?.name ?? '') || null,
    signatureHtml: signature?.html || null,
  };
}

/** The message as it goes into the design: cleaned, so an unclosed tag cannot break the layout. */
export function cleanMessageHtml(html: string): string {
  return sanitizeEmailHtml(html) ?? '';
}

const QUOTE_TAG = /<(\/?)blockquote\b/gi;
const QUOTE_END = '</blockquote>';

/**
 * The message and the quote it ends with, so the signature stands above the quoted mail. The quote
 * stays in the message when it is not the last thing in it, or sits inside something else.
 */
function splitQuote(messageHtml: string): { own: string; quote: string } {
  const whole = { own: messageHtml, quote: '' };
  if (!messageHtml.trimEnd().toLowerCase().endsWith(QUOTE_END)) return whole;
  let open = 0;
  for (const tag of [...messageHtml.matchAll(QUOTE_TAG)].reverse()) {
    open += tag[1] ? 1 : -1;
    if (open > 0) continue;
    const own = messageHtml.slice(0, tag.index);
    const isWhole = htmlToText(own) !== '' && cleanMessageHtml(own) === own;
    return isWhole ? { own, quote: messageHtml.slice(tag.index) } : whole;
  }
  return whole;
}

const HEADER_RULE = `border-bottom:1px solid ${RULE}`;

/** A sent mail without the workspace's name above its message, for a list that shows its first words. */
export function withoutDesignHeader(html: string): string {
  const rule = html.indexOf(HEADER_RULE);
  const end = rule === -1 ? -1 : html.indexOf('</td>', rule);
  return end === -1 ? html : html.slice(end);
}

/** `messageHtml` must come from `cleanMessageHtml` or `draftBodyHtml`. */
export function buildDesignedEmail(messageHtml: string, design: ReplyDesign): DesignedEmail {
  const { workspaceName, signatureHtml } = design;
  const { own, quote } = signatureHtml ? splitQuote(messageHtml) : { own: messageHtml, quote: '' };
  const messageRow = (content: string) =>
    `<tr><td align="left" style="padding:14px 28px 0;${FONT}font-size:16px;line-height:26px;color:${BODY};word-break:break-word;">${content}</td></tr>`;
  const header = workspaceName
    ? `<tr><td style="padding:24px 28px 18px;${HEADER_RULE};${FONT}font-size:16px;line-height:22px;font-weight:700;color:${INK};">${escapeHtml(workspaceName)}</td></tr>`
    : '';
  const signature = signatureHtml
    ? `<tr><td style="padding:20px 28px 0;${FONT}font-size:14px;line-height:20px;color:${BODY};">${signatureHtml}</td></tr>`
    : '';
  const html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"></head>' +
    `<body style="margin:0;padding:0;background-color:${PAGE};">` +
    `<table ${TABLE} width="100%" bgcolor="${PAGE}" style="background-color:${PAGE};"><tbody><tr><td align="center" style="padding:20px 8px;">` +
    `<table ${TABLE} width="640" bgcolor="${PAPER}" style="width:100%;max-width:640px;background-color:${PAPER};"><tbody>` +
    header +
    messageRow(own) +
    signature +
    (quote ? messageRow(quote) : '') +
    '<tr><td height="28" style="height:28px;font-size:0;line-height:0;">&nbsp;</td></tr>' +
    '</tbody></table></td></tr></tbody></table></body></html>';
  const text = [
    htmlToText(own),
    signatureHtml ? signatureText(signatureHtml) : '',
    htmlToText(quote),
  ]
    .filter(Boolean)
    .join('\n\n');
  return { html, text };
}
