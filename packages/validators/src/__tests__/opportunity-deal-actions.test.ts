import { describe, it, expect } from 'vitest';
import {
  addDealProductSchema,
  attachDealFileSchema,
  dealActionSchema,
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

    it('the file limit is 10 MB and the files query takes a deal id', () => {
      expect(DEAL_FILE_MAX_BYTES).toBe(10 * 1024 * 1024);
      expect(opportunityFilesQuerySchema.safeParse({ opportunityId: ID }).success).toBe(true);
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
