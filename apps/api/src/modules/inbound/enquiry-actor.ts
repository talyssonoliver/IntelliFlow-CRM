/**
 * The actor class of a website enquiry (LAOS MKT-07.01.01.02).
 *
 * The sender says who it believes made the request: a person, a robot or an
 * internal test. IntelliFlow KEEPS every enquiry: an absent or invalid class is
 * stored as `unknown`, never rejected and never defaulted to a human class.
 */
export const ACTOR_CLASSES = [
  'confirmed_human',
  'likely_human',
  'automated',
  'internal',
  'unknown',
] as const;

export type ActorClass = (typeof ACTOR_CLASSES)[number];

export const ACTOR_REASON_MAX = 120;

export interface EnquiryActor {
  readonly actorClass: ActorClass;
  /** Short note from the sender, trimmed and cut to 120 characters; null when none. */
  readonly actorReason: string | null;
}

const isActorClass = (value: unknown): value is ActorClass =>
  typeof value === 'string' && (ACTOR_CLASSES as readonly string[]).includes(value);

const REASON_CODE = /^[a-z0-9][a-z0-9_.:-]{0,119}$/;

const looksPersonal = (text: string): boolean =>
  text.includes('@') || /\d(?:[\s().-]?\d){6,}/.test(text);

/** Accepts anything: the fields arrive from another server and must never refuse a lead. */
export function normaliseActor(actorClass: unknown, actorReason: unknown): EnquiryActor {
  // One line, no control characters: the note ends up in logs and the inbox.
  const oneLine = (text: string): string =>
    Array.from(text, (ch) => {
      const code = ch.codePointAt(0) ?? 0;
      // Control characters and lone surrogates (invalid text) become spaces.
      const loneSurrogate = code >= 0xd800 && code <= 0xdfff;
      // C0 and C1 controls (0x80-0x9f includes NEL 0x85), line and paragraph separators.
      const control = code < 0x20 || (code >= 0x7f && code <= 0x9f);
      const separator = code === 0x2028 || code === 0x2029;
      return control || separator || loneSurrogate ? ' ' : ch;
    }).join('');
  const reason =
    typeof actorReason === 'string'
      ? // Cut by code point, never by UTF-16 unit: a split surrogate pair is not valid text
        // and the database refuses to store it. Cut the raw text FIRST (by UTF-16 unit,
        // then by code point) so a huge input is never spread into an array in full.
        Array.from(
          oneLine(
            Array.from(actorReason.slice(0, ACTOR_REASON_MAX * 8))
              .slice(0, ACTOR_REASON_MAX * 4)
              .join('')
          )
            .split(' ')
            .filter((part) => part !== '')
            .join(' ')
        )
          .slice(0, ACTOR_REASON_MAX)
          .join('')
          .trim()
      : '';
  return {
    actorClass: isActorClass(actorClass) ? actorClass : 'unknown',
    // The note is for the sender's own signal text ("form filled in 1 s"): anything shaped
    // like an address or a phone number is dropped, never stored.
    // Allow-list: a lower-case code such as "form-submitted". Free text (a name, an
    // address spelled out in words) is dropped, so the column cannot hold personal data.
    actorReason:
      reason === '' || looksPersonal(reason) || !REASON_CODE.test(reason) ? null : reason,
  };
}
