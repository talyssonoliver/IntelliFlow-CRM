/**
 * Gaps an AI-drafted reply leaves for a person to fill, such as "[COMPANY NUMBER]" or "[Your name]"
 * (owner 25/12: "We must block send and alert the user with the suggestions on brackets to be
 * replaced before sending"). Text or HTML; a Markdown link "[label](address)" is not a gap.
 */
const BRACKETED = /\[[^[\]]{1,300}\](?!\((?:https?:|mailto:|tel:|www\.|\/|#))/gi;

/** A gap names something: letters of any alphabet, a currency sign or a line to write on. */
const NAMES_SOMETHING = /[\p{L}\p{Sc}_]/u;

/** Exactly the tags a mail server adds to a subject, kept in "Re: [EXTERNAL] ...": never a gap. */
const MAIL_TAG = /^\[ ?(?:external(?: e-?mail| sender)?|ext|(?:suspected )?spam|caution) ?\]$/i;

/** Tags that sit inside a word or phrase; any other tag separates words. */
const INLINE_TAG = /<\/?(?:a|b|em|font|i|mark|s|small|span|strong|sub|sup|u)\b[^<>]*>/gi;
const HIDDEN_BLOCK = /<(style|script)\b[^<>]*>[^<]*<\/\1>/gi;
const ANY_TAG = /<[!/a-z][^<>]*>/gi;

function withoutComments(html: string): string {
  return html
    .split('<!--')
    .map((part, index) => {
      const end = part.indexOf('-->');
      return index === 0 || end < 0 ? part : part.slice(end + 3);
    })
    .join('');
}

/** What a reader sees, on one line, so a gap split by formatting or a line break is still one gap. */
function readableText(part: string): string {
  return withoutComments(part)
    .replace(HIDDEN_BLOCK, ' ')
    .replace(INLINE_TAG, '')
    .replace(ANY_TAG, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ');
}

/** Plain text has no tags: "<info@[DOMAIN]>" is shown as typed, so it is not read as one. */
function plainText(text: string | null | undefined): string {
  return (text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;');
}

function gapsIn(part: string | null | undefined): string[] {
  const found = readableText(part ?? '').match(BRACKETED) ?? [];
  return found.filter((text) => NAMES_SOMETHING.test(text));
}

/** Each distinct gap still in the email, in reading order. The subject comes first; bodies are HTML. */
export function findUnfilledPlaceholders(
  subject: string | null | undefined,
  ...bodies: ReadonlyArray<string | null | undefined>
): string[] {
  const inSubject = gapsIn(plainText(subject)).filter((gap) => !MAIL_TAG.test(gap));
  return [...new Set([...inSubject, ...bodies.flatMap(gapsIn)])];
}

/** The same for a reply still in plain text, as Aurora drafts it. */
export function findUnfilledInPlainText(
  subject: string | null | undefined,
  body: string | null | undefined
): string[] {
  return findUnfilledPlaceholders(subject, plainText(body));
}
