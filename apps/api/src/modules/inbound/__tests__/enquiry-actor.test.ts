import { describe, expect, it } from 'vitest';
import { ACTOR_CLASSES, ACTOR_REASON_MAX, normaliseActor } from '../enquiry-actor';

describe('normaliseActor', () => {
  it.each(ACTOR_CLASSES)('keeps the valid class %s', (cls) => {
    expect(normaliseActor(cls, undefined).actorClass).toBe(cls);
  });

  it.each([
    ['human'],
    ['CONFIRMED_HUMAN'],
    [' likely_human'],
    ['likely_human\n'],
    [''],
    [42],
    [null],
    [undefined],
    [true],
    [['automated']],
    [{ actorClass: 'internal' }],
  ])('stores wrong class %j as unknown', (value) => {
    expect(normaliseActor(value, undefined).actorClass).toBe('unknown');
  });

  it.each([['form-submitted'], ['js-dwell-interaction'], ['headless-ua'], ['a:b.c_d-1']])(
    'keeps the reason code %s',
    (code) => {
      expect(normaliseActor('automated', code).actorReason).toBe(code);
    }
  );

  it('trims the reason and cuts it to 120 characters', () => {
    const out = normaliseActor('automated', `  ${'x'.repeat(10_000)}  `);
    expect(out.actorReason).toHaveLength(ACTOR_REASON_MAX);
  });

  it('cuts a huge input before reading it all', () => {
    const out = normaliseActor('automated', 'x'.repeat(5_000_000));
    expect(out.actorReason).toHaveLength(ACTOR_REASON_MAX);
  });

  it('never stores text that is not valid (emoji, lone surrogate)', () => {
    expect(normaliseActor('automated', '\u{1F600}'.repeat(200)).actorReason).toBeNull();
    expect(normaliseActor('automated', 'a\ud800b').actorReason).toBeNull();
  });

  it.each([
    ['a line break and a control character', 'a\r\nb\u0000c'],
    ['NEL', 'a\u0085b'],
    ['a C1 control', 'a\u009fb'],
    ['a line separator', 'a b'],
    ['a paragraph separator', 'a b'],
  ])('drops a reason with %s (they become spaces, a code has none)', (_n, text) => {
    expect(normaliseActor('internal', text).actorReason).toBeNull();
  });

  it.each([
    ['an address', 'sent from jane@acme.example'],
    ['a phone number', 'call 07700 900123 now'],
    ['a spaced number', '+44 (0) 7700-900-123'],
    ['a name', 'Jane Smith'],
    ['an address spelled out', 'jane at acme dot example'],
    ['a name in capitals', 'JANE'],
    ['full-width letters', 'ｊａｎｅ'],
    ['free text with digits', 'form filled in 1 s, 3 fields'],
  ])('drops a reason that holds %s', (_n, text) => {
    expect(normaliseActor('automated', text).actorReason).toBeNull();
  });

  it.each([[undefined], [null], [7], [{}], [''], ['   ']])('has no reason for %j', (value) => {
    expect(normaliseActor('unknown', value).actorReason).toBeNull();
  });
});
