/**
 * PG-207: email signature validators. Names are unique per owner scope,
 * case-insensitively and after trimming. `buildSignatureNameSchema` carries
 * the duplicate-name superRefine (playbook §6); the signatures dialog builds
 * it from the loaded list and the router builds it from the stored rows, so
 * client and server reject duplicates the same way. The DB unique index is
 * the last line.
 */
import { z } from 'zod';
import { EMAIL_LIMITS, SIGNATURE_SCOPES } from '@intelliflow/domain';
import { idSchema } from './common';

export const signatureScopeSchema = z.enum(SIGNATURE_SCOPES);

const signatureNameSchema = z.string().trim().min(1).max(EMAIL_LIMITS.maxSignatureNameLength);
const signatureHtmlSchema = z.string().max(EMAIL_LIMITS.maxSignatureHtmlLength);

const normalizeName = (name: string) => name.trim().toLowerCase();

export const createEmailSignatureInputSchema = z
  .object({
    scope: signatureScopeSchema,
    name: signatureNameSchema,
    html: signatureHtmlSchema,
    isDefault: z.boolean().default(false),
  })
  .strict();
export type CreateEmailSignatureInput = z.infer<typeof createEmailSignatureInputSchema>;

export const updateEmailSignatureInputSchema = z
  .object({
    id: idSchema,
    name: signatureNameSchema.optional(),
    html: signatureHtmlSchema.optional(),
  })
  .strict();
export type UpdateEmailSignatureInput = z.infer<typeof updateEmailSignatureInputSchema>;

/** An address the receiver's mail program can open: https, a public host name, no user or password. */
function isPublicHttpsUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const named = /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/.test(host);
  const local = /\.(?:local|localhost|internal|lan|home)$/.test(host);
  return url.protocol === 'https:' && !url.username && !url.password && named && !local;
}

const publicHttpsUrl = (message: string) =>
  z
    .string()
    .trim()
    .max(1000, 'This address is too long. Use a shorter one.')
    .refine(isPublicHttpsUrl, { message });
const signatureLine = z.string().trim().max(80, 'Use 80 characters or fewer.');

/**
 * The photo signature form (MVP-012, owner 25/12). The server writes the HTML from these values and
 * keeps the photo's address only: it never fetches it.
 */
export const photoSignatureSchema = z
  .object({
    photoUrl: publicHttpsUrl('Enter the photo\u2019s web address, starting with https://'),
    name: signatureLine.min(1, 'Enter the name to show.'),
    role: signatureLine.optional(),
    company: signatureLine.optional(),
    link: publicHttpsUrl('Enter a web address starting with https://').optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.company && !data.link) {
      ctx.addIssue({ code: 'custom', message: 'Add the web address to link to.', path: ['link'] });
    }
    if (data.link && !data.company) {
      ctx.addIssue({ code: 'custom', message: 'Add the company name to show.', path: ['company'] });
    }
  });
export type PhotoSignature = z.infer<typeof photoSignatureSchema>;

export const createPhotoSignatureInputSchema = createEmailSignatureInputSchema
  .omit({ html: true })
  .extend({ photo: photoSignatureSchema })
  .strict();
export type CreatePhotoSignatureInput = z.infer<typeof createPhotoSignatureInputSchema>;

export const updatePhotoSignatureInputSchema = z
  .object({ id: idSchema, name: signatureNameSchema, photo: photoSignatureSchema })
  .strict();
export type UpdatePhotoSignatureInput = z.infer<typeof updatePhotoSignatureInputSchema>;

export const setDefaultSignatureInputSchema = z.object({ id: idSchema }).strict();
export const deleteSignatureInputSchema = z.object({ id: idSchema }).strict();

/**
 * Name check against the other signatures in the same owner scope.
 * `selfId` is the signature being renamed (its own name never conflicts).
 * `siblings` lets a list payload be checked for internal duplicates too; the
 * issue points at the second offender ("rows N and M").
 */
export function buildSignatureNameSchema(
  existing: ReadonlyArray<{ id: string; name: string }>,
  selfId?: string
) {
  const taken = new Set(existing.filter((s) => s.id !== selfId).map((s) => normalizeName(s.name)));
  return z
    .object({ name: signatureNameSchema, siblings: z.array(signatureNameSchema).optional() })
    .superRefine((data, ctx) => {
      if (taken.has(normalizeName(data.name))) {
        ctx.addIssue({
          code: 'custom',
          message: 'A signature with this name already exists',
          path: ['name'],
        });
      }
      const seen = new Map<string, number>();
      (data.siblings ?? []).forEach((name, index) => {
        const key = normalizeName(name);
        const first = seen.get(key);
        if (first === undefined) {
          seen.set(key, index);
          return;
        }
        ctx.addIssue({
          code: 'custom',
          message: `Duplicate signature name "${name}" in rows ${first + 1} and ${index + 1}`,
          path: ['siblings', index],
        });
      });
    });
}

export interface EmailSignatureDto {
  id: string;
  scope: (typeof SIGNATURE_SCOPES)[number];
  name: string;
  /** Sanitised HTML. */
  html: string;
  /** The form's values when it is a photo signature; absent on a server without them. */
  photo?: PhotoSignature | null;
  isDefault: boolean;
  updatedAt: string;
}

export interface EmailSignatureListDto {
  mine: EmailSignatureDto[];
  org: EmailSignatureDto[];
  canManageOrg: boolean;
  /** True when the server can save photo signatures. */
  photoSignatures?: boolean;
}
