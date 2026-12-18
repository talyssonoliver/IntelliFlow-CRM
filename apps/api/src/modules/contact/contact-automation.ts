/**
 * Contact Automation Enforcement - PG-182
 *
 * Loads a tenant's `ContactAutomationSetting` row and exposes helpers that
 * apply the hygiene and guard toggles to contact create/update/delete flows.
 *
 * Policy rows are owned by the contact-settings router; this module is the
 * runtime consumer that turns those preferences into actual behavior.
 */

import type { ContactAutomationSetting } from '@intelliflow/db';
import { AI_REPLY_DRAFTING_DEFAULT, CONTACT_POLICY_FIELD_TO_COLUMN } from '@intelliflow/domain';
import { TRPCError } from '@trpc/server';
import type { TenantAwareContext } from '../../security/tenant-context';

export interface ContactAutomationFlags {
  autoMergeOnExactEmail: boolean;
  notifyOnDuplicate: boolean;
  restrictTagCreationToAdmins: boolean;
  normalizePhoneNumbers: boolean;
  autoCapitalizeNames: boolean;
  preventDeleteWithOpenDeals: boolean;
  notifyOnOwnerChange: boolean;
  aiDuplicateDetection: boolean;
  aiEnrichment: boolean;
  aiTagSuggestions: boolean;
  aiInsightGeneration: boolean;
  aiAutoReplyDrafting: boolean;
}

const AUTOMATION_FACTORY_DEFAULTS: ContactAutomationFlags = {
  autoMergeOnExactEmail: false,
  notifyOnDuplicate: true,
  restrictTagCreationToAdmins: false,
  normalizePhoneNumbers: true,
  autoCapitalizeNames: true,
  preventDeleteWithOpenDeals: true,
  notifyOnOwnerChange: false,
  aiDuplicateDetection: false,
  aiEnrichment: false,
  aiTagSuggestions: false,
  aiInsightGeneration: false,
  aiAutoReplyDrafting: AI_REPLY_DRAFTING_DEFAULT, // MVP-012: on unless the tenant saved off
};

interface HasTenantContext {
  tenant: { tenantId: string };
  prismaWithTenant: {
    contactAutomationSetting: {
      findUnique(args: { where: { tenantId: string } }): Promise<ContactAutomationSetting | null>;
    };
    contactRequiredField: {
      findMany(args: {
        where: { tenantId: string; isRequired: true };
      }): Promise<Array<{ fieldKey: string }>>;
    };
  };
}

/**
 * Load the tenant's automation row, falling back to factory defaults when
 * no row has been seeded yet (new tenant before they opened the settings
 * page). This is read-only — it never writes so it's safe to call in
 * create/update/delete hot paths.
 */
export async function loadContactAutomation(
  ctx: HasTenantContext
): Promise<ContactAutomationFlags> {
  const row = await ctx.prismaWithTenant.contactAutomationSetting.findUnique({
    where: { tenantId: ctx.tenant.tenantId },
  });

  if (!row) return { ...AUTOMATION_FACTORY_DEFAULTS };

  return {
    autoMergeOnExactEmail: row.autoMergeOnExactEmail,
    notifyOnDuplicate: row.notifyOnDuplicate,
    restrictTagCreationToAdmins: row.restrictTagCreationToAdmins,
    normalizePhoneNumbers: row.normalizePhoneNumbers,
    autoCapitalizeNames: row.autoCapitalizeNames,
    preventDeleteWithOpenDeals: row.preventDeleteWithOpenDeals,
    notifyOnOwnerChange: row.notifyOnOwnerChange,
    aiDuplicateDetection: row.aiDuplicateDetection,
    aiEnrichment: row.aiEnrichment,
    aiTagSuggestions: row.aiTagSuggestions,
    aiInsightGeneration: row.aiInsightGeneration,
    aiAutoReplyDrafting: row.aiAutoReplyDrafting,
  };
}

// ─── Hygiene transforms ─────────────────────────────────────────────────────

/**
 * Normalize a phone number string toward E.164 when the tenant has the
 * "normalize phone numbers" toggle enabled. This is deliberately a
 * conservative implementation — it keeps a leading `+`, strips everything
 * that isn't a digit, and rejects empty results. Sophisticated parsing
 * (region inference, libphonenumber) is a separate follow-up.
 */
