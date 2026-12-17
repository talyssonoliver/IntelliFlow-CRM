import { describe, expect, it } from 'vitest';
import {
  addSuppressionInputSchema,
  listSuppressionsInputSchema,
  removeSuppressionInputSchema,
  sendUserEmailInputSchema,
  updateEmailSettingsInputSchema,
  uploadEmailAttachmentInputSchema,
} from '../email-settings';

describe('updateEmailSettingsInputSchema', () => {
  it('accepts a partial update', () => {
    expect(updateEmailSettingsInputSchema.parse({ trackOpens: true })).toEqual({
      trackOpens: true,
    });
  });

  it('accepts a reply-to address and clears it with null', () => {
    expect(
      updateEmailSettingsInputSchema.parse({ replyToAddress: 'Replies@Example.com' }).replyToAddress
    ).toBe('replies@example.com');
    expect(
      updateEmailSettingsInputSchema.parse({ replyToAddress: null }).replyToAddress
    ).toBeNull();
  });

  it.each([0, 11, 2.5])('rejects soft bounce threshold %s', (softBounceThreshold) => {
    expect(updateEmailSettingsInputSchema.safeParse({ softBounceThreshold }).success).toBe(false);
  });

  it('accepts the threshold bounds 1 and 10', () => {
    expect(updateEmailSettingsInputSchema.safeParse({ softBounceThreshold: 1 }).success).toBe(true);
    expect(updateEmailSettingsInputSchema.safeParse({ softBounceThreshold: 10 }).success).toBe(
      true
    );
  });

  it('rejects an unknown hard bounce action and unknown keys', () => {
    expect(updateEmailSettingsInputSchema.safeParse({ hardBounceAction: 'DELETE' }).success).toBe(
      false
    );
    expect(updateEmailSettingsInputSchema.safeParse({ tenantId: 't' }).success).toBe(false);
  });

  it('rejects a reply-to with a header injection attempt', () => {
    expect(
      updateEmailSettingsInputSchema.safeParse({
        replyToAddress: 'a@b.example\r\nBcc: c@d.example',
      }).success
    ).toBe(false);
  });
});

describe('suppression inputs', () => {
  it('normalizes the address on add', () => {
    expect(addSuppressionInputSchema.parse({ email: ' Gone@Example.COM ' })).toEqual({
      email: 'gone@example.com',
    });
  });

  it('requires an id on remove', () => {
    expect(removeSuppressionInputSchema.safeParse({ id: '' }).success).toBe(false);
    expect(removeSuppressionInputSchema.safeParse({ id: 'c' + 'x'.repeat(24) }).success).toBe(true);
  });

  // #1402: tRPC's useInfiniteQuery adds cursor (null on the first page) and direction itself.
  it('accepts the list input exactly as useInfiniteQuery sends it', () => {
    expect(
      listSuppressionsInputSchema.parse({ limit: 25, cursor: null, direction: 'forward' })
    ).toEqual({ limit: 25, cursor: null, direction: 'forward' });
    const next = 'c' + 'x'.repeat(24);
    expect(
      listSuppressionsInputSchema.parse({ limit: 25, cursor: next, direction: 'forward' })?.cursor
    ).toBe(next);
  });

  it('still refuses keys it does not know and a bad direction', () => {
    expect(listSuppressionsInputSchema.safeParse({ limit: 25, tenantId: 't' }).success).toBe(false);
    expect(listSuppressionsInputSchema.safeParse({ direction: 'sideways' }).success).toBe(false);
  });
});

describe('uploadEmailAttachmentInputSchema', () => {
  const ok = { fileName: 'report.pdf', contentType: 'application/pdf', contentBase64: 'cGRm' };

  it('accepts a document', () => {
    expect(uploadEmailAttachmentInputSchema.safeParse(ok).success).toBe(true);
  });

  it.each(['run.exe', 'script.JS', 'x.ps1', 'a.bat'])('rejects executable type %s', (fileName) => {
    expect(uploadEmailAttachmentInputSchema.safeParse({ ...ok, fileName }).success).toBe(false);
  });

  it('rejects bad names, content types and non-base64 content', () => {
    expect(
      uploadEmailAttachmentInputSchema.safeParse({ ...ok, fileName: 'a"\r\n.pdf' }).success
    ).toBe(false);
    expect(
      uploadEmailAttachmentInputSchema.safeParse({ ...ok, contentType: 'bad type' }).success
    ).toBe(false);
    expect(
      uploadEmailAttachmentInputSchema.safeParse({ ...ok, contentBase64: 'not base64!' }).success
    ).toBe(false);
  });

  it('rejects content over 10 MB', () => {
    expect(
      uploadEmailAttachmentInputSchema.safeParse({ ...ok, contentBase64: 'A'.repeat(14_000_000) })
        .success
    ).toBe(false);
  });

  it('accepts a file name without an extension', () => {
    expect(uploadEmailAttachmentInputSchema.safeParse({ ...ok, fileName: 'README' }).success).toBe(
      true
    );
  });
});

