import { describe, it, expect } from 'vitest';
import {
  normalizeSearchTerm,
  toUtcDay,
  dedupExpiry,
  analyticsRetentionCutoff,
  SEARCH_TERM_MAX_LENGTH,
  ANALYTICS_RETENTION_DAYS,
  SEARCH_TERM_RETENTION_DAYS,
  MIN_TERM_READERS_SHOWN,
  searchTermRetentionCutoff,
  DEDUP_TTL_MS,
  ANALYTICS_WINDOWS,
  analyticsWindowStart,
  helpfulnessPercent,
  rankByHelpfulness,
} from '../help-article-analytics';

describe('analyticsWindowStart', () => {
  it('starts at UTC midnight so a 7-day window includes today', () => {
    const now = new Date('2026-12-13T15:30:00Z');
    expect(analyticsWindowStart(now, 7).toISOString()).toBe('2026-12-07T00:00:00.000Z');
  });

  it('a 1-day window starts today', () => {
    const now = new Date('2026-12-13T23:59:59Z');
    expect(analyticsWindowStart(now, 1).toISOString()).toBe('2026-12-13T00:00:00.000Z');
  });

  it('crosses month and year boundaries', () => {
    const now = new Date('2027-01-03T01:00:00Z');
    expect(analyticsWindowStart(now, 7).toISOString()).toBe('2026-12-28T00:00:00.000Z');
  });

  it('offers 7, 30 and 90 day windows, all inside retention', () => {
    expect(ANALYTICS_WINDOWS).toEqual([7, 30, 90]);
    expect(Math.max(...ANALYTICS_WINDOWS)).toBeLessThan(ANALYTICS_RETENTION_DAYS);
  });
});

describe('helpfulnessPercent', () => {
  it('rounds to a whole percent', () => {
    expect(helpfulnessPercent(2, 3)).toBe(67);
    expect(helpfulnessPercent(1, 3)).toBe(33);
  });

  it('is null when there is no feedback, never an invented 0', () => {
    expect(helpfulnessPercent(0, 0)).toBeNull();
  });
});

describe('rankByHelpfulness', () => {
  const rows = [
    { articleId: 'a', helpful: 9, total: 10 },
    { articleId: 'b', helpful: 1, total: 10 },
    { articleId: 'c', helpful: 3, total: 3 },
    { articleId: 'd', helpful: 0, total: 4 },
    { articleId: 'e', helpful: 5, total: 10 },
  ];

  it('orders best first by share helpful, then by volume', () => {
    const { top } = rankByHelpfulness(rows, 3);
    expect(top.map((r) => r.articleId)).toEqual(['c', 'a', 'e']);
    expect(top[0]).toMatchObject({ helpful: 3, notHelpful: 0, total: 3, helpfulPct: 100 });
  });

  it('orders worst first, and keeps the better half out of the worst list', () => {
    const { bottom } = rankByHelpfulness(rows, 3);
    expect(bottom.map((r) => r.articleId)).toEqual(['d', 'b']);
    expect(bottom[0]).toMatchObject({ helpful: 0, notHelpful: 4, helpfulPct: 0 });
  });

  it('breaks a tie in the worst list by the larger number of responses', () => {
    const { bottom } = rankByHelpfulness(
      [
        { articleId: 'hi', helpful: 9, total: 10 },
        { articleId: 'small', helpful: 0, total: 1 },
        { articleId: 'big', helpful: 0, total: 6 },
        { articleId: 'mid', helpful: 5, total: 5 },
      ],
      5
    );
    expect(bottom.map((r) => r.articleId)).toEqual(['big', 'small']);
  });

  it('only calls an article helpful if someone said so, and unhelpful if someone said so', () => {
    const { top, bottom } = rankByHelpfulness(
      [
        { articleId: 'allbad', helpful: 0, total: 2 },
        { articleId: 'allbad2', helpful: 0, total: 3 },
      ],
      5
    );
    expect(top).toEqual([]);
    expect(bottom.map((r) => r.articleId)).toEqual(['allbad2', 'allbad']);
  });

  it('never lists an article in both lists when there are few rows', () => {
    const { top, bottom } = rankByHelpfulness(rows.slice(0, 2), 5);
    const topIds = top.map((r) => r.articleId);
    expect(bottom.every((r) => !topIds.includes(r.articleId))).toBe(true);
    expect(top.length + bottom.length).toBe(2);
  });

  it('puts a lone article with mostly negative feedback under least helpful, not hidden', () => {
    const { top, bottom } = rankByHelpfulness([{ articleId: 'only', helpful: 1, total: 100 }], 3);
    expect(top).toEqual([]);
    expect(bottom.map((r) => r.articleId)).toEqual(['only']);
    expect(bottom[0]).toMatchObject({ helpful: 1, notHelpful: 99, helpfulPct: 1 });
  });

  it('puts a lone article with mostly positive feedback under most helpful', () => {
    const { top, bottom } = rankByHelpfulness([{ articleId: 'only', helpful: 99, total: 100 }], 3);
    expect(top.map((r) => r.articleId)).toEqual(['only']);
    expect(bottom).toEqual([]);
  });

  it('ignores rows with no feedback and returns empty lists for none', () => {
    expect(rankByHelpfulness([{ articleId: 'x', helpful: 0, total: 0 }], 5)).toEqual({
      top: [],
      bottom: [],
    });
    expect(rankByHelpfulness([], 5)).toEqual({ top: [], bottom: [] });
  });

  it('does not mutate its input', () => {
    const copy = rows.map((r) => ({ ...r }));
    rankByHelpfulness(rows, 2);
    expect(rows).toEqual(copy);
  });
});

