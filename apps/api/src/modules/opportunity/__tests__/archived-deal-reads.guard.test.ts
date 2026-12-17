/**
 * PG-074 guard: archived deals stay out of every count, list and forecast.
 *
 * An archive sweep adds the filter to the reads that exist when it is written. A query added later
 * (or merged in from main, as the forecast snapshots of #1644 were) can miss it and quietly count
 * archived deals again. This fails until each production `opportunity.findMany/count/groupBy/
 * aggregate` call either names the archive filter in its arguments (`archivedAt`,
 * `ACTIVE_OPPORTUNITY`, `activeOpportunityWhere`) or is listed below with the reason it is safe.
 * A relation read of every deal (`opportunities: true`, as in `_count: { select: { ... } }` or an
 * include) counts as an unfiltered read too: filter it with `opportunities: { where: ... }`.
 *
 * A listed file allows exactly the number of reads given. A new unfiltered read in it fails too.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ACTIVE_OPPORTUNITY } from '@intelliflow/db';

const repoRoot = resolve(__dirname, '../../../../../..');
const roots = [
  'apps/api/src',
  'apps/ai-worker/src',
  'apps/workers',
  'packages/adapters/src',
  'packages/application/src',
];

const CALL = /\bopportunity\s*\.\s*(findMany|count|groupBy|aggregate)\s*\(/g;
/** A relation read of every deal of a record: a count or include with no filter at all. */
const EVERY_RELATED_DEAL = /\bopportunities\s*:\s*true\b/g;
/** The archive filter's own field, read from the shared constant, or the helpers that apply it. */
const [ARCHIVE_FIELD] = Object.keys(ACTIVE_OPPORTUNITY);
const NAMES_ARCHIVE_FILTER = new RegExp(
  `${ARCHIVE_FIELD}|ACTIVE_OPPORTUNITY|activeOpportunityWhere`
);

/** Calls without the filter in their own arguments: how many each file has, and why it is safe. */
const ALLOWED: Record<string, { calls: number; why: string }> = {
  'apps/api/src/agent/tools/search.ts': {
    calls: 1,
    why: 'its where comes from buildOpportunityWhere, which starts from ACTIVE_OPPORTUNITY',
  },
  'apps/api/src/modules/opportunity/opportunity.router.ts': {
    calls: 10,
    why:
      'list and count use buildOpportunityWhereClause (archived: exclude by default); ' +
      'the owner groupBy and the stats where set archivedAt: null; the trash list reads deleted deals; ' +
      "bulk stage change (main's MVP-012) reads the same ids its updateMany writes, to survey new wins",
  },
  'apps/api/src/modules/account/account.router.ts': {
    calls: 1,
    why: 'the account delete guard counts every open deal, archived included, before deleting',
  },
  'apps/api/src/modules/billing/billing.router.ts': {
    calls: 1,
    why: 'plan usage counts every stored deal; an archived deal is still stored',
  },
  'apps/api/src/security/tenant-limiter.ts': {
    calls: 1,
    why: 'a resource limit counts every stored record',
  },
  'apps/ai-worker/src/lib/data-request-guard.ts': {
    calls: 2,
    why: 'resolves the deals a data request names by id; an archived deal is still personal data',
  },
  'packages/adapters/src/repositories/PrismaConversionUndoAdapter.ts': {
    calls: 1,
    why: 'an integrity check before undoing a conversion; every deal of the contact counts',
  },
  'packages/adapters/src/repositories/PrismaOpportunityRepository.ts': {
    calls: 2,
    why: 'the trash list reads deleted deals (deletedAt not null)',
  },
  'packages/adapters/src/repositories/PrismaSubjectDataRepository.ts': {
    calls: 2,
    why: 'DSAR export of one data subject must include archived deals',
  },
  'packages/adapters/src/repositories/subject-communications.ts': {
    calls: 1,
    why: 'DSAR erasure of one data subject must reach archived deals',
  },
  'packages/adapters/src/repositories/subject-stored-files.ts': {
    calls: 1,
    why: 'DSAR erasure of one data subject must reach archived deals',
  },
  'apps/api/src/modules/contact/contact.router.ts': {
    calls: 1,
    why: 'bulk delete counts every deal of each contact, archived included, before deleting it',
  },
};

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return ['__tests__', 'test', 'node_modules', 'dist', 'generated'].includes(name)
        ? []
        : files(path);
    }
    return /\.ts$/.test(name) && !/\.(test|spec)\.ts$/.test(name) ? [path] : [];
  });
}

/** The argument text of the call that starts at `start`, up to its closing parenthesis. */
function argumentsOf(source: string, openParen: number): string {
  let depth = 1;
  let i = openParen + 1;
  while (i < source.length && depth > 0) {
    if (source[i] === '(') depth++;
    else if (source[i] === ')') depth--;
    i++;
  }
  return source.slice(openParen, i);
}

function unfilteredDealReads(source: string): number {
  let count = 0;
  for (const match of source.matchAll(CALL)) {
    const openParen = (match.index ?? 0) + match[0].length - 1;
    if (!NAMES_ARCHIVE_FILTER.test(argumentsOf(source, openParen))) count++;
  }
  return count + [...source.matchAll(EVERY_RELATED_DEAL)].length;
}

describe('archived deal reads (PG-074)', () => {
  it('reads the filter from the shared constant: one field, and null means live', () => {
    expect(ACTIVE_OPPORTUNITY).toEqual({ [ARCHIVE_FIELD]: null });
  });

  it('counts a read without the filter, and not one with it', () => {
    expect(unfilteredDealReads('db.opportunity.count({ where: { tenantId } })')).toBe(1);
    expect(
      unfilteredDealReads('db.opportunity.count({ where: { tenantId, archivedAt: null } })')
    ).toBe(0);
    expect(
      unfilteredDealReads(
        'db.opportunity\n  .groupBy({ by: ["x"], where: { ...ACTIVE_OPPORTUNITY, f: g(1) } })'
      )
    ).toBe(0);
  });

  it('counts a relation count of every deal, and not a filtered one', () => {
    expect(unfilteredDealReads('_count: { select: { contacts: true, opportunities: true } }')).toBe(
      1
    );
    expect(
      unfilteredDealReads('_count: { select: { opportunities: { where: ACTIVE_OPPORTUNITY } } }')
    ).toBe(0);
  });

  it('finds every production deal read filtered for archive, or listed with its reason', () => {
    const found: Record<string, number> = {};
    for (const root of roots) {
      for (const path of files(join(repoRoot, root))) {
        const n = unfilteredDealReads(readFileSync(path, 'utf8'));
        if (n > 0) found[relative(repoRoot, path).replace(/\\/g, '/')] = n;
      }
    }
    const allowed = Object.fromEntries(Object.entries(ALLOWED).map(([f, a]) => [f, a.calls]));
    expect(found).toEqual(allowed);
  });
});