export function normalizePhone(
  raw: string | null | undefined,
  flags: Pick<ContactAutomationFlags, 'normalizePhoneNumbers'>
): string | null {
  if (!raw) return raw ?? null;
  if (!flags.normalizePhoneNumbers) return raw;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  const hadPlus = trimmed.startsWith('+');
  const digits = trimmed.replace(/\D+/g, '');
  if (!digits) return trimmed; // give up rather than silently wipe

  return hadPlus ? `+${digits}` : digits;
}

/**
 * Title-case a person-name-ish string on word boundaries when the tenant has
 * the "auto-capitalize names" toggle enabled. Preserves interior punctuation
 * so names like "O'Neil" or "Jean-Luc" keep their shape.
 */
export function capitalizeName(
  raw: string | null | undefined,
  flags: Pick<ContactAutomationFlags, 'autoCapitalizeNames'>
): string | null | undefined {
  if (raw == null) return raw;
  if (!flags.autoCapitalizeNames) return raw;

  const trimmed = raw.trim();
  if (!trimmed) return trimmed;

  // Split on whitespace, keep internal word characters as-is aside from the
  // first alpha character of each whitespace-separated token.
  return trimmed
    .split(/(\s+)/)
    .map((chunk) => {
      if (!chunk || /^\s+$/.test(chunk)) return chunk;
      return chunk
        .split(/(['-])/)
        .map((sub) =>
          sub.length > 0 && /[a-zA-Z]/.test(sub[0])
            ? sub[0].toUpperCase() + sub.slice(1).toLowerCase()
            : sub
        )
        .join('');
    })
    .join('');
}

// ─── Delete-guard ───────────────────────────────────────────────────────────

interface ActiveDealCount {
  /** Open deals (not won or lost) that are live: not archived, not trashed. */
  activeOpportunities: number;
  /** Open deals that are archived: hidden from the contact page, but still in the way. */
  archivedOpenOpportunities: number;
}

/**
 * Throw PRECONDITION_FAILED if the tenant has `preventDeleteWithOpenDeals`
 * enabled and the contact has ≥1 active opportunity. "Active" = not in
 * WON or LOST stage. Caller provides the pre-computed count (so we do not
 * duplicate the Prisma query inside this helper).
 */
export function assertCanDeleteContact(
  counts: ActiveDealCount,
  flags: Pick<ContactAutomationFlags, 'preventDeleteWithOpenDeals'>
): void {
  if (!flags.preventDeleteWithOpenDeals) return;
  if (counts.activeOpportunities > 0) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: `Contact has ${counts.activeOpportunities} associated opportunities (active). Disable "Prevent delete with open deals" in Contact Settings or close/reassign the deals first.`,
    });
  }
  // Archived deals are hidden from the contact page, so say they are archived (as the account
  // delete does) rather than name deals the user cannot see.
  if (counts.archivedOpenOpportunities > 0) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: archivedOpenDealsMessage(counts.archivedOpenOpportunities, 'single'),
    });
  }
}

/**
 * Why archived open deals stop a contact's deletion, and what to do about them. The single delete
 * ignores closed deals, so closing one helps there. The bulk delete refuses a contact with any
 * deal, closed ones included, so it must not advise closing one.
 */
function archivedOpenDealsMessage(n: number, from: 'single' | 'bulk'): string {
  const deals = n === 1 ? 'deal' : 'deals';
  const them = n === 1 ? 'it' : 'them';
  const fact = `Contact has ${n} archived open ${deals}.`;
  return from === 'single'
    ? `${fact} Restore ${them}, then close or reassign ${them}, first.`
    : `${fact} Bulk delete needs a contact with no deals, open or closed: restore ${them}, then move ${them} to another contact.`;
}

/**
 * Why the bulk delete refuses each contact that has deals, by contact id. A contact whose only
 * open deals are archived is told so; a visible open deal comes first, as in the single delete.
 * One read covers the whole batch. Who is refused differs from the single delete: issue #1692.
 */