describe('normalizeSearchTerm', () => {
  it('trims, collapses whitespace, and lowercases', () => {
    expect(normalizeSearchTerm('  How   TO   Reset  ')).toBe('how to reset');
  });

  it('returns empty string for non-string input', () => {
    expect(normalizeSearchTerm(undefined)).toBe('');
    expect(normalizeSearchTerm(null)).toBe('');
    expect(normalizeSearchTerm(42)).toBe('');
    expect(normalizeSearchTerm({})).toBe('');
  });

  it('returns empty string for whitespace-only input', () => {
    expect(normalizeSearchTerm('   ')).toBe('');
    expect(normalizeSearchTerm('')).toBe('');
  });

  it('groups case/whitespace variants to the same key', () => {
    expect(normalizeSearchTerm('Billing FAQ')).toBe(normalizeSearchTerm('  billing   faq '));
  });

  it('drops a term that holds an email address, keeping nothing of it', () => {
    expect(normalizeSearchTerm('contact john.doe@example.com about refund')).toBe('');
  });

  it('drops a term that holds a phone or card number, however it is separated', () => {
    expect(normalizeSearchTerm('call 020 7946 0958')).toBe('');
    expect(normalizeSearchTerm('card 4111 1111 1111 1111')).toBe('');
    expect(normalizeSearchTerm('4111111111111111')).toBe('');
    expect(normalizeSearchTerm('john smith 020/7946/0018')).toBe('');
    expect(normalizeSearchTerm('maria lopes 07700 900123')).toBe('');
    expect(normalizeSearchTerm('0207946x0018 smith')).toBe('');
  });

  it('drops a phone number written in other Unicode digits, full-width or Arabic-Indic', () => {
    expect(
      normalizeSearchTerm(
        'call \u0660\u0662\u0660 \u0667\u0669\u0664\u0666 \u0660\u0669\u0665\u0668'
      )
    ).toBe('');
    expect(
      normalizeSearchTerm('\uFF10\uFF12\uFF10\uFF17\uFF19\uFF14\uFF16\uFF10\uFF10\uFF11\uFF18 john')
    ).toBe('');
    expect(normalizeSearchTerm('john 020 \u0667\u0669\u0664\u0666 0018')).toBe('');
  });

  it('drops a term carrying the mask an older version of the rule left next to a name', () => {
    expect(normalizeSearchTerm('maria lopes [redacted]')).toBe('');
  });

  it('folds look-alike characters to one stored form', () => {
    expect(normalizeSearchTerm('\uFF32\uFF45\uFF46\uFF55\uFF4E\uFF44')).toBe('refund');
  });

  it('keeps short numbers that are not sensitive', () => {
    // "top 10" — a few digits are not a phone number
    expect(normalizeSearchTerm('top 10 articles')).toBe('top 10 articles');
  });

  it('truncates to the max length', () => {
    const long = 'a'.repeat(SEARCH_TERM_MAX_LENGTH + 50);
    const out = normalizeSearchTerm(long);
    expect(out.length).toBe(SEARCH_TERM_MAX_LENGTH);
  });
});

describe('toUtcDay', () => {
  it('reduces a timestamp to midnight UTC', () => {
    const d = toUtcDay(new Date('2026-07-26T14:37:22.123Z'));
    expect(d.toISOString()).toBe('2026-07-26T00:00:00.000Z');
  });

  it('buckets two times on the same UTC day equally', () => {
    const a = toUtcDay(new Date('2026-07-26T00:00:01Z'));
    const b = toUtcDay(new Date('2026-07-26T23:59:59Z'));
    expect(a.getTime()).toBe(b.getTime());
  });
});

describe('dedupExpiry', () => {
  it('adds the TTL to now', () => {
    const now = new Date('2026-07-26T10:00:00Z');
    expect(dedupExpiry(now).getTime()).toBe(now.getTime() + DEDUP_TTL_MS);
  });
});

describe('analyticsRetentionCutoff', () => {
  it('is the retention window before today (UTC, date-only)', () => {
    const now = new Date('2026-07-26T10:00:00Z');
    const cutoff = analyticsRetentionCutoff(now);
    const expected = new Date(
      Date.UTC(2026, 6, 26) - ANALYTICS_RETENTION_DAYS * 24 * 60 * 60 * 1000
    );
    expect(cutoff.getTime()).toBe(expected.getTime());
    expect(cutoff.toISOString().endsWith('T00:00:00.000Z')).toBe(true);
  });
});

describe('search term retention (personal-data minimisation)', () => {
  it('keeps terms no longer than the widest dashboard window', () => {
    expect(SEARCH_TERM_RETENTION_DAYS).toBe(Math.max(...ANALYTICS_WINDOWS));
    expect(SEARCH_TERM_RETENTION_DAYS).toBeLessThan(ANALYTICS_RETENTION_DAYS);
  });

  it('keeps exactly the days the widest dashboard window can read, no extra day', () => {
    const now = new Date('2026-12-14T10:00:00Z');
    const cutoff = searchTermRetentionCutoff(now);
    expect(cutoff.toISOString()).toBe('2026-09-16T00:00:00.000Z');
    expect(cutoff.getTime()).toBe(analyticsWindowStart(now, 90).getTime());
  });

  it('only shows a term that 3 different readers searched', () => {
    expect(MIN_TERM_READERS_SHOWN).toBe(3);
  });
});
