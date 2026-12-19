#!/usr/bin/env node
/**
 * Deploys exact, already built images to Railway production services and proves they are running.
 *
 * Used by .github/workflows/promote-production.yml. The services are pinned to one image, so moving
 * `:latest` and restarting brings the OLD build back while every step is green (2026-12-14 and
 * 2026-12-19). For each service, in the order given:
 *   1. point its source at `<repo>@<digest>`: a tag could be rebuilt after the gates, a digest
 *      cannot;
 *   2. start a deployment from that source (serviceInstanceDeployV2; serviceInstanceRedeploy would
 *      reuse the previous deployment's image);
 *   3. wait for THAT deployment to succeed with the planned digest.
 * At the end every service is read again: each one's newest deployment must still be the one started
 * here, up, with the planned digest. It stops at the first failure and says where each service was
 * left and which image it had before.
 *
 * Usage:
 *   RAILWAY_API_TOKEN=... RAILWAY_PROJECT_ID=... PLAN='[{"service","repo","digest"}]' \
 *     node scripts/ops/railway-deploy-image.mjs --services="combined-worker api" [--check | --verify-only]
 * --check changes nothing: the token works and every service exists (run before anything moves).
 * --verify-only changes nothing: compares what is running now with the plan.
 * Exit: 0 done · 1 it failed · 2 usage error.
 */

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const API = 'https://backboard.railway.app/graphql/v2';
const ENVIRONMENT = 'production';
const FAILED = new Set(['FAILED', 'CRASHED', 'REMOVED', 'SKIPPED']);
/** Per service. Two services and the rest of the job fit in the workflow's 30 minutes. */
const DEPLOY_LIMIT_MS = 8 * 60_000;
const POLL_MS = 10_000;

const INSTANCES = `query($project: String!) { project(id: $project) { environments { edges { node {
  id name serviceInstances { edges { node { serviceId serviceName source { image } } } } } } } } }`;
const PIN = `mutation($service: String!, $environment: String!, $input: ServiceInstanceUpdateInput!) {
  serviceInstanceUpdate(serviceId: $service, environmentId: $environment, input: $input) }`;
const DEPLOY = `mutation($service: String!, $environment: String!) {
  serviceInstanceDeployV2(serviceId: $service, environmentId: $environment) }`;
const DEPLOYMENT = `query($id: String!) { deployment(id: $id) { id status meta } }`;
const NEWEST = `query($input: DeploymentListInput!) { deployments(input: $input, first: 1) {
  edges { node { id status meta } } } }`;

/** A GraphQL client for Railway. An error keeps Railway's reason, shortened and without the token. */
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
      const reason = String(body?.errors?.[0]?.message ?? `HTTP ${response.status}`);
      throw new Error(`Railway: ${reason.replaceAll(token, '***').slice(0, 200)}`);
    }
    return body.data;
  };
}

/** Pairs each requested service with its planned image; throws when one was not promoted. */
export function targetsFor(services, plan) {
  return services.map((service) => {
    const planned = plan.find((entry) => entry.service === service);
    if (!planned?.repo || !/^sha256:[0-9a-f]{64}$/.test(planned.digest ?? '')) {
      throw new Error(`${service} is not in the promotion plan, so there is no image to deploy`);
    }
    return { service, image: `${planned.repo}@${planned.digest}`, digest: planned.digest };
  });
}

/** Each target with its Railway ids and the image its source names now. */
async function locate(query, project, targets) {
  const data = await query(INSTANCES, { project });
  const environment = data.project.environments.edges
    .map((edge) => edge.node)
    .find((node) => node.name === ENVIRONMENT);
  if (!environment) throw new Error(`the Railway project has no ${ENVIRONMENT} environment`);
  const byName = new Map(
    environment.serviceInstances.edges.map(({ node }) => [node.serviceName, node])
  );
  return targets.map((target) => {
    const node = byName.get(target.service);
    if (!node) throw new Error(`${target.service} does not exist in ${ENVIRONMENT}`);
    return {
      ...target,
      serviceId: node.serviceId,
      environmentId: environment.id,
      source: node.source?.image ?? 'no image',
    };
  });
}

/** The digest a deployment runs: Railway's own record, or the one its image names. */
function digestOf(deployment) {
  const { imageDigest, image } = deployment?.meta ?? {};
  return imageDigest ?? /@(sha256:[0-9a-f]{64})$/.exec(image ?? '')?.[1] ?? 'unknown';
}