describe('sendUserEmailInputSchema', () => {
  const base = { to: ['a@example.com'], subject: 'Hello', htmlBody: '<p>Hi</p>' };

  it('accepts a minimal message', () => {
    expect(sendUserEmailInputSchema.safeParse(base).success).toBe(true);
  });

  it('takes an optional purpose, SERVICE or MARKETING only (IFC-315)', () => {
    expect(sendUserEmailInputSchema.parse(base).purpose).toBeUndefined();
    expect(sendUserEmailInputSchema.parse({ ...base, purpose: 'MARKETING' }).purpose).toBe(
      'MARKETING'
    );
    expect(sendUserEmailInputSchema.safeParse({ ...base, purpose: 'SERVICE' }).success).toBe(true);
    expect(sendUserEmailInputSchema.safeParse({ ...base, purpose: 'NEWSLETTER' }).success).toBe(
      false
    );
  });

  it('takes the lead or the contact the mail is about, never both (PG-084)', () => {
    expect(sendUserEmailInputSchema.parse(base).leadId).toBeUndefined();
    expect(sendUserEmailInputSchema.parse({ ...base, leadId: 'lead-1' }).leadId).toBe('lead-1');
    expect(sendUserEmailInputSchema.parse({ ...base, contactId: 'c-1' }).contactId).toBe('c-1');
    expect(
      sendUserEmailInputSchema.safeParse({ ...base, leadId: 'lead-1', contactId: 'c-1' }).success
    ).toBe(false);
    expect(sendUserEmailInputSchema.safeParse({ ...base, leadId: '' }).success).toBe(false);
  });

  it('rejects CR/LF in the subject and an over-long subject', () => {
    expect(
      sendUserEmailInputSchema.safeParse({ ...base, subject: 'a\r\nBcc: x@y.example' }).success
    ).toBe(false);
    expect(sendUserEmailInputSchema.safeParse({ ...base, subject: 's'.repeat(999) }).success).toBe(
      false
    );
  });

  it('rejects more than 100 recipients across to, cc and bcc', () => {
    const many = Array.from({ length: 51 }, (_, i) => `r${i}@example.com`);
    expect(sendUserEmailInputSchema.safeParse({ ...base, to: many, cc: many }).success).toBe(false);
  });

  it('rejects an html body over 2 MB', () => {
    expect(
      sendUserEmailInputSchema.safeParse({ ...base, htmlBody: 'x'.repeat(2 * 1024 * 1024 + 1) })
        .success
    ).toBe(false);
  });

  it('accepts attachments by storage path and rejects dangerous file names', () => {
    const attachment = {
      storagePath: 'tenant-1/abc-report.pdf',
      fileName: 'report.pdf',
      contentType: 'application/pdf',
      size: 1024,
    };
    expect(sendUserEmailInputSchema.safeParse({ ...base, attachments: [attachment] }).success).toBe(
      true
    );
    expect(
      sendUserEmailInputSchema.safeParse({
        ...base,
        attachments: [{ ...attachment, fileName: 'a"\r\nb.pdf' }],
      }).success
    ).toBe(false);
    expect(
      sendUserEmailInputSchema.safeParse({
        ...base,
        attachments: [{ ...attachment, storagePath: '../other-tenant/x.pdf' }],
      }).success
    ).toBe(false);
    // Encoded dot segments survive a literal check, then storage normalises them.
    expect(
      sendUserEmailInputSchema.safeParse({
        ...base,
        attachments: [{ ...attachment, storagePath: 'tenant-1/%2e%2e/other-tenant/x.pdf' }],
      }).success
    ).toBe(false);
  });

  it('rejects the old fileUrl attachment shape', () => {
    expect(
      sendUserEmailInputSchema.safeParse({
        ...base,
        attachments: [{ fileName: 'a.pdf', fileSize: 1, fileUrl: 'https://example.com/a.pdf' }],
      }).success
    ).toBe(false);
  });

  it('re-checks attachment names and sizes at send (they are client input)', () => {
    const ref = (over: Record<string, unknown> = {}) => ({
      storagePath: 'tenant/u-a.pdf',
      fileName: 'a.pdf',
      contentType: 'application/pdf',
      size: 1024,
      ...over,
    });
    const send = (attachments: unknown[]) =>
      sendUserEmailInputSchema.safeParse({ ...base, attachments }).success;
    expect(send([ref()])).toBe(true);
    expect(send([ref({ fileName: 'a.exe' })])).toBe(false);
    expect(send([ref({ size: 10 * 1024 * 1024 + 1 })])).toBe(false);
    // Three 9 MB files: each allowed, together over the 25 MB message limit.
    expect(
      send([
        ref({ size: 9 * 1024 * 1024 }),
        ref({ size: 9 * 1024 * 1024 }),
        ref({ size: 9 * 1024 * 1024 }),
      ])
    ).toBe(false);
    expect(send([ref({ size: 9 * 1024 * 1024 }), ref({ size: 9 * 1024 * 1024 })])).toBe(true);
  });
});
