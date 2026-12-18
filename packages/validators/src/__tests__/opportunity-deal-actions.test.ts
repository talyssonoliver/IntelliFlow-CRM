import { describe, it, expect, vi } from 'vitest';
import {
  addDealProductSchema,
  dealLineAmounts,
  attachDealFileSchema,
  dealActionSchema,
  dealFileLinkSchema,
  opportunityFilesQuerySchema,
  opportunityQuerySchema,
  DEAL_FILE_MAX_BYTES,
} from '../opportunity';

const ID = 'cmj0000000000000000000001';

describe('deal action schemas (PG-074)', () => {
  it('clone, archive and unarchive take one deal id', () => {
    expect(dealActionSchema.safeParse({ id: ID }).success).toBe(true);
    expect(dealActionSchema.safeParse({}).success).toBe(false);
  });

  describe('addDealProductSchema', () => {
    it('trims the name and defaults the quantity to one', () => {
      const parsed = addDealProductSchema.parse({
        opportunityId: ID,
        name: '  Licence ',
        unitPrice: 12.5,
      });
      expect(parsed).toMatchObject({ name: 'Licence', quantity: 1, unitPrice: 12.5 });
    });

    it('refuses a blank name, a zero quantity, a fractional quantity and a negative price', () => {
      const base = { opportunityId: ID, name: 'Licence', unitPrice: 1 };
      expect(addDealProductSchema.safeParse({ ...base, name: '   ' }).success).toBe(false);
      expect(addDealProductSchema.safeParse({ ...base, quantity: 0 }).success).toBe(false);
      expect(addDealProductSchema.safeParse({ ...base, quantity: 1.5 }).success).toBe(false);
      expect(addDealProductSchema.safeParse({ ...base, unitPrice: -1 }).success).toBe(false);
    });

    it('accepts a free line (price 0)', () => {
      expect(
        addDealProductSchema.safeParse({ opportunityId: ID, name: 'Gift', unitPrice: 0 }).success
      ).toBe(true);
    });
  });

  describe('attachDealFileSchema', () => {
    it('needs a deal, a file name, a MIME type and content', () => {
      const ok = {
        opportunityId: ID,
        filename: 'a.pdf',
        mimeType: 'application/pdf',
        content: 'aGk=',
      };
      expect(attachDealFileSchema.safeParse(ok).success).toBe(true);
      expect(attachDealFileSchema.safeParse({ ...ok, content: '' }).success).toBe(false);
      expect(attachDealFileSchema.safeParse({ ...ok, filename: ' ' }).success).toBe(false);
    });

    it('accepts only well-formed standard base64 content', () => {
      const withContent = (content: string) =>
        attachDealFileSchema.safeParse({
          opportunityId: ID,
          filename: 'a.pdf',
          mimeType: 'application/pdf',
          content,
        }).success;
      expect(withContent('aGVsbG8=')).toBe(true);
      expect(withContent('aGk')).toBe(false); // missing padding
      // Buffer.from would stop at the first = and keep only 'hel'
      expect(withContent('aGVs=bG8=')).toBe(false);
      expect(withContent('aGVs bG8=')).toBe(false);
      expect(withContent('aGVs_G8-')).toBe(false); // base64url is not standard base64
      expect(withContent('data:text/plain;base64,aGk=')).toBe(false);
    });

    it('checks the base64 without decoding it, so an oversized body costs no decoded copy', () => {
      const decode = vi.spyOn(globalThis, 'atob');
      // 14 MB of content: over the 10 MB limit, which the handler answers as PAYLOAD_TOO_LARGE.
      const content = 'QUJD'.repeat((14 * 1024 * 1024) / 4);
      const parsed = attachDealFileSchema.safeParse({
        opportunityId: ID,
        filename: 'big.bin',
        mimeType: 'application/octet-stream',
        content,
      });
      expect(decode).not.toHaveBeenCalled();
      expect(parsed.success).toBe(true);
      decode.mockRestore();
    });

    it('the file limit is 10 MB and the files query takes a deal id', () => {
      expect(DEAL_FILE_MAX_BYTES).toBe(10 * 1024 * 1024);
      expect(opportunityFilesQuerySchema.safeParse({ opportunityId: ID }).success).toBe(true);
    });

    it('opening a file takes the deal id and the file id', () => {
      expect(dealFileLinkSchema.safeParse({ opportunityId: ID, fileId: ID }).success).toBe(true);
      expect(dealFileLinkSchema.safeParse({ opportunityId: ID }).success).toBe(false);
    });
  });

  it('the list query accepts the archived modes and nothing else', () => {
    for (const archived of ['exclude', 'only', 'include']) {
      expect(opportunityQuerySchema.safeParse({ archived }).success).toBe(true);
    }
    expect(opportunityQuerySchema.safeParse({ archived: 'all' }).success).toBe(false);
    expect(opportunityQuerySchema.safeParse({}).success).toBe(true);
  });
});

describe('deal line price precision (PG-074)', () => {
  const base = { opportunityId: ID, name: 'Seat' };

  it('rejects a unit price with more than 2 decimal places', () => {
    expect(addDealProductSchema.safeParse({ ...base, unitPrice: 19.999 }).success).toBe(false);
    expect(addDealProductSchema.safeParse({ ...base, unitPrice: 0.001 }).success).toBe(false);
    expect(addDealProductSchema.safeParse({ ...base, unitPrice: 1.005 }).success).toBe(false);
  });

  it('accepts whole pence, including values float maths gets wrong', () => {
    for (const unitPrice of [0, 0.1, 19.99, 1.15, 1_000_000_000, 999_999_999.99]) {
      expect(addDealProductSchema.safeParse({ ...base, unitPrice }).success).toBe(true);
    }
  });

  it('computes the total from integer pence so quantity x price equals the total exactly', () => {
    expect(dealLineAmounts(3, 19.99)).toEqual({ unitPrice: '19.99', totalPrice: '59.97' });
    expect(dealLineAmounts(7, 0.1)).toEqual({ unitPrice: '0.10', totalPrice: '0.70' });
    expect(dealLineAmounts(3, 1.15)).toEqual({ unitPrice: '1.15', totalPrice: '3.45' });
    expect(dealLineAmounts(1, 500)).toEqual({ unitPrice: '500.00', totalPrice: '500.00' });
  });

  it('returns null when the total would overflow the Decimal(15,2) column', () => {
    expect(dealLineAmounts(1_000_000, 1_000_000_000)).toBeNull();
    expect(dealLineAmounts(1_000_000, 9_999_999.99)).toEqual({
      unitPrice: '9999999.99',
      totalPrice: '9999999990000.00',
    });
  });
});
