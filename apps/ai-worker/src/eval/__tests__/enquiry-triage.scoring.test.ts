import { describe, it, expect } from 'vitest';
import { scoreEval, valueMatches, formatReport, type Case } from '../enquiry-triage.scoring';

const none = { work: null, address: null, postcode: null, when: null, budget: null, phone: null };
const got = (triageClass: any, extraction = none) => ({
  kind: 'classified' as const,
  triageClass,
  extraction,
});

const cases: Case[] = [
  {
    id: 'a',
    expected: {
      triageClass: 'new_enquiry',
      details: { work: 'boiler repair', postcode: 'SW1A 1AA', phone: '07700 900123' },
    },
    outcome: got('new_enquiry', {
      ...none,
      work: 'Boiler repair',
      postcode: 'SW1A 1AA',
      phone: '07700900123',
    }),
  },
  {
    id: 'b',
    expected: {
      triageClass: 'new_enquiry',
      details: { work: 'rewire', postcode: null, phone: null },
    },
    // wrong postcode returned for a mail that states none: invented
    outcome: got('new_enquiry', { ...none, work: 'full rewire', postcode: 'E1 6AN' }),
  },
  {
    id: 'c',
    expected: { triageClass: 'new_enquiry', details: { work: 'roof', postcode: 'N1 9GU' } },
    outcome: { kind: 'needs_look' },
  },
  { id: 'd', expected: { triageClass: 'supplier' }, outcome: got('supplier') },
  { id: 'e', expected: { triageClass: 'supplier' }, outcome: got('spam_automated') },
  { id: 'f', expected: { triageClass: 'spam_automated' }, outcome: got('new_enquiry') },
  { id: 'g', expected: { triageClass: 'spam_automated' }, outcome: got('spam_automated') },
  { id: 'h', expected: { triageClass: 'existing_customer' }, outcome: got('existing_customer') },
];

describe('valueMatches', () => {
  it('ignores case, spacing and punctuation, and accepts one containing the other', () => {
    expect(valueMatches('07700900123', '07700 900123', 'phone')).toBe(true);
    expect(valueMatches('Boiler repair at the house', 'boiler repair', 'work')).toBe(true);
    expect(valueMatches('sw1a1aa', 'SW1A 1AA', 'postcode')).toBe(true);
    expect(valueMatches('(07700) 900-123', '07700 900123', 'phone')).toBe(true);
  });
  it('accepts a work answer with the stated words, small words aside', () => {
    // The verifier keeps a work value whose words all occur in its quote, so it may drop "a" or
    // shorten a word ("rewire" for "rewired"): the scorer must not mark that answer wrong.
    const stated = 'full rewire and a new consumer unit';
    expect(valueMatches('full rewire and new consumer unit', stated)).toBe(true);
    expect(valueMatches('Full rewire, new consumer unit', stated)).toBe(true);
    expect(
      valueMatches(
        'replacing the flat roof over the garage',
        'replacing the flat roof over our garage'
      )
    ).toBe(true);
  });
  it('rejects a work answer about a different job or missing a stated word', () => {
    expect(valueMatches('new boiler', 'full rewire and a new consumer unit')).toBe(false);
    expect(
      valueMatches('full rewire and new fuse box', 'full rewire and a new consumer unit')
    ).toBe(false);
    expect(valueMatches('the and a', 'full rewire')).toBe(false);
    // Words in another order swap the jobs; a shorter answer leaves a job out.
    const paint = 'two rooms to be painted and one wall papered';
    expect(valueMatches('two rooms to be papered and one wall painted', paint)).toBe(false);
    expect(valueMatches('painted two rooms', paint)).toBe(false);
    expect(valueMatches('two rooms', paint)).toBe(false);
    expect(valueMatches('one room to be painted and two walls papered', paint)).toBe(false);
  });
  it('matches job clauses in any order and treats "a" as one (review round 13)', () => {
    const paint = 'two rooms to be painted and one wall papered';
    // Same jobs, other order: nothing is swapped, so it is right.
    expect(valueMatches('one wall papered and two rooms to be painted', paint)).toBe(true);
    expect(valueMatches('one wall papered, also two rooms to be painted', paint)).toBe(true);
    expect(valueMatches('one wall papered plus two rooms to be painted', paint)).toBe(true);
    // enq-dent-1: "a filling" is the same quantity as "one filling"; two fillings is not.
    const dent = 'a check up and one filling looked at';
    expect(valueMatches('a check up and a filling looked at', dent)).toBe(true);
    expect(valueMatches('one filling looked at and a check up', dent)).toBe(true);
    expect(valueMatches('a check up and two fillings looked at', dent)).toBe(false);
    // An extra clause may repeat a stated job but may not add a new one.
    expect(valueMatches('a check up; one filling looked at, a filling', dent)).toBe(true);
    expect(valueMatches('a check up, one filling looked at and a crown', dent)).toBe(false);
    // Two stated clauses need two distinct got-clauses.
    expect(valueMatches('two rooms to be painted', paint)).toBe(false);
  });
  it('needs a phone or postcode to be equal, not merely to contain the stated one', () => {
    expect(valueMatches('07700 9001234', '07700 900123', 'phone')).toBe(false);
    expect(valueMatches('SW1A 1AAB', 'SW1A 1AA', 'postcode')).toBe(false);
    expect(valueMatches('Flat 2, SW1A 1AA', 'SW1A 1AA', 'postcode')).toBe(false);
    expect(valueMatches('SW1A 1AA', 'SW1A 1AAB', 'postcode')).toBe(false);
  });
  it('rejects a different value, an empty one or null', () => {
    expect(valueMatches('E1 6AN', 'SW1A 1AA', 'postcode')).toBe(false);
    expect(valueMatches('', 'x')).toBe(false);
    expect(valueMatches(null, 'x')).toBe(false);
  });
});

