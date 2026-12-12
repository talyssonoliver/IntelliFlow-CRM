import { describe, it, expect } from 'vitest';
import {
  contractSignedAt,
  dealReleaseBlockedReason,
  evaluateDealRelease,
  dealReleaseState,
  depositPaymentMismatch,
  isContractInForce,
  type DealReleaseFacts,
} from '../DealRelease';

const EARLY = new Date('2026-05-29T00:00:00.000Z');
const LATE = new Date('2026-05-30T00:00:00.000Z');

const complete: DealReleaseFacts = {
  acceptanceRef: 'msg-1',
  proposalVersion: 'v2',
  acceptedAt: EARLY,
  contractDocumentRef: 'doc-1',
  termsVersion: 'terms-1',
  clientSignedAt: EARLY,
  countersignedAt: LATE,
  depositInvoiceRef: 'in_1',
  depositPaymentRef: 'pay-1',
  depositAmountCents: 5000,
  depositConfirmedAt: LATE,
};

describe('evaluateDealRelease', () => {
  it('releases when everything is recorded', () => {
    expect(evaluateDealRelease(complete, 5000)).toEqual({
      released: true,
      basis: 'complete',
      missing: [],
    });
  });

  it('holds a deal with no record and names every missing item', () => {
    const decision = evaluateDealRelease(null, 5000);
    expect(decision.released).toBe(false);
    expect(decision.missing).toHaveLength(11);
  });

  it.each(Object.keys(complete) as (keyof DealReleaseFacts)[])('holds without %s', (field) => {
    const decision = evaluateDealRelease({ ...complete, [field]: null }, 5000);
    expect(decision.released).toBe(false);
    expect(decision.missing).toHaveLength(1);
  });

  it.each([
    ['a blank reference', { acceptanceRef: '   ' }],
    ['an invalid date', { countersignedAt: new Date('nope') }],
    ['a zero deposit', { depositAmountCents: 0 }],
    ['a fractional deposit', { depositAmountCents: 50.5 }],
    ['a short deposit', { depositAmountCents: 4999 }],
    ['an over-payment', { depositAmountCents: 5001 }],
  ])('holds on %s', (_label, over) => {
    expect(evaluateDealRelease({ ...complete, ...over }, 5000).released).toBe(false);
  });

  it('accepts any positive deposit when the deal has no instalment plan', () => {
    expect(evaluateDealRelease({ ...complete, depositAmountCents: 1 }, null).released).toBe(true);
  });

  it('releases on a start-unpaid approval id and still lists what is missing', () => {
    const decision = evaluateDealRelease({ startUnpaidApprovalId: 'owner-ok' }, 5000);
    expect(decision).toMatchObject({ released: true, basis: 'start_unpaid' });
    expect(decision.missing).toContain('client signature');
  });

  it('does not release on a blank approval id', () => {
    expect(evaluateDealRelease({ startUnpaidApprovalId: ' ' }, null).released).toBe(false);
  });
});

describe('contract state', () => {
  it('is in force without a deposit, and not before countersignature', () => {
    expect(isContractInForce({ ...complete, depositPaymentRef: null })).toBe(true);
    expect(isContractInForce({ ...complete, countersignedAt: null })).toBe(false);
    expect(isContractInForce(null)).toBe(false);
  });

  it('dates the signature at the later of the two signatures', () => {
    expect(contractSignedAt(complete)).toBe(LATE);
    expect(contractSignedAt({ ...complete, clientSignedAt: LATE, countersignedAt: EARLY })).toBe(
      LATE
    );
  });

  it.each([
    ['no record', null],
    ['no countersignature', { ...complete, countersignedAt: null }],
    ['no client signature', { ...complete, clientSignedAt: null }],
    ['no filed contract', { ...complete, contractDocumentRef: null }],
  ])('shows not signed with %s', (_label, facts) => {
    expect(contractSignedAt(facts)).toBeNull();
  });

  it('writes the missing items into the reason', () => {
    expect(dealReleaseBlockedReason(['a', 'b'])).toBe('Client portal held. Not recorded: a, b.');
  });
});

describe('dealReleaseState', () => {
  const accepted = { acceptanceRef: 'msg-1', acceptedAt: new Date('2026-01-02T00:00:00Z') };

  it('is accepted_unpaid with an acceptance and no deposit', () => {
    expect(dealReleaseState(accepted, 5000)).toBe('accepted_unpaid');
  });

  it('is held with nothing recorded or with an open acceptance question', () => {
    expect(dealReleaseState(null, 5000)).toBe('held');
    expect(dealReleaseState({ ...accepted, acceptanceQuestion: 'Which one?' }, 5000)).toBe('held');
    expect(
      evaluateDealRelease({ ...complete, acceptanceQuestion: 'Which one?' }, 5000).released
    ).toBe(false);
  });

  it('is released when complete', () => {
    expect(dealReleaseState(complete, 5000)).toBe('released');
  });
});

describe('depositPaymentMismatch', () => {
  const expected = { amountCents: 5000, currency: 'GBP', invoiceRef: 'in_1' };

  it('matches the same amount, currency and invoice', () => {
    const paid = { invoiceId: 'in_1', amountCents: 5000, currency: 'gbp' };
    expect(depositPaymentMismatch({ expected, paid })).toEqual([]);
  });

  it('names everything that is wrong or unknown', () => {
    const paid = { invoiceId: 'in_2', amountCents: null, currency: null };
    expect(depositPaymentMismatch({ expected, paid })).toEqual([
      'amount',
      'currency',
      'invoice reference',
    ]);
  });
});
