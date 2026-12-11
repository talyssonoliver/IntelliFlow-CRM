/**
 * A small MIME reader for the fake mail providers (MVP-001): enough to read what Aurora's own
 * builder emits (nodemailer's MailComposer): folded and RFC 2047 encoded headers, multipart
 * bodies, and base64 or quoted-printable parts. Test tooling only.
 */

export interface ParsedMime {
  from: string | null;
  to: string[];
  cc: string[];
  subject: string;
  messageId: string | null;
  inReplyTo: string | null;
  text: string;
  html: string | null;
}

interface Entity {
  headers: Map<string, string>;
  body: string;
}

function splitEntity(raw: string): Entity {
  const match = /\r?\n\r?\n/.exec(raw);
  const head = match ? raw.slice(0, match.index) : raw;
  const body = match ? raw.slice(match.index + match[0].length) : '';
  const headers = new Map<string, string>();
  const unfolded = head.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0)
      headers.set(line.slice(0, colon).trim().toLowerCase(), line.slice(colon + 1).trim());
  }
  return { headers, body };
}

function decodeQuotedPrintable(text: string): Buffer {
  const joined = text.replace(/=\r?\n/g, '');
  const bytes: number[] = [];
  for (let i = 0; i < joined.length; i++) {
    const hex = joined.slice(i + 1, i + 3);
    if (joined[i] === '=' && /^[0-9A-Fa-f]{2}$/.test(hex)) {
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(joined.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

function decodeBody(entity: Entity): string {
  const encoding = (entity.headers.get('content-transfer-encoding') ?? '7bit').toLowerCase();
  if (encoding === 'base64')
    return Buffer.from(entity.body.replace(/\s+/g, ''), 'base64').toString('utf8');
  if (encoding === 'quoted-printable') return decodeQuotedPrintable(entity.body).toString('utf8');
  return entity.body;
}

/** RFC 2047 words (`=?utf-8?B?...?=` and `=?utf-8?Q?...?=`) as text. */
function decodeWords(value: string): string {
  return value
    .replace(/(\?=)\s+(=\?)/g, '$1$2')
    .replace(
      /=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g,
      (_all, _charset: string, kind: string, data: string) => {
        if (kind.toLowerCase() === 'b') return Buffer.from(data, 'base64').toString('utf8');
        return decodeQuotedPrintable(data.replace(/_/g, ' ')).toString('utf8');
      }
    );
}

function addresses(value: string | undefined): string[] {
  if (!value) return [];
  return [...decodeWords(value).matchAll(/[^\s<>,;"']{1,200}@[^\s<>,;"']{1,200}/g)].map((m) =>
    m[0].toLowerCase()
  );
}

function collect(entity: Entity, out: { text: string | null; html: string | null }): void {
  const type = entity.headers.get('content-type') ?? 'text/plain';
  const boundary = /boundary="?([^";]+)"?/i.exec(type)?.[1];
  if (/^multipart\//i.test(type) && boundary) {
    const marker = `--${boundary}`;
    for (const part of entity.body.split(marker).slice(1)) {
      if (part.startsWith('--')) break;
      collect(splitEntity(part.replace(/^\r?\n/, '')), out);
    }
    return;
  }
  const disposition = entity.headers.get('content-disposition') ?? '';
  if (/^attachment/i.test(disposition)) return;
  if (/^text\/html/i.test(type) && out.html === null) out.html = decodeBody(entity);
  else if (/^text\/plain/i.test(type) && out.text === null) out.text = decodeBody(entity);
}

export async function parseMime(raw: Buffer): Promise<ParsedMime> {
  const entity = splitEntity(raw.toString('utf8'));
  const found = { text: null as string | null, html: null as string | null };
  collect(entity, found);
  const h = entity.headers;
  const html = found.html?.trim() ?? null;
  const text =
    found.text?.trim() ??
    (html
      ? html
          .replace(/<[^<>]*>/g, ' ')
          .replace(/\s+/g, ' ')
          .trim()
      : '');
  return {
    from: addresses(h.get('from'))[0] ?? null,
    to: addresses(h.get('to')),
    cc: addresses(h.get('cc')),
    subject: decodeWords(h.get('subject') ?? ''),
    messageId: h.get('message-id') ?? null,
    inReplyTo: h.get('in-reply-to') ?? null,
    text,
    html,
  };
}
