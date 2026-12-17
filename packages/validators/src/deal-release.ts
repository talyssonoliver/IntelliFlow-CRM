/**
 * Inputs of the deal release record (LAOS WP-W1-05).
 */
import { z } from 'zod';

/** Clock skew allowed on a "this already happened" date. */
const SKEW_MS = 5 * 60 * 1000;
/** No deal is older than this, so an earlier date is a typo or an epoch default. */
const EARLIEST_MS = Date.UTC(2020, 0, 1);

const reference = z.string().trim().min(1).max(500);
// A string only: `z.coerce.date()` would turn null into 1970 and record it as a signature.
const pastDate = z
  .string()
  .datetime({ offset: true })
  .transform((v) => new Date(v))
  .refine((d) => d.getTime() <= Date.now() + SKEW_MS, 'This date is in the future')
  .refine((d) => d.getTime() >= EARLIEST_MS, 'This date is too old');

export const dealReleaseOpportunitySchema = z.object({ opportunityId: z.string().min(1) });

export const dealReleaseRecordSchema = z
  .object({
    opportunityId: z.string().min(1),
    acceptanceRef: reference.optional(),
    proposalVersion: reference.optional(),
    acceptedAt: pastDate.optional(),
    // null closes the question.
    acceptanceQuestion: reference.nullable().optional(),
    // Merged into the stored promises: message id -> what was promised in it.
    promises: z.record(reference, z.string().trim().min(1).max(2000)).optional(),
    contractDocumentRef: reference.optional(),
    termsVersion: reference.optional(),
    clientSignedAt: pastDate.optional(),
    countersignedAt: pastDate.optional(),
    depositInvoiceRef: reference.optional(),
    depositPaymentRef: reference.optional(),
    depositAmountCents: z.number().int().positive().max(2_000_000_000).optional(),
    depositConfirmedAt: pastDate.optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).some((k) => k !== 'opportunityId'), 'Nothing to record');

/**
 * One setup-fee invoice authorisation. Amount, currency and client (contact email and Stripe
 * customer, null when there is none) are what the owner saw: any difference refuses it.
 */
export const setupInvoiceAuthorisationSchema = z
  .object({
    opportunityId: z.string().min(1),
    n: z.number().int().positive(),
    amountCents: z.number().int().positive(),
    currency: z.string().regex(/^[A-Z]{3}$/),
    customerEmail: z.string().max(320).nullable(),
    stripeCustomerId: z.string().min(1).nullable(),
  })
  .strict();

export const dealReleaseStartUnpaidSchema = z
  .object({ opportunityId: z.string().min(1), approvalId: reference })
  .strict();
