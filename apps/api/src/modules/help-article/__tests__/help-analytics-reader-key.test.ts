/**
 * The key that lets help-search analytics count DISTINCT readers of a term without storing who
 * they are (IFC-304). It is an HMAC over tenant, term and user, keyed by a subkey derived from an
 * existing required server secret, so:
 *  - one reader's keys for two terms are unrelated (their searches cannot be linked together);
 *  - without the secret a member id cannot be hashed to find that reader's key.
 */

import { createHash } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  helpAnalyticsReaderKey,
  helpAnalyticsReaderKeyId,
  READER_KEY_LABEL,
} from '../help-analytics-reader-key';

const SECRET = 'server-secret-one-'.padEnd(44, 'a');
const env = (v?: string) => ({ PRISMA_FIELD_ENCRYPTION_KEY: v }) as NodeJS.ProcessEnv;

describe('helpAnalyticsReaderKey', () => {
  it('is 64 hex characters and stable for the same reader, term and tenant', () => {
    const a = helpAnalyticsReaderKey('t1', 'refunds', 'u1', env(SECRET));
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(helpAnalyticsReaderKey('t1', 'refunds', 'u1', env(SECRET))).toBe(a);
  });

  it('gives one reader unrelated keys for two terms, so their searches cannot be linked', () => {
    const a = helpAnalyticsReaderKey('t1', 'refunds', 'u1', env(SECRET))!;
    const b = helpAnalyticsReaderKey('t1', 'john smith', 'u1', env(SECRET))!;
    expect(a).not.toBe(b);
    // No shared prefix or suffix either: nothing left to join on.
    expect(a.slice(0, 8)).not.toBe(b.slice(0, 8));
    expect(a.slice(-8)).not.toBe(b.slice(-8));
  });

  it('differs per reader and per tenant', () => {
    const base = helpAnalyticsReaderKey('t1', 'refunds', 'u1', env(SECRET));
    expect(helpAnalyticsReaderKey('t1', 'refunds', 'u2', env(SECRET))).not.toBe(base);
    expect(helpAnalyticsReaderKey('t2', 'refunds', 'u1', env(SECRET))).not.toBe(base);
  });

  it('is not a plain hash of its inputs: knowing a member id is not enough to compute it', () => {
    const key = helpAnalyticsReaderKey('t1', 'refunds', 'u1', env(SECRET));
    const plain = [
      createHash('sha256').update('t1\u0000refunds\u0000u1').digest('hex'),
      createHash('sha256').update('t1:refunds:u1').digest('hex'),
      createHash('sha256').update('t1:u1').digest('hex'),
      createHash('sha256')
        .update(JSON.stringify(['t1', 'refunds', 'u1']))
        .digest('hex'),
      createHash('sha256').update(`${SECRET}${READER_KEY_LABEL}t1refundsu1`).digest('hex'),
    ];
    expect(plain).not.toContain(key);
    expect(plain.map((p) => p.slice(0, 32))).not.toContain(key!.slice(0, 32));
  });

  it('depends on the server secret', () => {
    const a = helpAnalyticsReaderKey('t1', 'refunds', 'u1', env(SECRET));
    const b = helpAnalyticsReaderKey('t1', 'refunds', 'u1', env('another-secret'.padEnd(44, 'b')));
    expect(a).not.toBe(b);
  });

  it('uses the first key of a rotation list, so a retired key does not matter', () => {
    const rotating = helpAnalyticsReaderKey('t1', 'refunds', 'u1', env(`${SECRET},old-key-abc`));
    expect(rotating).toBe(helpAnalyticsReaderKey('t1', 'refunds', 'u1', env(SECRET)));
  });

  it('cannot be confused between fields that run together', () => {
    expect(helpAnalyticsReaderKey('t1', 'a', 'bu1', env(SECRET))).not.toBe(
      helpAnalyticsReaderKey('t1', 'ab', 'u1', env(SECRET))
    );
  });

  it('returns nothing, never a guessable key, when the server has no secret', () => {
    expect(helpAnalyticsReaderKey('t1', 'refunds', 'u1', env(undefined))).toBeUndefined();
    expect(helpAnalyticsReaderKey('t1', 'refunds', 'u1', env('  '))).toBeUndefined();
  });

  describe('key id (fingerprint)', () => {
    it('is 8 hex characters, stable, and different after the secret is rotated', () => {
      const id = helpAnalyticsReaderKeyId(env(SECRET));
      expect(id).toMatch(/^[0-9a-f]{8}$/);
      expect(helpAnalyticsReaderKeyId(env(SECRET))).toBe(id);
      expect(helpAnalyticsReaderKeyId(env('rotated-secret'.padEnd(44, 'c')))).not.toBe(id);
    });

    it('stays the same while a retired key trails the rotation list', () => {
      expect(helpAnalyticsReaderKeyId(env(`${SECRET},old-key-abc`))).toBe(
        helpAnalyticsReaderKeyId(env(SECRET))
      );
    });

    it('does not reveal the key or the reader key, and is not a hash of the secret', () => {
      const id = helpAnalyticsReaderKeyId(env(SECRET))!;
      const key = helpAnalyticsReaderKey('t1', 'refunds', 'u1', env(SECRET))!;
      expect(key.startsWith(id)).toBe(false);
      expect(createHash('sha256').update(SECRET).digest('hex').startsWith(id)).toBe(false);
      expect(SECRET.includes(id)).toBe(false);
    });

    it('is absent when the server has no secret', () => {
      expect(helpAnalyticsReaderKeyId(env(undefined))).toBeUndefined();
    });
  });
});
