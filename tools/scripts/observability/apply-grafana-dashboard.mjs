#!/usr/bin/env node
// Apply a dashboard as code to the Grafana Cloud stack. Two are known:
//  - production (default): infra/monitoring/grafana/cloud/dashboard-production.json,
//    uid env008-production (ENV-008-AI, ADR-087);
//  - ai-models: infra/monitoring/grafana/cloud/dashboard-ai-models.json,
//    uid ifc117-ai-models (IFC-117, ADR-088).
//
// The committed JSON is the source of truth. The dashboard has a fixed uid and
// is saved with overwrite, so a run always replaces it with the committed copy.
// The folder is not created here: the alert-rules workflow owns it, and a
// missing folder fails the run.
//
// Usage (CI: .github/workflows/grafana-dashboard.yml):
//   GRAFANA_URL=https://<stack>.grafana.net GRAFANA_SA_TOKEN=<service account token> \
//     node tools/scripts/observability/apply-grafana-dashboard.mjs [--dashboard ai-models] [--dry-run]
// The token is read from the environment only and is never printed.
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGrafanaClient, loadValidConfig, redactBody } from '../lib/grafana-provisioning.mjs';

const CLOUD_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
  'infra',
  'monitoring',
  'grafana',
  'cloud'
);
const CONFIG_PATH = join(CLOUD_DIR, 'dashboard-production.json');
const DASHBOARD_UID = 'env008-production';
const AI_CONFIG_PATH = join(CLOUD_DIR, 'dashboard-ai-models.json');
const AI_DASHBOARD_UID = 'ifc117-ai-models';
// ai-worker's own OTel instruments (IFC-117). tools/scripts/__tests__/ai-monitoring-assets.test.ts
// pins every name to a registered instrument; here only the family and the job are checked.
const AI_METRIC_PREFIX = 'intelliflow_ai_';
const AI_JOB_MATCHER = 'job=~"(.*/)?(intelliflow-)?ai-worker"';
const FOLDER_UID = 'intelliflow-prod';
// The only series production has (native histograms, no _bucket), and the only
// services that emit telemetry today. Anything else would draw an empty panel.
const ALLOWED_METRICS = new Set(['traces_spanmetrics_calls_total', 'traces_spanmetrics_latency']);
const ALLOWED_SERVICES = new Set(['api', 'ai-worker']);
const PROM_UID = 'grafanacloud-prom';
// The Loki datasources a panel may read, each with the streams it may select:
// ai-worker's logs (the combined worker logs as ai-worker), the api's logs (IFC-204: the
// activity feed records; the api logs as OTEL_SERVICE_NAME, default intelliflow-api, which
// production names api), and the alert state history.
const LOKI_STREAMS = {
  'grafanacloud-logs': ['{service_name="ai-worker"}', '{service_name=~"api|intelliflow-api"}'],
  'grafanacloud-alert-state-history': ['{from="state-history"}'],
};

/** The identifier right before each `{` in a PromQL expression: its metric names. */
function metricNames(expr) {
  const names = [];
  for (let i = expr.indexOf('{'); i !== -1; i = expr.indexOf('{', i + 1)) {
    let start = i;
    while (start > 0 && /[\w:]/.test(expr[start - 1])) start -= 1;
    if (start < i) names.push(expr.slice(start, i));
  }
  return names;
}

function checkExpr(problems, label, expr) {
  if (expr.includes('_bucket')) problems.push(`${label}: uses a _bucket series`);
  for (const metric of metricNames(expr)) {
    if (!ALLOWED_METRICS.has(metric)) problems.push(`${label}: metric ${metric} is not emitted`);
  }
  // (?<!\w): a label that merely ends in `service` (peer_service) is not it.
  const matchers = [...expr.matchAll(/(?<!\w)service(=~|!~|!=|=)"([^"]*)"/g)];
  if (matchers.length === 0) problems.push(`${label}: no service matcher`);
  for (const [, op, value] of matchers) {
    if (op === '!=' || op === '!~') {
      problems.push(`${label}: service ${op} matches services that emit nothing`);
      continue;
    }
    const values = op === '=~' ? value.split('|') : [value];
    for (const v of values) {
      if (!ALLOWED_SERVICES.has(v)) problems.push(`${label}: service ${v} emits no telemetry`);
    }
  }
}

/** Every `{...}` stream selector in a LogQL expression, in order. */
function streamSelectors(expr) {
  const selectors = [];
  for (let i = expr.indexOf('{'); i !== -1; i = expr.indexOf('{', i + 1)) {
    const end = expr.indexOf('}', i);
    if (end === -1) break;
    selectors.push(expr.slice(i, end + 1));
  }
  return selectors;
}

/** A Loki target may select only the streams its datasource is allowed (IFC-074 D8, IFC-204). */
function checkLokiExpr(problems, label, streams, expr) {
  const selectors = streamSelectors(expr);
  if (selectors.length === 0 || selectors.some((s) => !streams.includes(s)))
    problems.push(`${label}: Loki stream must be ${streams.join(' or ')}`);
}

