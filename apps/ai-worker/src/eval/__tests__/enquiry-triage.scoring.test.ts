import { describe, it, expect } from 'vitest';
import { scoreEval, valueMatches, formatReport, type Case } from '../enquiry-triage.scoring';
import { ENQUIRY_TRIAGE_CORPUS } from '../../__fixtures__/enquiry-triage.corpus';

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
    outcome: got('new_enquiry', { ...none, work: 'Rewire', postcode: 'E1 6AN' }),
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
  it('ignores case, spacing and punctuation', () => {
    expect(valueMatches('07700900123', '07700 900123', 'phone')).toBe(true);
    expect(valueMatches('sw1a1aa', 'SW1A 1AA', 'postcode')).toBe(true);
    expect(valueMatches('(07700) 900-123', '07700 900123', 'phone')).toBe(true);
  });
  it('accepts a work answer equal to a listed answer once case, spacing and a final full stop are folded', () => {
    const accepted = [
      'full rewire and a new consumer unit',
      'a new consumer unit and a full rewire',
    ];
    expect(valueMatches('Full rewire and a new consumer unit.', accepted)).toBe(true);
    expect(valueMatches('Full rewire, and a new consumer unit.', accepted)).toBe(false);
    expect(valueMatches('  a NEW consumer unit   and a full rewire ', accepted)).toBe(true);
    expect(valueMatches('Boiler repair', ['boiler repair'], 'work')).toBe(true);
    expect(valueMatches('Boiler repair', 'boiler repair', 'work')).toBe(true);
  });
  it('rejects every answer that is not a listed one (rounds 12 to 14)', () => {
    const accepted = ['two rooms to be painted and one wall papered'];
    const wrong = [
      'two rooms to be papered and one wall painted', // swapped jobs
      'painted two rooms',
      'two rooms', // missing job
      'two rooms to be painted', // missing job
      'one room to be painted and two walls papered', // quantities moved
      'two rooms to be painted and one wall papered and one wall painted', // extra job
      'two rooms to be painted and one wall papered and not painted', // contradictory job
      'two rooms to be painted or one wall papered', // either/or
      'two rooms to be painted one wall papered', // jobs run together
      'two walls to be painted and one room papered', // distinct objects
      'two rooms to be painted and one wall papered at the house', // extra words
      'new boiler',
    ];
    for (const got of wrong) expect(valueMatches(got, accepted)).toBe(false);
    expect(valueMatches('the and a', ['full rewire'])).toBe(false);
    // Words the corpus has not listed are not matched by tolerance any more.
    expect(
      valueMatches('full rewire and new consumer units', ['full rewire and a new consumer unit'])
    ).toBe(false);
    expect(valueMatches('rewire', ['rewired'])).toBe(false);
    expect(valueMatches('Boiler repair at the house', 'boiler repair', 'work')).toBe(false);
  });
  it('accepts the listed variants and rejects a changed quantity (rounds 13 and 14)', () => {
    const paint = [
      'two rooms to be painted and one wall papered',
      'one wall papered and two rooms to be painted',
    ];
    expect(valueMatches('one wall papered and two rooms to be painted', paint)).toBe(true);
    const dent = [
      'a check up and one filling looked at',
      'a check up and a filling looked at',
      'one filling looked at and a check up',
    ];
    expect(valueMatches('a check up and a filling looked at', dent)).toBe(true);
    expect(valueMatches('one filling looked at and a check up', dent)).toBe(true);
    expect(valueMatches('a check up and two fillings looked at', dent)).toBe(false);
    expect(valueMatches('a check up and one filling looked at, a crown', dent)).toBe(false);
  });
  it('keeps the punctuation inside a number, so a range is not a measurement (round 15)', () => {
    const wardrobe = ['fitted wardrobes roughly 2.4m wide'];
    expect(valueMatches('Fitted wardrobes roughly 2.4m wide.', wardrobe)).toBe(true);
    expect(valueMatches('Fitted wardrobes, roughly 2.4m wide.', wardrobe)).toBe(false);
    expect(valueMatches('fitted wardrobes roughly 2-4m wide', wardrobe)).toBe(false);
    expect(valueMatches('fitted wardrobes roughly 24m wide', wardrobe)).toBe(false);
    expect(valueMatches('fitted wardrobes roughly 2 4m wide', wardrobe)).toBe(false);
    expect(valueMatches('call 07700 900102', ['call 07700-900102'])).toBe(false);
  });
  it('compares the text itself: punctuation inside an answer must match a listed one (rounds 16 and 17)', () => {
    expect(valueMatches('paint 2–4 rooms', ['paint 2-4 rooms'])).toBe(false);
    expect(valueMatches('paint 2-4 rooms!', ['paint 2-4 rooms'])).toBe(true);
    for (const op of ['>=7kW', '> 7kW', '≥7kW', '≤ 7kW', '<=7kW', '7kW+', '~7kW'])
      expect(valueMatches(`fit a ${op} car charger`, ['fit a 7kW car charger'])).toBe(false);
    expect(valueMatches('fit a 7kW+ car charger', ['fit a 7kW car charger'])).toBe(false);
    expect(valueMatches('fit a 7kW+ car charger', ['fit a 7kW+ car charger'])).toBe(true);
    expect(valueMatches('cut it by 50% please', ['cut it by 50 please'])).toBe(false);
    expect(valueMatches('a ~3m wall', ['a 3m wall'])).toBe(false);
    expect(valueMatches('a <3m wall', ['a 3m wall'])).toBe(false);
  });
  it('scores the article-free enq-elec-1 answer right through scoreEval (round 15)', () => {
    const mail = ENQUIRY_TRIAGE_CORPUS.find((m) => m.id === 'enq-elec-1')!;
    const answer = (work: string): Case => ({
      id: 'enq-elec-1',
      expected: mail.expected,
      outcome: got('new_enquiry', { ...none, work, postcode: 'M20 3AB', phone: '07700 900102' }),
    });
    expect(scoreEval([answer('full rewire and new consumer unit')], null).fields.work.correct).toBe(
      1
    );
    expect(scoreEval([answer('new consumer unit and full rewire')], null).fields.work.correct).toBe(
      1
    );
    expect(scoreEval([answer('full rewire')], null).fields.work.correct).toBe(0);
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
    expect(valueMatches('x', [])).toBe(false);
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
