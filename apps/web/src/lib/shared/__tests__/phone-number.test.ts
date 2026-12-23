import { describe, expect, it } from 'vitest';
import { phoneProblem } from '../phone-number';

describe('phoneProblem', () => {
  it.each(['', '  ', '020.7946.0000', '07700 900000', '+44 (0)20 7946 0000'])(
    'has nothing to say about "%s"',
    (typed) => {
      expect(phoneProblem(typed)).toBeUndefined();
    }
  );

  it('gives the message of the API', () => {
    expect(phoneProblem('7700900000')).toBe(
      'Invalid phone number: 7700900000. Start it with 0 for a UK number, or with the country code, such as +44.'
    );
  });
});
