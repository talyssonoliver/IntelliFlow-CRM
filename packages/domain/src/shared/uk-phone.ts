/**
 * What a UK phone number looks like without its first 0 or the +44.
 *
 * Ten digits. The areas below also have numbers with nine, and so has 0800; 0800 1111 and
 * 0845 46 4x have seven.
 * Refusing a real number is worse than accepting an unused one, so a start counts when one of two
 * sources has it:
 * - Ofcom's National Telephone Numbering Plan of 22/04/2025, table A1. Under 07, 08 and 09 it has
 *   070 to 079, 080, 0843 to 0845, 0870 to 0873, 090, 091 and all of 098
 *   (www.ofcom.org.uk/__data/assets/pdf_file/0013/102613/national-numbering-plan.pdf). The lengths
 *   come from its numbering data, read on 23/12/2026 (static.ofcom.org.uk/static/numbering: S1.csv
 *   for the areas, S8.csv for 0800).
 * - Google's libphonenumber, read on the same day. It has the same areas, and also 0842 and
 *   0845 46 4x.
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

/**
 * The first four digits, without the 0, of every 01, 02 and 03 number that can exist. A number in
 * another country written with its own 0 often starts in a way no UK number does: 0170 for a German
 * mobile, 030 1 for Berlin. Those are refused instead of saved as somebody's +44 number.
 *
 * Each word is digits and at most one set of possible next digits; the places left up to four take
 * any digit. "170[0246-9]" is 01700, 01702, 01704 and 01706 to 01709; "129" is every 0129x;
 * "14[137]" is every 0141x, 0143x and 0147x.
 *
 * Read on 25/12/2026:
 * - Ofcom's numbering data (static.ofcom.org.uk/static/numbering), S1.csv for 01 and 02 and S3.csv
 *   for 03. A start counts when any of its blocks is not "Protected": Allocated, Free, Free for
 *   National Dialing Only, Quarantined or Reserved.
 * - libphonenumber's PhoneNumberMetadata.xml (github.com/google/libphonenumber, resources): the
 *   number patterns of GB and of Guernsey, Jersey and the Isle of Man, which share +44. A start
 *   counts when one of the patterns has a number that starts with it.
 * 01 and 02: a start is here when either source has it. Every Ofcom start is also in
 * libphonenumber; libphonenumber adds ranges Ofcom's files do not list yet, such as 0204.
 * 03: Ofcom only. libphonenumber writes 03 as 030, 033, 034 or 037 followed by any eight digits,
 * which says nothing about which prefixes are open, and would take 030 1234 5678 (Berlin) as UK.
 */
const AREA_STARTS = `
  113[0-578] 114[0-7] 115[0-26-9] 116[0-5] 117[0-49] 118[0-49]
  129 120[024-9] 121[0-8] 122[3-9] 123[3-79] 124[1-689] 125[02-9] 126[0-47-9] 127[013-9]
  128[02-9]
  130 131[0-8] 132[02-9] 133[02-579] 134[0-46-9] 135[02-9] 136[0-46-9] 137[1-35-79] 138[0-46-9]
  139[2-578]
  14[137] 140[03-9] 142[02-57-9] 144[02-69] 145[0-8] 146[0-79] 148[0-57-9] 149[0-79]
  15[16] 150[1-35-9] 152[024-9] 153[014-689] 154[02-9] 155[03-9] 157[0-35-9] 158[0-468]
  159[0-57-9]
  161 160[034689] 162[0-689] 163[013-9] 164[1-467] 165[0-69] 166[13-9] 167[0-8] 168[013-9]
  169[0-24578]
  172 170[0246-9] 173[0236-8] 174[03-9] 175[0-46-9] 176[013-9] 177[0-35-9] 178[024-9] 179[02-9]
  187 180[35-9] 182[1-57-9] 183[02-578] 184[0-578] 185[124-9] 186[2-69] 188[02-9] 189[02569]
  19[18] 190[02-589] 192[02-689] 193[1-57-9] 194[2-9] 195[0-579] 196[2-47-9] 197[0-24578]
  199[2-57]
  20[013478] 23[0189] 24[017] 28[0-46-9] 29[0-2]
  30[036] 33[03] 331[16] 34[35] 344[02-9] 370 371[02-9] 372[0-8]
`;

/** One word of AREA_STARTS as a pattern for exactly four digits. A set is always last in a word. */
function fourDigits(word: string): string {
  const set = word.indexOf('[');
  const places = set === -1 ? word.length : set + 1;
  return places < 4 ? `${word}\\d{${4 - places}}` : word;
}

const STARTS = AREA_STARTS.trim().split(/\s+/).map(fourDigits).join('|');

/** A whole UK number without its 0. */
export const UK_NATIONAL_NUMBER = new RegExp(
  `^(?:(?:${STARTS})\\d{6}|(?:5[56]|7\\d|80|9[018])\\d{8}|8(?:4[2-5]|7[0-3])\\d{7}|(?:${AREAS_WITH_NINE_DIGITS.join('|')})\\d{5}|16977\\d{4}|800\\d{6}|8001111|845464\\d)$`
);

/** For a number in E.164: false only when it starts with +44 and no UK number looks like that. */
export function couldBeUkNumber(e164: string): boolean {
  return !e164.startsWith('+44') || UK_NATIONAL_NUMBER.test(e164.slice(3));
}
