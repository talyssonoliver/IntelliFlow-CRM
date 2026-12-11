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

  it('trims the reason and cuts it to 120 characters', () => {
    const out = normaliseActor('automated', `  ${'x'.repeat(10_000)}  `);
    expect(out.actorReason).toHaveLength(ACTOR_REASON_MAX);
  });

  it('never cuts an emoji in half: the cut is by code point and stays valid text', () => {
    const out = normaliseActor('automated', '\u{1F600}'.repeat(200)).actorReason ?? '';
    expect(Array.from(out)).toHaveLength(ACTOR_REASON_MAX);
    expect(() => encodeURIComponent(out)).not.toThrow();
  });

  it('replaces a lone surrogate with a space so the text can be stored', () => {
    const out = normaliseActor('automated', 'a\ud800b').actorReason ?? '';
    expect(out).toBe('a b');
    expect(() => encodeURIComponent(out)).not.toThrow();
  });

  it('turns line breaks and control characters in the reason into spaces', () => {
    expect(normaliseActor('internal', 'a\r\nb\u0000c').actorReason).toBe('a b c');
  });

  it.each([[undefined], [null], [7], [{}], [''], ['   ']])('has no reason for %j', (value) => {
    expect(normaliseActor('unknown', value).actorReason).toBeNull();
  });
});
