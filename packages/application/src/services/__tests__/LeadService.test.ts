/**
 * LeadService Tests
 *
 * Tests the LeadService application service which orchestrates
 * lead-related business logic including scoring, qualification,
 * and conversion.
 *
 * Coverage target: >90% for application layer
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { LeadService, LEAD_SCORE_THRESHOLDS } from '../LeadService';
import {
  Lead,
  LeadId,
  Email,
  Account,
  Contact,
  Result,
  DomainError,
  PhoneNumber,
  LeadStatusConflictError,
} from '@intelliflow/domain';
import { LeadRepository, ContactRepository, AccountRepository } from '@intelliflow/domain';
import { AIServicePort, EventBusPort, LeadScoringResult } from '../../ports';
import type { TransactionPort } from '@intelliflow/application';
import { ValidationError, LeadScoringFailedError } from '../../errors';

// ENG-OPS-002: LeadService now requires a TransactionPort as its final
// constructor arg. This fake just runs the callback — behaviour-neutral for
// these tests, which don't assert on real transactional rollback.
const makeTxManager = (): TransactionPort => ({ run: (work) => work({} as never) });

// Mock implementations
class MockLeadRepository implements LeadRepository {
  private leads = new Map<string, Lead>();

  /** #1218: records a failed scoring without touching score or status. */
  markScoringFailed = vi.fn(
    async (
      _id: LeadId,
      _tenantId: string,
      _ifUnchanged: { email: string; updatedAt: Date }
    ): Promise<void> => undefined
  );

  async save(lead: Lead): Promise<void> {
    this.leads.set(lead.id.value, lead);
  }

  async findById(id: LeadId): Promise<Lead | null> {
    return this.leads.get(id.value) ?? null;
  }

  async findByEmail(email: Email): Promise<Lead | null> {
    for (const lead of this.leads.values()) {
      if (lead.email.equals(email)) return lead;
    }
    return null;
  }

  async findByOwnerId(ownerId: string): Promise<Lead[]> {
    return Array.from(this.leads.values()).filter((l) => l.ownerId === ownerId);
  }

  async findByStatus(status: string, ownerId?: string): Promise<Lead[]> {
    return Array.from(this.leads.values()).filter((l) => {
      const matchesStatus = l.status === status;
      const matchesOwner = !ownerId || l.ownerId === ownerId;
      return matchesStatus && matchesOwner;
    });
  }

  async findByMinScore(minScore: number, ownerId?: string): Promise<Lead[]> {
    return Array.from(this.leads.values()).filter((l) => {
      const matchesScore = l.score.value >= minScore;
      const matchesOwner = !ownerId || l.ownerId === ownerId;
      return matchesScore && matchesOwner;
    });
  }

  async delete(id: LeadId): Promise<void> {
    this.leads.delete(id.value);
  }

  async existsByEmailInTenant(email: Email, tenantId: string): Promise<boolean> {
    for (const lead of this.leads.values()) {
      if (lead.tenantId === tenantId && lead.email.equals(email)) return true;
    }
    return false;
  }

  async countByStatus(ownerId?: string): Promise<Record<string, number>> {
    const counts: Record<string, number> = {};
    for (const lead of this.leads.values()) {
      if (!ownerId || lead.ownerId === ownerId) {
        counts[lead.status] = (counts[lead.status] ?? 0) + 1;
      }
    }
    return counts;
  }

  async findForScoring(limit: number): Promise<Lead[]> {
    return Array.from(this.leads.values())
      .filter((l) => l.score.value === 0)
      .slice(0, limit);
  }

  // Helper for tests
  clear(): void {
    this.leads.clear();
  }

  add(lead: Lead): void {
    this.leads.set(lead.id.value, lead);
  }
}

class MockContactRepository implements ContactRepository {
  private contacts = new Map<string, Contact>();

  async save(contact: Contact): Promise<void> {
    this.contacts.set(contact.id.value, contact);
  }

  async findById(): Promise<Contact | null> {
    return null;
  }

  async findByEmail(): Promise<Contact | null> {
    return null;
  }

  async findByAccountId(): Promise<Contact[]> {
    return [];
  }

  async findByOwnerId(): Promise<Contact[]> {
    return [];
  }

  async delete(): Promise<void> {}
}

class MockAccountRepository implements AccountRepository {
  private accounts = new Map<string, Account>();

  async save(account: Account): Promise<void> {
    this.accounts.set(account.id.value, account);
  }

  async findById(): Promise<Account | null> {
    return null;
  }

  async findByName(name: string): Promise<Account[]> {
    return Array.from(this.accounts.values()).filter((a) => a.name === name);
  }

  async findByOwnerId(): Promise<Account[]> {
    return [];
  }

  async delete(): Promise<void> {}

  // Helper
  add(account: Account): void {
    this.accounts.set(account.id.value, account);
  }
}

class MockAIService implements AIServicePort {
  private mockScore = 50;
  private mockConfidence = 0.8;
  private shouldFail = false;

  setMockScore(score: number, confidence: number = 0.8): void {
    this.mockScore = score;
    this.mockConfidence = confidence;
  }

  setShouldFail(fail: boolean): void {
    this.shouldFail = fail;
  }

  private mockRequiresReview = false;
  setRequiresReview(value: boolean): void {
    this.mockRequiresReview = value;
  }

  async scoreLead(): Promise<Result<LeadScoringResult, DomainError>> {
    if (this.shouldFail) {
      return Result.fail(new DomainError('AI service error'));
    }

    return Result.ok({
      score: this.mockScore,
      confidence: this.mockConfidence,
      modelVersion: 'mock-v1.0',
      requiresReview: this.mockRequiresReview,
      reasoning: 'Mock scoring',
      factors: {},
    });
  }

