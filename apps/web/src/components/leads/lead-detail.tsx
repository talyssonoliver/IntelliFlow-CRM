'use client';

import Link from 'next/link';
import { Card } from '@intelliflow/ui';
import { EntityHoverCard } from '@/components/shared/entity-hover-card';
import { AppAvatar } from '@/components/shared/app-avatar';
import { ContactMapPreview } from '@/components/contacts/ContactMapPreview';
import {
  formatEstimatedValue,
  isSameName,
  leadDisplayName,
  leadWebsite,
  openRateLabel,
  visibleTags,
} from '@/lib/leads/lead-format';
import {
  FEW_SIGNALS_LABEL,
  FEW_SIGNALS_TITLE,
  LOW_CONFIDENCE_LABEL,
  LOW_CONFIDENCE_TITLE,
  leadScoreDisplay,
} from '@/lib/leads/score-display';
import { useTenantCurrency } from '@/lib/format/useTenantCurrency';

/** #1218: the profile card's score, or "Not scored" when no real AI score exists. */
function ProfileScoreValue({
  score,
  scoringStatus,
  scoreConfidence,
}: Readonly<{
  score: number;
  scoringStatus?: string | null;
  scoreConfidence?: number | null;
}>) {
  const display = leadScoreDisplay(score, scoringStatus, scoreConfidence);
  if (display.kind === 'not-scored') {
    return (
      <p className="text-lg font-bold text-slate-500 dark:text-slate-400" title={display.title}>
        {display.label}
      </p>
    );
  }
  return (
    <p className="text-lg font-bold text-slate-900 dark:text-white">
      {display.score}
      {display.flag === 'low-confidence' && (
        <span
          className="ml-1 text-xs font-normal text-red-600 dark:text-red-400"
          title={LOW_CONFIDENCE_TITLE}
        >
          {LOW_CONFIDENCE_LABEL}
        </span>
      )}
      {display.flag === 'few-signals' && (
        <span
          className="ml-1 text-xs font-normal text-slate-500 dark:text-slate-400"
          title={FEW_SIGNALS_TITLE}
        >
          {FEW_SIGNALS_LABEL}
          <span className="sr-only">. {FEW_SIGNALS_TITLE}</span>
        </span>
      )}
    </p>
  );
}

/**
 * Lead 360 details — identity, contact info, status/source/temperature badges,
 * key metrics and owner card. Extracted verbatim from
 * `app/leads/[id]/page.tsx` (PG-061), mirroring the `accounts/AccountDetail.tsx`
 * sibling convention. Pure presentational; behaviour-preserving.
 */

// ─── Lead enums (UI-facing) ────────────────────────────────────────────────
// Mirrors the Prisma `LeadStatus` enum (packages/db/prisma/schema.prisma) — the
// lead.getById endpoint returns the raw row without response-schema narrowing,
// so every persisted status must have a badge (incl. DISQUALIFIED / ARCHIVED).
export type LeadStatus =
  | 'NEW'
  | 'CONTACTED'
  | 'QUALIFIED'
  | 'NEGOTIATING'
  | 'UNQUALIFIED'
  | 'DISQUALIFIED'
  | 'CONVERTED'
  | 'LOST'
  | 'ARCHIVED';
export type LeadSource =
  | 'WEBSITE'
  | 'REFERRAL'
  | 'SOCIAL'
  | 'EMAIL'
  | 'COLD_CALL'
  | 'EVENT'
  | 'OTHER'
  | 'BOOKING'; // PG-203: created by the public booking page
export type LeadTemperature = 'hot' | 'warm' | 'cold';

// ─── Badges ─────────────────────────────────────────────────────────────────

