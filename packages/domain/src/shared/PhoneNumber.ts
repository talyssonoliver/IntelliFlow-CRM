import { ValueObject } from './ValueObject';
import { Result, DomainError } from './Result';
import { normalizeE164, TRUNK_ZERO_DROPPED_CODES, type NormalizeE164Options } from './e164';
import { couldBeUkNumber } from './uk-phone';

const START_WITH_ZERO_OR_CODE =
  'Start it with 0 for a UK number, or with the country code, such as +44.';

export class InvalidPhoneNumberError extends DomainError {
  readonly code = 'INVALID_PHONE_NUMBER';

  constructor(value: string, advice: string = START_WITH_ZERO_OR_CODE) {
    super(`Invalid phone number: ${value}. ${advice}`);
  }
}

interface PhoneNumberProps {
  value: string;
}

/** "(+44) 7700 ...": brackets around the country code. */
const CODE_IN_BRACKETS = /^\( *(\+\d{1,3}) *\)/;

/** "+39 (0)6 ...": Italy, San Marino and the Vatican keep the 0 when dialled from abroad. */
const KEPT_ZERO_IN_BRACKETS = /^((?:\+|00) *(?:39|378|379) *)\(0\)/;

/** "+44 07700 ...": the national 0 left in after a country code that drops it. */
const ZERO_LEFT_AFTER_CODE = new RegExp(
  `^((?:\\+|00) *(?:${TRUNK_ZERO_DROPPED_CODES.join('|')})[ ().-]*)0`
);

/** The same number, with the ways of typing that have only one meaning written the usual way. */
function tidy(value: string): string {
  // A number copied from a web page, an email or a sheet can hold non-breaking spaces or tabs.
  return value
    .replaceAll(/\s/g, ' ')
    .trim()
    .replace(CODE_IN_BRACKETS, '$1')
    .replace(KEPT_ZERO_IN_BRACKETS, (_match, code: string) => `${code}0`);
}

/** "1 415 555 0100": a US or Canada number without the plus. Their area codes never start with 0 or 1. */
function withNorthAmericanPlus(typed: string): string {
  const northAmerican = typed.startsWith('1') && /^1[2-9]\d{9}$/.test(typed.replaceAll(/\D/g, ''));
  return northAmerican ? `+${typed}` : typed;
}

/**
 * A typed number with a 0 or a country code, in E.164, or null when it cannot be read. A 0 number of
 * another country mostly has a length or a start no UK number has: null, never saved as +44. Some
 * look exactly like a UK number ((011) 3456-7890 in Sao Paulo is a Leeds number here), and such a
 * number is saved as +44. Mail reading holds it back for senders from another country's domain and
 * always keeps the sender's own text in the note; the portal, booking and call-booking paths do
 * neither yet (follow-up issue #1716).
 */
export function readTypedPhone(typed: string, options?: NormalizeE164Options): string | null {
  const normalized = normalizeE164(tidy(typed), options);
  return normalized !== null && couldBeUkNumber(normalized) ? normalized : null;
}

/** What to change, for a number readTypedPhone refused. Never something the person already did. */
function adviceFor(typed: string): string {
  if (/[\p{L}#]/u.test(typed)) return 'Write only the number, without letters or an extension.';
  const withoutZero = typed.replace(ZERO_LEFT_AFTER_CODE, '$1');
  if (withoutZero !== typed && readTypedPhone(withoutZero) !== null) {
    return `Leave out the 0 after the country code: ${withoutZero}.`;
  }
  const digits = typed.replaceAll(/[^\d+]/g, '').replace(/^00/, '+');
  if (readTypedPhone(digits) !== null) {
    return `Write it without brackets or other signs: ${digits}.`;
  }
  if (/^(?:0|\+44)\d{10}$/.test(digits)) {
    return 'No UK number starts with these digits. Check them. For another country, start with its code, such as +49.';
  }
  if (digits.startsWith('0')) {
    return 'A UK number has 11 digits counting the 0, or 10 in a few areas. For another country, start with its code, such as +49.';
  }
  if (digits.startsWith('+44')) {
    return 'A UK number has 10 digits after +44, or 9 in a few areas.';
  }
  return /^\+[1-9]/.test(digits)
    ? 'This number is too short or too long for its country.'
    : START_WITH_ZERO_OR_CODE;
}

/**
 * PhoneNumber Value Object
 * Encapsulates phone number validation and E.164 formatting
 *
 * E.164 format: +[country code][subscriber number]
 * Example: +14155552671 (US), +442071838750 (UK)
 */
export class PhoneNumber extends ValueObject<PhoneNumberProps> {
  private constructor(props: PhoneNumberProps) {
    super(props);
  }

  get value(): string {
    return this.props.value;
  }

  get countryCode(): string {
    // Extract country code (1-3 digits after +)
    const match = /^\+(\d{1,3})/.exec(this.props.value);
    return match ? match[1] : '';
  }

  get nationalNumber(): string {
    // Remove country code prefix
    return this.props.value.replace(/^\+\d{1,3}/, '');
  }

  /**
   * Create PhoneNumber from what a person typed, in E.164.
   * A number starting with 0 is read as a UK number and must have a UK length. Digits with neither
   * a 0 nor a country code are refused: guessing the country would save somebody else's number.
   */
  static create(value: string | null | undefined): Result<PhoneNumber, InvalidPhoneNumberError> {
    if (!value) {
      return Result.fail(new InvalidPhoneNumberError('empty'));
    }

    const typed = withNorthAmericanPlus(tidy(value));
    const normalized = readTypedPhone(typed);
    if (normalized === null) {
      return Result.fail(new InvalidPhoneNumberError(value, adviceFor(typed)));
    }

    return Result.ok(new PhoneNumber({ value: normalized }));
  }

  /**
   * Read a number that is already saved. It never fails, so the record always opens. A value
   * `create` can read comes back in E.164, and saving the record writes it that way: 07700 900000
   * becomes +447700900000. A value it refuses today stays exactly as saved, also after saving.
   */
  static fromStored(value: string): PhoneNumber {
    const read = PhoneNumber.create(value);
    return read.isSuccess ? read.value : new PhoneNumber({ value });
  }

  /**
   * Format for display
   * Example: +14155552671 → +1 (415) 555-2671
   */
  get formatted(): string {
    // An old saved value that is not a full number is shown as it is (see fromStored).
    if (!/^\+\d+$/.test(this.props.value)) return this.props.value;

    const cc = this.countryCode;
    const national = this.nationalNumber;

    // US/Canada formatting (NANP)
    if (cc === '1' && national.length === 10) {
      return `+1 (${national.slice(0, 3)}) ${national.slice(3, 6)}-${national.slice(6)}`;
    }

    // UK formatting
    if (cc === '44' && national.length === 10) {
      return `+44 ${national.slice(0, 2)} ${national.slice(2, 6)} ${national.slice(6)}`;
    }

    // Generic international format
    return `+${cc} ${national}`;
  }

  /**
   * Format for linking (tel: protocol)
   */
  get telLink(): string {
    return `tel:${this.props.value}`;
  }

  toValue(): string {
    return this.props.value;
  }

  toString(): string {
    return this.formatted;
  }
}
