/**
 * IFC-333: what an inbound email from a synced mailbox is, and what a new enquiry says.
 *
 * Pure rules, shared by the API (which queues the reading and acts on its result) and the AI worker
 * (which runs the model). Nothing here calls a model or a database.
 *
 * - `prefilterMail`: obvious non-enquiries (auto-replies, bounces, newsletters) are settled without
 *   a model call. The API's header guard (mail-sync-automated.ts) runs before this, so this only
 *   adds what the text itself shows.
 * - `settleClassification`: a result under the confidence floor is never guessed; it goes to the
 *   "needs a look" list with no class.
 * - `verifyExtraction`: a job detail is kept only when the email text supports it. The model must
 *   quote the words it read; the quote must occur in the email, and a phone number or postcode must
 *   occur in it as such. Everything else is null, never a guess.
 */

export const TRIAGE_CLASSES = [
  'new_enquiry',
  'existing_customer',
  'supplier',
  'spam_automated',
] as const;
export type TriageClass = (typeof TRIAGE_CLASSES)[number];

/** Where a mail is in triage. PENDING: queued for reading. */
export const TRIAGE_STATUSES = ['PENDING', 'CLASSIFIED', 'NEEDS_LOOK'] as const;
export type TriageStatus = (typeof TRIAGE_STATUSES)[number];

/** Below this the model is unsure: the mail is listed for a person instead of being guessed. */
export const TRIAGE_CONFIDENCE_FLOOR = 0.7;