/** Validate the dashboard file before touching the API. Returns a list of problems. */
export function validateConfig(config) {
  const problems = [];
  // Panels inside a collapsed row sit in row.panels; check those as well.
  const panels = (config.dashboard?.panels ?? []).flatMap((panel) => [
    panel,
    ...(panel.panels ?? []),
  ]);
  panels.forEach((panel, p) => {
    (panel.targets ?? []).forEach((target, t) => {
      const label = `panel ${p + 1} target ${t + 1}`;
      const uid = target.datasource?.uid ?? PROM_UID;
      if (uid === PROM_UID) checkExpr(problems, label, target.expr ?? '');
      else if (Object.hasOwn(LOKI_STREAMS, uid))
        checkLokiExpr(problems, label, LOKI_STREAMS[uid], target.expr ?? '');
      else problems.push(`${label}: datasource ${uid} is not allowed`);
    });
  });
  if (config.dashboard?.uid !== DASHBOARD_UID)
    problems.push(`dashboard.uid must be ${DASHBOARD_UID}`);
  if (config.folderUid !== FOLDER_UID) problems.push(`folderUid must be ${FOLDER_UID}`);
  return problems;
}

/** Validate the AI models dashboard: only ai-worker's own AI metrics, each scoped to its job. */
export function validateAiConfig(config) {
  const problems = [];
  const panels = (config.dashboard?.panels ?? []).flatMap((panel) => [
    panel,
    ...(panel.panels ?? []),
  ]);
  panels.forEach((panel, p) => {
    (panel.targets ?? []).forEach((target, t) => {
      const label = `panel ${p + 1} target ${t + 1}`;
      const uid = target.datasource?.uid ?? PROM_UID;
      if (uid !== PROM_UID) {
        problems.push(`${label}: datasource ${uid} is not allowed`);
        return;
      }
      const expr = target.expr ?? '';
      const metrics = metricNames(expr);
      if (metrics.length === 0) problems.push(`${label}: no metric`);
      for (const metric of metrics) {
        if (!metric.startsWith(AI_METRIC_PREFIX))
          problems.push(`${label}: metric ${metric} is not an ai-worker AI metric`);
      }
      // Every selector carries the ai-worker job matcher, not just the first one.
      const selectors = streamSelectors(expr);
      if (selectors.some((selector) => !selector.includes(AI_JOB_MATCHER)))
        problems.push(`${label}: every selector must match the ai-worker job`);
    });
  });
  if (config.dashboard?.uid !== AI_DASHBOARD_UID)
    problems.push(`dashboard.uid must be ${AI_DASHBOARD_UID}`);
  if (config.folderUid !== FOLDER_UID) problems.push(`folderUid must be ${FOLDER_UID}`);
  return problems;
}

/** The dashboards this script applies, by the name given to --dashboard. */
export const DASHBOARDS = {
  production: {
    path: CONFIG_PATH,
    validate: validateConfig,
    message: 'ENV-008-AI dashboard as code',
  },
  'ai-models': {
    path: AI_CONFIG_PATH,
    validate: validateAiConfig,
    message: 'IFC-117 dashboard as code',
  },
};

/** The dashboard named by --dashboard (production when absent); an unknown name throws. */
export function selectDashboard(argv) {
  const i = argv.indexOf('--dashboard');
  const name = i === -1 ? 'production' : argv[i + 1];
  if (!name || !Object.hasOwn(DASHBOARDS, name))
    throw new Error(`--dashboard must be one of: ${Object.keys(DASHBOARDS).join(', ')}`);
  return DASHBOARDS[name];
}

export async function run({
  env = process.env,
  argv = process.argv,
  fetchImpl = fetch,
  log = console.log,
  sleep,
} = {}) {
  const dryRun = argv.includes('--dry-run');
  const spec = selectDashboard(argv);
  const config = loadValidConfig(spec.path, spec.validate, 'dashboard file');
  const api = createGrafanaClient(env, fetchImpl, sleep);

  const folder = await api('GET', `/api/folders/${config.folderUid}`);
  if (folder.status !== 200) throw new Error(`folder ${config.folderUid}: HTTP ${folder.status}`);

  const existing = await api('GET', `/api/dashboards/uid/${config.dashboard.uid}`);
  const existed = existing.status === 200;
  if (dryRun) {
    log(
      `${config.dashboard.uid}: ${existed ? 'present (would update)' : 'missing (would create)'}`
    );
    log('dry run: writes nothing');
    return { applied: false, existed };
  }

  const res = await api('POST', '/api/dashboards/db', {
    dashboard: config.dashboard,
    folderUid: config.folderUid,
    overwrite: true,
    message: spec.message,
  });
  if (res.status >= 300)
    throw new Error(`save dashboard: HTTP ${res.status} ${redactBody(res.text)}`);
  log(`${existed ? 'updated' : 'created'} dashboard ${config.dashboard.uid}`);
  return { applied: true, existed };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  run().catch((err) => {
    console.error(`[grafana-dashboard] ${err.message}`);
    process.exit(1);
  });
}