describe('scoreEval', () => {
  const r = scoreEval(cases, 0.08);

  it('scores class accuracy over all mails and over the mails the chain committed to', () => {
    expect(r.total).toBe(8);
    // correct: a, b, d, g, h = 5 of 8; one left for a person (c)
    expect(r.classAccuracy).toBeCloseTo(5 / 8);
    expect(r.accuracyWhenClassified).toBeCloseTo(5 / 7);
    expect(r.needsLook).toBe(1);
  });

  it('scores each class and counts the mails left for a person under it', () => {
    expect(r.perClass.new_enquiry).toEqual({ total: 3, correct: 2, accuracy: 2 / 3, needsLook: 1 });
    expect(r.perClass.supplier.accuracy).toBe(0.5);
    expect(r.perClass.spam_automated.accuracy).toBe(0.5);
    expect(r.perClass.existing_customer.accuracy).toBe(1);
  });

  it('builds the confusion matrix', () => {
    expect(r.confusion.supplier.spam_automated).toBe(1);
    expect(r.confusion.spam_automated.new_enquiry).toBe(1);
    expect(r.confusion.new_enquiry.needs_look).toBe(1);
  });

  it('counts spam or automated mail that would have become a lead', () => {
    expect(r.spamBecameLead).toBe(1);
  });

  it('scores extraction only where the email states the field, and counts invented values', () => {
    // work: a and b state it (c was left for a person, not scored); both match
    expect(r.fields.work).toEqual({ stated: 2, correct: 2, accuracy: 1 });
    expect(r.fields.postcode).toEqual({ stated: 1, correct: 1, accuracy: 1 });
    expect(r.fields.phone).toEqual({ stated: 1, correct: 1, accuracy: 1 });
    expect(r.invented).toBe(1); // b's postcode
  });

  it('reports cost per email, or null when it was not measured', () => {
    expect(r.costPerEmailUsd).toBeCloseTo(0.01);
    expect(scoreEval(cases, null).costPerEmailUsd).toBeNull();
  });

  it('gives null accuracies for an empty corpus or a class with no mails', () => {
    const empty = scoreEval([], null);
    expect(empty.classAccuracy).toBeNull();
    expect(empty.perClass.supplier.accuracy).toBeNull();
    expect(empty.fields.work.accuracy).toBeNull();
  });

  it('formats a readable report', () => {
    const text = formatReport(r);
    expect(text).toContain('emails: 8');
    expect(text).toContain('class accuracy (all mails): 62.5%');
    expect(text).toContain('new_enquiry: 2/3');
    expect(text).toContain('cost per email: $0.01000');
    expect(formatReport(scoreEval(cases, null))).toContain('cost per email: not measured');
  });
});