export function isTriageClass(value: unknown): value is TriageClass {
  return typeof value === 'string' && (TRIAGE_CLASSES as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------------------------
// Pre-filter
// ---------------------------------------------------------------------------------------------

export interface PrefilterInput {
  subject: string;
  body: string;
}

export interface PrefilterHit {
  triageClass: 'spam_automated';
  reason: string;
}

const AUTO_SUBJECT: ReadonlyArray<[RegExp, string]> = [
  [/^\s*(?:automatic|auto)[\s-]*reply\b/i, 'automatic reply'],
  [/^\s*auto:/i, 'automatic reply'],
  [/^\s*out of (?:the )?office\b/i, 'out of office'],
  [/^\s*undeliverable\b/i, 'bounce'],
  [/\bdelivery status notification\b/i, 'bounce'],
  [/\bmail delivery (?:failed|failure|subsystem)\b/i, 'bounce'],
  [/\bdelivery has failed\b/i, 'bounce'],
  [/\bmessage (?:could not be|was not) delivered\b/i, 'bounce'],
];

const UNSUBSCRIBE = /\bunsubscribe\b/i;
const BULK_MARKERS = [
  /\bview (?:this )?(?:email|message|mail) in (?:your|a) browser\b/i,
  /\bnewsletter\b/i,
  /\bmanage (?:your )?(?:email )?(?:preferences|subscriptions?)\b/i,
  /\byou are receiving this (?:email|message) because\b/i,
  /\bsent to you because you (?:subscribed|signed up)\b/i,
];

/**
 * A mail the text alone shows is not an enquiry, or null. Conservative on purpose: a passing
 * "unsubscribe" in a person's message is not enough; it takes that word with a bulk-mail marker.
 */
export function prefilterMail(mail: PrefilterInput): PrefilterHit | null {
  for (const [pattern, label] of AUTO_SUBJECT) {
    if (pattern.test(mail.subject)) {
      return { triageClass: 'spam_automated', reason: `prefilter: ${label} subject` };
    }
  }
  // The subject counts as bulk-mail text, but never alone: "Quote for newsletter design" is an
  // enquiry. It takes the word "unsubscribe" in the body with a marker in the subject or body.
  const text = `${mail.subject}\n${mail.body}`;
  if (UNSUBSCRIBE.test(mail.body) && BULK_MARKERS.some((marker) => marker.test(text))) {
    return { triageClass: 'spam_automated', reason: 'prefilter: newsletter or bulk mail text' };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Confidence
// ---------------------------------------------------------------------------------------------

export type Settled =
  | { outcome: 'classified'; triageClass: TriageClass }
  | { outcome: 'needs_look' };

export function settleClassification(result: {
  triageClass: TriageClass;
  confidence: number;
}): Settled {
  if (!Number.isFinite(result.confidence) || result.confidence < TRIAGE_CONFIDENCE_FLOOR) {
    return { outcome: 'needs_look' };
  }
  return { outcome: 'classified', triageClass: result.triageClass };
}

// ---------------------------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------------------------

export const EXTRACTION_FIELDS = [
  'work',
  'address',
  'postcode',
  'when',
  'budget',
  'phone',
] as const;
export type ExtractionField = (typeof EXTRACTION_FIELDS)[number];

/** One field as the model returns it: the value and the words of the email it came from. */
export interface RawFieldReading {
  value: string;
  quote: string;
}
export type RawExtraction = Record<ExtractionField, RawFieldReading | null>;
export type VerifiedExtraction = Record<ExtractionField, string | null>;

const MIN_QUOTE = 3;
const MAX_VALUE = 300;

/** Lower case, one space between words. */
function squash(text: string): string {
  return text.toLowerCase().replaceAll(/\s+/g, ' ').trim();
}

function digitsOf(text: string): string {
  return text.replaceAll(/\D/g, '');
}

/** UK postcode shape (outward code, optional space, inward code). */
const POSTCODE_SHAPE = /^[A-Z]{1,2}\d[A-Z\d]?\s?\d[A-Z]{2}$/i;

function compactPostcode(text: string): string {
  return text.replaceAll(/\s+/g, '').toUpperCase();
}

/**
 * A phone number as a comparable key. The international prefix (+ or 00) is part of the number:
 * a UK number (country code 44, or written nationally with a trunk 0) keys on its national digits
 * after the trunk 0, so "+44 (0)20 7946 0000", "+44 20 7946 0000", "0044 20 7946 0000" and
 * "020 7946 0000" all give "U2079460000". A number with any other explicit country code keeps that
 * code ("+1 207 946 0000" gives "F12079460000"), so it never equals a UK number.
 */
function phoneKey(text: string): string {
  let digits = digitsOf(text);
  let international = text.trim().startsWith('+');
  if (digits.startsWith('00')) {
    digits = digits.slice(2);
    international = true;
  }
  if (international && !digits.startsWith('44')) return `F${digits}`;
  // 44 without a plus is a country code only on a number long enough to carry it (447700900123).
  if ((international || digits.length >= 12) && digits.startsWith('44')) digits = digits.slice(2);
  if (digits.startsWith('0')) digits = digits.slice(1);
  return `U${digits}`;
}

const PHONE_CHARS = new Set([' ', '.', '-', '(', ')', '+']);
const isDigit = (ch: string) => ch >= '0' && ch <= '9';

/**
 * The phone-shaped spans of a text: runs of digits joined only by spaces, dots, dashes, brackets
 * and a plus. A letter or other punctuation ends a span, so digits of unrelated numbers are never
 * joined ("Order 07700. Budget 900123" holds the spans "07700" and "900123").
 */
function phoneSpans(text: string): string[] {
  const spans: string[] = [];
  let current = '';
  const flush = () => {
    if (isDigit(current.replaceAll(/\D/g, '').charAt(0))) spans.push(current);
    current = '';
  };
  for (const ch of text) {
    if (ch === '+' && current !== '') flush();
    if (isDigit(ch) || (current !== '' && PHONE_CHARS.has(ch)) || (ch === '+' && current === '')) {
      current += ch;
    } else {
      flush();
    }
  }
  flush();
  return spans;
}

/** Unicode spaces and dashes written for ASCII ones (NBSP, thin spaces, en and em dashes). */
function asciiPunctuation(text: string): string {
  return text
    .replaceAll(/[\u00A0\u2000-\u200A\u202F\u3000]/g, ' ')
    .replaceAll(/[\u2010-\u2015\u2212]/g, '-');
}

/**
 * Whether any run of whole digit groups of the span has the wanted phone key. A group that carries
 * an international prefix (a leading + or 00) is followed by its country code and number, so no
 * run may start after it and read the rest as a national number ("+1 207 946 0000" is not
 * "207 946 0000").
 */
function spanHoldsPhone(span: string, wanted: string): boolean {
  const groups = span.match(/\d+/g) ?? [];
  const plus = span.startsWith('+') ? '+' : '';
  const prefixed = groups.findIndex((g, i) => (i === 0 && plus === '+') || g.startsWith('00'));
  const lastStart = prefixed === -1 ? groups.length - 1 : prefixed;
  for (let from = 0; from <= lastStart; from += 1) {
    for (let to = from; to < groups.length; to += 1) {
      const prefix = from === 0 ? plus : '';
      if (phoneKey(prefix + groups.slice(from, to + 1).join('')) === wanted) return true;
    }
  }
  return false;
}

/**
 * The phone is in the email when a run of whole digit groups of one phone-shaped span has the same
 * key ("Flat 12. 07700 900123" holds the number after the flat number).
 */
function phoneInText(phone: string, text: string): boolean {
  const wanted = phoneKey(phone);
  if (wanted.length < 8) return false;
  return phoneSpans(asciiPunctuation(text)).some((span) => spanHoldsPhone(span, wanted));
}

/** Whole words of a text: letters and digits only, so a postcode is never found inside another. */
function wordTokens(text: string): string[] {
  return text.match(/[A-Za-z0-9]+/g) ?? [];
}

/** The postcode is in the email as a whole postcode (one word, or outward and inward code words). */
function postcodeInText(postcode: string, text: string): boolean {
  if (!POSTCODE_SHAPE.test(postcode.trim())) return false;
  const wanted = compactPostcode(postcode);
  const tokens = wordTokens(text);
  return tokens.some(
    (token, i) =>
      compactPostcode(token) === wanted ||
      (i + 1 < tokens.length && compactPostcode(`${token}${tokens[i + 1]}`) === wanted)
  );
}

function cleanValue(value: string): string | null {
  const trimmed = value.replaceAll(/\s+/g, ' ').trim().slice(0, MAX_VALUE);
  return trimmed === '' ? null : trimmed;
}

/** Whole words, lower case: the stated normalisation for comparing a value with its quote. */
function wordsOf(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

const isWordChar = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}]/u.test(ch);
const isNumberJoiner = (ch: string | undefined) => ch === ',' || ch === '.';

/** The quote does not start or end inside a larger word or number in the text. */
function onTokenBoundaries(text: string, at: number, quote: string): boolean {
  const first = quote.charAt(0);
  const last = quote.charAt(quote.length - 1);
  const before = text.charAt(at - 1) || undefined;
  const after = text.charAt(at + quote.length) || undefined;
  if (isWordChar(first) && isWordChar(before)) return false;
  if (isWordChar(last) && isWordChar(after)) return false;
  // "50,000" is not in "350,000" and "350" is not in "350,000": no digit across a , or .
  const digitBefore = isNumberJoiner(before) && /\d/.test(text.charAt(at - 2));
  const digitAfter = isNumberJoiner(after) && /\d/.test(text.charAt(at + quote.length + 1));
  if (/\d/.test(first) && digitBefore) return false;
  return !(/\d/.test(last) && digitAfter);
}

/** Where the quote first occurs in the (lower case) text on token boundaries, or -1. */
function findQuote(text: string, quote: string): number {
  let at = text.indexOf(quote);
  while (at >= 0 && !onTokenBoundaries(text, at, quote)) at = text.indexOf(quote, at + 1);
  return at;
}

/** The email's own wording of a quote (original case), found ignoring case and spacing. */
function sourceWording(emailText: string, quote: string): string | null {
  const collapsed = emailText.replaceAll(/\s+/g, ' ');
  const lower = collapsed.toLowerCase();
  if (lower.length !== collapsed.length) return cleanValue(quote);
  const at = findQuote(lower, quote);
  return at < 0 ? null : cleanValue(collapsed.slice(at, at + quote.length));
}

/** Fields kept as the email's own words: a paraphrase of an amount or a date is not trusted. */
const SOURCE_WORDING_FIELDS: readonly ExtractionField[] = ['when', 'budget'];

/** One field's value when the email supports it, else null. */
function verifyField(
  field: ExtractionField,
  reading: RawFieldReading,
  emailText: string,
  squashedText: string
): string | null {
  const value = cleanValue(reading.value ?? '');
  if (value === null) return null;
  if (field === 'phone') return phoneInText(value, emailText) ? value : null;
  if (field === 'postcode') {
    return postcodeInText(value, emailText) ? value.toUpperCase().replaceAll(/\s+/g, ' ') : null;
  }
  const quote = squash(reading.quote ?? '');
  if (quote.length < MIN_QUOTE || findQuote(squashedText, quote) < 0) return null;
  // The email's own words for an amount or a date.
  if (SOURCE_WORDING_FIELDS.includes(field)) return sourceWording(emailText, quote);
  // Work and address: the value may be shorter than its quote, but every word of it must be in it
  // (a work word may be cut short, "rewire" for "rewired"; a number or an address word must match
  // exactly).
  const quoted = wordsOf(quote);
  const words = wordsOf(value);
  // The only prefix tolerance: the WORK description, where the model may shorten a word of the
  // quote ("rewire" for "rewired"). An address word never is: "Mill" is not "Millbank".
  const cutShort = field === 'work';
  const same = (q: string, w: string) =>
    q === w || (cutShort && !/\d/.test(w) && w.length >= 4 && q.startsWith(w));
  if (words.length === 0) return null;
  if (field === 'address') {
    // An address is a run of the quote's own words, in order: never one assembled from words and
    // numbers that sit apart ("14 Mill Lane" from "14 ... Mill ... Lane").
    const run = quoted.findIndex((_, at) =>
      words.every((w, k) => quoted[at + k] !== undefined && same(quoted[at + k]!, w))
    );
    return run >= 0 ? value : null;
  }
  return words.every((w) => quoted.some((q) => same(q, w))) ? value : null;
}

/** The job details the email text supports; every other field is null. */
export function verifyExtraction(raw: RawExtraction, emailText: string): VerifiedExtraction {
  const text = squash(emailText);
  const out = {} as VerifiedExtraction;
  for (const field of EXTRACTION_FIELDS) {
    const reading = raw[field];
    out[field] = reading ? verifyField(field, reading, emailText, text) : null;
  }
  return out;
}
