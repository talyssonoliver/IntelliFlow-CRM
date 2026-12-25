/**
 * The password rules the sign-up and reset screens show come from the same list the API's
 * strongPasswordSchema is built from, and passwordProblems adds the maximum of 72 UTF-8 bytes the
 * sign-in service accepts, so the screens refuse before sending everything the schema refuses.
 */
import { describe, it, expect } from 'vitest';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_RULES,
  PASSWORD_TOO_LONG_BYTES_MESSAGE,
  PASSWORD_TOO_LONG_MESSAGE,
  loginSchema,
  passwordIsTooLong,
  passwordProblems,
  passwordRuleFailures,
  strongPasswordSchema,
} from '../auth';
import * as root from '../index';

/** A password-shaped value built at runtime, so no literal reads as a credential. */
function sample(spec: { length: number; upper?: boolean; digit?: boolean; symbol?: boolean }) {
  const parts = [spec.upper ? 'X' : '', spec.digit ? '7' : '', spec.symbol ? '#' : ''].join('');
  return parts + 'q'.repeat(Math.max(0, spec.length - parts.length));
}

describe('PASSWORD_RULES', () => {
  it('lists the five rules the API enforces, in the order the screens show them', () => {
    expect(PASSWORD_RULES.map((r) => r.id)).toEqual([
      'length',
      'uppercase',
      'lowercase',
      'number',
      'special',
    ]);
    expect(PASSWORD_RULES[0]!.label).toBe('At least 12 characters');
  });

  it('is exported from the package root the web app imports', () => {
    expect(root.PASSWORD_RULES).toBe(PASSWORD_RULES);
    expect(root.passwordRuleFailures).toBe(passwordRuleFailures);
  });

  it.each([
    [{ length: 11, upper: true, digit: true, symbol: true }, ['length']],
    [{ length: 12, digit: true, symbol: true }, ['uppercase']],
    [{ length: 12, upper: true, symbol: true }, ['number']],
    [{ length: 12, upper: true, digit: true }, ['special']],
    [{ length: 12 }, ['uppercase', 'number', 'special']],
    [{ length: 12, upper: true, digit: true, symbol: true }, []],
  ])('agrees with strongPasswordSchema for %j', (spec, failing) => {
    const value = sample(spec);
    const failures = passwordRuleFailures(value);
    expect(failures.map((r) => r.id)).toEqual(failing);
    const parsed = strongPasswordSchema.safeParse(value);
    expect(parsed.success).toBe(failing.length === 0);
    const schemaMessages = parsed.error?.issues.map((i) => i.message) ?? [];
    expect(schemaMessages).toEqual(failures.map((r) => r.message));
  });

  it('flags a missing lowercase letter', () => {
    const value = sample({ length: 12, upper: true, digit: true, symbol: true }).toUpperCase();
    expect(passwordRuleFailures(value).map((r) => r.id)).toEqual(['lowercase']);
    expect(strongPasswordSchema.safeParse(value).success).toBe(false);
  });
});

/** Two bytes each in UTF-8, built at runtime. */
const ACCENT = String.fromCodePoint(0xe9);
/** Four bytes in UTF-8. */
const EMOJI = String.fromCodePoint(0x1f600);

describe('passwordProblems (what the screens check before sending)', () => {
  it('sets the maximum the sign-in service accepts: 72 bytes of UTF-8', () => {
    expect(PASSWORD_MAX_LENGTH).toBe(72);
  });

  it('adds the 72-character maximum, which is not one of the listed rules', () => {
    const long = sample({ length: 73, upper: true, digit: true, symbol: true });
    expect(passwordRuleFailures(long)).toEqual([]);
    expect(passwordIsTooLong(long)).toBe(true);
    expect(passwordProblems(long)).toEqual([PASSWORD_TOO_LONG_MESSAGE]);
    expect(PASSWORD_TOO_LONG_MESSAGE).toBe('Password must be 72 characters or fewer');
    expect(strongPasswordSchema.safeParse(long).success).toBe(false);
  });

  it('accepts exactly the maximum', () => {
    const atMax = sample({ length: PASSWORD_MAX_LENGTH, upper: true, digit: true, symbol: true });
    expect(passwordProblems(atMax)).toEqual([]);
    expect(strongPasswordSchema.safeParse(atMax).success).toBe(true);
  });

  it('counts bytes as the sign-in service does: accented letters and emoji count more than once', () => {
    const accented = 'Aa1!' + ACCENT.repeat(36); // 40 characters, 76 bytes
    expect(passwordIsTooLong(accented)).toBe(true);
    expect(passwordProblems(accented)).toEqual([PASSWORD_TOO_LONG_BYTES_MESSAGE]);
    expect(PASSWORD_TOO_LONG_BYTES_MESSAGE).toBe(
      'Password is too long. Accented letters and emoji count as more than one character.'
    );
    expect(strongPasswordSchema.safeParse(accented).success).toBe(false);

    const emoji = 'Aa1!' + 'q'.repeat(50) + EMOJI.repeat(5); // 59 characters, 74 bytes
    expect(passwordProblems(emoji)).toEqual([PASSWORD_TOO_LONG_BYTES_MESSAGE]);
    expect(strongPasswordSchema.safeParse(emoji).success).toBe(false);
  });

  it('accepts 72 bytes made of accented letters or emoji', () => {
    const accented = 'Aa1!' + ACCENT.repeat(34); // 38 characters, 72 bytes
    expect(passwordProblems(accented)).toEqual([]);
    expect(strongPasswordSchema.safeParse(accented).success).toBe(true);
    const emoji = 'Aa1!' + 'q'.repeat(56) + EMOJI.repeat(3); // 72 bytes
    expect(passwordProblems(emoji)).toEqual([]);
    expect(strongPasswordSchema.safeParse(emoji).success).toBe(true);
  });

  it.each([
    { length: 8 },
    { length: 12, upper: true },
    { length: 12, upper: true, digit: true, symbol: true },
    { length: 72, upper: true, digit: true, symbol: true },
    { length: 73, upper: true, digit: true, symbol: true },
    { length: 80, digit: true },
  ])('refuses before sending exactly what the schema refuses for %j', (spec) => {
    const value = sample(spec);
    expect(passwordProblems(value).length === 0).toBe(
      strongPasswordSchema.safeParse(value).success
    );
  });

  it('leaves sign-in alone: loginSchema still takes any password the person already has', () => {
    const email = 'person@example.invalid';
    const long = sample({ length: 100, upper: true, digit: true, symbol: true });
    expect(loginSchema.safeParse({ email, password: long }).success).toBe(true);
  });

  it('is exported from the package root the web app imports', () => {
    expect(root.passwordProblems).toBe(passwordProblems);
    expect(root.PASSWORD_TOO_LONG_MESSAGE).toBe(PASSWORD_TOO_LONG_MESSAGE);
    expect(root.PASSWORD_TOO_LONG_BYTES_MESSAGE).toBe(PASSWORD_TOO_LONG_BYTES_MESSAGE);
  });
});
