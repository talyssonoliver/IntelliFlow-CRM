import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildRule,
  validateConfig as validateRules,
} from '../observability/apply-grafana-alert-rules.mjs';
import { validateConfig as validateDashboard } from '../observability/apply-grafana-dashboard.mjs';

// IFC-204: the activity feed latency alert and its dashboard panel. Both read the
// `activity_feed.procedure` records apps/api logs (queryDurationMs, in milliseconds).
const CLOUD = join(__dirname, '../../../infra/monitoring/grafana/cloud');
const RULES = JSON.parse(readFileSync(join(CLOUD, 'alert-rules.json'), 'utf8'));
const DASHBOARD = JSON.parse(readFileSync(join(CLOUD, 'dashboard-production.json'), 'utf8'));

const RULE_UID = 'ifc204-activity-feed-p95';
const STREAM = '{service_name=~"api|intelliflow-api"}';

type Target = { refId: string; expr: string; datasource: { uid: string; type?: string } };
type Panel = {
  title: string;
  description?: string;
  targets: Target[];
  fieldConfig?: {
    defaults?: { unit?: string; thresholds?: { steps: { value: number | null }[] } };
  };
};

describe('activity feed p95 alert rule', () => {
  const rule = RULES.rules.find((r: { uid: string }) => r.uid === RULE_UID);

  it('exists, and the whole rules file stays valid', () => {
    expect(rule).toBeDefined();
    expect(validateRules(RULES)).toEqual([]);
  });

  it('fires when the p95 of queryDurationMs is above 500 ms', () => {
    expect(rule).toMatchObject({ operator: 'gt', threshold: 500 });
    expect(rule.expr).toContain('quantile_over_time(0.95');
    expect(rule.expr).toContain('unwrap queryDurationMs');
    expect(rule.expr).toContain('event="activity_feed.procedure"');
  });

  it('reads the api logs on the Loki datasource', () => {
    expect(rule.datasourceUid).toBe('grafanacloud-logs');
    expect(rule.selector).toBe(STREAM);
    expect(rule.expr).toContain(STREAM);
    const built = buildRule(rule, RULES);
    expect(built.data[0].datasourceUid).toBe('grafanacloud-logs');
  });

  it('waits ten minutes, stays quiet without data and does not need live series yet', () => {
    // The log record exists only after the first deploy of IFC-204, so a series check would fail.
    expect(rule).toMatchObject({ for: '10m', noData: 'OK', requireSeries: false });
    expect(rule.severity).toBe('medium');
    expect(rule.summary).toContain('500 ms');
  });

  it('is built in the same style as its neighbours (why, summary, severity)', () => {
    for (const key of ['uid', 'title', 'expr', 'selector', 'summary', 'severity']) {
      expect(typeof rule[key], key).toBe('string');
    }
    expect(rule.why).toContain('queryDurationMs');
  });
});

describe('activity feed dashboard panel', () => {
  const panel = (DASHBOARD.dashboard.panels as Panel[]).find((p) =>
    p.title.startsWith('Activity feed')
  ) as Panel;

  it('exists and the dashboard stays valid', () => {
    expect(panel).toBeDefined();
    expect(validateDashboard(DASHBOARD)).toEqual([]);
  });

  it('plots the p95 and p50 of queryDurationMs per procedure from the api logs', () => {
    const [p95, p50] = panel.targets;
    expect(p95.datasource).toEqual({ type: 'loki', uid: 'grafanacloud-logs' });
    expect(p95.expr).toContain('quantile_over_time(0.95');
    expect(p95.expr).toContain('by (procedure)');
    expect(p50.expr).toContain('quantile_over_time(0.5');
    for (const t of panel.targets) {
      expect(t.expr).toContain(STREAM);
      expect(t.expr).toContain('unwrap queryDurationMs');
      expect(t.expr).toContain('[$__interval]');
    }
  });

  it('shows milliseconds with the 500 ms alert threshold marked', () => {
    expect(panel.fieldConfig?.defaults?.unit).toBe('ms');
    const steps = panel.fieldConfig?.defaults?.thresholds?.steps.map((s) => s.value);
    expect(steps).toEqual([null, 500]);
    expect(panel.description).toContain(RULE_UID);
  });

  it('uses the same event and field as the alert rule', () => {
    const rule = RULES.rules.find((r: { uid: string }) => r.uid === RULE_UID);
    for (const t of panel.targets) {
      expect(t.expr).toContain('event="activity_feed.procedure"');
      expect(rule.expr).toContain('event="activity_feed.procedure"');
    }
  });
});
