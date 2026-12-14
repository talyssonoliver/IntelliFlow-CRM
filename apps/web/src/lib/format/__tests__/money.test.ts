import { describe, it, expect, afterEach } from 'vitest';
import { currencySymbol, formatMoney, formatMoneyCompact } from '../money';
import { formatGBPCompact } from '../gbp-compact';

describe('formatMoneyCompact', () => {
  it('defaults to pounds', () => {
    expect(formatMoneyCompact(500)).toBe('£500');
    expect(formatMoneyCompact(50_000)).toBe('£50k');
    expect(formatMoneyCompact(1_250_000)).toBe('£1.3M');
  });

  it.each([
    ['GBP', '£'],
    ['USD', '$'],
    ['EUR', '€'],
    ['JPY', '¥'],
  ])('uses the %s symbol', (code, sym) => {
    expect(formatMoneyCompact(500, code)).toBe(`${sym}500`);
    expect(formatMoneyCompact(50_000, code)).toBe(`${sym}50k`);
    expect(formatMoneyCompact(1_250_000, code)).toBe(`${sym}1.3M`);
  });

  it('rounds before choosing the unit', () => {
    expect(formatMoneyCompact(999.5, 'USD')).toBe('$1k');
    expect(formatMoneyCompact(999.4, 'USD')).toBe('$999');
    expect(formatMoneyCompact(999_600, 'EUR')).toBe('€1.0M');
  });

  it('keeps fraction digits', () => {
    expect(formatMoneyCompact(1_250, 'USD', 1)).toBe('$1.3k');
  });

  it('falls back to the code for an unknown or invalid code', () => {
    expect(formatMoneyCompact(500, 'ZZZ')).toBe('ZZZ500');
    expect(currencySymbol('not-a-code')).toBe('not-a-code ');
    expect(formatMoneyCompact(50_000, 'not-a-code')).toBe('not-a-code 50k');
  });
});

describe('formatMoney', () => {
  it('formats full amounts in the currency', () => {
    expect(formatMoney(125_000)).toBe('£125,000');
    expect(formatMoney(125_000, 'USD')).toContain('125,000');
    expect(formatMoney(125_000, 'USD')).toBe('$125,000');
    expect(formatMoney(125_000, 'EUR')).toBe('€125,000');
    expect(formatMoney(125_000, 'JPY')).toContain('125,000');
  });

  it('supports fraction digits and unknown codes', () => {
    expect(formatMoney(1234.5, 'GBP', { fractionDigits: 2 })).toBe('£1,234.50');
    expect(formatMoney(1234, 'bad-code')).toBe('bad-code 1,234');
  });

  it('formats a decimal string exactly, where a number would move the last cent', () => {
    expect(formatMoney('90000000000000.01', 'GBP', { fractionDigits: 2 })).toBe(
      '£90,000,000,000,000.01'
    );
    expect(formatMoney(Number('90000000000000.01'), 'GBP', { fractionDigits: 2 })).toBe(
      '£90,000,000,000,000.02'
    );
  });
});

describe('formatGBPCompact wrapper', () => {
  it('stays pounds', () => {
    expect(formatGBPCompact(1_250_000)).toBe('£1.3M');
  });
});

describe('formatMoney on an engine that turns a decimal string into a number (Firefox 115)', () => {
  const original = Object.getOwnPropertyDescriptor(Intl.NumberFormat.prototype, 'format')!;
  afterEach(() => Object.defineProperty(Intl.NumberFormat.prototype, 'format', original));

  /** Intl.NumberFormat.format as older engines have it: a string argument becomes a Number first. */
  function coerceStringsToNumbers() {
    Object.defineProperty(Intl.NumberFormat.prototype, 'format', {
      configurable: true,
      get(this: Intl.NumberFormat) {
        const bound = original.get!.call(this) as (value: unknown) => string;
        return (value: unknown) => bound(typeof value === 'string' ? Number(value) : value);
      },
    });
  }

  it.each([
    ['90000000000000.01', 2, '£90,000,000,000,000.01'],
    ['59999999999459.94', 2, '£59,999,999,999,459.94'],
    ['1000009999990998909.99', 2, '£1,000,009,999,990,998,909.99'],
    ['0.00', 2, '£0.00'],
    ['1234.5', 2, '£1,234.50'],
    ['125000', 0, '£125,000'],
    ['0.005', 2, '£0.01'],
    ['999.999', 2, '£1,000.00'],
    ['-1234.50', 2, '-£1,234.50'],
    ['+90000000000000.01', 2, '£90,000,000,000,000.01'],
    ['9.000000000000001e13', 2, '£90,000,000,000,000.01'],
    ['9000000000000001E-2', 2, '£90,000,000,000,000.01'],
    ['1.5e-1', 2, '£0.15'],
    ['-1.25E+3', 2, '-£1,250.00'],
    ['.5', 2, '£0.50'],
    ['1234.50', 2.5, '£1,234.50'],
    ['1234.505', 2.9, '£1,234.51'],
  ])('formats %s with %i decimals as %s', (amount, fractionDigits, expected) => {
    coerceStringsToNumbers();
    expect(formatMoney(amount, 'GBP', { fractionDigits })).toBe(expected);
  });

  it('still formats plain numbers through Intl', () => {
    coerceStringsToNumbers();
    expect(formatMoney(1234.5, 'GBP', { fractionDigits: 2 })).toBe('£1,234.50');
  });
});
