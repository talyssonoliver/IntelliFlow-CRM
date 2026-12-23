/**
 * What a UK phone number looks like without its first 0 or the +44.
 *
 * Ten digits. The areas below also have numbers with nine, and so has 0800; 0800 1111 and
 * 0845 46 47 have seven.
 * The first digits are the ones in Ofcom's National Telephone Numbering Plan of 22/04/2025, the
 * lengths come from its numbering data, read on 23/12/2026
 * (static.ofcom.org.uk/static/numbering: S1.csv for the areas, S8.csv for 0800). Google's
 * libphonenumber lists the same areas, and 0845 46 47, which Ofcom's data no longer has.
 */
const AREAS_WITH_NINE_DIGITS = [
  '1204',
  '1208',
  '1254',
  '1276',
  '1297',
  '1298',
  '1363',
  '1364',
  '1384',
  '1386',
  '1404',
  '1420',
  '1460',
  '1461',
  '1480',
  '1488',
  '1524',
  '1527',
  '1562',
  '1566',
  '1606',
  '1629',
  '1635',
  '1647',
  '1659',
  '1695',
  '1726',
  '1744',
  '1750',
  '1768',
  '1827',
  '1837',
  '1884',
  '1900',
  '1905',
  '1935',
  '1946',
  '1949',
  '1963',
  '1995',
];

/** A whole UK number without its 0. */
export const UK_NATIONAL_NUMBER = new RegExp(
  `^(?:(?:1\\d|2[03489]|3[0347]|5[56]|[789]\\d)\\d{8}|(?:${AREAS_WITH_NINE_DIGITS.join('|')})\\d{5}|16977\\d{4}|800\\d{6}|8001111|8454647)$`
);

/** For a number in E.164: false only when it starts with +44 and no UK number looks like that. */
export function couldBeUkNumber(e164: string): boolean {
  return !e164.startsWith('+44') || UK_NATIONAL_NUMBER.test(e164.slice(3));
}
