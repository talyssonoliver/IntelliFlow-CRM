/**
 * The password rules the sign-up and reset screens show come from the same list the API's
 * strongPasswordSchema is built from, so the form can never accept what the API refuses.
 */
import { describe, it, expect } from 'vitest';
import { PASSWORD_RULES, passwordRuleFailures, strongPasswordSchema } from '../auth';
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
