/**
 * Tests for sitemap reconciliation against filesystem reality
 * Covers: Route count regression guard, public route validation
 * AC-006, AC-007
 */
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { findPageFiles } from './test-helpers/ia-fs-helpers';

vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://test.intelliflow.com');
import { FORGOT_PASSWORD_PATH, RESET_PASSWORD_PATH } from '@/lib/auth/auth-paths';

const APP_DIR = path.resolve(__dirname, '..');
const AUTH_FLOW_PATHS = [
  FORGOT_PASSWORD_PATH,
  '/logout',
  RESET_PASSWORD_PATH,
  '/mfa',
  '/auth',
  '/verify-email',
];

/** Strip trailing slashes linearly (avoids a backtracking-prone trailing-slash regex — sonarjs S5852). */
function stripTrailingSlash(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  return value.slice(0, end);
}

/**
 * Convert an APP_DIR-relative `page.tsx` path to its route, dropping
 * `(route-group)` segments. Uses split/filter rather than `\(...\)` regexes so
 * the route-group strip is linear (sonarjs S5852). `[param]` segments are kept.
 */
function fileToRoute(rel: string): string {
  const withoutPage = rel.replace(/\/page\.tsx$/, '');
  const segments = withoutPage
    .split('/')
    .filter((seg) => !(seg.startsWith('(') && seg.endsWith(')')));
  return '/' + segments.join('/');
}

let sitemapEntries: Array<{ url: string; priority?: number }>;

beforeAll(async () => {
  const mod = await import('../sitemap');
  sitemapEntries = mod.default();
});

