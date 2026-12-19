#!/usr/bin/env node
/**
 * Deploys an exact, already built image to Railway production services and proves it is running.
 *
 * Used by .github/workflows/promote-production.yml after `:latest` has moved. The services are
 * pinned to a `sha-<commit>` image, so moving `:latest` and restarting brings the OLD build back
 * while every step is green (2026-12-14 and 2026-12-19). For each service, in the order given:
 *   1. point the service's source image at `<repo>:sha-<SHA>` (the pin);
 *   2. start a deployment from that source (serviceInstanceDeployV2; serviceInstanceRedeploy would
 *      reuse the previous deployment's image);
 *   3. wait for THAT deployment to succeed, and fail unless its image digest is the digest the
 *      promotion resolved and checked.
 * It stops at the first failure: a service after it keeps the version it has.
 *
 * Usage (CI):
 *   RAILWAY_API_TOKEN=... RAILWAY_PROJECT_ID=... PLAN='[{"service","repo","digest"}]' SHA=<40-hex> \
 *     node scripts/ops/railway-deploy-image.mjs --services="combined-worker api" [--verify-only]
 * --verify-only changes nothing: it compares what is running now with the plan.
 * Exit: 0 every service runs the planned digest · 1 it does not · 2 usage error.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://backboard.railway.app/graphql/v2';
const ENVIRONMENT = 'production';
const FAILED = new Set(['FAILED', 'CRASHED', 'REMOVED', 'SKIPPED']);

const INSTANCES = `query($project: String!) { project(id: $project) { environments { edges { node {
  id name serviceInstances { edges { node { serviceId serviceName source { image } } } } } } } } }`;
const PIN = `mutation($service: String!, $environment: String!, $input: ServiceInstanceUpdateInput!) {
  serviceInstanceUpdate(serviceId: $service, environmentId: $environment, input: $input) }`;
const DEPLOY = `mutation($service: String!, $environment: String!) {
  serviceInstanceDeployV2(serviceId: $service, environmentId: $environment) }`;
const DEPLOYMENT = `query($id: String!) { deployment(id: $id) { id status meta } }`;
const LIVE = `query($input: DeploymentListInput!) { deployments(input: $input, first: 10) {
  edges { node { id status meta } } } }`;

/** A GraphQL client for Railway. Error messages carry Railway's text, never the token. */
export function railwayClient(token, fetchImpl = fetch) {
  return async (query, variables) => {
    const response = await fetchImpl(API, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || !body || body.errors?.length) {
      throw new Error(`Railway: ${body?.errors?.[0]?.message ?? `HTTP ${response.status}`}`);
    }
    return body.data;
  };
}

/** Pairs each requested service with its planned image; throws when one was not promoted. */
export function targetsFor(services, plan, sha) {
  return services.map((service) => {
    const planned = plan.find((entry) => entry.service === service);
    if (!planned?.repo || !/^sha256:[0-9a-f]{64}$/.test(planned.digest ?? '')) {
      throw new Error(`${service} is not in the promotion plan, so there is no image to deploy`);
    }
    return { service, image: `${planned.repo}:sha-${sha}`, digest: planned.digest };
  });
}

/** The production instance of each target, by service name. */
async function productionInstances(query, project, targets) {
  const data = await query(INSTANCES, { project });
  const environment = data.project.environments.edges
    .map((edge) => edge.node)
    .find((node) => node.name === ENVIRONMENT);
  if (!environment) throw new Error(`the Railway project has no ${ENVIRONMENT} environment`);
  const byName = new Map(
    environment.serviceInstances.edges.map(({ node }) => [node.serviceName, node.serviceId])
  );
  return targets.map((target) => {
    const serviceId = byName.get(target.service);
    if (!serviceId) throw new Error(`${target.service} does not exist in ${ENVIRONMENT}`);
    return { ...target, serviceId, environmentId: environment.id };
  });
}

/** Throws unless the deployment runs exactly the planned digest. */
function assertDigest(target, deployment) {
  const running = deployment?.meta?.imageDigest ?? 'unknown';
  if (running !== target.digest) {
    const image = deployment?.meta?.image ?? 'an unknown image';
    throw new Error(`${target.service} runs ${image} (${running}), expected ${target.digest}`);
  }
}

async function deployAndVerify(query, target, { attempts, wait, log }) {
  const where = { service: target.serviceId, environment: target.environmentId };
  await query(PIN, { ...where, input: { source: { image: target.image } } });
  const { serviceInstanceDeployV2: id } = await query(DEPLOY, where);
  if (!id) throw new Error(`${target.service}: Railway returned no deployment to follow`);
  for (let i = 0; i < attempts; i++) {
    await wait();
    const { deployment } = await query(DEPLOYMENT, { id });
    if (deployment.status === 'SUCCESS') {
      assertDigest(target, deployment);
      log(`${target.service}: running ${target.image} (${target.digest}), deployment ${id}`);
      return;
    }
    if (FAILED.has(deployment.status)) {
      throw new Error(`${target.service}: deployment ${id} ended ${deployment.status}`);
    }
  }
  throw new Error(`${target.service}: deployment ${id} did not succeed in time`);
}

async function verifyRunning(query, project, target, log) {
  const data = await query(LIVE, {
    input: {
      projectId: project,
      environmentId: target.environmentId,
      serviceId: target.serviceId,
      status: { in: ['SUCCESS'] },
    },
  });
  assertDigest(target, data.deployments.edges[0]?.node);
  log(`${target.service}: running ${target.digest}`);
}

export async function run({
  query,
  project,
  services,
  plan,
  sha,
  verifyOnly = false,
  attempts = 40,
  wait = () => new Promise((resolve) => setTimeout(resolve, 15_000)),
  log = console.log,
}) {
  // Every name is resolved before anything changes, so a typo cannot leave a half-done deploy.
  const targets = await productionInstances(query, project, targetsFor(services, plan, sha));
  for (const target of targets) {
    if (verifyOnly) await verifyRunning(query, project, target, log);
    else await deployAndVerify(query, target, { attempts, wait, log });
  }
}

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const services = (argv.find((arg) => arg.startsWith('--services=')) ?? '')
    .slice('--services='.length)
    .split(/\s+/)
    .filter(Boolean);
  const missing = ['RAILWAY_API_TOKEN', 'RAILWAY_PROJECT_ID', 'PLAN'].filter((name) => !env[name]);
  if (missing.length || !services.length || !/^[0-9a-f]{40}$/.test(env.SHA ?? '')) {
    console.error(
      `::error::need --services, a full SHA${missing.length ? ` and ${missing.join(', ')}` : ''}`
    );
    return 2;
  }
  try {
    await run({
      query: railwayClient(env.RAILWAY_API_TOKEN),
      project: env.RAILWAY_PROJECT_ID,
      services,
      plan: JSON.parse(env.PLAN),
      sha: env.SHA,
      verifyOnly: argv.includes('--verify-only'),
      ...deps,
    });
    return 0;
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main();
}
