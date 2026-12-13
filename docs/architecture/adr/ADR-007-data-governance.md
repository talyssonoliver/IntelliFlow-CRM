# ADR-007: Data Governance and Classification

**Status:** Accepted

**Date:** 2025-12-20

**Deciders:** Legal Ops, Security Engineer, Tech Lead, Data Protection Officer

**Technical Story:** IFC-135, IFC-140, GOV-001

## Context and Problem Statement

IntelliFlow CRM handles sensitive legal data including client information, case
details, attorney-client privileged communications, and personally identifiable
information (PII). We need a comprehensive data governance framework that
classifies data by sensitivity, implements appropriate retention policies,
supports legal hold requirements, enables Data Subject Access Requests (DSAR),
and ensures compliance with GDPR, CCPA, and legal industry regulations. How
should we design and implement data governance to balance security, compliance,
and operational efficiency?

## Decision Drivers

- **Compliance**: GDPR, CCPA, attorney-client privilege, ISO 42001
- **Data Classification**: Automatic and manual classification by sensitivity
- **Retention Policies**: Enforce retention schedules per data type and
  jurisdiction
- **Legal Hold**: Support litigation hold overriding retention policies
- **DSAR**: Respond to subject access requests within 30 days
- **Data Residency**: Support EU/US/multi-region data storage requirements
- **Encryption**: Encrypt sensitive data at rest and in transit
- **Auditability**: Track all data access, modifications, and deletions
- **Automation**: Minimize manual governance tasks

## Considered Options

- **Option 1**: Manual data classification with spreadsheet tracking
- **Option 2**: Database-driven classification with automated retention
- **Option 3**: Third-party data governance platform (OneTrust, BigID)
- **Option 4**: Built-in governance with Prisma + Supabase RLS + metadata
- **Option 5**: Hybrid approach (built-in core + external DLP tools)

## Decision Outcome

Chosen option: **"Built-in governance with Prisma + Supabase RLS + metadata"**,
because it provides the best integration with our existing stack while
maintaining full control over data handling. We will use database-level metadata
columns for classification, retention policies enforced via scheduled jobs,
legal hold flags to prevent deletion, and automated DSAR workflows built on
tRPC. Third-party DLP tools can be added later for enhanced scanning.

### Positive Consequences

- **Tight Integration**: Governance built into data layer (Prisma/Supabase)
- **Automatic Enforcement**: RLS policies enforce tenant isolation
- **Cost Effective**: No third-party SaaS fees
- **Developer Control**: Full control over governance logic
- **Type Safety**: Prisma types include governance metadata
- **Auditability**: All changes tracked via domain events
- **DSAR Automation**: Built on existing tRPC infrastructure
- **Retention Automation**: Scheduled jobs clean up expired data

### Negative Consequences

- **Development Effort**: Must build governance features from scratch
- **Testing Complexity**: Must test retention, legal hold, DSAR workflows
- **Policy Management**: UI required for managing classification rules
- **Limited DLP**: No advanced data loss prevention scanning
- **Manual Updates**: Classification rules require manual updates

## Pros and Cons of the Options

### Manual classification

Track data classification in spreadsheets.

- Good, because it requires no infrastructure
- Bad, because it's error-prone and unscalable
- Bad, because it can't enforce policies automatically
- Bad, because audit trails are manual

### Database-driven classification

Use database columns for classification metadata.

- Good, because it's simple and performant
- Good, because it integrates with existing schema
- Good, because queries can filter by classification
- Bad, because it requires schema changes
- Bad, because classification logic is manual

### Third-party platform

Use OneTrust, BigID, or similar.

- Good, because it provides pre-built governance workflows
- Good, because it has advanced DLP scanning
- Good, because it supports DSAR automation
- Bad, because it adds significant cost ($10k-$100k/year)
- Bad, because it requires integration effort
- Bad, because vendor lock-in

### Built-in governance

Build governance into Prisma + Supabase.

- Good, because it's fully integrated with our stack
- Good, because it's cost-effective
- Good, because we control the entire workflow
- Bad, because it requires development effort
- Bad, because we must maintain governance code

### Hybrid approach

Built-in core + external DLP tools.

- Good, because it balances control and advanced features
- Good, because DLP can be added incrementally
- Bad, because it adds complexity
- Bad, because integration is required

## Implementation Notes

### Data Classification Tiers