describe('Sitemap Reconciliation', () => {
  // TC-25
  it('total page.tsx count equals 219 (regression guard)', () => {
    // Updated by PG-186: document-settings, document-types, storage-policies moved to (list)/.
    // Net count increased by 2 from PG-182/PG-183/PG-186 work (was 205 before sprint-17).
    // 208 = 207 baseline + 3 newly-tracked under agent-approvals/logs/*, governance/quality-reports/coverage/
    //       minus 2 previously double-counted route-group duplicates reconciled in same batch.
    // Newly tracked (were gitignored): agent-approvals/logs/page.tsx,
    //   agent-approvals/logs/[id]/page.tsx, governance/quality-reports/coverage/page.tsx
    // PG-063: +1 for the new Import Leads route apps/web/src/app/leads/(list)/import/page.tsx → 209.
    // PG-181: +2 for the Help Article Editor routes
    //   settings/help-center/articles/new/page.tsx and .../[id]/edit/page.tsx → 211.
    // Aurora rebrand: +1 for the unlinked, noindex design preview preview/aurora/page.tsx → 212.
    // PG-197: +2 for accounts/(list)/new/page.tsx and accounts/[id]/edit/page.tsx → 214.
    // PG-207: +1 for the mailbox sign-in return page email/oauth/callback/page.tsx → 215.
    // PG-203: +1 for the public booking page (public)/book/[handle]/[slug]/page.tsx → 216.
    const pageFiles = findPageFiles(APP_DIR);
    // PG-203 DSAR: +4 (3 public /dsar pages, /settings/privacy-requests) → 220.
    // MVP-007: +1, the signed-in home (app/(public)/signed-in-home) → 221.
    // Workspace business type: +1, /settings/workspace → 222.
    // MVP-012: +2, Analytics Sales Reports and Pipeline Analysis (analytics/(list)/sales, /pipeline) → 224.
    // IFC-317: +1, the public Art 20(2) transfer download (public)/dsar/transfer → 225.
    // MVP-012: +1, the public survey answer page ((public)/feedback/[token]) → 226.
    // IFC-333: +1, the enquiry triage page (email/triage) → 227.
    expect(pageFiles.length).toBe(227);
  });

  // TC-26
  it('all sitemap URLs map to valid public routes', () => {
    for (const entry of sitemapEntries) {
      const pathname = new URL(entry.url).pathname;
      // All sitemap URLs should be public marketing pages — no authenticated app routes
      const isAuthRoute = [
        '/dashboard',
        '/leads',
        '/contacts',
        '/accounts',
        '/deals',
        '/tasks',
        '/calendar',
        '/email',
        '/cases',
        '/tickets',
        '/documents',
        '/analytics',
        '/agent-approvals',
        '/billing',
        '/governance',
        '/notifications',
        '/settings',
        '/profile',
        '/docs',
      ].some((prefix) => pathname.startsWith(prefix));
      expect(isAuthRoute, `${pathname} should not be an auth route`).toBe(false);
    }
  });

  // TC-27
  it('no sitemap URL contains [id] or [slug] dynamic segments', () => {
    for (const entry of sitemapEntries) {
      expect(entry.url).not.toContain('[');
      expect(entry.url).not.toContain(']');
    }
  });

  // TC-28
  it('no sitemap URL is a known auth-flow path', () => {
    for (const entry of sitemapEntries) {
      const pathname = new URL(entry.url).pathname;
      for (const flowPath of AUTH_FLOW_PATHS) {
        expect(pathname.startsWith(flowPath), `${pathname} should not start with ${flowPath}`).toBe(
          false
        );
      }
    }
  });

  // TC-29
  it('no duplicate URLs across sitemap entries', () => {
    const urls = sitemapEntries.map((e) => e.url);
    const uniqueUrls = new Set(urls);
    expect(uniqueUrls.size).toBe(urls.length);
  });

  // TC-30
  it('sitemap entry count matches expected public route count', () => {
    // 13 static + 2 blog + 5 careers + 3 LP = 23
    expect(sitemapEntries.length).toBeGreaterThanOrEqual(23);
    // Each entry should be unique and valid
    const urls = sitemapEntries.map((e) => new URL(e.url).pathname);
    const unique = new Set(urls);
    expect(unique.size).toBe(sitemapEntries.length);
  });

  // TC-31: PAGE_MAP_AND_FLOWS.md total page count matches filesystem
  it('PAGE_MAP_AND_FLOWS.md total count equals filesystem page count', () => {
    const pageMapPath = path.resolve(__dirname, '../../../../../docs/design/PAGE_MAP_AND_FLOWS.md');
    const content = fs.readFileSync(pageMapPath, 'utf-8');
    const match = content.match(/\|\s*Total Pages\s*\|\s*(\d+)\s*\|/);
    expect(match).toBeTruthy();
    const documentedCount = parseInt(match![1], 10);
    const pageFiles = findPageFiles(APP_DIR);
    const filesystemCount = pageFiles.length;

    if (documentedCount !== filesystemCount) {
      // Build actionable error: find which routes are in filesystem but not in doc
      const pageMapSectionMatch = content.match(
        /## Page Map by Category[\s\S]*?(?=\n## Authentication & Authorization)/
      );
      expect(pageMapSectionMatch).toBeTruthy();
      const pageMapSection = pageMapSectionMatch![0];
      const documentedRoutes = new Set(
        [...pageMapSection.matchAll(/\|\s*`?(\/(?:[A-Za-z0-9\-/[\]]*)?)`?\s*\|/g)].map(
          (m) => m[1] || '/'
        )
      );
      const missingFromDoc = pageFiles
        .map((f) => fileToRoute(path.relative(APP_DIR, f).replace(/\\/g, '/')))
        .filter((route) => {
          const normalized = stripTrailingSlash(route) || '/';
          return !documentedRoutes.has(normalized);
        });

      const newFromDoc = [...documentedRoutes].filter(
        (route) =>
          !pageFiles.some((f) => {
            const fileRoute = fileToRoute(path.relative(APP_DIR, f).replace(/\\/g, '/'));
            return stripTrailingSlash(fileRoute) === stripTrailingSlash(route);
          })
      );

      const details = [
        `PAGE_MAP_AND_FLOWS.md says ${documentedCount} pages, filesystem has ${filesystemCount}.`,
        missingFromDoc.length > 0
          ? `\n  Pages in filesystem but NOT in doc (add these to PAGE_MAP_AND_FLOWS.md):\n${missingFromDoc.map((r) => '    - ' + r).join('\n')}`
          : '',
        newFromDoc.length > 0
          ? `\n  Routes in doc but NOT in filesystem (remove or verify these):\n${newFromDoc
              .slice(0, 10)
              .map((r) => '    - ' + r)
              .join('\n')}`
          : '',
        `\n  Fix: Update docs/design/PAGE_MAP_AND_FLOWS.md Summary Statistics table and add/remove route entries.`,
      ]
        .filter(Boolean)
        .join('');

      expect.fail(details);
    }
  });

  // TC-32: page-registry.md total page count matches filesystem
  it('page-registry.md total count equals filesystem page count', () => {
    const registryPath = path.resolve(__dirname, '../../../../../docs/design/page-registry.md');
    const content = fs.readFileSync(registryPath, 'utf-8');
    const match = content.match(/\*\*Total Pages\*\*:\s*(\d+)/);
    expect(match).toBeTruthy();
    const documentedCount = parseInt(match![1], 10);
    const filesystemCount = findPageFiles(APP_DIR).length;

    if (documentedCount !== filesystemCount) {
      expect.fail(
        `page-registry.md says ${documentedCount} pages, filesystem has ${filesystemCount}.\n` +
          `  Fix: Update docs/design/page-registry.md header "Total Pages" ` +
          `and add/remove route entries to match filesystem.`
      );
    }
  });
});