// Lead Status Badge Component
export function LeadStatusBadge({ status }: Readonly<{ status: LeadStatus }>) {
  const statusConfig: Record<LeadStatus, { label: string; className: string }> = {
    NEW: {
      label: 'New Lead',
      className:
        'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-900/30 dark:text-blue-400 dark:border-blue-800',
    },
    CONTACTED: {
      label: 'Contacted',
      className:
        'bg-purple-50 text-purple-700 border-purple-200 dark:bg-purple-900/30 dark:text-purple-400 dark:border-purple-800',
    },
    QUALIFIED: {
      label: 'Qualified',
      className:
        'bg-green-50 text-green-700 border-green-200 dark:bg-green-900/30 dark:text-green-400 dark:border-green-800',
    },
    NEGOTIATING: {
      label: 'Negotiating',
      className:
        'bg-yellow-50 text-yellow-700 border-yellow-200 dark:bg-yellow-900/30 dark:text-yellow-400 dark:border-yellow-800',
    },
    UNQUALIFIED: {
      label: 'Unqualified',
      className:
        'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700',
    },
    DISQUALIFIED: {
      label: 'Disqualified',
      className:
        'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-900/30 dark:text-rose-400 dark:border-rose-800',
    },
    CONVERTED: {
      label: 'Converted',
      className:
        'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-900/30 dark:text-emerald-400 dark:border-emerald-800',
    },
    LOST: {
      label: 'Lost',
      className:
        'bg-red-50 text-red-700 border-red-200 dark:bg-red-900/30 dark:text-red-400 dark:border-red-800',
    },
    ARCHIVED: {
      label: 'Archived',
      className:
        'bg-slate-100 text-slate-500 border-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:border-slate-700',
    },
  };

  const config = statusConfig[status];
  return (
    <span
      className={`inline-flex items-center px-2 py-1 rounded border text-xs font-semibold ${config.className}`}
    >
      {config.label}
    </span>
  );
}

// Temperature Badge Component
export function TemperatureBadge({ temperature }: Readonly<{ temperature: LeadTemperature }>) {
  const config: Record<LeadTemperature, { label: string; className: string }> = {
    hot: {
      label: 'Hot',
      className: 'bg-red-50 text-red-700 border-red-200 dark:bg-red-900/30 dark:text-red-400',
    },
    warm: {
      label: 'Warm',
      className:
        'bg-orange-50 text-orange-700 border-orange-200 dark:bg-orange-900/30 dark:text-orange-400',
    },
    cold: {
      label: 'Cold',
      className: 'bg-cyan-50 text-cyan-700 border-cyan-200 dark:bg-cyan-900/30 dark:text-cyan-400',
    },
  };

  return (
    <span
      className={`inline-flex items-center px-2 py-1 rounded border text-xs font-semibold ${config[temperature].className}`}
    >
      {config[temperature].label}
    </span>
  );
}

// Source Badge Component
export function SourceBadge({ source }: Readonly<{ source: LeadSource }>) {
  const sourceConfig: Record<LeadSource, { label: string; className: string }> = {
    WEBSITE: { label: 'Website', className: 'bg-blue-50 text-blue-700 border-blue-200' },
    REFERRAL: { label: 'Referral', className: 'bg-green-50 text-green-700 border-green-200' },
    SOCIAL: { label: 'Social', className: 'bg-purple-50 text-purple-700 border-purple-200' },
    EMAIL: { label: 'Email', className: 'bg-orange-50 text-orange-700 border-orange-200' },
    COLD_CALL: { label: 'Cold Call', className: 'bg-slate-100 text-slate-700 border-slate-200' },
    EVENT: { label: 'Event', className: 'bg-pink-50 text-pink-700 border-pink-200' },
    OTHER: { label: 'Other', className: 'bg-slate-100 text-slate-600 border-slate-200' },
    BOOKING: { label: 'Booking', className: 'bg-teal-50 text-teal-700 border-teal-200' },
  };

  const config = sourceConfig[source];
  return (
    <span
      className={`inline-flex items-center px-2 py-0.5 rounded border text-xs font-medium ${config.className}`}
    >
      {config.label}
    </span>
  );
}

// ─── Profile data types ──────────────────────────────────────────────────────

export interface LeadProfileData {
  id: string;
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  company: string;
  title: string;
  location: string;
  website: string;
  status: LeadStatus;
  source: LeadSource;
  score: number;
  /** #1218: whether `score` is a real AI score (NONE / FAILED show as not scored). */
  scoringStatus?: string | null;
  /** 0 to 1 when the API supplies it; decides the score flag band. */
  scoreConfidence?: number | null;
  temperature: LeadTemperature;
  createdAt: string | Date;
  lastContactedAt: string | Date;
  avatarUrl: string | null;
  estimatedValue: number;
  tags: string[];
  owner: { name: string; title: string; avatarUrl: string | null };
  accountId?: string | null;
  account?: { id: string; name: string } | null;
}

export interface LeadMetrics {
  estimatedValue: number;
  emailsSent: number;
  emailsOpened: number;
  meetings: number;
  touchpoints: number;
}

