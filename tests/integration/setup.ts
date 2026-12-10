/**
 * Integration Test Setup for IntelliFlow CRM
 *
 * Uses testcontainers to automatically spin up PostgreSQL for integration tests.
 * Falls back to existing DATABASE_URL if containers are not available.
 *
 * FAILS LOUDLY: If the setup cannot load (Prisma client, a Node version that cannot
 * import the workspace TypeScript) or cannot connect, beforeAll throws with the Node
 * version and the required one. It never skips: a skipped integration run looks green
 * while verifying nothing (issue #1600).
 *
 * @module tests/integration/setup
 */

import { beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import path from 'node:path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { PrismaPg } from '@prisma/adapter-pg';
import { resolveTestDatabaseUrl } from './db-url-guard';
import { integrationSetupFailure, requiredNodeMajor } from './node-guard';

const execAsync = promisify(exec);

/**
 * Infrastructure availability tracking
 */
export let isInfrastructureAvailable = false;
export let infrastructureUnavailableReason = '';

/** Throws the loud failure for the current Node, naming the version the repo requires. */
function failLoudly(cause: string): never {
  throw new Error(
    integrationSetupFailure(
      cause,
      process.version,
      requiredNodeMajor(path.resolve(__dirname, '../..'))
    )
  );
}

// Lazy-loaded modules (may not be available)

let PostgreSqlContainer: any = null;

let PrismaClient: any = null;

// Try to load optional dependencies
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const testcontainers = require('@testcontainers/postgresql');
  PostgreSqlContainer = testcontainers.PostgreSqlContainer;
} catch {
  // testcontainers not available
}

try {
  // Load the client by path, as the integration tests do. '@intelliflow/db' resolved here only
  // through the NODE_PATH that pnpm's .bin/vitest shim sets, so a run launched without the shim
  // (scripts/run-coverage.js starts node_modules/vitest/vitest.mjs directly) could not find it.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const db = require('../../packages/db/generated/prisma/client');
  PrismaClient = db.PrismaClient;
  isInfrastructureAvailable = true;
} catch (error) {
  const errorMessage = error instanceof Error ? error.message : String(error);
  if (errorMessage.includes('@prisma/client')) {
    infrastructureUnavailableReason = '@prisma/client not generated. Run: pnpm run db:generate';
  } else {
    infrastructureUnavailableReason = `Failed to load database client: ${errorMessage}`;
  }
}

// Fail at import, not in beforeAll: vitest does not run beforeAll for a file whose tests are all
// skipped, which is how an unloadable setup used to report green with nothing executed.
if (!isInfrastructureAvailable) {
  failLoudly(infrastructureUnavailableReason || 'the database client could not be loaded');
}

// Prisma 7 requires a driver adapter — @prisma/adapter-pg is statically imported
// at the top (it is a first-class dependency). The legacy Prisma-5
// `datasources.db.url` constructor throws at runtime under engineType="client"
// (audit finding RACE-TEST--M1).

// Container and client state

let postgresContainer: any = null;

let testPrismaClient: any = null;
let databaseUrl: string | null = null;

/**
 * Check if Docker is available for testcontainers
 */
