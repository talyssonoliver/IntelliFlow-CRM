import { DomainEvent } from '../../shared/DomainEvent';
import { OpportunityId } from './OpportunityId';

// Canonical enum values - single source of truth
export const OPPORTUNITY_STAGES = [
  'PROSPECTING',
  'QUALIFICATION',
  'NEEDS_ANALYSIS',
  'PROPOSAL',
  'NEGOTIATION',
  'CLOSED_WON',
  'CLOSED_LOST',
] as const;

// Derive type from const array
export type OpportunityStage = (typeof OPPORTUNITY_STAGES)[number];

/**
 * Default probability (0-100) of each stage. The only copy: forecasting, pipeline settings,
 * validators, the deal form and the board all read it (IFC-284 B-08).
 */
export const DEFAULT_STAGE_PROBABILITIES: Readonly<Record<OpportunityStage, number>> = {
  PROSPECTING: 10,
  QUALIFICATION: 20,
  NEEDS_ANALYSIS: 40,
  PROPOSAL: 60,
  NEGOTIATION: 80,
  CLOSED_WON: 100,
  CLOSED_LOST: 0,
};

/**
 * Stage transition rules: the stages a deal can move to from each stage. They live here, with the
 * stages, so the API (OpportunityService.changeStage) and the deal page (which offers only these
 * moves) read the same table.
 */
export const STAGE_TRANSITION_RULES: Record<OpportunityStage, OpportunityStage[]> = {
  PROSPECTING: ['QUALIFICATION', 'CLOSED_LOST'],
  QUALIFICATION: ['NEEDS_ANALYSIS', 'PROSPECTING', 'CLOSED_LOST'],
  NEEDS_ANALYSIS: ['PROPOSAL', 'QUALIFICATION', 'CLOSED_LOST'],
  PROPOSAL: ['NEGOTIATION', 'NEEDS_ANALYSIS', 'CLOSED_LOST'],
  NEGOTIATION: ['CLOSED_WON', 'CLOSED_LOST', 'PROPOSAL'],
  CLOSED_WON: [], // Terminal state
  CLOSED_LOST: ['PROSPECTING'], // Can reopen
};

/**
 * Event: Opportunity was created
 */
export class OpportunityCreatedEvent extends DomainEvent {
  readonly eventType = 'opportunity.created';

  constructor(
    public readonly opportunityId: OpportunityId,
    public readonly name: string,
    public readonly value: number,
    public readonly accountId: string,
    public readonly ownerId: string,
    public readonly sourceLeadId?: string
  ) {
    super();
  }

  toPayload(): Record<string, unknown> {
    return {
      opportunityId: this.opportunityId.value,
      name: this.name,
      value: this.value,
      accountId: this.accountId,
      ownerId: this.ownerId,
      sourceLeadId: this.sourceLeadId ?? null,
    };
  }
}

/**
 * Event: Opportunity stage changed
 */
export class OpportunityStageChangedEvent extends DomainEvent {
  readonly eventType = 'opportunity.stage_changed';

  constructor(
    public readonly opportunityId: OpportunityId,
    public readonly previousStage: OpportunityStage,
    public readonly newStage: OpportunityStage,
    public readonly changedBy: string
  ) {
    super();
  }

  toPayload(): Record<string, unknown> {
    return {
      opportunityId: this.opportunityId.value,
      previousStage: this.previousStage,
      newStage: this.newStage,
      changedBy: this.changedBy,
    };
  }
}

/**
 * Event: Opportunity value updated
 */
export class OpportunityValueUpdatedEvent extends DomainEvent {
  readonly eventType = 'opportunity.value_updated';

  constructor(
    public readonly opportunityId: OpportunityId,
    public readonly previousValue: number,
    public readonly newValue: number,
    public readonly updatedBy: string
  ) {
    super();
  }

  toPayload(): Record<string, unknown> {
    return {
      opportunityId: this.opportunityId.value,
      previousValue: this.previousValue,
      newValue: this.newValue,
      updatedBy: this.updatedBy,
    };
  }
}

/**
 * Event: Opportunity was won
 */
export class OpportunityWonEvent extends DomainEvent {
  readonly eventType = 'opportunity.won';

  constructor(
    public readonly opportunityId: OpportunityId,
    public readonly value: number,
    public readonly ownerId: string,
    public readonly closedBy: string
  ) {
    super();
  }

  toPayload(): Record<string, unknown> {
    return {
      opportunityId: this.opportunityId.value,
      value: this.value,
      ownerId: this.ownerId,
      closedBy: this.closedBy,
    };
  }
}

/**
 * Event: Opportunity was lost
 */
export class OpportunityLostEvent extends DomainEvent {
  readonly eventType = 'opportunity.lost';

  constructor(
    public readonly opportunityId: OpportunityId,
    public readonly reason: string,
    public readonly closedBy: string
  ) {
    super();
  }

  toPayload(): Record<string, unknown> {
    return {
      opportunityId: this.opportunityId.value,
      reason: this.reason,
      closedBy: this.closedBy,
    };
  }
}

/**
 * Event: Opportunity description updated
 *
 * IFC-283 W-02: description changes previously emitted no event, so
 * downstream consumers (audit trail, search re-index) had no signal a deal's
 * description had changed. Mirrors OpportunityValueUpdatedEvent's shape
 * (previous/new + actor) rather than OpportunityCloseDateChangedEvent's,
 * since description is always a defined string (never cleared to null/undefined
 * the way a date can be).
 */
