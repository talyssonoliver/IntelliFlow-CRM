/**
 * Deal release gate (SAL-10.01.01.07, LEG-01.02.02.*).
 *
 * A won deal releases the client portal, onboarding and delivery only when the proposal version
 * was accepted, the contract is filed, signed by the client and countersigned, and the deposit is
 * recorded against its invoice. The one exception is an owner start-unpaid approval id.
 *
 * Pure: no I/O, so the API, the events-worker and the tests share one rule. Fails closed: a
 * missing record, a blank string or a missing amount all count as "not recorded".
 */

/** The stored facts the gate reads. Every field is optional until someone records it. */
export interface DealReleaseFacts {
  /** Message id, or reference to the signed terms, that carries the client's acceptance. */
  acceptanceRef?: string | null;
  proposalVersion?: string | null;
  acceptedAt?: Date | null;
  /** Open owner question when the acceptance is ambiguous. Holds the deal until cleared. */
  acceptanceQuestion?: string | null;
  /** The filed executed contract (document id or file reference). */
  contractDocumentRef?: string | null;
  termsVersion?: string | null;
  clientSignedAt?: Date | null;
  countersignedAt?: Date | null;
  depositInvoiceRef?: string | null;
  depositPaymentRef?: string | null;
  depositAmountCents?: number | null;
  depositConfirmedAt?: Date | null;
  startUnpaidApprovalId?: string | null;
}

export type DealReleaseBasis = 'complete' | 'start_unpaid';

export interface DealReleaseDecision {
  released: boolean;
  basis: DealReleaseBasis | null;
  /** Human-readable names of what is still missing; empty when `complete`. */
  missing: string[];
}

const hasText = (v: string | null | undefined): boolean => typeof v === 'string' && v.trim() !== '';
const hasDate = (v: Date | null | undefined): boolean =>
  v instanceof Date && !Number.isNaN(v.getTime());

function missingBeforeDeposit(facts: DealReleaseFacts): string[] {
  const missing: string[] = [];
  if (!hasText(facts.acceptanceRef)) missing.push('acceptance reference');
  if (!hasText(facts.proposalVersion)) missing.push('accepted proposal version');
  if (!hasDate(facts.acceptedAt)) missing.push('acceptance date');
  if (hasText(facts.acceptanceQuestion)) missing.push('answer to the acceptance question');
  if (!hasText(facts.contractDocumentRef)) missing.push('filed contract');
  if (!hasText(facts.termsVersion)) missing.push('terms version');
  if (!hasDate(facts.clientSignedAt)) missing.push('client signature');
  if (!hasDate(facts.countersignedAt)) missing.push('countersignature');
  return missing;
}

function missingDeposit(facts: DealReleaseFacts, expectedDepositCents: number | null): string[] {
  const missing: string[] = [];
  if (!hasText(facts.depositInvoiceRef)) missing.push('deposit invoice reference');
  if (!hasText(facts.depositPaymentRef)) missing.push('deposit payment reference');
  if (!hasDate(facts.depositConfirmedAt)) missing.push('deposit confirmation date');
  const amount = facts.depositAmountCents;
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount <= 0) {
    missing.push('deposit amount');
  } else if (expectedDepositCents !== null && amount !== expectedDepositCents) {
    missing.push('deposit amount matching the invoice');
  }
  return missing;
}

/**
 * Whether the contract is in force: accepted, filed, signed and countersigned. No contract in
 * force means no deposit invoice (LEG-01.02.02.03).
 */
export function isContractInForce(facts: DealReleaseFacts | null): boolean {
  return facts !== null && missingBeforeDeposit(facts).length === 0;
}

/**
 * The date the portal may show as "signed": only from a stored signature record, and only once
 * both parties signed (the later of the two). Never the CRM close date (SAL-10.01.01.02).
 */
export function contractSignedAt(facts: DealReleaseFacts | null): Date | null {
  if (!facts || !hasDate(facts.clientSignedAt) || !hasDate(facts.countersignedAt)) return null;
  if (!hasText(facts.contractDocumentRef)) return null;
  const client = facts.clientSignedAt as Date;
  const counter = facts.countersignedAt as Date;
  return client.getTime() > counter.getTime() ? client : counter;
}

/**
 * @param expectedDepositCents the first instalment's amount, or null when no plan exists for the
 *   deal (the recorded amount then only has to be positive).
 */
export function evaluateDealRelease(
  facts: DealReleaseFacts | null,
  expectedDepositCents: number | null
): DealReleaseDecision {
  const recorded = facts ?? {};
  const missing = [
    ...missingBeforeDeposit(recorded),
    ...missingDeposit(recorded, expectedDepositCents),
  ];
  if (missing.length === 0) return { released: true, basis: 'complete', missing };
  if (hasText(recorded.startUnpaidApprovalId)) {
    return { released: true, basis: 'start_unpaid', missing };
  }
  return { released: false, basis: null, missing };
}

export type DealReleaseState = 'released' | 'accepted_unpaid' | 'held';

/** `accepted_unpaid`: an unambiguous acceptance is recorded and the deposit is not. */
export function dealReleaseState(
  facts: DealReleaseFacts | null,
  expectedDepositCents: number | null
): DealReleaseState {
  const recorded = facts ?? {};
  if (evaluateDealRelease(recorded, expectedDepositCents).released) return 'released';
  const accepted =
    hasText(recorded.acceptanceRef) &&
    hasDate(recorded.acceptedAt) &&
    !hasText(recorded.acceptanceQuestion);
  return accepted && missingDeposit(recorded, expectedDepositCents).length > 0
    ? 'accepted_unpaid'
    : 'held';
}

/**
 * Whether a paid invoice is the deposit it claims to be. Amount and currency must equal the
 * first instalment, and a recorded deposit invoice reference must be this invoice. Anything
 * missing is a mismatch.
 */
export function depositPaymentMismatch(args: {
  expected: { amountCents: number; currency: string; invoiceRef?: string | null };
  paid: { invoiceId: string; amountCents: number | null; currency: string | null };
}): string[] {
  const { expected, paid } = args;
  const wrong: string[] = [];
  if (paid.amountCents !== expected.amountCents) wrong.push('amount');
  if (paid.currency?.toUpperCase() !== expected.currency.toUpperCase()) wrong.push('currency');
  if (hasText(expected.invoiceRef) && expected.invoiceRef?.trim() !== paid.invoiceId) {
    wrong.push('invoice reference');
  }
  return wrong;
}

/** The one-line reason shown on a held deal. */
export function dealReleaseBlockedReason(missing: readonly string[]): string {
  return `Client portal held. Not recorded: ${missing.join(', ')}.`;
}