Four classification levels based on sensitivity:

| Tier             | Description                                      | Examples                            | Retention | Encryption                      |
| ---------------- | ------------------------------------------------ | ----------------------------------- | --------- | ------------------------------- |
| **Public**       | Non-sensitive data safe for public disclosure    | Marketing content, blog posts       | 7 years   | In transit                      |
| **Internal**     | Internal business data (not client-confidential) | Lead data, analytics, logs          | 3 years   | At rest + transit               |
| **Confidential** | Client data and business-sensitive information   | Case details, invoices, contracts   | 10 years  | At rest + transit               |
| **Privileged**   | Attorney-client privileged communications        | Legal advice, case strategy, emails | Permanent | At rest + transit + field-level |

### Database Schema

Add governance metadata to all tables:

```sql
-- Add governance columns to existing tables
ALTER TABLE leads ADD COLUMN data_classification VARCHAR(50) NOT NULL DEFAULT 'internal';
ALTER TABLE leads ADD COLUMN retention_policy VARCHAR(100) NOT NULL DEFAULT 'default-3-years';
ALTER TABLE leads ADD COLUMN legal_hold BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE leads ADD COLUMN retention_expires_at TIMESTAMPTZ;
ALTER TABLE leads ADD COLUMN data_residency VARCHAR(10) NOT NULL DEFAULT 'US';

-- Governance metadata table
CREATE TABLE data_governance_policies (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  entity_type VARCHAR(255) NOT NULL, -- 'leads', 'cases', 'emails'
  classification VARCHAR(50) NOT NULL, -- 'public', 'internal', 'confidential', 'privileged'
  retention_period_days INTEGER NOT NULL,
  auto_delete_enabled BOOLEAN NOT NULL DEFAULT true,
  legal_hold_override BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Legal holds table
CREATE TABLE legal_holds (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  case_id UUID REFERENCES cases(id),
  entity_type VARCHAR(255) NOT NULL,
  entity_id UUID NOT NULL,
  reason TEXT NOT NULL,
  placed_by UUID NOT NULL REFERENCES users(id),
  placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  released_at TIMESTAMPTZ,
  released_by UUID REFERENCES users(id)
);

-- DSAR requests table (superseded 2026-10-24: never applied; see the PG-203 addendum)
CREATE TABLE dsar_requests (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  tenant_id UUID NOT NULL REFERENCES tenants(id),
  subject_email VARCHAR(255) NOT NULL,
  request_type VARCHAR(50) NOT NULL, -- 'access', 'delete', 'rectify', 'export'
  status VARCHAR(50) NOT NULL DEFAULT 'pending', -- 'pending', 'in_progress', 'completed', 'rejected'
  identity_verified BOOLEAN NOT NULL DEFAULT false,
  verified_at TIMESTAMPTZ,
  verified_by UUID REFERENCES users(id),
  results JSONB,
  completed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  due_at TIMESTAMPTZ NOT NULL -- 30 days from created_at
);
```

### Automatic Classification

Classify data on creation using rules:

```typescript
// packages/application/src/services/classification.service.ts
export class DataClassificationService {
  private rules: ClassificationRule[] = [
    {
      field: 'email',
      pattern: /attorney|lawyer|legal/i,
      classification: 'confidential',
    },
    {
      field: 'subject',
      pattern: /privilege|confidential/i,
      classification: 'privileged',
    },
    {
      entity: 'case',
      classification: 'confidential',
    },
    {
      entity: 'lead',
      classification: 'internal',
    },
  ];

  classifyLead(lead: { email: string; source: string }): DataClassification {
    // Check if email contains privileged keywords
    for (const rule of this.rules) {
      if (rule.field && lead[rule.field as keyof typeof lead]) {
        const value = String(lead[rule.field as keyof typeof lead]);
        if (rule.pattern?.test(value)) {
          return rule.classification;
        }
      }
    }

    return 'internal'; // Default classification
  }

  getRetentionPolicy(classification: DataClassification): {
    retention_period_days: number;
    auto_delete_enabled: boolean;
  } {
    const policies: Record<DataClassification, any> = {
      public: { retention_period_days: 2555, auto_delete_enabled: true }, // 7 years
      internal: { retention_period_days: 1095, auto_delete_enabled: true }, // 3 years
      confidential: { retention_period_days: 3650, auto_delete_enabled: false }, // 10 years, manual
      privileged: { retention_period_days: 36500, auto_delete_enabled: false }, // 100 years, never auto-delete
    };

    return policies[classification];
  }
}
```