async function isDockerAvailable(): Promise<boolean> {
  try {
    // Bound the probe: `docker info` blocks ~2min against a wedged daemon, which
    // would hang beforeAll. Fail fast to the graceful "infra unavailable" path.
    await execAsync('docker info', { timeout: 10000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Start PostgreSQL container using testcontainers
 * Returns null if testcontainers not available
 */
async function startPostgresContainer(): Promise<string | null> {
  if (!PostgreSqlContainer) {
    console.log('⚠️  testcontainers not available, skipping container startup');
    return null;
  }

  console.log('🐳 Starting PostgreSQL container...');

  postgresContainer = await new PostgreSqlContainer('postgres:15-alpine')
    .withDatabase('intelliflow_test')
    .withUsername('test')
    .withPassword('test')
    .withExposedPorts(5432)
    .start();

  const connectionUrl = postgresContainer.getConnectionUri();
  console.log(`✅ PostgreSQL container started at ${connectionUrl}`);

  return connectionUrl;
}

/**
 * Run database migrations on the test database
 */
async function runMigrations(dbUrl: string): Promise<void> {
  console.log('📦 Running database migrations...');

  try {
    // Set DATABASE_URL for Prisma commands
    const env = { ...process.env, DATABASE_URL: dbUrl };

    // Push schema to database (faster than running migrations for tests)
    await execAsync('pnpm --filter @intelliflow/db db:push --skip-generate', { env });

    console.log('✅ Database migrations complete');
  } catch (error) {
    console.error('❌ Migration failed:', error);
    throw error;
  }
}

/**
 * Seed test database with initial data
 */
async function seedDatabase(dbUrl: string): Promise<void> {
  console.log('🌱 Seeding test database...');

  try {
    const env = { ...process.env, DATABASE_URL: dbUrl };
    await execAsync('pnpm --filter @intelliflow/db db:seed', { env });
    console.log('✅ Database seeding complete');
  } catch (error) {
    console.warn('⚠️  Seeding failed (may already be seeded):', error);
  }
}

/**
 * Setup test database - uses testcontainers or falls back to existing DB
 * Returns database URL or throws if setup fails
 */
export async function setupTestDatabase(): Promise<string> {
  // Check infrastructure first
  if (!isInfrastructureAvailable) {
    throw new Error(infrastructureUnavailableReason || 'Infrastructure not available');
  }

  // Check if DATABASE_URL is already provided (CI environment). Refuses anything that is not a
  // local test database (db-url-guard.ts).
  const existingUrl = resolveTestDatabaseUrl(null);

  if (existingUrl) {
    console.log('📦 Using existing DATABASE_URL');
    databaseUrl = existingUrl;
    return existingUrl;
  }

  // Check if Docker is available for testcontainers
  const dockerAvailable = await isDockerAvailable();

  if (!dockerAvailable || !PostgreSqlContainer) {
    const reason = !PostgreSqlContainer
      ? 'testcontainers package not available'
      : 'Docker not available';
    throw new Error(
      `${reason}. To run integration tests:\n` +
        '   1. Install Docker, OR\n' +
        '   2. Set DATABASE_URL environment variable, OR\n' +
        '   3. Run: docker-compose up -d postgres-test'
    );
  }

  // Start PostgreSQL container
  const containerUrl = await startPostgresContainer();
  if (!containerUrl) {
    throw new Error('Failed to start PostgreSQL container');
  }

  databaseUrl = containerUrl;

  // Set DATABASE_URL for Prisma
  process.env.DATABASE_URL = databaseUrl;

  // Run migrations
  await runMigrations(databaseUrl);

  // Seed database
  await seedDatabase(databaseUrl);

  return databaseUrl;
}

/**
 * Race a teardown step against a timeout so a wedged/unresponsive Docker daemon
 * cannot hang the suite forever. The guard timer is unref'd (it never keeps the
 * process alive on its own) and always cleared. On timeout we log and continue —
 * testcontainers' ryuk reaper cleans up any container we couldn't stop in time.
 */
async function boundedTeardownStep(op: Promise<unknown>, ms: number, label: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      console.warn(
        `⚠️  ${label} did not finish within ${ms}ms — continuing teardown (Docker may be unresponsive).`
      );
      resolve();
    }, ms);
    timer.unref?.();
  });
  try {
    await Promise.race([
      Promise.resolve(op)
        .then(() => undefined)
        .catch((err) => console.warn(`⚠️  ${label} errored during teardown:`, err)),
      guard,
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Teardown test database - stops container if started.
 * Every Docker-touching step is time-bounded so an unresponsive daemon cannot
 * hang `afterAll` (and therefore the whole vitest process) indefinitely.
 */
export async function teardownTestDatabase(): Promise<void> {
  if (testPrismaClient) {
    await boundedTeardownStep(testPrismaClient.$disconnect(), 10000, 'Prisma $disconnect');
    testPrismaClient = null;
  }

  if (postgresContainer) {
    console.log('🛑 Stopping PostgreSQL container...');
    await boundedTeardownStep(postgresContainer.stop(), 15000, 'PostgreSQL container stop');
    postgresContainer = null;
    console.log('✅ PostgreSQL container teardown complete (or timed out).');
  }
}

/**
 * Get or create Prisma client for tests
 * Returns null if infrastructure not available
 */

export function getTestPrismaClient(): any {
  if (!isInfrastructureAvailable || !PrismaClient) {
    return null;
  }

  if (!testPrismaClient) {
    // Prisma 7: construct with the pg driver adapter (NOT datasources.db.url).
    const adapter = new PrismaPg({
      connectionString: resolveTestDatabaseUrl(databaseUrl) ?? undefined,
    });
    testPrismaClient = new PrismaClient({ adapter });
  }
  return testPrismaClient;
}

/**
 * Create an ISOLATED Prisma client with its OWN connection pool — required for
 * real concurrency tests. A single shared client serialises row-level locks, so
 * concurrent transactions never actually contend and a race silently "passes".
 * Caller MUST `$disconnect()`. Returns null when infrastructure is unavailable.
 */
export function createIsolatedTestPrismaClient(): any {
  if (!isInfrastructureAvailable || !PrismaClient) {
    return null;
  }
  const url = resolveTestDatabaseUrl(databaseUrl);
  if (!url) return null;
  const adapter = new PrismaPg({ connectionString: url });
  return new PrismaClient({ adapter });
}

/**
 * Reset database state between tests (truncate all tables)
 * Does nothing if infrastructure not available
 */
export async function resetDatabaseState(): Promise<void> {
  const prisma = getTestPrismaClient();

  if (!prisma) {
    return; // Silently skip if not available
  }

  try {
    // Disable foreign key checks, truncate all tables, re-enable
    await prisma.$executeRawUnsafe(`
      DO $$ DECLARE
        r RECORD;
      BEGIN
        FOR r IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename != '_prisma_migrations') LOOP
          EXECUTE 'TRUNCATE TABLE ' || quote_ident(r.tablename) || ' CASCADE';
        END LOOP;
      END $$;
    `);
  } catch (error) {
    console.error('Failed to reset database state:', error);
    throw error;
  }
}

/**
 * Create test API client
 */
export function createTestApiClient() {
  const baseURL = process.env.TEST_API_URL || 'http://localhost:3001';

  return {
    baseURL,
    async get(path: string) {
      const response = await fetch(`${baseURL}${path}`);
      return response.json();
    },
    async post(path: string, data: unknown) {
      const response = await fetch(`${baseURL}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      return response.json();
    },
    async put(path: string, data: unknown) {
      const response = await fetch(`${baseURL}${path}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      return response.json();
    },
    async delete(path: string) {
      const response = await fetch(`${baseURL}${path}`, {
        method: 'DELETE',
      });
      return response.json();
    },
  };
}

/**
 * Wait for service to be ready
 */
export async function waitForService(url: string, maxAttempts = 30, delayMs = 1000): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        console.log(`✅ Service ready at ${url}`);
        return;
      }
    } catch {
      // Service not ready yet
    }

    if (attempt === maxAttempts) {
      throw new Error(`Service at ${url} did not become ready after ${maxAttempts} attempts`);
    }

    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
}

/**
 * Check if database is available
 * Returns false if infrastructure not available
 */
export function isDatabaseAvailable(): boolean {
  if (!isInfrastructureAvailable) {
    return false;
  }
  return databaseUrl !== null || !!process.env.DATABASE_URL;
}

// Track if setup succeeded
let setupSucceeded = false;

// Global test lifecycle hooks
beforeAll(async () => {
  console.log('🧪 Integration Test Suite Starting...');
  process.env.NODE_ENV = 'test';

  try {
    await setupTestDatabase();
    setupSucceeded = true;
  } catch (error) {
    setupSucceeded = false;
    failLoudly(`database setup failed: ${error instanceof Error ? error.message : String(error)}`);
  }
});

afterAll(async () => {
  if (setupSucceeded) {
    await teardownTestDatabase();
  }
  console.log('✅ Integration Test Suite Complete');

  // Explicit garbage collection to prevent OOM during cleanup
  if (global.gc) {
    global.gc();
  }
});

beforeEach(async () => {
  if (!setupSucceeded) {
    return;
  }

  if (process.env.RESET_DB_BETWEEN_TESTS === 'true') {
    await resetDatabaseState();
  }
});

afterEach(() => {
  // Cleanup after each test
});

// Export test utilities
export const testUtils = {
  setupTestDatabase,
  teardownTestDatabase,
  resetDatabaseState,
  createTestApiClient,
  waitForService,
  getTestPrismaClient,
  createIsolatedTestPrismaClient,
  isDatabaseAvailable,
  isInfrastructureAvailable,
  infrastructureUnavailableReason,
};
