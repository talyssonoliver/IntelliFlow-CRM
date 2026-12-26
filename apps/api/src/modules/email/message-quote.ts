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
const WROTE = /(?:wrote|escreveu|escribi\u00f3|schrieb|a \u00e9crit|ha scritto) ?:$/i;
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

const isEmpty = (html: string, { start, end }: Part) => {
  const part = html.slice(start, end);
  return !/<(?:img|hr)\b/i.test(part) && htmlToText(part) === '';
};

/** Index of the last part before `before` that shows anything, or -1. */
function lastShown(html: string, parts: readonly Part[], before: number): number {
  let at = before - 1;
  while (at >= 0 && isEmpty(html, parts[at]!)) at -= 1;
  return at;
}

/** Where the quote at `at` starts, with the "... wrote:" line above it when there is one. */
function quoteStart(html: string, parts: readonly Part[], at: number): number {
  const plain = parts[at]!.start;
  const last = lastShown(html, parts, at);
  if (last === -1) return plain;
  let first = last;
  if (INLINE_TAGS.has(parts[last]!.tag)) {
    while (first > 0 && INLINE_TAGS.has(parts[first - 1]!.tag)) first -= 1;
  }
  const line = htmlToText(html.slice(parts[first]!.start, parts[last]!.end));
  const isWroteLine = line.length <= MAX_WROTE_LENGTH && !line.includes('\n') && WROTE.test(line);
  return isWroteLine ? parts[first]!.start : plain;
}

/** The message cut before the quote it ends with; `own` may hold nothing to read. */
function cut(html: string, depth: number): SplitMessage | null {
  const parts = partsOf(html);
  if (!parts) return null;
  const at = lastShown(html, parts, parts.length);
  const last = parts[at];
  if (!last) return null;
  if (last.tag === 'div' && depth < MAX_DEPTH) {
    const inner = cut(html.slice(last.innerStart, last.innerEnd), depth + 1);
    if (!inner) return null;
    if (htmlToText(inner.own) !== '') {
      // The person's own words share the wrapper: both sides keep it.
      const wrapper = html.slice(last.start, last.innerStart);
      return {
        own: `${html.slice(0, last.start)}${wrapper}${inner.own}</div>`,
        quote: `${wrapper}${inner.quote}</div>${html.slice(last.end)}`,
      };
    }
  } else if (last.tag !== 'blockquote') {
    return null;
  }
  const start = quoteStart(html, parts, at);
  return { own: html.slice(0, start), quote: html.slice(start) };
}

/** The message and the quote it ends with. No quote when it is followed by words, or is all there is. */
export function splitQuote(messageHtml: string): SplitMessage {
  const split = /<blockquote\b/i.test(messageHtml) ? cut(messageHtml, 0) : null;
  return split && htmlToText(split.own) !== '' ? split : { own: messageHtml, quote: '' };
}