### Retention Enforcement

Scheduled job to delete expired data:

```typescript
// apps/ai-worker/src/workers/retention.worker.ts
import { Worker } from 'bullmq';
import { prisma } from '@intelliflow/db';

export const retentionWorker = new Worker(
  'retention-cleanup',
  async (job) => {
    const now = new Date();

    // Find expired records not on legal hold
    const expiredLeads = await prisma.lead.findMany({
      where: {
        retention_expires_at: { lte: now },
        legal_hold: false,
        data_classification: { in: ['public', 'internal'] }, // Only auto-delete non-privileged
      },
    });

    // Soft delete (keep for audit)
    for (const lead of expiredLeads) {
      await prisma.lead.update({
        where: { id: lead.id },
        data: {
          deleted_at: now,
          deleted_by: 'retention-worker',
          deletion_reason: 'retention-policy-expired',
        },
      });

      // Log deletion event
      await logDataDeletion({
        entity_type: 'lead',
        entity_id: lead.id,
        classification: lead.data_classification,
        reason: 'retention-policy',
      });
    }

    return { deleted_count: expiredLeads.length };
  },
  {
    connection: redisConnection,
  }
);

// Schedule daily at 2am
await retentionQueue.add(
  'cleanup',
  {},
  {
    repeat: { pattern: '0 2 * * *' },
  }
);
```

### Legal Hold

Prevent deletion of records under legal hold:

```typescript
// packages/application/src/usecases/legal-hold.usecase.ts
export class PlaceLegalHoldUseCase {
  constructor(
    private prisma: PrismaClient,
    private eventBus: EventBusPort
  ) {}

  async execute(input: {
    tenant_id: string;
    case_id: string;
    entity_type: string;
    entity_ids: string[];
    reason: string;
    placed_by: string;
  }): Promise<void> {
    // Update entities to prevent deletion
    await this.prisma.$transaction(async (tx) => {
      // Set legal_hold flag on entities
      await tx.lead.updateMany({
        where: { id: { in: input.entity_ids }, tenant_id: input.tenant_id },
        data: { legal_hold: true },
      });

      // Record legal hold
      await tx.legalHold.createMany({
        data: input.entity_ids.map((entity_id) => ({
          tenant_id: input.tenant_id,
          case_id: input.case_id,
          entity_type: input.entity_type,
          entity_id,
          reason: input.reason,
          placed_by: input.placed_by,
        })),
      });
    });

    // Publish event
    await this.eventBus.publish(
      new LegalHoldPlacedEvent({
        case_id: input.case_id,
        entity_count: input.entity_ids.length,
      })
    );
  }
}
```

### DSAR Workflow

> **Superseded (2026-10-24, PG-203).** The `dsar_requests` table above and the
> `ProcessDSARUseCase` below were never applied or built. See the addendum at
> the end of this ADR for what exists.

Automate Data Subject Access Requests:

```typescript
// packages/application/src/usecases/dsar.usecase.ts
export class ProcessDSARUseCase {
  async execute(input: { request_id: string }): Promise<DSARResult> {
    const request = await this.prisma.dsarRequest.findUnique({
      where: { id: input.request_id },
    });

    if (!request) {
      throw new Error('DSAR request not found');
    }

    // Search all tables for subject's data
    const results = {
      leads: await this.prisma.lead.findMany({
        where: { email: request.subject_email, tenant_id: request.tenant_id },
      }),
      contacts: await this.prisma.contact.findMany({
        where: { email: request.subject_email, tenant_id: request.tenant_id },
      }),
      cases: await this.prisma.case.findMany({
        where: {
          parties: { some: { email: request.subject_email } },
          tenant_id: request.tenant_id,
        },
      }),
    };

    // Update request with results
    await this.prisma.dsarRequest.update({
      where: { id: input.request_id },
      data: {
        status: 'completed',
        results: results as any,
        completed_at: new Date(),
      },
    });

    return results;
  }
}
```

### Data Residency

Support multi-region data storage:

