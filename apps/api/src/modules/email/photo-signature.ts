/**
 * A signature with a round photo, a name, a role and a linked company (MVP-012, owner 25/12).
 *
 * The person fills in a form; this file writes the HTML, with every value escaped. It is stored in
 * the same column as a pasted signature, whose strict cleaning would take the round photo away, so
 * only HTML this file wrote is spared that cleaning: `readPhotoSignature` reads the values back,
 * writes the HTML again and accepts it only when both are the same, character for character.
 */
import sanitizeHtml from 'sanitize-html';
import { photoSignatureSchema, type PhotoSignature } from '@intelliflow/validators';
import { escapeHtml } from '../../security/html-escape';
import { sanitizeSignatureHtml } from './signature-sanitizer';

const INK = '#1b1f24';
const MUTED = '#5c646d';
const FONT = 'font-family:Arial,Helvetica,sans-serif;';
const PHOTO_SIZE = 56;

function roleLine({ role, company, link }: PhotoSignature): string {
  const parts: string[] = [];
  if (role) parts.push(`<span>${escapeHtml(role)}</span>`);
  if (company && link) {
    parts.push(
      `<a href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer" style="color:${MUTED};">${escapeHtml(company)}</a>`
    );
  }
  if (parts.length === 0) return '';
  return `<p style="margin:2px 0 0;${FONT}font-size:14px;line-height:20px;color:${MUTED};">${parts.join(', ')}</p>`;
}

export function buildPhotoSignature(photo: PhotoSignature): string {
  return (
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0;"><tbody><tr>' +
    `<td width="70" valign="middle" style="width:70px;padding:0;"><img src="${escapeHtml(photo.photoUrl)}" alt="${escapeHtml(photo.name)}" width="${PHOTO_SIZE}" height="${PHOTO_SIZE}" style="display:block;margin:0;border:0;width:${PHOTO_SIZE}px;height:${PHOTO_SIZE}px;object-fit:cover;border-radius:${PHOTO_SIZE / 2}px;"></td>` +
    `<td valign="middle" style="padding:0;"><p style="margin:0;${FONT}font-size:15px;line-height:20px;font-weight:700;color:${INK};">${escapeHtml(photo.name)}</p>${roleLine(photo)}</td>` +
    '</tr></tbody></table>'
  );
}

const ESCAPED: ReadonlyArray<readonly [string, string]> = [
  ['&lt;', '<'],
  ['&gt;', '>'],
  ['&quot;', '"'],
  ['&#39;', "'"],
  // Last, so "&amp;lt;" becomes the text "&lt;" and not "<".
  ['&amp;', '&'],
];

function unescapeHtml(value: string): string {
  return ESCAPED.reduce((text, [entity, char]) => text.replaceAll(entity, char), value);
}

/** The text between two markers, or undefined when either is missing. */
function between(html: string, start: string, end: string): string | undefined {
  const from = html.indexOf(start);
  if (from === -1) return undefined;
  const to = html.indexOf(end, from + start.length);
  return to === -1 ? undefined : unescapeHtml(html.slice(from + start.length, to));
}

/** The form's values when this file wrote the HTML, else null (a pasted or changed signature). */
export function readPhotoSignature(html: string): PhotoSignature | null {
  const parsed = photoSignatureSchema.safeParse({
    photoUrl: between(html, '<img src="', '"'),
    name: between(html, '" alt="', '"'),
    role: between(html, '<span>', '</span>'),
    link: between(html, '<a href="', '"'),
    company: between(html, `style="color:${MUTED};">`, '</a>'),
  });
  return parsed.success && buildPhotoSignature(parsed.data) === html ? parsed.data : null;
}

/** A stored signature, safe to show or send: ours as written, any other through the strict cleaning. */
export function cleanSignatureHtml(html: string): string {
  return readPhotoSignature(html) ? html : sanitizeSignatureHtml(html);
}

const BLOCK_END = /<\/(?:div|li|tr|h[1-6]|blockquote|table)>|<br\s*\/?>/gi;
const PARAGRAPH_END = /<\/p>/gi;
const CELL_END = /<\/t[dh]>/gi;
const LINK_START = '<a href="';

/** Links as "text (address)"; a link whose text is its address is written once. */
function spellOutLinks(html: string): string {
  const [before = '', ...links] = html.split(LINK_START);
  return links.reduce((text, link) => {
    const hrefEnd = link.indexOf('">');
    const labelEnd = link.indexOf('</a>');
    if (labelEnd === -1) return text + link.slice(hrefEnd + 2);
    const href = link.slice(0, hrefEnd);
    const label = link.slice(hrefEnd + 2, labelEnd).trim();
    const address = /^https?:/i.test(href) && label !== href ? ` (${href})` : '';
    return `${text}${label}${address}${link.slice(labelEnd)}`;
  }, before);
}

/**
 * HTML as the plain text part of a mail: one line per block, no tags, entities as characters, and
 * a blank line between paragraphs unless `tight` (a signature).
 */
export function htmlToText(html: string, { tight = false } = {}): string {
  const lines = html
    .replaceAll(PARAGRAPH_END, tight ? '</p>\n' : '</p>\n\n')
    .replaceAll(CELL_END, (tag) => `${tag} `)
    .replaceAll(BLOCK_END, (tag) => `${tag}\n`);
  // First with its links, each now in the one form the cleaner writes; then without any tag.
  const linked = sanitizeHtml(lines, { allowedTags: ['a'], allowedAttributes: { a: ['href'] } });
  const text = sanitizeHtml(spellOutLinks(linked), { allowedTags: [], allowedAttributes: {} });
  return unescapeHtml(text)
    .replaceAll('\u00a0', ' ')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replaceAll(/\n{3,}/g, '\n\n')
    .trim();
}

/** The signature in the plain text part; the photo signature also spells out its link. */
export function signatureText(html: string): string {
  const photo = readPhotoSignature(html);
  if (!photo) return htmlToText(html, { tight: true });
  const line = [photo.role, photo.company].filter(Boolean).join(', ');
  return [photo.name, line, photo.link].filter(Boolean).join('\n');
}
