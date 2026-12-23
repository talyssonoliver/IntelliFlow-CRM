import { ValueObject } from './ValueObject';
import { Result, DomainError } from './Result';
import { normalizeE164, TRUNK_ZERO_DROPPED_CODES } from './e164';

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

/** A UK number has 9 or 10 digits after +44. */
const UK_NUMBER = /^\+44\d{9,10}$/;

/** The same number, with the ways of typing that have only one meaning written the usual way. */
function tidy(value: string): string {
  // A number copied from a web page, an email or a sheet can hold non-breaking spaces or tabs.
  const typed = value
    .replaceAll(/\s/g, ' ')
    .trim()
    .replace(CODE_IN_BRACKETS, '$1')
    .replace(KEPT_ZERO_IN_BRACKETS, (_match, code: string) => `${code}0`);
  // "1 415 555 0100": a US or Canada number without the plus. Their area codes never start with 0 or 1.
  const northAmerican = typed.startsWith('1') && /^1[2-9]\d{9}$/.test(typed.replaceAll(/\D/g, ''));
  return northAmerican ? `+${typed}` : typed;
}

/** E.164, or null. A 0 number of another country has the wrong length for the UK: never saved as +44. */
function toE164(typed: string): string | null {
  const normalized = normalizeE164(typed);
  return normalized?.startsWith('+44') && !UK_NUMBER.test(normalized) ? null : normalized;
}

/** What to change, for a number toE164 refused. */
function adviceFor(typed: string): string {
  const withoutZero = typed.replace(ZERO_LEFT_AFTER_CODE, '$1');
  if (withoutZero !== typed && toE164(withoutZero) !== null) {
    return `Leave out the 0 after the country code: ${withoutZero}.`;
  }
  const digits = typed.replaceAll(/[^\d+]/g, '').replace(/^00/, '+');
  if (/[^\d ().+-]/.test(typed) || UK_NUMBER.test(digits.replace(/^0/, '+44'))) {
    return START_WITH_ZERO_OR_CODE;
  }
  if (digits.startsWith('0')) {
    return 'A UK number has 10 or 11 digits, counting the 0. For another country, start with its code, such as +49.';
  }
  return digits.startsWith('+44')
    ? 'A UK number has 9 or 10 digits after +44.'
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

    const typed = tidy(value);
    const normalized = toE164(typed);
    if (normalized === null) {
      return Result.fail(new InvalidPhoneNumberError(value, adviceFor(typed)));
    }

    return Result.ok(new PhoneNumber({ value: normalized }));
  }

  /**
   * Read a number that is already saved. It never fails: a value `create` refuses today is kept
   * exactly as saved, so the record opens, and saving it again does not erase or change the number.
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