export async function bulkDeleteDealErrors(
  ctx: Pick<TenantAwareContext, 'prismaWithTenant' | 'tenant'>,
  contacts: Array<{ id: string; _count: { opportunities: number } }>
): Promise<Map<string, string>> {
  const blocked = contacts.filter((c) => c._count.opportunities > 0);
  if (blocked.length === 0) return new Map();

  const openDeals = await ctx.prismaWithTenant.opportunity.findMany({
    where: {
      contactId: { in: blocked.map((c) => c.id) },
      tenantId: ctx.tenant.tenantId,
      stage: { notIn: ['CLOSED_WON', 'CLOSED_LOST'] },
      deletedAt: null,
    },
    select: { contactId: true, archivedAt: true },
  });

  return new Map(
    blocked.map(({ id, _count }) => {
      const open = openDeals.filter((deal) => deal.contactId === id);
      const onlyArchived = open.length > 0 && open.every((deal) => deal.archivedAt !== null);
      return [
        id,
        onlyArchived
          ? archivedOpenDealsMessage(open.length, 'bulk')
          : `Contact has ${_count.opportunities} opportunities`,
      ];
    })
  );
}

// ─── Required-fields enforcement ────────────────────────────────────────────

export type ContactFieldKey = 'email' | 'phone' | 'company' | 'jobTitle' | 'ownerId';

/** Snapshot of a Contact create/update payload restricted to fields that can
 *  be marked required in the settings page. */
export interface ContactRequiredFieldPayload {
  email?: string | null | undefined;
  phone?: string | null | undefined;
  company?: string | null | undefined;
  jobTitle?: string | null | undefined;
  ownerId?: string | null | undefined;
}

/**
 * Load the tenant's list of required contact fields. Returns only the
 * fieldKeys that are actively required; missing rows mean "not required".
 */
export async function loadRequiredContactFields(
  ctx: HasTenantContext
): Promise<Set<ContactFieldKey>> {
  const rows =
    (await ctx.prismaWithTenant.contactRequiredField.findMany({
      where: { tenantId: ctx.tenant.tenantId, isRequired: true },
    })) ?? [];
  const known: ContactFieldKey[] = ['email', 'phone', 'company', 'jobTitle', 'ownerId'];
  const whitelist = new Set<ContactFieldKey>(known);
  return new Set(
    rows
      .map((r) => r.fieldKey as ContactFieldKey)
      .filter((k): k is ContactFieldKey => whitelist.has(k))
  );
}

function isMissing(value: string | null | undefined): boolean {
  return value == null || (typeof value === 'string' && value.trim() === '');
}

/**
 * Assert that every required field on the tenant's policy is present and
 * non-empty in the payload. Throws a single BAD_REQUEST with the list of
 * missing fields so the UI can render all of them at once.
 *
 * For UPDATE calls, pass only the fields the user is actually changing —
 * this helper only flags fields that appear in the payload but are blank;
 * it never flags fields the user chose not to touch.
 */
export function assertRequiredContactFields(
  payload: ContactRequiredFieldPayload,
  required: Set<ContactFieldKey>,
  mode: 'create' | 'update'
): void {
  const missing: ContactFieldKey[] = [];
  for (const field of required) {
    const value = payload[field];
    if (mode === 'create') {
      if (isMissing(value)) missing.push(field);
      continue;
    }
    // update-mode: only flag when the caller is EXPLICITLY clearing the
    // field (sending '', null). Skipping the field entirely — or sending
    // `undefined` — means "don't touch it" and must never throw.
    const hasOwn = Object.prototype.hasOwnProperty.call(payload, field);
    if (!hasOwn) continue;
    if (value === undefined) continue;
    if (isMissing(value)) missing.push(field);
  }

  if (missing.length === 0) return;
  throw new TRPCError({
    code: 'BAD_REQUEST',
    message: `Required field(s) missing per tenant policy: ${missing.join(', ')}. Update the contact, or relax the policy in Contact Settings → Required Fields.`,
  });
}