export class OpportunityDescriptionUpdatedEvent extends DomainEvent {
  readonly eventType = 'opportunity.description_updated';

  constructor(
    public readonly opportunityId: OpportunityId,
    public readonly previousDescription: string | undefined,
    public readonly newDescription: string,
    public readonly updatedBy: string
  ) {
    super();
  }

  toPayload(): Record<string, unknown> {
    return {
      opportunityId: this.opportunityId.value,
      previousDescription: this.previousDescription ?? null,
      newDescription: this.newDescription,
      updatedBy: this.updatedBy,
    };
  }
}

/**
 * Event: Opportunity probability updated
 */
export class OpportunityProbabilityUpdatedEvent extends DomainEvent {
  readonly eventType = 'opportunity.probability_updated';

  constructor(
    public readonly opportunityId: OpportunityId,
    public readonly previousProbability: number,
    public readonly newProbability: number,
    public readonly updatedBy: string
  ) {
    super();
  }

  toPayload(): Record<string, unknown> {
    return {
      opportunityId: this.opportunityId.value,
      previousProbability: this.previousProbability,
      newProbability: this.newProbability,
      updatedBy: this.updatedBy,
    };
  }
}

/**
 * Event: Opportunity expected close date changed
 */
export class OpportunityCloseDateChangedEvent extends DomainEvent {
  readonly eventType = 'opportunity.close_date_changed';

  constructor(
    public readonly opportunityId: OpportunityId,
    public readonly previousDate: Date | null,
    public readonly newDate: Date,
    public readonly changedBy: string
  ) {
    super();
  }

  toPayload(): Record<string, unknown> {
    return {
      opportunityId: this.opportunityId.value,
      previousDate: this.previousDate?.toISOString() ?? null,
      newDate: this.newDate.toISOString(),
      changedBy: this.changedBy,
    };
  }
}

/**
 * Event: Lost opportunity was reopened
 */
export class OpportunityReopenedEvent extends DomainEvent {
  readonly eventType = 'opportunity.reopened';

  constructor(
    public readonly opportunityId: OpportunityId,
    public readonly reopenedBy: string
  ) {
    super();
  }

  toPayload(): Record<string, unknown> {
    return {
      opportunityId: this.opportunityId.value,
      reopenedBy: this.reopenedBy,
    };
  }
}

/**
 * Event: Deal won with enriched context for downstream consumers
 * Published by CloseDealWonUseCase after the domain's OpportunityWonEvent.
 * Carries full context so consumers don't need additional DB lookups.
 * IFC-065: FLOW-009 Deal Won Closure Workflow
 */
export class DealWonEnrichedEvent extends DomainEvent {
  readonly eventType = 'opportunity.deal_won_enriched';

  constructor(
    public readonly opportunityId: OpportunityId,
    public readonly value: number,
    public readonly currency: string,
    public readonly accountId: string,
    public readonly contactId: string | undefined,
    public readonly ownerId: string,
    public readonly tenantId: string,
    public readonly closedBy: string,
    public readonly closedAt: Date,
    public readonly salesCycleDays: number,
    public readonly opportunityName: string
  ) {
    super();
  }

  toPayload(): Record<string, unknown> {
    return {
      opportunityId: this.opportunityId.value,
      value: this.value,
      currency: this.currency,
      accountId: this.accountId,
      contactId: this.contactId ?? null,
      ownerId: this.ownerId,
      tenantId: this.tenantId,
      closedBy: this.closedBy,
      closedAt: this.closedAt.toISOString(),
      salesCycleDays: this.salesCycleDays,
      opportunityName: this.opportunityName,
    };
  }
}

/**
 * Event: Deal lost with enriched context for downstream consumers
 * Published by CloseDealLostUseCase after the domain's OpportunityLostEvent.
 * Carries full context so consumers don't need additional DB lookups.
 * IFC-066: FLOW-009 Deal Lost Closure Workflow
 */
export class DealLostEnrichedEvent extends DomainEvent {
  readonly eventType = 'opportunity.deal_lost_enriched';

  constructor(
    public readonly opportunityId: OpportunityId,
    public readonly value: number,
    public readonly currency: string,
    public readonly accountId: string,
    public readonly contactId: string | undefined,
    public readonly ownerId: string,
    public readonly tenantId: string,
    public readonly closedBy: string,
    public readonly closedAt: Date,
    public readonly salesCycleDays: number,
    public readonly opportunityName: string,
    public readonly lossReason: string,
    public readonly stageAtLoss: OpportunityStage
  ) {
    super();
  }

  toPayload(): Record<string, unknown> {
    return {
      opportunityId: this.opportunityId.value,
      value: this.value,
      currency: this.currency,
      accountId: this.accountId,
      contactId: this.contactId ?? null,
      ownerId: this.ownerId,
      tenantId: this.tenantId,
      closedBy: this.closedBy,
      closedAt: this.closedAt.toISOString(),
      salesCycleDays: this.salesCycleDays,
      opportunityName: this.opportunityName,
      lossReason: this.lossReason,
      stageAtLoss: this.stageAtLoss,
    };
  }
}
