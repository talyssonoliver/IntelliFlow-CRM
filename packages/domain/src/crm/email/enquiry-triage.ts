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
  if (UNSUBSCRIBE.test(mail.body) && BULK_MARKERS.some((marker) => marker.test(mail.body))) {
    return { triageClass: 'spam_automated', reason: 'prefilter: newsletter or bulk mail text' };
  }
  if (BULK_MARKERS[1]!.test(mail.subject)) {
    return { triageClass: 'spam_automated', reason: 'prefilter: newsletter subject' };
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

/** The phone is in the email when its digits (national form, no leading 0 or 44) are in the text's digits. */
function phoneInText(phone: string, text: string): boolean {
  let digits = digitsOf(phone);
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('44')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = digits.slice(1);
  if (digits.length < 7) return false;
  return digitsOf(text).includes(digits);
}

function postcodeInText(postcode: string, text: string): boolean {
  if (!POSTCODE_SHAPE.test(postcode.trim())) return false;
  return compactPostcode(text.replaceAll(/\s+/g, ' ')).includes(compactPostcode(postcode));
}

function cleanValue(value: string): string | null {
  const trimmed = value.replaceAll(/\s+/g, ' ').trim().slice(0, MAX_VALUE);
  return trimmed === '' ? null : trimmed;
}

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
  return quote.length >= MIN_QUOTE && squashedText.includes(quote) ? value : null;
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
