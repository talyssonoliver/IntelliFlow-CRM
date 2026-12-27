/**
 * Finds the mail quoted at the end of a message, so the signature stands above it (MVP-012).
 *
 * Works on cleaned HTML only: every tag is closed and `<` or `>` never stands inside an attribute.
 */
import { htmlToText } from './photo-signature';

/** One element or run of text; `tag` is '' for text. The inner part is what stands between its tags. */
interface Part {
  tag: string;
  start: number;
  innerStart: number;
  innerEnd: number;
  end: number;
}

export interface SplitMessage {
  own: string;
  quote: string;
}

const TAG = /<[^<>]+>/g;
const TAG_NAME = /^<(\/?)([a-z][a-z0-9]*)/i;
const VOID_TAGS: ReadonlySet<string> = new Set(['br', 'img', 'hr', 'wbr', 'col']);
const INLINE_TAGS: ReadonlySet<string> = new Set(
  ['', 'a', 'b', 'strong', 'i', 'em', 'u', 's', 'span', 'font', 'small'] // '' is text
);
/** The line a mail program writes above a quoted mail: "On Mon, Sam wrote:". */
const WROTE_AT_END =
  /(?:wrote|escreveu|escribi\u00f3|schrieb|schreef|skrev|a \u00e9crit|ha scritto) ?:$/i;
/** The same where the name comes last: "Am Mo. schrieb Sam:", "Op ma schreef Sam:". */
const WROTE_INSIDE = [' schrieb ', ' schreef ', ' skrev '];
const WROTE_START = /^(?:on|em|el|le|il|am|op|den) /i;
const MAX_WROTE_LENGTH = 300;
/** Wrappers looked into for a quote; mail programs use one or two. */
const MAX_DEPTH = 5;

interface Tag {
  name: string;
  start: number;
  end: number;
  /** What the tag adds to the depth: 1 opens, -1 closes, 0 stands alone. */
  step: 1 | -1 | 0;
}

/** The tags in order; comments are left out. */
function tagsOf(html: string): Tag[] {
  return [...html.matchAll(TAG)].flatMap((match) => {
    const parsed = TAG_NAME.exec(match[0]);
    if (!parsed) return [];
    const name = (parsed[2] ?? '').toLowerCase();
    const opening = VOID_TAGS.has(name) ? 0 : 1;
    return [
      {
        name,
        start: match.index,
        end: match.index + match[0].length,
        step: parsed[1] ? -1 : opening,
      },
    ];
  });
}

/** The top-level parts of the HTML, or null when its tags do not pair up. */
function partsOf(html: string): Part[] | null {
  const parts: Part[] = [];
  let depth = 0;
  let cursor = 0;
  let open: Tag | null = null;
  const textUntil = (at: number) => {
    if (at <= cursor) return;
    parts.push({ tag: '', start: cursor, innerStart: cursor, innerEnd: at, end: at });
  };
  for (const tag of tagsOf(html)) {
    if (depth === 0) {
      textUntil(tag.start);
      open = tag;
    }
    depth += tag.step;
    if (depth < 0 || !open) return null;
    if (depth > 0) continue;
    const innerEnd = tag.step === 0 ? tag.end : tag.start;
    parts.push({ tag: open.name, start: open.start, innerStart: open.end, innerEnd, end: tag.end });
    cursor = tag.end;
  }
  if (depth !== 0) return null;
  textUntil(html.length);
  return parts;
}

/**
 * True when the HTML has something to read. By hand and not with `htmlToText`, whose cleaning is slow:
 * it is asked of every empty line around a quote, and a mail can hold a hundred thousand of them.
 */
const hasWords = (html: string) =>
  /[^\s\u00ad\u200b-\u200d]/.test(html.replaceAll(TAG, '').replaceAll('&nbsp;', ''));

const isEmpty = (html: string, { start, end }: Part) => {
  const part = html.slice(start, end);
  return !/<(?:img|hr)\b/i.test(part) && !hasWords(part);
};

/** Index of the last part before `before` that shows anything, or -1. */
function lastShown(html: string, parts: readonly Part[], before: number): number {
  let at = before - 1;
  while (at >= 0 && isEmpty(html, parts[at]!)) at -= 1;
  return at;
}

