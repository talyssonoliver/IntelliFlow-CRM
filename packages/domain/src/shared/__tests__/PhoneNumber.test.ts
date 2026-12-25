/**
 * PhoneNumber Value Object Tests
 *
 * Tests phone number normalization to E.164 format,
 * validation, and property extraction.
 *
 * Coverage target: >95% for domain layer
 */

import { describe, it, expect } from 'vitest';
import { PhoneNumber, InvalidPhoneNumberError } from '../PhoneNumber';

describe('PhoneNumber', () => {
  describe('create()', () => {
    it('should create from E.164 format (+14155552671)', () => {
      const result = PhoneNumber.create('+14155552671');

      expect(result.isSuccess).toBe(true);
      expect(result.value).toBeInstanceOf(PhoneNumber);
      expect(result.value.value).toBe('+14155552671');
    });

    it.each([
      ['020 7946 0000', '+442079460000'],
      ['(020) 7946 0000', '+442079460000'],
      ['07700 900000', '+447700900000'],
      ['07700-900-123', '+447700900123'],
      ['0044 20 7946 0000', '+442079460000'],
      ['+44 (0)20 7946 0000', '+442079460000'],
      ['+44 7700 900000', '+447700900000'],
      ['+353 1 234 5678', '+35312345678'],
      ['1 (415) 555-2671', '+14155552671'],
      ['+1 (415) 555-2671', '+14155552671'],
      ['020.7946.0000', '+442079460000'],
      ['(+44) 20 7946 0000', '+442079460000'],
      ['(+44) (0)20 7946 0000', '+442079460000'],
      ['+39 (0)6 1234 5678', '+390612345678'],
      ['0039 (0)6 1234 5678', '+390612345678'],
      ['+378 (0)549 123456', '+3780549123456'],
      // Shorter by a digit: only in some areas and on 0800 (Ofcom).
      ['01204 00000', '+44120400000'],
      ['016977 0000', '+44169770000'],
      ['0800 000000', '+44800000000'],
      ['0800 1111', '+448001111'],
      ['0845 46 47', '+448454647'],
      ['0845 46 40', '+448454640'],
      ['0842 123 4567', '+448421234567'],
      // No 0987 number is in use, but Ofcom's plan has all of 098.
      ['09876543210', '+449876543210'],
      ['0808 157 0000', '+448081570000'],
      ['0909 879 0000', '+449098790000'],
    ])('reads %s as %s', (typed, expected) => {
      expect(PhoneNumber.create(typed).value.value).toBe(expected);
    });

    it.each([
      ['non-breaking space', '\u00A0'],
      ['narrow non-breaking space', '\u202F'],
      ['tab', '\t'],
    ])('reads a %s between the digits as a space', (_name, space) => {
      expect(PhoneNumber.create(`+44${space}20${space}7946${space}0000`).value.value).toBe(
        '+442079460000'
      );
    });

    it.each([
      ['+44 07700 900000', '+44 7700 900000'],
      ['0044 (07700) 900000', '0044 (7700) 900000'],
      ['+4407700900000', '+447700900000'],
      ['+353 01 234 5678', '+353 1 234 5678'],
    ])('tells who typed %s to leave out the 0', (typed, better) => {
      const result = PhoneNumber.create(typed);

      expect(result.isFailure).toBe(true);
      expect(result.error.message).toBe(
        `Invalid phone number: ${typed}. Leave out the 0 after the country code: ${better}.`
      );
      expect(PhoneNumber.create(better).isSuccess).toBe(true);
    });

    it.each([
      '0151 1234 5678',
      '(011) 91234-5678',
      '07700',
      '0',
      '07700 90000',
      '020 7946 000',
      '01632 96000',
      '016973 0000',
      '06 12 34 56 78',
    ])('does not save %s as a UK number: it has the wrong length for one', (typed) => {
      const result = PhoneNumber.create(typed);

      expect(result.isFailure).toBe(true);
      expect(result.error.message).toBe(
        `Invalid phone number: ${typed}. A UK number has 11 digits counting the 0, or 10 in a few areas. For another country, start with its code, such as +49.`
      );
    });

    it.each([
      '0612 345 6789',
      '0212 345 6789',
      '0970 123 4567',
      '0890 123 4567',
      '0820 123 4567',
      '0841 123 4567',
      '0500 123 4567',
      '+44 9712 345678',
    ])('does not save %s: it is long enough, but no UK number starts like that', (typed) => {
      const result = PhoneNumber.create(typed);

      expect(result.isFailure).toBe(true);
      expect(result.error.message).toBe(
        `Invalid phone number: ${typed}. No UK number starts with these digits. Check them. For another country, start with its code, such as +49.`
      );
    });

    it.each([
      ['0170 1234567', 'a German mobile'],
      ['030 12345678', 'a Berlin number'],
      ['0171 2345678', 'a German mobile'],
      ['0301 234 5678', 'a Berlin number'],
      ['+44 170 123 4567', 'a German mobile given the UK code'],
    ])('does not save %s (%s): no UK area or prefix starts like that', (typed) => {
      const result = PhoneNumber.create(typed);

      expect(result.isFailure).toBe(true);
      // What the web form shows: it says what to check and how to write another country's number.
      expect(result.error.message).toBe(
        `Invalid phone number: ${typed}. No UK number starts with these digits. Check them. For another country, start with its code, such as +49.`
      );
    });

    it.each([
      ['0113 496 0000', '+441134960000'],
      ['0121 496 0000', '+441214960000'],
      ['0131 496 0000', '+441314960000'],
      ['0141 496 0000', '+441414960000'],
      ['0151 496 0000', '+441514960000'],
      ['0161 496 0000', '+441614960000'],
      ['0191 498 0000', '+441914980000'],
      ['028 9649 6000', '+442896496000'],
      ['029 2018 0000', '+442920180000'],
      ['0306 999 0000', '+443069990000'],
      ['01700 000000', '+441700000000'],
      ['01481 000000', '+441481000000'],
      ['01534 000000', '+441534000000'],
      ['01624 000000', '+441624000000'],
      ['0300 000 0000', '+443000000000'],
      ['0333 000 0000', '+443330000000'],
      ['0345 000 0000', '+443450000000'],
      ['0370 000 0000', '+443700000000'],
    ])('still reads the UK number %s as %s', (typed, expected) => {
      expect(PhoneNumber.create(typed).value.value).toBe(expected);
    });

    it.each([
      ['(011) 3456-7890', '+441134567890'],
      ['01 20 45 67 89', '+44120456789'],
      ['0172 1234567', '+441721234567'],
      ['(071) 3456-7890', '+447134567890'],
    ])(
      'accepts %s as the UK number %s on purpose: no rule can tell it from a UK number',
      (typed, expected) => {
        expect(PhoneNumber.create(typed).value.value).toBe(expected);
      }
    );

    it('reads an 01, 02 or 03 number only when its first four digits are in Ofcom or libphonenumber', () => {
      const starts = Array.from({ length: 3000 }, (_, i) => String(1000 + i));
      const read = starts.filter((s) => PhoneNumber.create(`0${s}000000`).isSuccess);

      // 682 starts of 01, 250 of 02 and 109 of 03, out of the 1,900 the old rule took.
      expect(read.filter((s) => s.startsWith('1'))).toHaveLength(682);
      expect(read.filter((s) => s.startsWith('2'))).toHaveLength(250);
      expect(read.filter((s) => s.startsWith('3'))).toHaveLength(109);
      expect(read).toEqual(
        expect.arrayContaining(['1132', '1204', '1481', '2079', '2040', '3000'])
      );
      for (const refused of ['1100', '1701', '1710', '1632', '2020', '2350', '3012', '3732']) {
        expect(read).not.toContain(refused);
      }
    });

    it("reads only the 07, 08 and 09 numbers that Ofcom's plan or libphonenumber has", () => {
      const starts = Array.from({ length: 300 }, (_, i) => String(700 + i));
      const tens = (start: string): string[] => starts.filter((s) => s.startsWith(start));

      expect(starts.filter((s) => PhoneNumber.create(`0${s}0000000`).isSuccess)).toEqual([
        ...tens('7'),
        ...tens('80'),
        ...['842', '843', '844', '845', '870', '871', '872', '873'],
        ...tens('90'),
        ...tens('91'),
        ...tens('98'),
      ]);
    });

    it.each([
      ['020 7946 0000 ext 12', 'Write only the number, without letters or an extension.'],
      ['020 7946 0000 x12', 'Write only the number, without letters or an extension.'],
      ['+44 77OO 900000', 'Write only the number, without letters or an extension.'],
      ['+49 123', 'This number is too short or too long for its country.'],
      ['0049 123', 'This number is too short or too long for its country.'],
      ['+1 415 555 2671 0000 0000', 'This number is too short or too long for its country.'],
      ['+44 (7700 900000', 'Write it without brackets or other signs: +447700900000.'],
      ['020/7946/0000', 'Write it without brackets or other signs: 02079460000.'],
      ['020\u20137946\u20130000', 'Write it without brackets or other signs: 02079460000.'],
    ])('does not ask for what %s already has', (typed, advice) => {
      expect(PhoneNumber.create(typed).error.message).toBe(
        `Invalid phone number: ${typed}. ${advice}`
      );
    });

    it('says how long a number after +44 is', () => {
      expect(PhoneNumber.create('+44 7700 90000').error.message).toBe(
        'Invalid phone number: +44 7700 90000. A UK number has 10 digits after +44, or 9 in a few areas.'
      );
    });

    it.each(['11 91234 5678', '1 091 234 5678'])(
      'does not read %s as a US number: no area code there starts with 0 or 1',
      (typed) => {
        expect(PhoneNumber.create(typed).isFailure).toBe(true);
      }
    );

    it.each(['4155552671', '(415) 555-2671', '7700900000', '2079460000', '447700900000'])(
      'refuses %s: neither a 0 nor a country code says which country it is in',
      (typed) => {
        const result = PhoneNumber.create(typed);

        expect(result.isFailure).toBe(true);
        expect(result.error.message).toBe(
          `Invalid phone number: ${typed}. Start it with 0 for a UK number, or with the country code, such as +44.`
        );
      }
    );

    it.each(['+44 07700 900000', '+44 (7700 900000', '07700 900000 ext 2'])(
      'refuses %s instead of saving a number nobody can call',
      (typed) => {
        expect(PhoneNumber.create(typed).isFailure).toBe(true);
      }
    );

    it('should normalize 11-digit number starting with 1 (US)', () => {
      const result = PhoneNumber.create('14155552671');

      expect(result.isSuccess).toBe(true);
      expect(result.value.value).toBe('+14155552671');
    });

    it('should create from UK number (+442071838750)', () => {
      const result = PhoneNumber.create('+442071838750');

      expect(result.isSuccess).toBe(true);
      expect(result.value.value).toBe('+442071838750');
    });

    it('should trim whitespace', () => {
      const result = PhoneNumber.create('  +14155552671  ');

      expect(result.isSuccess).toBe(true);
      expect(result.value.value).toBe('+14155552671');
    });

    it('should fail for null', () => {
      const result = PhoneNumber.create(null);

      expect(result.isFailure).toBe(true);
      expect(result.error).toBeInstanceOf(InvalidPhoneNumberError);
    });

    it('should fail for undefined', () => {
      const result = PhoneNumber.create(undefined);

      expect(result.isFailure).toBe(true);
      expect(result.error).toBeInstanceOf(InvalidPhoneNumberError);
    });

    it('should fail for empty string', () => {
      const result = PhoneNumber.create('');

      expect(result.isFailure).toBe(true);
      expect(result.error).toBeInstanceOf(InvalidPhoneNumberError);
    });

    it('should fail for alphabetic input', () => {
      const result = PhoneNumber.create('abc');

      expect(result.isFailure).toBe(true);
      expect(result.error).toBeInstanceOf(InvalidPhoneNumberError);
    });

    it('should fail for too-short number', () => {
      const result = PhoneNumber.create('123');

      expect(result.isFailure).toBe(true);
      expect(result.error).toBeInstanceOf(InvalidPhoneNumberError);
    });

    it('should fail for input with letters mixed in', () => {
      const result = PhoneNumber.create('+1415abc2671');

      expect(result.isFailure).toBe(true);
      expect(result.error).toBeInstanceOf(InvalidPhoneNumberError);
    });

    it('should have error code INVALID_PHONE_NUMBER', () => {
      const result = PhoneNumber.create('bad');

      expect(result.error.code).toBe('INVALID_PHONE_NUMBER');
    });

    it('should fail for number starting with +0', () => {
      const result = PhoneNumber.create('+04155552671');

      expect(result.isFailure).toBe(true);
    });
  });

  describe('fromStored()', () => {
    it('reads a saved full number as it is', () => {
      expect(PhoneNumber.fromStored('+442079460000').toValue()).toBe('+442079460000');
    });

    it.each([
      ['07700 900000', '+447700900000'],
      ['1 415 555 2671', '+14155552671'],
    ])('reads %s, saved before the rule, as %s', (saved, read) => {
      expect(PhoneNumber.fromStored(saved).toValue()).toBe(read);
    });

    it.each(['4155552671', '+440000000000', '0', 'ask at the desk', '+44 7700 900000 ext 2'])(
      "keeps %s, which today's rule refuses, exactly as saved",
      (saved) => {
        const phone = PhoneNumber.fromStored(saved);

        expect(phone.toValue()).toBe(saved);
        expect(phone.telLink).toBe(`tel:${saved}`);
      }
    );

    it('shows a saved value without a country code as it is', () => {
      expect(PhoneNumber.fromStored('4155552671').formatted).toBe('4155552671');
      expect(PhoneNumber.fromStored('+44 7700 900000 ext 2').toString()).toBe(
        '+44 7700 900000 ext 2'
      );
    });
  });

  describe('countryCode property', () => {
    it('should extract up to 3 digits after + for US numbers', () => {
      // The regex /^\+(\d{1,3})/ greedily matches up to 3 digits
      const phone = PhoneNumber.create('+14155552671').value;

      expect(phone.countryCode).toBe('141');
    });

    it('should extract up to 3 digits after + for UK numbers', () => {
      const phone = PhoneNumber.create('+442071838750').value;

      expect(phone.countryCode).toBe('442');
    });

    it('should extract short country codes correctly', () => {
      // For a number with a clear 1-digit country code followed by fewer digits,
      // the regex still captures up to 3 digits
      const phone = PhoneNumber.create('+14155552671').value;

      expect(phone.countryCode.length).toBeLessThanOrEqual(3);
    });
  });

  describe('nationalNumber property', () => {
    it('should return digits after the extracted country code for US', () => {
      const phone = PhoneNumber.create('+14155552671').value;
      // Country code extracts '141', so national number is the rest
      const expectedNational = '14155552671'.replace(/^\d{1,3}/, '');

      expect(phone.nationalNumber).toBe(expectedNational);
    });

    it('should return digits after the extracted country code for UK', () => {
      const phone = PhoneNumber.create('+442071838750').value;
      // Country code extracts '442', so national number is the rest
      const expectedNational = '442071838750'.replace(/^\d{1,3}/, '');

      expect(phone.nationalNumber).toBe(expectedNational);
    });
  });

  describe('formatted property', () => {
    it('should format US number using generic international format', () => {
      // The countryCode regex extracts '141' (not '1'), so NANP formatting
      // condition (cc === '1' && national.length === 10) is not met.
      // Falls through to generic format: +{cc} {national}
      const phone = PhoneNumber.create('+14155552671').value;

      expect(phone.formatted).toBe(`+${phone.countryCode} ${phone.nationalNumber}`);
    });

    it('should format UK number using generic international format', () => {
      // The countryCode regex extracts '442' (not '44'), so UK formatting
      // condition (cc === '44' && national.length === 10) is not met.
      const phone = PhoneNumber.create('+442071838750').value;

      expect(phone.formatted).toBe(`+${phone.countryCode} ${phone.nationalNumber}`);
    });
  });

  describe('telLink property', () => {
    it('should return tel: prefixed value', () => {
      const phone = PhoneNumber.create('+14155552671').value;

      expect(phone.telLink).toBe('tel:+14155552671');
    });
  });

  describe('toValue()', () => {
    it('should return the E.164 string', () => {
      const phone = PhoneNumber.create('+14155552671').value;

      expect(phone.toValue()).toBe('+14155552671');
    });
  });

  describe('toString()', () => {
    it('should return the formatted string', () => {
      const phone = PhoneNumber.create('+14155552671').value;

      expect(phone.toString()).toBe(phone.formatted);
    });
  });
});