  async qualifyLead(): Promise<Result<boolean, DomainError>> {
    return Result.ok(this.mockScore >= 70);
  }

  async generateEmail(): Promise<Result<string, DomainError>> {
    return Result.ok('Mock email');
  }
}

class MockEventBus implements EventBusPort {
  private events: unknown[] = [];

  async publish(event: unknown): Promise<void> {
    this.events.push(event);
  }

  async publishAll(events: unknown[]): Promise<void> {
    this.events.push(...events);
  }

  async subscribe(): Promise<void> {}

  getEvents(): unknown[] {
    return [...this.events];
  }

  clear(): void {
    this.events = [];
  }
}

describe('LeadService', () => {
  let leadService: LeadService;
  let leadRepository: MockLeadRepository;
  let contactRepository: MockContactRepository;
  let accountRepository: MockAccountRepository;
  let aiService: MockAIService;
  let eventBus: MockEventBus;

  beforeEach(() => {
    leadRepository = new MockLeadRepository();
    contactRepository = new MockContactRepository();
    accountRepository = new MockAccountRepository();
    aiService = new MockAIService();
    eventBus = new MockEventBus();

    leadService = new LeadService(
      leadRepository,
      contactRepository,
      accountRepository,
      aiService,
      eventBus,
      makeTxManager()
    );
  });

  describe('createLead()', () => {
    it('should create a new lead successfully', async () => {
      const result = await leadService.createLead({
        email: 'newlead@example.com',
        firstName: 'John',
        lastName: 'Doe',
        company: 'Acme Inc',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      });

      expect(result.isSuccess).toBe(true);
      expect(result.value.email.value).toBe('newlead@example.com');
      expect(result.value.firstName).toBe('John');
    });

    it('saves a phone typed the UK way in E.164, as every enquiry path stores it', async () => {
      const result = await leadService.createLead({
        email: 'portal-phone@example.invalid',
        phone: '020 7946 0000',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      });

      expect(result.isSuccess).toBe(true);
      const saved = await leadRepository.findById(result.value.id);
      expect(saved?.phone?.value).toBe('+442079460000');
    });

    it('should fail with invalid email', async () => {
      const result = await leadService.createLead({
        email: 'invalid-email',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      });

      expect(result.isFailure).toBe(true);
    });

    it('should fail for duplicate email', async () => {
      // Create first lead
      await leadService.createLead({
        email: 'duplicate@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      });

      // Try to create duplicate
      const result = await leadService.createLead({
        email: 'duplicate@example.com',
        source: 'REFERRAL',
        ownerId: 'owner-456',
      });

      expect(result.isFailure).toBe(true);
      expect(result.error).toBeInstanceOf(ValidationError);
      expect(result.error.message).toContain('already exists');
    });

    it('creates the lead when the same email exists only in another tenant', async () => {
      const first = await leadService.createLead({
        email: 'cross-tenant@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-a',
        tenantId: 'tenant-a',
      });
      expect(first.isSuccess).toBe(true);

      const otherTenant = await leadService.createLead({
        email: 'cross-tenant@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-b',
        tenantId: 'tenant-b',
      });
      expect(otherTenant.isSuccess).toBe(true);

      const sameTenant = await leadService.createLead({
        email: 'cross-tenant@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-a',
        tenantId: 'tenant-a',
      });
      expect(sameTenant.isFailure).toBe(true);
      expect(sameTenant.error.message).toContain('already exists');
    });

    it('should publish domain events after creation', async () => {
      await leadService.createLead({
        email: 'events@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      });

      const events = eventBus.getEvents();
      expect(events.length).toBeGreaterThan(0);
    });
  });

  describe('BANT fields (IFC-242)', () => {
    it('should persist BANT + annualRevenue on createLead and round-trip via the repository', async () => {
      const result = await leadService.createLead({
        email: 'bant-create@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
        budget: '$50k-$100k',
        authority: 'Decision maker',
        need: 'CRM solution',
        timeline: 'immediate',
        annualRevenue: '1M-10M',
      });

      expect(result.isSuccess).toBe(true);
      const persisted = await leadRepository.findById(result.value.id);
      expect(persisted?.budget).toBe('$50k-$100k');
      expect(persisted?.authority).toBe('Decision maker');
      expect(persisted?.need).toBe('CRM solution');
      expect(persisted?.timeline).toBe('immediate');
      expect(persisted?.annualRevenue).toBe('1M-10M');
      // annualRevenue must NOT be conflated with estimatedValue
      expect(persisted?.estimatedValue).toBeUndefined();
    });

    it('should apply BANT fields via updateLead', async () => {
      const lead = Lead.create({
        email: 'bant-update@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      leadRepository.add(lead);

      const result = await leadService.updateLead(lead.id.value, {
        budget: 'Q3 approved',
        timeline: 'short',
        annualRevenue: '10M-50M',
      });

      expect(result.isSuccess).toBe(true);
      expect(result.value.budget).toBe('Q3 approved');
      expect(result.value.timeline).toBe('short');
      expect(result.value.annualRevenue).toBe('10M-50M');
    });
  });

  describe('updateLead() — clearable fields (IFC-412)', () => {
    // Owner ruling 2026-10-12: company, phone, name (first/last), estimatedValue,
    // location and website must be clearable from the lead edit form, including
    // the "required-looking" ones. `updateLead` must accept an explicit `null`
    // for these fields (forwarded to the domain's `updateContactInfo`) and must
    // never touch a field the caller did not mention.
    async function seedLead() {
      const lead = Lead.create({
        email: 'clear-via-service@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
        firstName: 'John',
        lastName: 'Doe',
        company: 'Acme Corp',
        phone: PhoneNumber.create('+15551234567').value,
        location: 'NYC',
        website: 'https://acme.example.com',
        estimatedValue: 5000,
        title: 'VP',
      }).value;
      leadRepository.add(lead);
      return lead;
    }

    it.each([
      ['firstName', null],
      ['lastName', null],
      ['company', null],
      ['location', null],
      ['website', null],
      ['estimatedValue', null],
    ] as const)('clears %s to undefined when updateLead receives null', async (field, value) => {
      const lead = await seedLead();
      const result = await leadService.updateLead(lead.id.value, { [field]: value });

      expect(result.isSuccess).toBe(true);
      expect(result.value[field]).toBeUndefined();
    });

    it('clears phone to undefined when updateLead receives null', async () => {
      const lead = await seedLead();
      const result = await leadService.updateLead(lead.id.value, { phone: null });

      expect(result.isSuccess).toBe(true);
      expect(result.value.phone).toBeUndefined();
    });

    it('still validates a non-null phone (rejects an invalid number)', async () => {
      const lead = await seedLead();
      const result = await leadService.updateLead(lead.id.value, { phone: 'not-a-phone' });

      expect(result.isFailure).toBe(true);
    });

    it('leaves every untouched field unchanged when only one field is cleared', async () => {
      const lead = await seedLead();
      const result = await leadService.updateLead(lead.id.value, { company: null });

      expect(result.isSuccess).toBe(true);
      expect(result.value.company).toBeUndefined();
      // Untouched:
      expect(result.value.firstName).toBe('John');
      expect(result.value.lastName).toBe('Doe');
      expect(result.value.phone?.value).toBe('+15551234567');
      expect(result.value.location).toBe('NYC');
      expect(result.value.website).toBe('https://acme.example.com');
      expect(result.value.estimatedValue).toBe(5000);
      expect(result.value.title).toBe('VP');
    });

    it('clears several fields in one call and persists the clear via the repository', async () => {
      const lead = await seedLead();
      const result = await leadService.updateLead(lead.id.value, {
        company: null,
        phone: null,
        estimatedValue: null,
      });
      expect(result.isSuccess).toBe(true);

      const persisted = await leadRepository.findById(lead.id);
      expect(persisted?.company).toBeUndefined();
      expect(persisted?.phone).toBeUndefined();
      expect(persisted?.estimatedValue).toBeUndefined();
      expect(persisted?.firstName).toBe('John');
      expect(persisted?.lastName).toBe('Doe');
    });

    it('still sets a real (non-null) value for a clearable field that is not cleared', async () => {
      const lead = await seedLead();
      const result = await leadService.updateLead(lead.id.value, { company: 'Globex' });

      expect(result.isSuccess).toBe(true);
      expect(result.value.company).toBe('Globex');
    });
  });

  describe('scoreLead()', () => {
    it('should score a lead successfully', async () => {
      const lead = Lead.create({
        email: 'score@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      leadRepository.add(lead);

      aiService.setMockScore(75, 0.9);

      const result = await leadService.scoreLead(lead.id.value);

      expect(result.isSuccess).toBe(true);
      expect(result.value.newScore).toBe(75);
      expect(result.value.confidence).toBe(0.9);
      expect(result.value.tier).toBe('WARM');
    });

    it('keeps the confidence on the saved lead, so the repository stores it with the score (register #49)', async () => {
      const lead = Lead.create({
        email: 'confidence@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      leadRepository.add(lead);

      aiService.setMockScore(30, 0.5);

      const result = await leadService.scoreLead(lead.id.value);

      expect(result.isSuccess).toBe(true);
      expect(lead.score.value).toBe(30);
      expect(lead.score.confidence).toBe(0.5);
    });

    it('should auto-qualify lead with high score', async () => {
      const lead = Lead.create({
        email: 'hotlead@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      leadRepository.add(lead);

      aiService.setMockScore(85, 0.95);

      const result = await leadService.scoreLead(lead.id.value);

      expect(result.isSuccess).toBe(true);
      expect(result.value.autoQualified).toBe(true);
      expect(result.value.tier).toBe('HOT');
    });

    it('should auto-disqualify lead with low score', async () => {
      const lead = Lead.create({
        email: 'coldlead@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      leadRepository.add(lead);

      // #1218: only a confident score (>= 0.85) changes the status.
      aiService.setMockScore(15, 0.9);

      const result = await leadService.scoreLead(lead.id.value);

      expect(result.isSuccess).toBe(true);
      expect(result.value.autoDisqualified).toBe(true);
    });

    // #1218: a scoring that produced no score must never be stored as a score of 0.
    describe('a scoring that produced no usable score (#1218)', () => {
      function scoredLead(email: string, score: number) {
        const lead = Lead.create({ email, source: 'WEBSITE', ownerId: 'owner-123' }).value;
        lead.updateScore(score, 0.9, 'earlier-v1');
        leadRepository.add(lead);
        return lead;
      }

      it('keeps the previous score and status when the model answered confidence 0', async () => {
        const lead = scoredLead('zero-confidence@example.com', 55);
        const markFailed = leadRepository.markScoringFailed;
        const save = vi.spyOn(leadRepository, 'save');
        aiService.setMockScore(0, 0);

        const result = await leadService.scoreLead(lead.id.value);

        expect(result.isFailure).toBe(true);
        expect(result.error).toBeInstanceOf(LeadScoringFailedError);
        const after = await leadRepository.findById(lead.id);
        expect(after?.score.value).toBe(55);
        expect(after?.status).toBe('NEW');
        expect(save).not.toHaveBeenCalled();
        // Guarded by the lead as read before the AI call, so a late failure cannot
        // overwrite a newer score or a replaced identity.
        expect(markFailed).toHaveBeenCalledWith(lead.id, lead.tenantId, {
          email: 'zero-confidence@example.com',
          updatedAt: lead.updatedAt,
        });
      });

      it('keeps the previous score and status when the provider failed, and marks FAILED', async () => {
        const lead = scoredLead('provider-failed@example.com', 55);
        const markFailed = leadRepository.markScoringFailed;
        aiService.setShouldFail(true);

        const result = await leadService.scoreLead(lead.id.value);

        expect(result.isFailure).toBe(true);
        expect((await leadRepository.findById(lead.id))?.score.value).toBe(55);
        expect((await leadRepository.findById(lead.id))?.status).toBe('NEW');
        expect(markFailed).toHaveBeenCalledTimes(1);
      });

      it('never auto-disqualifies on a low-confidence score; it is kept as NEEDS_REVIEW', async () => {
        const lead = Lead.create({
          email: 'low-confidence@example.com',
          source: 'WEBSITE',
          ownerId: 'owner-123',
        }).value;
        leadRepository.add(lead);
        const save = vi.spyOn(leadRepository, 'save');
        aiService.setMockScore(10, 0.2);
        aiService.setRequiresReview(true);

        const result = await leadService.scoreLead(lead.id.value);

        expect(result.isSuccess).toBe(true);
        expect(result.value.autoDisqualified).toBe(false);
        expect((await leadRepository.findById(lead.id))?.status).toBe('NEW');
        expect(save.mock.calls[0]?.[1]).toMatchObject({ scoringStatus: 'NEEDS_REVIEW' });
      });

      it('saves a confident score as SCORED', async () => {
        const lead = Lead.create({
          email: 'confident@example.com',
          source: 'WEBSITE',
          ownerId: 'owner-123',
        }).value;
        leadRepository.add(lead);
        const save = vi.spyOn(leadRepository, 'save');
        aiService.setMockScore(60, 0.9);

        const result = await leadService.scoreLead(lead.id.value);

        expect(result.isSuccess).toBe(true);
        expect(save.mock.calls[0]?.[1]).toMatchObject({ scoringStatus: 'SCORED' });
      });
    });

    it('should fail for non-existent lead', async () => {
      const fakeId = LeadId.generate().value;
      const result = await leadService.scoreLead(fakeId);

      expect(result.isFailure).toBe(true);
      expect(result.error).toBeInstanceOf(ValidationError);
    });

    it('should fail for invalid lead ID', async () => {
      const result = await leadService.scoreLead('invalid-uuid');

      expect(result.isFailure).toBe(true);
    });

    it('should handle AI service failure gracefully', async () => {
      const lead = Lead.create({
        email: 'aifail@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      leadRepository.add(lead);

      aiService.setShouldFail(true);

      const result = await leadService.scoreLead(lead.id.value);

      expect(result.isFailure).toBe(true);
    });
  });

  describe('qualifyLead()', () => {
    it('should qualify a lead with sufficient score', async () => {
      const lead = Lead.create({
        email: 'qualify@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead.updateScore(60, 0.8, 'test-v1');
      leadRepository.add(lead);

      const result = await leadService.qualifyLead(
        lead.id.value,
        'sales-rep',
        'Good fit for product'
      );

      expect(result.isSuccess).toBe(true);
      expect(result.value.status).toBe('QUALIFIED');
    });

    it('should reject qualification for low score', async () => {
      const lead = Lead.create({
        email: 'lowscore@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead.updateScore(30, 0.8, 'test-v1');
      leadRepository.add(lead);

      const result = await leadService.qualifyLead(lead.id.value, 'sales-rep', 'Reason');

      expect(result.isFailure).toBe(true);
      expect(result.error).toBeInstanceOf(ValidationError);
      expect(result.error.message).toContain('below minimum');
      expect(result.error).toMatchObject({
        code: 'VALIDATION_ERROR',
        reason: 'LEAD_SCORE_BELOW_MINIMUM',
        score: 30,
      });
    });

    it('should fail for non-existent lead', async () => {
      const fakeId = LeadId.generate().value;
      const result = await leadService.qualifyLead(fakeId, 'user', 'reason');

      expect(result.isFailure).toBe(true);
    });

    // A person's decision, or the lead's own reply, outranks the AI score.
    function contactedLowScoreLead(email: string) {
      const lead = Lead.create({ email, source: 'WEBSITE', ownerId: 'owner-123' }).value;
      lead.updateScore(12, 0.8, 'test-v1');
      lead.changeStatus('CONTACTED', 'sales-rep');
      leadRepository.add(lead);
      return lead;
    }

    it('qualifies a low-score lead when a person decides it, with a reason', async () => {
      const lead = contactedLowScoreLead('human@example.com');

      const result = await leadService.qualifyLead(
        lead.id.value,
        'sales-rep',
        'Asked for a quote',
        {
          basis: 'HUMAN',
        }
      );

      expect(result.isSuccess).toBe(true);
      const saved = await leadRepository.findById(lead.id);
      expect(saved?.status).toBe('QUALIFIED');
    });

    it('qualifies a low-score lead that replied', async () => {
      const lead = contactedLowScoreLead('replied@example.com');

      const result = await leadService.qualifyLead(lead.id.value, 'System (COA sync)', 'Replied', {
        basis: 'INBOUND_REPLY',
      });

      expect(result.isSuccess).toBe(true);
      expect((await leadRepository.findById(lead.id))?.status).toBe('QUALIFIED');
    });

    it('refuses an automatic qualification at score 0 (COA pre-contact QUALIFIED)', async () => {
      const lead = Lead.create({
        email: 'zero@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead.changeStatus('CONTACTED', 'sales-rep');
      leadRepository.add(lead);

      const result = await leadService.qualifyLead(lead.id.value, 'System (COA sync)', 'audited', {
        basis: 'AUTOMATIC',
      });

      expect(result.isFailure).toBe(true);
      expect(result.error).toMatchObject({ reason: 'LEAD_SCORE_BELOW_MINIMUM', score: 0 });
      expect((await leadRepository.findById(lead.id))?.status).toBe('CONTACTED');
    });

    it('keeps the minimum score for automatic qualification', async () => {
      const lead = contactedLowScoreLead('auto@example.com');

      const result = await leadService.qualifyLead(lead.id.value, 'AI', 'Scored', {
        basis: 'AUTOMATIC',
      });

      expect(result.isFailure).toBe(true);
      expect(result.error).toMatchObject({ reason: 'LEAD_SCORE_BELOW_MINIMUM', score: 12 });
      expect((await leadRepository.findById(lead.id))?.status).toBe('CONTACTED');
    });

    it('needs a reason for a human qualification', async () => {
      const lead = contactedLowScoreLead('noreason@example.com');

      const result = await leadService.qualifyLead(lead.id.value, 'sales-rep', '   ', {
        basis: 'HUMAN',
      });

      expect(result.isFailure).toBe(true);
      expect(result.error.message).toContain('reason is required');
      expect((await leadRepository.findById(lead.id))?.status).toBe('CONTACTED');
    });
  });

  describe('updateLead() with a status', () => {
    function contactedLead(email: string, score = 12) {
      const lead = Lead.create({ email, source: 'WEBSITE', ownerId: 'owner-123' }).value;
      lead.updateScore(score, 0.8, 'test-v1');
      lead.changeStatus('CONTACTED', 'sales-rep');
      leadRepository.add(lead);
      return lead;
    }

    it('applies QUALIFIED from the lead record, whatever the score', async () => {
      const lead = contactedLead('record-qualify@example.com');

      const result = await leadService.updateLead(
        lead.id.value,
        { status: 'QUALIFIED' },
        'sales-rep'
      );

      expect(result.isSuccess).toBe(true);
      expect(result.value.status).toBe('QUALIFIED');
      expect((await leadRepository.findById(lead.id))?.status).toBe('QUALIFIED');
    });

    it('applies another allowed status with the contact fields in one save', async () => {
      const lead = contactedLead('record-lost@example.com');

      const result = await leadService.updateLead(
        lead.id.value,
        { status: 'LOST', company: 'Greenleaf Gardens' },
        'sales-rep'
      );

      expect(result.isSuccess).toBe(true);
      const saved = await leadRepository.findById(lead.id);
      expect(saved?.status).toBe('LOST');
      expect(saved?.company).toBe('Greenleaf Gardens');
    });

    // The production repository's compare-and-set save writes ONLY the status, and its plain
    // save never writes the status. A status with field edits therefore needs both writes, in
    // one transaction, or the edits would be dropped silently.
    it('writes a status with field edits as compare-and-set status + plain save, in one transaction', async () => {
      const lead = contactedLead('record-two-writes@example.com');
      const save = vi.spyOn(leadRepository, 'save');
      const publishAll = vi.spyOn(eventBus, 'publishAll');

      const result = await leadService.updateLead(
        lead.id.value,
        { status: 'LOST', company: 'Greenleaf Gardens' },
        'sales-rep'
      );

      expect(result.isSuccess).toBe(true);
      expect(save).toHaveBeenCalledTimes(2);
      const [first, second] = save.mock.calls;
      expect(first?.[1]).toEqual({ expectedStatus: 'CONTACTED' });
      expect(second?.[1]).toBeUndefined();
      expect(first?.[2]).toBeDefined();
      expect(second?.[2]).toBe(first?.[2]);
      // The status event is published in that same transaction.
      expect(publishAll).toHaveBeenCalledTimes(1);
      expect(publishAll.mock.calls[0]?.[1]).toBe(first?.[2]);
    });

    it('publishes nothing when the status write fails', async () => {
      const lead = contactedLead('record-no-event@example.com');
      eventBus.clear();
      const publishAll = vi.spyOn(eventBus, 'publishAll');
      vi.spyOn(leadRepository, 'save').mockRejectedValueOnce(
        new LeadStatusConflictError(lead.id.value, 'CONTACTED')
      );

      const result = await leadService.updateLead(
        lead.id.value,
        { status: 'QUALIFIED' },
        'sales-rep'
      );

      expect(result.isFailure).toBe(true);
      expect(publishAll).not.toHaveBeenCalled();
      expect(eventBus.getEvents()).toEqual([]);
    });

    it('writes nothing more when the status changed concurrently', async () => {
      const lead = contactedLead('record-conflict@example.com');
      const save = vi
        .spyOn(leadRepository, 'save')
        .mockRejectedValueOnce(new LeadStatusConflictError(lead.id.value, 'CONTACTED'));

      const result = await leadService.updateLead(
        lead.id.value,
        { status: 'LOST', company: 'Should not save' },
        'sales-rep'
      );

      expect(result.isFailure).toBe(true);
      expect(result.error.message).toContain('changed concurrently');
      expect(save).toHaveBeenCalledTimes(1);
    });

    it('fails on a transition that is not allowed, and changes nothing', async () => {
      const lead = contactedLead('record-bad@example.com');

      const result = await leadService.updateLead(
        lead.id.value,
        { status: 'NEGOTIATING', company: 'Should not save' },
        'sales-rep'
      );

      expect(result.isFailure).toBe(true);
      expect(result.error.message).toContain(
        'Invalid status transition from CONTACTED to NEGOTIATING'
      );
      const saved = await leadRepository.findById(lead.id);
      expect(saved?.status).toBe('CONTACTED');
      expect(saved?.company).not.toBe('Should not save');
    });

    it('refuses CONVERTED: conversion goes through convert', async () => {
      const lead = contactedLead('record-convert@example.com', 80);

      const result = await leadService.updateLead(
        lead.id.value,
        { status: 'CONVERTED' },
        'sales-rep'
      );

      expect(result.isFailure).toBe(true);
      expect(result.error.message).toContain('convert action');
      expect((await leadRepository.findById(lead.id))?.status).toBe('CONTACTED');
    });

    it('treats the current status as no change', async () => {
      const lead = contactedLead('record-same@example.com');

      const result = await leadService.updateLead(
        lead.id.value,
        { status: 'CONTACTED' },
        'sales-rep'
      );

      expect(result.isSuccess).toBe(true);
      expect((await leadRepository.findById(lead.id))?.status).toBe('CONTACTED');
    });
  });

  describe('convertLead()', () => {
    it('should convert a qualified lead to contact', async () => {
      const lead = Lead.create({
        email: 'convert@example.com',
        firstName: 'John',
        lastName: 'Doe',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead.updateScore(70, 0.8, 'test-v1');
      lead.qualify('user-123', 'Good fit');
      leadRepository.add(lead);

      const result = await leadService.convertLead(lead.id.value, 'New Company', 'sales-rep');

      expect(result.isSuccess).toBe(true);
      expect(result.value.contactId).toBeDefined();
      expect(result.value.accountId).not.toBeNull();
      expect(result.value.leadId).toBe(lead.id.value);
    });

    it('should convert without creating account when not provided', async () => {
      const lead = Lead.create({
        email: 'nocompany@example.com',
        firstName: 'Jane',
        lastName: 'Smith',
        source: 'REFERRAL',
        ownerId: 'owner-123',
      }).value;
      lead.updateScore(70, 0.8, 'test-v1');
      lead.qualify('user-123', 'Direct contact');
      leadRepository.add(lead);

      const result = await leadService.convertLead(lead.id.value, null, 'sales-rep');

      expect(result.isSuccess).toBe(true);
      expect(result.value.accountId).toBeNull();
    });

    it('should use existing account if name matches', async () => {
      const existingAccount = Account.create({
        name: 'Existing Corp',
        ownerId: 'owner-123',
      }).value;
      accountRepository.add(existingAccount);

      const lead = Lead.create({
        email: 'existing@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead.updateScore(70, 0.8, 'test-v1');
      lead.qualify('user-123', 'Good fit');
      leadRepository.add(lead);

      const result = await leadService.convertLead(lead.id.value, 'Existing Corp', 'sales-rep');

      expect(result.isSuccess).toBe(true);
      expect(result.value.accountId).toBe(existingAccount.id.value);
    });

    it('should reject conversion of non-qualified lead', async () => {
      const lead = Lead.create({
        email: 'unqualified@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      leadRepository.add(lead);

      const result = await leadService.convertLead(lead.id.value, 'Company', 'sales-rep');

      expect(result.isFailure).toBe(true);
      expect(result.error.message).toContain('qualified');
    });

    it('should fail for non-existent lead', async () => {
      const fakeId = LeadId.generate().value;
      const result = await leadService.convertLead(fakeId, 'Company', 'user');

      expect(result.isFailure).toBe(true);
    });
  });

  describe('bulkScoreLeads()', () => {
    it('should score multiple leads', async () => {
      const lead1 = Lead.create({
        email: 'bulk1@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      const lead2 = Lead.create({
        email: 'bulk2@example.com',
        source: 'REFERRAL',
        ownerId: 'owner-123',
      }).value;

      leadRepository.add(lead1);
      leadRepository.add(lead2);

      aiService.setMockScore(70, 0.8);

      const result = await leadService.bulkScoreLeads([lead1.id.value, lead2.id.value]);

      expect(result.successful).toHaveLength(2);
      expect(result.failed).toHaveLength(0);
      expect(result.totalProcessed).toBe(2);
    });

    it('should handle partial failures', async () => {
      const lead = Lead.create({
        email: 'valid@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      leadRepository.add(lead);

      const fakeId = LeadId.generate().value;

      const result = await leadService.bulkScoreLeads([lead.id.value, fakeId]);

      expect(result.successful).toHaveLength(1);
      expect(result.failed).toHaveLength(1);
      expect(result.failed[0].id).toBe(fakeId);
    });
  });

  describe('getLeadsReadyForQualification()', () => {
    it('should return warm leads with NEW or CONTACTED status', async () => {
      const lead1 = Lead.create({
        email: 'warm1@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead1.updateScore(60, 0.8, 'test-v1');

      const lead2 = Lead.create({
        email: 'warm2@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead2.updateScore(70, 0.9, 'test-v1');
      lead2.changeStatus('CONTACTED', 'user-123');

      const lead3 = Lead.create({
        email: 'cold@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead3.updateScore(30, 0.7, 'test-v1');

      leadRepository.add(lead1);
      leadRepository.add(lead2);
      leadRepository.add(lead3);

      const leads = await leadService.getLeadsReadyForQualification('owner-123');

      expect(leads).toHaveLength(2);
    });
  });

  describe('getHotLeads()', () => {
    it('should return leads with score >= 80', async () => {
      const hotLead = Lead.create({
        email: 'hot@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      hotLead.updateScore(85, 0.9, 'test-v1');

      const warmLead = Lead.create({
        email: 'warm@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      warmLead.updateScore(60, 0.8, 'test-v1');

      leadRepository.add(hotLead);
      leadRepository.add(warmLead);

      const leads = await leadService.getHotLeads();

      expect(leads).toHaveLength(1);
      expect(leads[0].score.value).toBe(85);
    });
  });

  describe('getLeadsForScoring()', () => {
    it('should return unscored leads', async () => {
      const unscored = Lead.create({
        email: 'unscored@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;

      const scored = Lead.create({
        email: 'scored@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      scored.updateScore(50, 0.8, 'test-v1');

      leadRepository.add(unscored);
      leadRepository.add(scored);

      const leads = await leadService.getLeadsForScoring(10);

      expect(leads).toHaveLength(1);
      expect(leads[0].score.value).toBe(0);
    });
  });

  describe('updateLeadContactInfo()', () => {
    it('should update contact information', async () => {
      const lead = Lead.create({
        email: 'update@example.com',
        firstName: 'Old',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      leadRepository.add(lead);

      const result = await leadService.updateLeadContactInfo(lead.id.value, {
        firstName: 'New',
        lastName: 'Name',
        company: 'Updated Corp',
      });

      expect(result.isSuccess).toBe(true);
      expect(result.value.firstName).toBe('New');
      expect(result.value.lastName).toBe('Name');
      expect(result.value.company).toBe('Updated Corp');
    });

    it('should reject update for converted lead', async () => {
      const lead = Lead.create({
        email: 'converted@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead.updateScore(70, 0.8, 'test-v1');
      lead.qualify('user-123', 'Good');
      lead.convert('contact-123', 'account-123', 'user-123');
      leadRepository.add(lead);

      const result = await leadService.updateLeadContactInfo(lead.id.value, { firstName: 'New' });

      expect(result.isFailure).toBe(true);
      expect(result.error.message).toContain('converted');
    });

    it('should fail for non-existent lead', async () => {
      const fakeId = LeadId.generate().value;
      const result = await leadService.updateLeadContactInfo(fakeId, { firstName: 'New' });

      expect(result.isFailure).toBe(true);
    });
  });

  describe('changeLeadStatus()', () => {
    it('should allow valid status transitions', async () => {
      const lead = Lead.create({
        email: 'status@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      leadRepository.add(lead);

      const result = await leadService.changeLeadStatus(lead.id.value, 'CONTACTED', 'sales-rep');

      expect(result.isSuccess).toBe(true);
      expect(result.value.status).toBe('CONTACTED');
    });

    it('should reject invalid status transitions', async () => {
      const lead = Lead.create({
        email: 'invalid@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      leadRepository.add(lead);

      // Try to go directly from NEW to CONVERTED (invalid)
      const result = await leadService.changeLeadStatus(lead.id.value, 'CONVERTED', 'sales-rep');

      expect(result.isFailure).toBe(true);
      expect(result.error.message).toContain('Invalid status transition');
    });

    it('should allow reopening lost leads', async () => {
      const lead = Lead.create({
        email: 'lost@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead.changeStatus('LOST', 'user-123');
      leadRepository.add(lead);

      const result = await leadService.changeLeadStatus(lead.id.value, 'NEW', 'sales-rep');

      expect(result.isSuccess).toBe(true);
      expect(result.value.status).toBe('NEW');
    });

    it('should fail for non-existent lead', async () => {
      const fakeId = LeadId.generate().value;
      const result = await leadService.changeLeadStatus(fakeId, 'CONTACTED', 'user');

      expect(result.isFailure).toBe(true);
    });
  });

  describe('getLeadStatistics()', () => {
    it('should return comprehensive statistics', async () => {
      const lead1 = Lead.create({
        email: 'stat1@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead1.updateScore(85, 0.9, 'test-v1');

      const lead2 = Lead.create({
        email: 'stat2@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead2.updateScore(60, 0.8, 'test-v1');

      const lead3 = Lead.create({
        email: 'stat3@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-123',
      }).value;
      lead3.updateScore(30, 0.7, 'test-v1');

      leadRepository.add(lead1);
      leadRepository.add(lead2);
      leadRepository.add(lead3);

      const stats = await leadService.getLeadStatistics();

      expect(stats.total).toBe(3);
      expect(stats.hotLeads).toBe(1);
      expect(stats.warmLeads).toBe(1);
      expect(stats.coldLeads).toBe(1);
      expect(stats.averageScore).toBeCloseTo(58.33, 0);
    });

    it('should filter by owner', async () => {
      const lead1 = Lead.create({
        email: 'owner1@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-1',
      }).value;
      const lead2 = Lead.create({
        email: 'owner2@example.com',
        source: 'WEBSITE',
        ownerId: 'owner-2',
      }).value;

      leadRepository.add(lead1);
      leadRepository.add(lead2);

      const owner1Stats = await leadService.getLeadStatistics('owner-1');

      expect(owner1Stats.total).toBe(1);
    });

    it('should handle empty repository', async () => {
      const stats = await leadService.getLeadStatistics();

      expect(stats.total).toBe(0);
      expect(stats.averageScore).toBe(0);
    });
  });

  describe('LEAD_SCORE_THRESHOLDS', () => {
    it('should have correct threshold values', () => {
      expect(LEAD_SCORE_THRESHOLDS.HOT).toBe(80);
      expect(LEAD_SCORE_THRESHOLDS.WARM).toBe(50);
      expect(LEAD_SCORE_THRESHOLDS.COLD).toBe(0);
      expect(LEAD_SCORE_THRESHOLDS.AUTO_QUALIFY).toBe(75);
      expect(LEAD_SCORE_THRESHOLDS.AUTO_DISQUALIFY).toBe(20);
    });
  });

  /**
   * Event Bus Integration Tests
   *
   * @task IFC-150
   * @phase Phase 1 RED - Step 1.4
   *
   * Tests for verifying LeadService correctly publishes events through EventBusPort
   * for the transactional outbox pattern.
   */
  describe('EventBus Integration (IFC-150)', () => {
    beforeEach(() => {
      eventBus.clear();
    });

    describe('createLead', () => {
      it('should publish LeadCreatedEvent on createLead', async () => {
        // Arrange & Act
        const result = await leadService.createLead({
          email: 'outbox-test@example.com',
          firstName: 'Outbox',
          lastName: 'Test',
          source: 'WEBSITE',
          ownerId: 'owner-123',
        });

        // Assert
        expect(result.isSuccess).toBe(true);
        const events = eventBus.getEvents();
        expect(events.length).toBeGreaterThan(0);

        // Find the LeadCreatedEvent
        const createdEvent = events.find(
          (e: unknown) => (e as { eventType?: string }).eventType === 'lead.created'
        );
        expect(createdEvent).toBeDefined();
      });

      it('should include leadId in event payload', async () => {
        // Arrange & Act
        const result = await leadService.createLead({
          email: 'payload-test@example.com',
          source: 'WEBSITE',
          ownerId: 'owner-123',
        });

        // Assert
        expect(result.isSuccess).toBe(true);
        const events = eventBus.getEvents();
        const createdEvent = events.find(
          (e: unknown) => (e as { eventType?: string }).eventType === 'lead.created'
        );

        if (createdEvent) {
          const payload = (
            createdEvent as { toPayload?: () => Record<string, unknown> }
          ).toPayload?.();
          expect(payload?.leadId).toBeDefined();
        }
      });
    });

    describe('scoreLead', () => {
      it('should publish LeadScoredEvent after scoring', async () => {
        // Arrange
        const lead = Lead.create({
          email: 'scored-event@example.com',
          source: 'WEBSITE',
          ownerId: 'owner-123',
        }).value;
        leadRepository.add(lead);
        aiService.setMockScore(75, 0.9);
        eventBus.clear();

        // Act
        const result = await leadService.scoreLead(lead.id.value);

        // Assert
        expect(result.isSuccess).toBe(true);
        const events = eventBus.getEvents();

        // Should have at least the scoring event
        expect(events.length).toBeGreaterThan(0);
      });
    });

    describe('qualifyLead', () => {
      it('should publish LeadQualifiedEvent on qualification', async () => {
        // Arrange
        const lead = Lead.create({
          email: 'qualified-event@example.com',
          source: 'WEBSITE',
          ownerId: 'owner-123',
        }).value;
        lead.updateScore(60, 0.8, 'test-v1');
        leadRepository.add(lead);
        eventBus.clear();

        // Act
        const result = await leadService.qualifyLead(lead.id.value, 'sales-rep', 'Good fit');

        // Assert
        expect(result.isSuccess).toBe(true);
        const events = eventBus.getEvents();
        expect(events.length).toBeGreaterThan(0);
      });
    });

    describe('convertLead', () => {
      it('should publish LeadConvertedEvent on conversion', async () => {
        // Arrange
        const lead = Lead.create({
          email: 'converted-event@example.com',
          firstName: 'Convert',
          lastName: 'Test',
          source: 'WEBSITE',
          ownerId: 'owner-123',
        }).value;
        lead.updateScore(70, 0.8, 'test-v1');
        lead.qualify('user-123', 'Good fit');
        leadRepository.add(lead);
        eventBus.clear();

        // Act
        const result = await leadService.convertLead(lead.id.value, 'Test Company', 'sales-rep');

        // Assert
        expect(result.isSuccess).toBe(true);
        const events = eventBus.getEvents();

        // Should have conversion event and possibly account/contact events
        expect(events.length).toBeGreaterThan(0);
      });

      it('should publish ContactCreatedEvent when lead converts to contact', async () => {
        // Arrange
        const lead = Lead.create({
          email: 'contact-event@example.com',
          firstName: 'Contact',
          lastName: 'Event',
          source: 'REFERRAL',
          ownerId: 'owner-123',
        }).value;
        lead.updateScore(70, 0.8, 'test-v1');
        lead.qualify('user-123', 'Good fit');
        leadRepository.add(lead);
        eventBus.clear();

        // Act
        const result = await leadService.convertLead(lead.id.value, null, 'sales-rep');

        // Assert
        expect(result.isSuccess).toBe(true);
        const events = eventBus.getEvents();

        // Should have events from the conversion
        expect(events.length).toBeGreaterThan(0);
      });
    });

    describe('Event consistency', () => {
      it('should clear domain events after publishing', async () => {
        // Arrange
        const lead = Lead.create({
          email: 'clear-events@example.com',
          source: 'WEBSITE',
          ownerId: 'owner-123',
        }).value;
        leadRepository.add(lead);

        // Act - Score twice
        aiService.setMockScore(60, 0.8);
        await leadService.scoreLead(lead.id.value);
        const eventsAfterFirst = eventBus.getEvents().length;

        eventBus.clear();
        aiService.setMockScore(70, 0.9);
        await leadService.scoreLead(lead.id.value);
        const eventsAfterSecond = eventBus.getEvents().length;

        // Assert - Second scoring should not re-publish first scoring's events
        // (events are cleared after publishing)
        expect(eventsAfterSecond).toBeLessThanOrEqual(eventsAfterFirst);
      });

      it('should not publish events if operation fails', async () => {
        // Arrange
        eventBus.clear();

        // Act - Try to score non-existent lead
        const fakeId = LeadId.generate().value;
        const result = await leadService.scoreLead(fakeId);

        // Assert
        expect(result.isFailure).toBe(true);
        const events = eventBus.getEvents();
        // Failed operations should not publish any events
        expect(events.length).toBe(0);
      });

      it('should publish events via publishAll for batch operations', async () => {
        // Arrange
        const lead = Lead.create({
          email: 'batch-event@example.com',
          source: 'WEBSITE',
          ownerId: 'owner-123',
        }).value;
        leadRepository.add(lead);
        eventBus.clear();

        // Track publishAll calls
        const publishAllSpy = vi.spyOn(eventBus, 'publishAll');

        // Act
        await leadService.scoreLead(lead.id.value);

        // Assert - Events should be published via publishAll, not individual publish
        expect(publishAllSpy).toHaveBeenCalled();
      });
    });
  });
});