const cutAt = (html: string, at: number): SplitMessage => ({
  own: html.slice(0, at),
  quote: html.slice(at),
});

/** The message cut inside one of its wrappers: both sides keep that wrapper. */
function cutInside(html: string, wrapper: Part, inner: SplitMessage): SplitMessage {
  const opening = html.slice(wrapper.start, wrapper.innerStart);
  const closing = `</${wrapper.tag}>`;
  return {
    own: `${html.slice(0, wrapper.start)}${opening}${inner.own}${closing}`,
    quote: `${opening}${inner.quote}${closing}${html.slice(wrapper.end)}`,
  };
}

function isWroteLine(line: string): boolean {
  if (line.length > MAX_WROTE_LENGTH) return false;
  if (WROTE_AT_END.test(line)) return true;
  const lower = line.toLowerCase();
  return (
    WROTE_START.test(line) &&
    line.endsWith(':') &&
    WROTE_INSIDE.some((verb) => lower.includes(verb))
  );
}

/** Index of the part where the "... wrote:" line that ends at `last` starts, or -1. */
function wroteLineStart(html: string, parts: readonly Part[], last: number): number {
  const isInline = (at: number) => at >= 0 && INLINE_TAGS.has(parts[at]!.tag);
  const lineStart = (from: number) => {
    let at = from;
    while (isInline(at - 1)) at -= 1;
    return at;
  };
  // As one line, also when the source breaks it.
  const textFrom = (at: number) =>
    htmlToText(html.slice(parts[at]!.start, parts[last]!.end)).replaceAll(/\s+/g, ' ');
  const start = lineStart(last);
  const line = textFrom(start);
  // A long name puts the address on a second line.
  if (!WROTE_START.test(line) && parts[start - 1]?.tag === 'br' && isInline(start - 2)) {
    const above = lineStart(start - 2);
    const both = textFrom(above);
    if (WROTE_START.test(both) && isWroteLine(both)) return above;
  }
  return isWroteLine(line) ? start : -1;
}

/** The message cut before the "... wrote:" line that ends at `last`, or null when there is none. */
function cutAtWroteLine(
  html: string,
  parts: readonly Part[],
  last: number,
  depth: number
): SplitMessage | null {
  const block = parts[last];
  if (!block) return null;
  if (INLINE_TAGS.has(block.tag)) {
    const start = wroteLineStart(html, parts, last);
    return start === -1 ? null : cutAt(html, parts[start]!.start);
  }
  if ((block.tag !== 'p' && block.tag !== 'div') || depth >= MAX_DEPTH) return null;
  const innerHtml = html.slice(block.innerStart, block.innerEnd);
  const inner = partsOf(innerHtml);
  if (!inner) return null;
  const split = cutAtWroteLine(
    innerHtml,
    inner,
    lastShown(innerHtml, inner, inner.length),
    depth + 1
  );
  if (!split) return null;
  return hasWords(split.own) ? cutInside(html, block, split) : cutAt(html, block.start);
}

/** The message cut before the quote it ends with; `own` may hold nothing to read. */
function cut(html: string, depth: number): SplitMessage | null {
  const parts = partsOf(html);
  if (!parts) return null;
  let at = lastShown(html, parts, parts.length);
  const last = parts[at];
  if (!last) return null;
  if (last.tag === 'div' && depth < MAX_DEPTH) {
    const inner = cut(html.slice(last.innerStart, last.innerEnd), depth + 1);
    if (!inner) return null;
    // The person's own words share the wrapper.
    if (hasWords(inner.own)) return cutInside(html, last, inner);
  } else if (last.tag !== 'blockquote') {
    return null;
  }
  // Two quotes in a row are one.
  let above = lastShown(html, parts, at);
  while (parts[above]?.tag === 'blockquote') {
    at = above;
    above = lastShown(html, parts, at);
  }
  return cutAtWroteLine(html, parts, above, depth) ?? cutAt(html, parts[at]!.start);
}

/** The message and the quote it ends with. No quote when it is followed by words, or is all there is. */
export function splitQuote(messageHtml: string): SplitMessage {
  const split = /<blockquote\b/i.test(messageHtml) ? cut(messageHtml, 0) : null;
  return split && hasWords(split.own) ? split : { own: messageHtml, quote: '' };
}