/**
 * Contact field values → the required-field payload keyed by the tenant policy
 * keys. The `jobTitle` policy key reads the `title` field: contacts have no
 * `jobTitle` field, so a "job title required" rule used to block every create
 * and never fire on update (PG-205 B14). Only fields present in `values` are
 * carried, so update mode keeps its "untouched field is never flagged" rule.
 */
export function toContactRequiredFieldPayload(
  values: Partial<
    Record<(typeof CONTACT_POLICY_FIELD_TO_COLUMN)[ContactFieldKey], string | null | undefined>
  >
): ContactRequiredFieldPayload {
  const payload: ContactRequiredFieldPayload = {};
  for (const [policyKey, column] of Object.entries(CONTACT_POLICY_FIELD_TO_COLUMN) as Array<
    [ContactFieldKey, (typeof CONTACT_POLICY_FIELD_TO_COLUMN)[ContactFieldKey]]
  >) {
    if (Object.prototype.hasOwnProperty.call(values, column)) payload[policyKey] = values[column];
  }
  return payload;
}

// ─── Admin-only tag creation ────────────────────────────────────────────────

interface UserRoleContext {
  user?: { role?: string | null } | null;
}

// ─── Owner-change notification helper ───────────────────────────────────────

/**
 * Arguments for notifying both parties when a contact changes owner.
 * Caller is responsible for computing `previousOwnerId`/`nextOwnerId`
 * (usually by reading the contact row before + after the update).
 */
export interface OwnerChangeNotification {
  tenantId: string;
  contactId: string;
  contactName: string;
  previousOwnerId: string;
  nextOwnerId: string;
  actingUserId: string;
}

type NotificationCreator = (args: {
  userId: string;
  tenantId: string;
  type: 'contact_reassigned';
  title: string;
  body: string;
  priority?: 'high' | 'normal' | 'low';
  entityType?: string;
  entityId?: string;
  entityName?: string;
  actionUrl?: string;
}) => Promise<unknown>;

/**
 * Emit "contact_reassigned" notifications to both the previous and the
 * next owner when the `notifyOnOwnerChange` flag is on. Callers pass in
 * the bound notification-creator so we don't take an import-time
 * dependency on the notifications module (keeps the helper unit-testable).
 *
 * Wiring: once a contact-reassign endpoint is added (see
 * FOLLOWUP-PG-182-OWNER), invoke this helper after the owner update with
 * the real `createNotification` from
 * `apps/api/src/modules/notifications/notifications.router.ts`.
 */
export async function notifyContactReassignment(
  args: OwnerChangeNotification,
  flags: Pick<ContactAutomationFlags, 'notifyOnOwnerChange'>,
  createNotification: NotificationCreator
): Promise<void> {
  if (!flags.notifyOnOwnerChange) return;
  if (args.previousOwnerId === args.nextOwnerId) return;

  const commonPayload = {
    tenantId: args.tenantId,
    type: 'contact_reassigned' as const,
    entityType: 'contact',
    entityId: args.contactId,
    entityName: args.contactName,
    actionUrl: `/contacts/${args.contactId}`,
    priority: 'normal' as const,
  };

  await Promise.all([
    createNotification({
      ...commonPayload,
      userId: args.previousOwnerId,
      title: `Contact reassigned: ${args.contactName}`,
      body: `You are no longer the owner of ${args.contactName}. Handover to the new owner if needed.`,
    }),
    createNotification({
      ...commonPayload,
      userId: args.nextOwnerId,
      title: `You now own: ${args.contactName}`,
      body: `A contact was assigned to you. Review recent activity before reaching out.`,
    }),
  ]);
}

/**
 * Enforce the `restrictTagCreationToAdmins` toggle on the
 * contactSettings.tags.create procedure.
 */
export function assertCanCreateTag(
  ctx: UserRoleContext,
  flags: Pick<ContactAutomationFlags, 'restrictTagCreationToAdmins'>
): void {
  if (!flags.restrictTagCreationToAdmins) return;
  const role = ctx.user?.role ?? '';
  if (role === 'ADMIN' || role === 'OWNER') return;

  throw new TRPCError({
    code: 'FORBIDDEN',
    message:
      'Tag creation is restricted to workspace admins. Ask an admin to create the tag or disable "Restrict tag creation to admins" in Contact Settings.',
  });
}