```typescript
// packages/db/src/middleware/residency.middleware.ts
export function dataResidencyMiddleware(): Prisma.Middleware {
  return async (params, next) => {
    // For create operations, set data_residency based on tenant
    if (params.action === 'create') {
      const tenant = await getTenantSettings();

      params.args.data = {
        ...params.args.data,
        data_residency: tenant.data_residency || 'US',
      };
    }

    return next(params);
  };
}
```

### Encryption

Field-level encryption for privileged data:

```typescript
// packages/db/src/encryption/field-encryption.ts
import crypto from 'crypto';

const ENCRYPTION_KEY = process.env.FIELD_ENCRYPTION_KEY!;
const ALGORITHM = 'aes-256-gcm';

export function encryptField(plaintext: string): string {
  const iv = crypto.randomBytes(16);
  const cipher = crypto.createCipheriv(
    ALGORITHM,
    Buffer.from(ENCRYPTION_KEY, 'hex'),
    iv
  );

  let encrypted = cipher.update(plaintext, 'utf8', 'hex');
  encrypted += cipher.final('hex');

  const authTag = cipher.getAuthTag();

  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted}`;
}

export function decryptField(ciphertext: string): string {
  const [ivHex, authTagHex, encrypted] = ciphertext.split(':');

  const decipher = crypto.createDecipheriv(
    ALGORITHM,
    Buffer.from(ENCRYPTION_KEY, 'hex'),
    Buffer.from(ivHex, 'hex')
  );

  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));

  let decrypted = decipher.update(encrypted, 'hex', 'utf8');
  decrypted += decipher.final('utf8');

  return decrypted;
}
```

### Validation Criteria

- [x] Data classification schema added to database
- [x] Automatic classification working on record creation
- [x] Retention policies defined per classification tier
- [x] Scheduled job deleting expired data
- [x] Legal hold prevents deletion
- [x] DSAR workflow functional _(superseded 2026-10-24: this was never true. See
      the PG-203 addendum below.)_
- [x] Field-level encryption for privileged data
- [x] Data residency metadata tracked
- [x] Audit log for all governance actions
- [x] Documentation and compliance attestation

### Testing

Governance tests:

```typescript
// tests/governance/retention.spec.ts
describe('Retention Policy', () => {
  it('should delete expired internal leads not on legal hold', async () => {
    // Create expired lead
    const lead = await createLead({
      classification: 'internal',
      retention_expires_at: new Date('2020-01-01'),
      legal_hold: false,
    });

    // Run retention job
    await retentionWorker.processJob({});

    // Verify deletion
    const result = await prisma.lead.findUnique({ where: { id: lead.id } });
    expect(result?.deleted_at).toBeTruthy();
  });

  it('should NOT delete leads on legal hold', async () => {
    const lead = await createLead({
      classification: 'internal',
      retention_expires_at: new Date('2020-01-01'),
      legal_hold: true,
    });

    await retentionWorker.processJob({});

    const result = await prisma.lead.findUnique({ where: { id: lead.id } });
    expect(result?.deleted_at).toBeNull();
  });
});
```

### Rollback Plan

If built-in governance proves insufficient:

1. Export data to third-party governance platform (OneTrust)
2. Use platform's automated classification and retention
3. Keep our DSAR workflow but delegate scanning to platform
4. Maintain audit log integration for compliance

## Links

- [GDPR Documentation](https://gdpr.eu/)
- [CCPA Requirements](https://oag.ca.gov/privacy/ccpa)
- [ISO 42001 AI Governance](https://www.iso.org/standard/81230.html)
- [Supabase RLS](https://supabase.com/docs/guides/auth/row-level-security)
- Related: [ADR-004 Multi-tenancy](./ADR-004-multi-tenancy.md)
- Related: [ADR-008 Audit Logging](./ADR-008-audit-logging.md)
- [Sprint Plan: IFC-140](../../apps/project-tracker/docs/metrics/_global/Sprint_plan.csv)

## References

- [Data Classification Best Practices](https://www.nist.gov/publications/guide-protecting-confidentiality-personally-identifiable-information-pii)
- [Legal Hold Requirements](https://www.aba.com/tools-resources/legal-hold-best-practices)
- [DSAR Response Templates](https://gdpr.eu/data-subject-access-request/)

## Addendum (2026-10-24, PG-203): data subject requests

This addendum corrects a false claim in this ADR and records the DSAR design
that now exists. Spec:
`.specify/sprints/sprint-18/specifications/PG-203-spec.md` (Addendum A). Owner
rulings Q16 to Q22:
`.specify/sprints/sprint-18/context/PG-203/PG-203-owner-ruling.md`.

### Correction: the DSAR workflow did not exist

The original decision and validation criteria said:

> "...legal hold flags to prevent deletion, and automated DSAR workflows built
> on tRPC."
>
> "- [x] DSAR workflow functional"

**Superseded.** Exploration for PG-203 found this was never true:

- The `dsar_requests` and `legal_holds` tables, and `anonymize_record`, existed
  only in an unapplied Supabase SQL file. No Prisma migration and no production
  snapshot contained them.
- `ProcessDSARUseCase` (`packages/application/src/usecases/dsar.usecase.ts`) and
  the legal-hold use case were never written. The old `dsar-workflow.ts` called
  Prisma accessors that do not exist, used the nil UUID as the subject, and let
  a public GET trigger an erasure. There were no `/dsar` pages and no SLA job.
- No legal-hold registry exists anywhere. An erasure therefore records the
  admin's confirmation that no hold or retention duty applies, instead of
  checking a registry.

The old SQL and use case above are kept as history only. The design below
replaces them. The old workflow file and its tests are deleted.

### Design

Each firm (tenant) is the controller. Aurora is the processor.

**Tables** (migration `20261022120000_dsar_requests`, Class A: new tables, enums
and triggers; no existing column is altered):

- `dsar_requests`: one row per request. The statuses are `PENDING_VERIFICATION`,
  `VERIFIED`, `COMPLETED` and `REJECTED`. The types are `ACCESS`,
  `RECTIFICATION`, `ERASURE`, `RESTRICTION`, `PORTABILITY` and `OBJECTION`.
  Tokens are stored only as hashes. Named CHECKs enforce the hash shapes, the
  staff identity note and the export token and expiry pair.
- `processing_restrictions`: one active row per person per firm (a partial
  unique index on `(tenantId, subjectEmail) WHERE liftedAt IS NULL`). It records
  whether the restriction also blocks marketing (`blocksMarketing`) and the
  requests that caused it (`dsarRequestIds`).
- Both tables have RLS (`USING` and `WITH CHECK` on the tenant setting) and a
  tenant FK with cascade. User FKs are `ON DELETE SET NULL`.

**Subject.** The person is `(tenantId, normalised email)`. The normalisation is
trim and lowercase, with no `+tag` folding. A user id is never the subject. A
restriction is keyed on the same normalised email, per firm. The cross-firm
email-bombing cap uses a separate hash (`capEmailHash`) that does strip `+tag`.

**Flow.** A public request goes through `/dsar/<bookingHandle>` (see ADR-083).
The person confirms from an emailed link whose token is in the URL fragment.
Staff can also log a request for a person, with a recorded identity check. The
deadline is one calendar month, from verification (public) or from the date
received (staff). An admin may extend it by one or two months. A job emails firm
admins before the deadline. After verification, `ACCESS` and `PORTABILITY` email
an expiring export link. They complete at once only when nothing is withheld.
Otherwise the firm completes them after reviewing what was withheld. `ERASURE`,
`RECTIFICATION`, `RESTRICTION` and `OBJECTION` wait for an ADMIN on
`/settings/privacy-requests`. A `RESTRICTION` applies from verification.

### Erasure model (owner Q19; communications automated by IFC-316)

Erasure runs in one transaction, scoped to the tenant and the exact email. It
first re-reads the request `FOR UPDATE` and runs only if it is still `VERIFIED`,
so a double click or two admins cannot run it twice. It anonymises in place:

- **Leads and contacts.** The email becomes `erased-<row id>@erased.invalid`
  (unique per row). Profile fields are cleared, tags are emptied and the
  embedding is cleared. Contact names become `Erased`.
- **Notes and activities.** Note content is replaced, and note embeddings and
  search vectors are cleared. Activity text is replaced.
- **Booking fields.** The booker name, email, answers and consent fields on
  appointments are cleared. The slot stays.
- **Derived AI data** (scores and lead, contact and entity insights) is deleted.
- **Lead file rows** lose their name and their storage locator; the object is
  queued for deletion (below).
- **Communications (IFC-316)** in the same transaction
  (`subject-communications.ts`). Email records: subject and body replaced, and
  the person's address replaced in From, To, CC and BCC (other addresses kept,
  in order). Tickets, their activity and next steps, chats and their messages,
  feedback, notifications to or about the person and calendar events lose their
  text and the person's name and address; staff names stay. Auto-response and
  reply drafts, ticket AI insights and experiment assignments are deleted. Email
  attachment, ticket attachment and chat message rows lose their name or
  attachment list and their storage locator; the objects are queued for deletion
  (below). Bounce reports naming the person's address lose it (a stand-in
  address per row keeps the idempotency key); reply drafts are matched by
  contact or lead.
- **Stored files (IFC-316).** A storage delete cannot join the database
  transaction, so the erasure transaction writes one queue row per object
  (`dsar_stored_objects`, `PENDING`) and takes the locator off the lead file,
  email attachment, ticket attachment and chat message rows; it commits with the
  erasure. After the commit `ErasedFilesCleanupService` deletes the objects with
  bounded retries (three passes over the failures, growing pauses) through
  `StoredObjectDeletionPort` (`SupabaseStorageAdapter`). A deleted row becomes
  `DELETED` and loses its locator; a failed one stays `PENDING` with an attempt
  count and an error code, so it survives a restart and an admin's **Retry file
  deletion** runs only what is left (idempotent). The adapter deletes only a
  path under `<tenantId>/` in the one bucket the CRM writes files to (email
  attachments, `EMAIL_ATTACHMENTS_BUCKET`; lead, chat and ticket files have no
  upload path, so they are kept as unmanaged until one registers its bucket),
  and only an object no retained record still uses (decided on the full bucket
  and path, under a transaction advisory lock on the object, so two erasures
  sharing a file cannot both keep it). Anything else is queued `KEPT` (reason
  `SHARED_KEPT` or `UNMANAGED`): never sent to storage, read-only and resolved,
  with no delete or confirm action. A shared file stores no locator. An
  UNMANAGED file keeps its location on the erasure record so an administrator
  can find it (read-only, administrators only); that location is cleared exactly
  30 days after the erasure completes (never shown after, and removed from the
  database by an hourly job in the combined worker, with the privacy requests
  page as a fallback). Other people's data is not erased; only the erased
  person's link to it is removed. Failed deletes are retried least-tried first,
  so a stuck object cannot starve the rest. A request with no queue rows (an
  erasure from before the queue) is shown without any claim about its files. The
  cleanup never fails the erasure.
- **Left on a counted checklist.** Deals and tasks (Q23) and, per source, the
  stored files the CRM owns and has not yet deleted (failed): the result and the
  request list count exactly what remains, 0 when all are gone. Kept files are
  shown apart as resolved, with their reason. Legal holds: no hold register
  exists yet, so the admin's no-hold confirmation is the check.
- **Audit logs** keep counts and the admin id, never erased values. The audit
  row is awaited.

A staff-logged erasure needs more care. The person is warned by email first, and
the run needs a second ADMIN, or a 24 hour pause when the firm has one ADMIN.

### Database triggers

All are in the migration and need no application cooperation:

- **Erasure guard.** `BEFORE INSERT OR UPDATE` triggers on `ai_scores`,
  `lead_ai_insights`, `contact_ai_insights` and `ai_insights` refuse a write for
  an erased lead or contact. The check takes `FOR KEY SHARE` on the subject row,
  so it waits for an erasure in flight and then sees the erased address.
- **Address-follow.** `AFTER UPDATE OF email` triggers on `leads` and `contacts`
  copy an active restriction to the record's new address, so an edit or a
  contact merge cannot escape it. The old address stays restricted.
- **Keep-erased.** `BEFORE UPDATE OF email` triggers on `leads` and `contacts`
  refuse to change the address of a row that holds its erased address. A stale
  snapshot saved after an erasure therefore cannot write the person back.

### Lock order

Every write about a person takes locks in the same order:

1. the lead or contact row (`FOR UPDATE`);
2. the person's address lock, `dsar_subject_lock(tenant, email)`, a transaction
   advisory lock on the tenant and normalised email;
3. then the restriction read.

Writing a restriction takes the address lock first. The address-follow trigger
takes the locks of both addresses in a fixed order, so two carries in opposite
directions cannot deadlock. A rare deadlock between an insight update and an
erasure is resolved by Postgres aborting one transaction. Both are safe to
retry. The public request caps take a per-tenant advisory lock, then a
per-email-hash one.

### AI paths (owner Q18, Q21, Q22)

A restriction or an erasure stops every AI path that sends a person's data to a
model. Each path checks the person before the model call. It writes its result
only under the locks above, after re-checking (`writeSubjectIfStillEligible` in
`apps/ai-worker/src/lib/data-request-guard.ts`). An erasure or restriction that
lands while the model runs therefore wins. The lead and contact detail pages
show a "Processing restricted" banner. Plan Addendum B lists every path.

### Marketing email (IFC-315, Art 21(3))

User email may carry a purpose: `SERVICE` or `MARKETING`, chosen in compose. An
email that names neither is refused with `PURPOSE_REQUIRED` (nothing sent) when
any recipient objected, and compose asks the sender whether it is a service
email or marketing, so an objection never depends on the sender remembering to
mark marketing. The inbox forward action has no way to ask, so it sends as
`SERVICE`: forwarding an existing email is not marketing. `dispatchUserMail`
(`apps/api/src/modules/email/mailbox-sender.ts`) is the only path that sends
email to a lead or contact the user picks. For a MARKETING email it drops every
recipient whose address has an active restriction with `blocksMarketing`, or is
an erased placeholder, after the suppression list and before quota is reserved.
It reads them with one query (`ProcessingRestrictionPort.marketingBlocked`). It
sends to the rest, refuses with `ALL_OBJECTED` when nobody is left, records the
dropped addresses on the email record and audits each withheld send with counts
only. A failed read fails the send. Email the sender marked SERVICE is not
checked: the objection covers marketing only. The record keeps the purpose, and
the completion audit row records `marketingStopped` from the request itself.
Booking emails, calendar invites, receipts and data request notices are service
email by nature and are not marketing paths. No workflow, automation or campaign
step sends email. Completing a marketing objection therefore no longer needs the
admin to confirm a manual stop; a stop method is optional and records marketing
stopped outside the CRM.

### Delivery

The migration is Class A. It is applied through the gated
`prisma migrate deploy` workflow before the API that reads the tables is
promoted. The SLA job (`dsar-sla-scheduler.ts`) is its own module, started with
the api's other timer jobs in `background-jobs.ts` (so `API_BACKGROUND_JOBS` and
the combined worker's `COMBINED_BACKGROUND_JOBS` decide where it runs). It is
disabled under test, on serverless runtimes, and with `DSAR_SLA_INTERVAL_MS=0`.
It takes `pg_try_advisory_xact_lock`, so one replica runs each tick.

### Out of scope (tracked)

- Automated erasure of communications and stored files (IFC-316, built) and
  Article 19 recipient notification (IFC-318). The CSV export and the Article
  20(2) direct transfer (IFC-317) are built: see the addendum below.
- A legal-hold registry: none exists, so an admin confirms instead (#1019).
- #1007: a rejected restriction can survive on an address changed during the
  rejection (it fails safe: one extra restriction).
- #1009: keep the erasure cleanup checklist on completed requests.
- #1010: AI-created tasks keep insight text about an erased person.
- #1014: a failed rejection or completion email is not retried or shown to the
  admin.
- #1015: conversations and messages carry no person key, so RAG, export and
  erasure cannot reach them.

## Addendum (2026-11-28, IFC-317): Article 20(2) direct transfer

The portability export was already available as JSON and, since #1365, as CSV
(one file per category in a zip, built in the browser from the same download).
IFC-317 adds the other half of Article 20: sending the data straight to another
controller, "where technically feasible".

### Decision

The firm does not push data to an address on its own. An ADMIN approves a
transfer on a confirmed portability request, naming the recipient and recording
how the person asked. The recipient then **pulls** the export through a
single-use, expiring link. We chose a pull link over a push (an attachment, or a
call to the recipient's system) for these reasons:

- Nothing personal travels in the email, and nothing is stored with the
  recipient by us. The email holds the firm name and the expiry only.
- The link is a capability we can end: it is spent by the first download, ends
  after 7 days, and an admin can revoke it. A pushed file cannot be recalled.
- No new integration or email provider is needed, and the recipient's technical
  capacity is not assumed. "Where technically feasible" is met by a link any
  controller can open.

Rejected: attaching the file to the email (cannot be revoked, sits in
mailboxes), and a recipient API (not feasible for most recipients; each would
need its own integration).

### Design

**Tables** (migration `20261212120000_dsar_transfers`, Class A: two new tables,
no existing column, constraint, trigger or row is touched; no new enum):

- `dsar_transfers`: one row per transfer: the request, the recipient (name,
  normalised email), the admin's record of how the person asked (`basis`), the
  token **hash** (`tokenHash`, unique, `CHAR(64)` hex by CHECK), `expiresAt`,
  `usedAt` and `revokedAt` (never both: CHECK). A composite FK
  `(tenantId, requestId)` to `dsar_requests(tenantId, id)` keeps a transfer in
  its request's firm, and deleting a request deletes its transfers.
- `dsar_transfer_events`: one row per step (`CREATED`, `SENT`, `DOWNLOADED`,
  `EXPIRED`, `REVOKED`; CHECK), unique per `(transferId, kind)`, with the actor
  type (`ADMIN`, `RECIPIENT`, `SYSTEM`), the admin id where there is one, how it
  was sent (`EMAIL`, `MANUAL`: only on `SENT`, by CHECK) and when. Ids and times
  only. A composite FK keeps an event in its transfer's firm.
- Both tables have RLS (`USING` and `WITH CHECK` on the tenant setting) and a
  tenant FK with cascade. User FKs are `ON DELETE SET NULL`.

**Refusal revokes.** Refusing a request revokes its unused links in the same
transaction (one `UPDATE ... RETURNING` on unused, unrevoked, unexpired rows,
then one `REVOKED` event per link with `reason = REQUEST_REJECTED`, actor
`SYSTEM`; the event `reason` column is CHECKed to `REVOKED` rows). A download
that wins the race is not also revoked. Creating a link takes a row lock on the
request and looks at its status again, so a refusal that commits between the
check and the insert cannot leave a live link on a refused request. A refused
request keeps a read-only "Transfer history" in the administrator's dialog.

**Token.** 32 random bytes, base64url (43 characters). Only its HMAC-SHA256 is
stored, under the key already used for DSAR tokens (derived from the booking
salt), so the stored value is useless without the salt and a rotation kills
every link. The public lookup is by hash (`DsarTokenPort.hash`).

**Single use and expiry.** Using the link is one conditional UPDATE: `usedAt` is
set only where the row is unused, not revoked and `expiresAt > now`, and the
`DOWNLOADED` event is written in the same transaction. Two simultaneous
downloads give one winner. The export is built first and the link spent second,
so a build failure does not burn it. Expiry is evaluated on the server at the
stored time. An `EXPIRED` event, stamped with the expiry time, is written once
when expiry is first noticed (the admin opens the transfers, or someone tries
the link): there is no timer job and no polling.

**Public route.** `privacy.downloadTransfer` takes the token and nothing else.
The page is `/dsar/transfer#t=<token>`: the token is in the URL fragment (never
sent to a server, stripped on load), so the URL holds no tenant, request or
person. The route is rate limited per client (the booking submit limiter). Every
bad link (unknown, used, revoked, expired, request refused afterwards,
malformed) answers `NOT_FOUND` with one fixed message. `transfer` is a reserved
booking handle, so no firm's page can sit at that path. The page does no server
work of its own (no `force-dynamic`, no data fetch: the browser calls the route
only when the visitor presses the button), so it adds nothing to the site's
function runs, and the existing `/dsar/:path*` headers send no Referer and
forbid caching.

**Delivery.** The link goes to the recipient through the existing DSAR email
path (a `TRANSFER_LINK` notice, fixed text, recipient only). If that path does
not accept it, the raw link is returned once to the admin to send, and the admin
records that they did. The server cannot show it again.

**Authorisation and record.** `privacy.admin.createTransfer`, `transfers`,
`markTransferSent` and `revokeTransfer` are ADMIN only and act on the context
tenant; another firm's request or transfer is `NOT_FOUND`. The admin must tick
that the person asked for the transfer and give how, so the firm can show the
request was the person's (Article 20(2) is "at the request of"). Each step is a
row on the request and an audit log row.

### Limits (tracked in the process document)

- The file is the same export as the person's, with the same withheld free text:
  an admin who sends it before completing the request sends the "withheld" note
  too. The dialog says so.
- If the recipient's browser closes before saving, the link is spent and the
  admin makes a new one.
- The recipient's identity is the admin's check, recorded on the transfer: the
  link proves possession, not identity.