/** Throws unless the deployment is up and runs exactly the planned digest. */
function assertRunning(target, deployment) {
  if (deployment?.status !== 'SUCCESS') {
    throw new Error(`${target.service} is ${deployment?.status ?? 'not deployed'}`);
  }
  if (digestOf(deployment) !== target.digest) {
    const image = deployment.meta?.image ?? 'an unknown image';
    throw new Error(
      `${target.service} runs ${image} (${digestOf(deployment)}), expected ${target.digest}`
    );
  }
}

async function pin(query, project, target) {
  const where = { service: target.serviceId, environment: target.environmentId };
  const input = { source: { image: target.image } };
  const { serviceInstanceUpdate: accepted } = await query(PIN, { ...where, input });
  const [now] = await locate(query, project, [target]);
  if (accepted !== true || now.source !== target.image) {
    throw new Error(`${target.service}: Railway did not accept the new image`);
  }
  const { serviceInstanceDeployV2: id } = await query(DEPLOY, where);
  if (!id) throw new Error(`${target.service}: Railway returned no deployment to follow`);
  return id;
}

async function follow(query, target, id, { limit, wait, now }) {
  const deadline = now() + limit;
  while (now() < deadline) {
    await wait();
    const { deployment } = await query(DEPLOYMENT, { id });
    if (deployment.status === 'SUCCESS') return assertRunning(target, deployment);
    if (FAILED.has(deployment.status)) {
      throw new Error(`${target.service}: deployment ${id} ended ${deployment.status}`);
    }
  }
  throw new Error(`${target.service}: deployment ${id} did not succeed in time`);
}

/** Each service's newest deployment must be up with the planned digest, and be `ids[service]` if given. */
async function verifyAll(query, project, targets, log, ids = {}) {
  for (const target of targets) {
    const data = await query(NEWEST, {
      input: {
        projectId: project,
        environmentId: target.environmentId,
        serviceId: target.serviceId,
      },
    });
    const newest = data.deployments.edges[0]?.node;
    if (ids[target.service] && newest?.id !== ids[target.service]) {
      throw new Error(`${target.service}: another deployment replaced the one started here`);
    }
    assertRunning(target, newest);
    log(`${target.service}: running ${target.digest}`);
  }
}

export async function run({
  query,
  project,
  services,
  plan,
  mode = 'deploy',
  limit = DEPLOY_LIMIT_MS,
  wait = () => new Promise((resolve) => setTimeout(resolve, POLL_MS)),
  now = Date.now,
  log = console.log,
}) {
  // Every name is resolved before anything changes, so a typo cannot leave a half-done deploy.
  const targets = await locate(query, project, targetsFor(services, plan));
  if (mode === 'verify') return verifyAll(query, project, targets, log);
  for (const target of targets) log(`${target.service}: source now ${target.source}`);
  if (mode === 'check') return undefined;

  const left = Object.fromEntries(targets.map(({ service }) => [service, 'not touched']));
  const ids = {};
  try {
    for (const target of targets) {
      left[target.service] = 'CHANGED, NOT CONFIRMED';
      ids[target.service] = await pin(query, project, target);
      await follow(query, target, ids[target.service], { limit, wait, now });
      left[target.service] = 'deployed';
    }
    await verifyAll(query, project, targets, log, ids);
  } catch (error) {
    for (const { service, source } of targets) {
      log(`left: ${service} ${left[service]}; image before this run: ${source}`);
    }
    throw error;
  }
  return undefined;
}

const MODES = { '--check': 'check', '--verify-only': 'verify' };

export async function main(argv = process.argv.slice(2), env = process.env, deps = {}) {
  const services = (argv.find((arg) => arg.startsWith('--services=')) ?? '')
    .slice('--services='.length)
    .split(/\s+/)
    .filter(Boolean);
  const missing = ['RAILWAY_API_TOKEN', 'RAILWAY_PROJECT_ID', 'PLAN'].filter((name) => !env[name]);
  if (!services.length) missing.unshift('--services (at least one)');
  if (missing.length) {
    console.error(`::error::missing ${missing.join(', ')}`);
    return 2;
  }
  try {
    await run({
      query: railwayClient(env.RAILWAY_API_TOKEN),
      project: env.RAILWAY_PROJECT_ID,
      services,
      plan: JSON.parse(env.PLAN),
      mode: MODES[argv.find((arg) => arg in MODES)] ?? 'deploy',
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
