import { describe, it, expect } from 'vitest';
import { ACTIVE_OPPORTUNITY, activeOpportunityWhere } from '../opportunity-visibility';

describe('opportunity visibility (PG-074)', () => {
  it('keeps the caller filters and leaves archived and trashed deals out', () => {
    expect(activeOpportunityWhere({ tenantId: 't1', stage: 'PROSPECTING' })).toEqual({
      tenantId: 't1',
      stage: 'PROSPECTING',
      archivedAt: null,
      deletedAt: null,
    });
  });

  it('works with no filters and does not change its input', () => {
    expect(activeOpportunityWhere()).toEqual({ archivedAt: null, deletedAt: null });
    const where = { tenantId: 't1' };
    activeOpportunityWhere(where);
    expect(where).toEqual({ tenantId: 't1' });
  });

  it('exposes the bare filter for spreading', () => {
    expect({ tenantId: 't1', ...ACTIVE_OPPORTUNITY }).toEqual({
      tenantId: 't1',
      archivedAt: null,
      deletedAt: null,
    });
  });
});
