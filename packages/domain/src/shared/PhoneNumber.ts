import { ValueObject } from './ValueObject';
import { Result, DomainError } from './Result';
import { normalizeE164 } from './e164';

export class InvalidPhoneNumberError extends DomainError {
  readonly code = 'INVALID_PHONE_NUMBER';

  constructor(value: string) {
    super(
      `Invalid phone number: ${value}. Start it with 0 for a UK number, or with the country code, such as +44.`
    );
  }
}

interface PhoneNumberProps {
  value: string;
}

/** "1 415 555 0100": a US or Canada number typed with its country code but without the plus. */
function withNorthAmericanPlus(typed: string): string {
  return typed.startsWith('1') && typed.replaceAll(/\D/g, '').length === 11 ? `+${typed}` : typed;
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
   * A number starting with 0 is read as a UK number. Digits with neither a 0 nor a country code
   * are refused: guessing the country would save somebody else's number.
   */
  static create(value: string | null | undefined): Result<PhoneNumber, InvalidPhoneNumberError> {
    if (!value) {
      return Result.fail(new InvalidPhoneNumberError('empty'));
    }

    const normalized = normalizeE164(withNorthAmericanPlus(value.trim()));
    if (normalized === null) {
      return Result.fail(new InvalidPhoneNumberError(value));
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
