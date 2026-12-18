import { describe, it, expect } from 'vitest';
import { createDealsSidebarConfig } from '../configs/deals';
import { dealSegmentFilter, parseDealSegment } from '@/components/deals/deal-segments';

describe('deals sidebar config (PG-074)', () => {
  const segments = createDealsSidebarConfig(() => undefined).sections.find(
    (s) => s.id === 'segments'
  );

  it('keeps the hot and stalled segments and adds Archived', () => {
    expect(segments?.items.map((i) => i.href)).toEqual([
      '/deals?segment=hot',
      '/deals?segment=stalled',
      '/deals?segment=archived',
    ]);
  });

  it('every segment link maps to a real list filter', () => {
    for (const item of segments?.items ?? []) {
      const segment = parseDealSegment(
        new URL(item.href ?? '', 'http://localhost').searchParams.get('segment')
      );
      expect(segment).not.toBeNull();
      expect(dealSegmentFilter(segment!, new Date('2026-12-12T00:00:00Z')).label).toBeTruthy();
    }
  });
});
