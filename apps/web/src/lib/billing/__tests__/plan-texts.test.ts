import { describe, expect, it } from 'vitest';
import { QUOTA_PLAN_MAP } from '@intelliflow/domain';
import pricingData from '@/data/pricing-data.json';
import helpArticles from '@/data/help-articles.json';
import { FEATURES_TOUR_CONFIG } from '@/lib/public/tour-config';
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

  // One source for the price list, the usage page and the server (QuotaRegistry).
  it.each([
    ['starter', 'STARTER'],
    ['professional', 'PROFESSIONAL'],
    ['enterprise', 'ENTERPRISE'],
  ] as const)('%s: sells the users, contacts and predictions the server allows', (id, plan) => {
    const { seats, contacts, aiActionsPerMonth } = QUOTA_PLAN_MAP[plan];
    const shown = (limit: number | null) => limit?.toLocaleString('en-GB') ?? 'Unlimited';
    const row = (name: string) => compared.find((feature) => feature.name === name);
    expect(row('Users')).toMatchObject({ [id]: shown(seats) });
    expect(row('Contacts')).toMatchObject({ [id]: shown(contacts) });

    const tier = pricingData.tiers.find((candidate) => candidate.id === id);
    const users = seats === null ? 'Unlimited users' : `Up to ${seats} users`;
    const predictions =
      aiActionsPerMonth === null
        ? 'Unlimited AI predictions'
        : `${shown(aiActionsPerMonth)} AI predictions/month`;
    expect(tier?.features).toEqual(expect.arrayContaining([users, predictions]));

    const card = PLANS.find((candidate) => candidate.id === id);
    expect(card?.maxUsers).toBe(seats);
    expect(card?.features.map(({ name }) => name)).toEqual(
      expect.arrayContaining([users, `${shown(contacts)} contacts`, predictions])
    );
    const help = new RegExp(`"${tier?.name} — ([^,]+), `).exec(JSON.stringify(helpArticles));
    expect(help?.[1]).toBe(users);
  });

  it.each(PLANS.map(({ id }) => id))('%s: support is by email, the same on every plan', (id) => {
    expect(support).toMatchObject({ [id]: 'Email' });
    const included = named(id, /support/i).filter((feature) => feature.included);
    expect(included).toHaveLength(1);
    expect(included[0]?.name).toBe('Email support');
  });

  it.each(PLANS.map(({ id }) => id))('%s: promises no named account contact', (id) => {
    expect(named(id, /account manager/i).filter((feature) => feature.included)).toEqual([]);
  });

  it('sells no custom integrations with a plan: they are by arrangement', () => {
    const tiers = pricingData.tiers.filter(({ features }) =>
      features.some((feature) => /custom integrations/i.test(feature))
    );
    expect(tiers.map(({ id }) => id)).toEqual(['custom']);
    const sold = PLANS.flatMap(({ id }) => named(id, /custom integrations/i));
    expect(sold.filter(({ included }) => included)).toEqual([]);
  });

  it('calls what the plans call planned, planned everywhere', () => {
    const explained = compared.find(({ name }) => name === 'AI Explainability');
    expect(explained).toMatchObject({ professional: 'Planned', enterprise: 'Planned' });
    expect(JSON.stringify(FEATURES_TOUR_CONFIG)).toMatch(/workflow automation \(planned\)/i);
  });

  it('gives the help pages the same storage and services', () => {
    const help = JSON.stringify(helpArticles);
    const [professional, enterprise] = ['Professional', 'Enterprise'].map(
      (name) => new RegExp(`"${name} — [^"]+`).exec(help)?.[0] ?? ''
    );
    expect(professional).toMatch(/ 5GB storage.*API access \(planned\)/);
    expect(enterprise).toMatch(/, email support/);
    expect(enterprise).not.toMatch(/dedicated|custom integrations/);
  });

  it('gives Professional the 10,000 AI predictions of the pricing data', () => {
    const tier = pricingData.tiers.find(({ id }) => id === 'professional');
    expect(tier?.features).toContain('10,000 AI predictions/month');
    expect(named('professional', /AI predictions/)).toEqual([
      { name: '10,000 AI predictions/month', included: true, limit: '10,000' },
    ]);
  });
});