// ─── Profile / owner cards ───────────────────────────────────────────────────

/**
 * The profile card's name, title and company. A lead named after its company shows the name once,
 * not again as the company line; when that company is a linked account the name itself is the link
 * to the account, so the way to the account is not lost with the duplicate line.
 */
function LeadProfileTitle({ lead }: Readonly<{ lead: LeadProfileData }>) {
  const name = leadDisplayName(lead);
  const accountHref = lead.accountId && lead.account ? `/accounts/${lead.accountId}` : null;
  const nameIsCompany = isSameName(lead.company, name);
  return (
    <>
      <h2 className="text-xl font-bold text-slate-900 dark:text-white">
        {nameIsCompany && accountHref ? (
          <Link href={accountHref} className="hover:underline">
            {name}
          </Link>
        ) : (
          name
        )}
      </h2>
      <p className="text-slate-500 dark:text-slate-400 text-sm font-medium">{lead.title}</p>
      {lead.company && !nameIsCompany && (
        <div className="flex items-center gap-1 text-[#2a78f6] text-sm font-medium mt-1">
          <span aria-hidden="true" className="material-symbols-outlined !text-sm">
            domain
          </span>
          {accountHref ? (
            <Link href={accountHref} className="hover:underline">
              {lead.company}
            </Link>
          ) : (
            <span>{lead.company}</span>
          )}
        </div>
      )}
    </>
  );
}
export function LeadProfileCard({
  lead,
  leadMetrics,
}: {
  lead: LeadProfileData;
  leadMetrics: LeadMetrics;
}) {
  const currency = useTenantCurrency();
  return (
    <Card className="overflow-hidden">
      <div className="h-24 bg-gradient-to-r from-blue-100 to-indigo-50 dark:from-slate-800 dark:to-slate-800" />
      <div className="px-5 pb-6 relative">
        <div className="relative -mt-10 mb-3">
          <AppAvatar
            name={leadDisplayName(lead)}
            src={lead.avatarUrl}
            className="w-20 h-20 border-4 border-white dark:border-slate-900 shadow-sm"
            fallbackClassName="text-2xl font-bold text-slate-500 bg-slate-200 dark:bg-slate-700"
          />
        </div>
        <div className="mb-4">
          <LeadProfileTitle lead={lead} />
        </div>
        <div className="flex flex-wrap gap-2 mb-6">
          <LeadStatusBadge status={lead.status} />
          <TemperatureBadge temperature={lead.temperature} />
          {visibleTags(lead.tags).map((tag) => (
            <span
              key={tag}
              className="px-2 py-1 rounded bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300 text-xs font-medium"
            >
              {tag}
            </span>
          ))}
        </div>
        <div className="space-y-4">
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="material-symbols-outlined text-slate-400 !text-[20px] mt-0.5"
            >
              mail
            </span>
            <div className="flex flex-col">
              <span className="text-xs text-slate-400 uppercase font-semibold">Email</span>
              <EntityHoverCard email={lead.email} displayName={leadDisplayName(lead)}>
                <Link
                  href={`/email/compose?to=${encodeURIComponent(lead.email)}`}
                  className="text-sm text-slate-700 dark:text-slate-300 hover:text-[#2a78f6] break-all"
                >
                  {lead.email}
                </Link>
              </EntityHoverCard>
            </div>
          </div>
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="material-symbols-outlined text-slate-400 !text-[20px] mt-0.5"
            >
              call
            </span>
            <div className="flex flex-col">
              <span className="text-xs text-slate-400 uppercase font-semibold">Phone</span>
              <a
                href={`tel:${lead.phone.replaceAll(/[^+\d]/g, '')}`}
                className="text-sm text-slate-700 dark:text-slate-300 hover:text-[#2a78f6]"
              >
                {lead.phone}
              </a>
            </div>
          </div>
          <div className="flex items-start gap-3">
            <span
              aria-hidden="true"
              className="material-symbols-outlined text-slate-400 !text-[20px] mt-0.5"
            >
              location_on
            </span>
            <div className="flex flex-col">
              <span className="text-xs text-slate-400 uppercase font-semibold">Location</span>
              <span className="text-sm text-slate-700 dark:text-slate-300">{lead.location}</span>
            </div>
          </div>
          {/* #1277: the stored address can be a full ad-tracking URL with a scheme; show the
              clean host and link without the tracking parameters, or no row at all. */}
          {leadWebsite(lead.website) && (
            <div className="flex items-start gap-3">
              <span
                aria-hidden="true"
                className="material-symbols-outlined text-slate-400 !text-[20px] mt-0.5"
              >
                language
              </span>
              <div className="flex flex-col">
                <span className="text-xs text-slate-400 uppercase font-semibold">Website</span>
                <a
                  href={leadWebsite(lead.website)?.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  aria-label={`${leadWebsite(lead.website)?.label} (opens in new tab)`}
                  className="text-sm text-[#2a78f6] hover:underline break-all"
                >
                  {leadWebsite(lead.website)?.label}
                </a>
              </div>
            </div>
          )}
        </div>
        {/* Metrics Grid */}
        <div className="grid grid-cols-2 gap-3 mt-6 pt-4 border-t border-slate-200 dark:border-slate-700">
          <div className="text-center p-2 bg-slate-50 dark:bg-slate-800 rounded-lg">
            {/* 0 is the unset default, not a valuation: offer to add one instead of "£0" or a dash
                (MVP-003). The link opens the edit form focused on the value field. */}
            {leadMetrics.estimatedValue > 0 ? (
              <p className="text-lg font-bold text-slate-900 dark:text-white">
                {formatEstimatedValue(leadMetrics.estimatedValue, currency)}
              </p>
            ) : (
              <Link
                href={`/leads/${lead.id}/edit#estimatedValue`}
                className="block text-base font-semibold text-[#2a78f6] hover:underline leading-7"
              >
                Add value
              </Link>
            )}
            <p className="text-xs text-slate-500">Est. Value</p>
          </div>
          <div className="text-center p-2 bg-slate-50 dark:bg-slate-800 rounded-lg">
            <ProfileScoreValue
              score={lead.score}
              scoringStatus={lead.scoringStatus}
              scoreConfidence={lead.scoreConfidence}
            />
            <p className="text-xs text-slate-500">Lead Score</p>
          </div>
          <div className="text-center p-2 bg-slate-50 dark:bg-slate-800 rounded-lg">
            {/* "—" until the CRM has sent a tracked email; 0% only when sends went unopened. */}
            <p
              className="text-lg font-bold text-slate-900 dark:text-white"
              data-testid="lead-open-rate"
            >
              {openRateLabel(leadMetrics.emailsSent, leadMetrics.emailsOpened)}
            </p>
            <p className="text-xs text-slate-500">Open Rate</p>
          </div>
          <div className="text-center p-2 bg-slate-50 dark:bg-slate-800 rounded-lg">
            <p className="text-lg font-bold text-slate-900 dark:text-white">
              {leadMetrics.touchpoints}
            </p>
            <p className="text-xs text-slate-500">Touchpoints</p>
          </div>
        </div>
      </div>
      {/* UI-026: the same map preview as Contact 360; disabled when there is no location. */}
      <ContactMapPreview location={lead.location} />
    </Card>
  );
}

export function LeadOwnerCard({
  owner,
}: {
  owner: { name: string; title: string; avatarUrl: string | null };
}) {
  return (
    <Card className="p-5">
      <h3 className="text-sm font-bold text-slate-900 dark:text-white uppercase mb-3 tracking-wider">
        Lead Owner
      </h3>
      <div className="flex items-center gap-3">
        <AppAvatar
          name={owner.name}
          src={owner.avatarUrl}
          className="w-10 h-10"
          fallbackClassName="text-sm font-bold bg-slate-200 dark:bg-slate-700"
        />
        <div>
          <p className="text-sm font-bold text-slate-900 dark:text-white">{owner.name}</p>
          <p className="text-xs text-slate-500">{owner.title}</p>
        </div>
      </div>
    </Card>
  );
}

/**
 * Lead 360 left sidebar — profile card + owner card. Named `LeadDetail` per the
 * PG-061 artifact contract (was `LeadLeftSidebar` inline in the page).
 */
export function LeadDetail({
  lead,
  leadMetrics,
}: {
  lead: LeadProfileData;
  leadMetrics: LeadMetrics;
}) {
  return (
    <aside aria-label="Lead profile" className="lg:col-span-3 flex flex-col gap-6">
      <LeadProfileCard lead={lead} leadMetrics={leadMetrics} />
      <LeadOwnerCard owner={lead.owner} />
    </aside>
  );
}
