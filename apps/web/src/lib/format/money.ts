/**
 * Tenant money formatting. Aurora has ONE real tenant currency, chosen in
 * Analytics -> Report settings. Amounts are plain numbers with no currency of
 * their own; the tenant currency is the currency they are in. No conversion.
 */

/** The symbol for a currency code ("£", "$", "€", "¥"), or "CODE " when Intl cannot name it. */
export function currencySymbol(currency: string = 'GBP'): string {
  try {
    const parts = new Intl.NumberFormat('en-GB', {
      style: 'currency',
      currency,
      currencyDisplay: 'narrowSymbol',
    }).formatToParts(0);
    const symbol = parts.find((p) => p.type === 'currency')?.value;
    if (symbol) return symbol;
  } catch {
    // unknown or malformed code: fall through
  }
  return `${currency} `;
}

/**
 * Compact money label in the given currency. The amount is in whole units.
 *
 *   500 -> "£500", 50_000 -> "£50k", 1_250_000 -> "£1.3M"
 */
export function formatMoneyCompact(
  amount: number,
  currency: string = 'GBP',
  fractionDigits = 0
): string {
  const symbol = currencySymbol(currency);
  // Round first, so 999.5 reads "£1k" rather than "£1000".
  const whole = Math.round(amount);
  const abs = Math.abs(whole);
  const million = () => `${symbol}${(whole / 1_000_000).toFixed(1)}M`;
  if (abs >= 1_000_000) return million();
  if (abs >= 1_000) {
    const k = Number((whole / 1_000).toFixed(fractionDigits));
    // 999.5k would print "1000k": it is a million.
    if (Math.abs(k) >= 1_000) return million();
    return `${symbol}${k}k`;
  }
  return `${symbol}${whole}`;
}

export interface FormatMoneyOptions {
  readonly fractionDigits?: number;
}

const DECIMAL_STRING = /^(-)?(\d+)(?:\.(\d+))?$/;

/**
 * Whether Intl.NumberFormat.format keeps a decimal string exact (ES2023 NumberFormat v3: Chrome
 * 106, Safari 15.4, Firefox 116). Older engines turn the string into a Number first.
 */
function formatsDecimalStringsExactly(): boolean {
  try {
    const probe = new Intl.NumberFormat('en-GB', { useGrouping: false });
    return probe.format('9007199254740993' as unknown as number) === '9007199254740993';
  } catch {
    return false;
  }
}

/** Fraction digits of `fraction` rounded half up to `digits`, and whether the rounding carried. */
function roundFraction(fraction: string, digits: number): { digits: string; carry: boolean } {
  const padded = fraction.padEnd(digits, '0');
  const kept = padded.slice(0, digits);
  if (padded.charCodeAt(digits) - 48 < 5 || padded.length === digits) {
    return { digits: kept, carry: false };
  }
  if (digits === 0) return { digits: '', carry: true };
  const rounded = (BigInt(kept) + 1n).toString().padStart(digits, '0');
  return rounded.length > digits
    ? { digits: rounded.slice(1), carry: true }
    : { digits: rounded, carry: false };
}

/**
 * A decimal string formatted with the digits it has, for engines that cannot format one exactly:
 * the integer part goes through Intl as a BigInt (grouping, separators, currency position all
 * come from Intl) and the fraction digits are the string's own, rounded half up.
 */
function formatDecimalString(
  amount: string,
  formatter: Intl.NumberFormat,
  digits: number
): string | null {
  const match = DECIMAL_STRING.exec(amount.trim());
  if (!match) return null;
  const [, minus, whole, fraction = ''] = match;
  const rounded = roundFraction(fraction, digits);
  const integer = BigInt(whole) + (rounded.carry ? 1n : 0n);
  const grouped = new Intl.NumberFormat('en-GB').format(integer);
  const template = formatter.formatToParts(minus ? -1234.5 : 1234.5);
  let integerWritten = false;
  return template
    .map((part) => {
      if (part.type === 'integer' || part.type === 'group') {
        if (integerWritten) return '';
        integerWritten = true;
        return grouped;
      }
      return part.type === 'fraction' ? rounded.digits : part.value;
    })
    .join('');
}

/**
 * Full en-GB currency string, e.g. "£125,000" or "$125,000". No fractional digits by default.
 * A decimal string ("90000000000000.01") is formatted exactly, never through a JavaScript number:
 * by Intl where it supports that, otherwise by formatDecimalString.
 */
export function formatMoney(
  amount: number | string,
  currency: string = 'GBP',
  options: FormatMoneyOptions = {}
): string {
  const digits = options.fractionDigits ?? 0;
  const base = {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  };
  const exactByHand = typeof amount === 'string' && !formatsDecimalStringsExactly();
  try {
    const formatter = new Intl.NumberFormat('en-GB', {
      style: 'currency',
      currency,
      currencyDisplay: 'narrowSymbol',
      ...base,
    });
    if (exactByHand) {
      const text = formatDecimalString(amount, formatter, digits);
      if (text !== null) return text;
    }
    // Intl takes a decimal string where it can; the lib typings only know numbers.
    return formatter.format(amount as number);
  } catch {
    const formatter = new Intl.NumberFormat('en-GB', base);
    const text = exactByHand ? formatDecimalString(amount, formatter, digits) : null;
    return `${currency} ${text ?? formatter.format(amount as number)}`;
  }
}
