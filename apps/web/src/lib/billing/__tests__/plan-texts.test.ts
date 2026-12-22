import { describe, expect, it } from 'vitest';
import pricingData from '@/data/pricing-data.json';
import { PLANS } from '../stripe-portal';

/** What the plan cards in Billing say must be what the pricing page says (#1697). */
const compared = pricingData.comparisonFeatures.flatMap<{ name: string }>(
  ({ features }) => features
);
const support = compared.find(({ name }) => name === 'Support Channel');
const automation = compared.find(({ name }) => name === 'Workflow Automation');

const paid = PLANS.filter(({ id }) => id !== 'starter');
const named = (planId: string, pattern: RegExp) =>
  PLANS.find(({ id }) => id === planId)?.features.filter(({ name }) => pattern.test(name)) ?? [];

describe('the plan cards agree with the pricing data', () => {
  it.each(paid.map(({ id }) => id))('%s: workflow automation is planned, not included', (id) => {
    expect(automation).toMatchObject({ [id]: 'Planned' });
    expect(named(id, /workflow automation/i)).toEqual([
      { name: 'Workflow automation (planned)', included: false },
    ]);
  });

  it.each(PLANS.map(({ id }) => id))('%s: support is by email, with no promised times', (id) => {
    expect(support).toMatchObject({ [id]: 'Email' });
    const included = named(id, /support/i).filter((feature) => feature.included);
    expect(included).toHaveLength(1);
    expect(included[0]?.name).toMatch(/email support$/i);
    expect(included[0]?.name).not.toMatch(/\d/);
  });

  it.each(PLANS.map(({ id }) => id))('%s: promises no named account contact', (id) => {
    expect(named(id, /account manager/i).filter((feature) => feature.included)).toEqual([]);
  });

  it('gives Professional the 10,000 AI predictions of the pricing data', () => {
    const tier = pricingData.tiers.find(({ id }) => id === 'professional');
    expect(tier?.features).toContain('10,000 AI predictions/month');
    expect(named('professional', /AI predictions/)).toEqual([
      { name: '10,000 AI predictions/month', included: true, limit: '10,000' },
    ]);
  });
});
