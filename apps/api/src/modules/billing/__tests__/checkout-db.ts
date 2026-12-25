import { Prisma } from '@intelliflow/db';
import { vi } from 'vitest';

interface Attempt {
  id: string;
  tenantId: string;
  state: string;
  workedOnUntil: Date;
  [field: string]: unknown;
}

/**
 * The database as checkout sees it in unit tests: the workspace has no other payer, and attempts are
 * kept in memory. What two checkouts do to each other is proven on a real database, in
 * tests/integration/one-subscription-per-workspace.test.ts.
 */
export function checkoutDb(user: Record<string, unknown> = {}) {
  const attempts: Attempt[] = [];
  // Dates to the millisecond, as the database compares them: a claim is one.
  const text = (value: unknown) =>
    value instanceof Date ? value.toISOString() : String(value ?? null);
  const fits = (value: unknown, wanted: unknown) =>
    wanted && typeof wanted === 'object' && 'lte' in wanted
      ? text(value) <= text(wanted.lte)
      : text(value) === text(wanted);
  const matches = (row: Attempt, where: Record<string, unknown>) =>
    Object.entries(where).every(([field, wanted]) => fits(row[field], wanted));
  return {
    attempts,
    user: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 1 })),
      ...user,
    },
    stripeSubscription: { findMany: vi.fn(async () => []) },
    billingCheckoutAttempt: {
      findMany: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        attempts.filter((row) => matches(row, where))
      ),
      findFirst: vi.fn(
        async ({ where }: { where: Record<string, unknown> }) =>
          attempts.find((row) => matches(row, where)) ?? null
      ),
      create: vi.fn(async ({ data }: { data: Omit<Attempt, 'state'> }) => {
        // The index that is the workspace's lock: one open attempt at most.
        if (attempts.some((row) => row.state === 'ASKING' && row.tenantId === data.tenantId)) {
          const code = { code: 'P2002', clientVersion: 'test' };
          throw new Prisma.PrismaClientKnownRequestError('Unique constraint failed', code);
        }
        attempts.push({ state: 'ASKING', ...data } as Attempt);
      }),
      updateMany: vi.fn(
        async ({ where, data }: { where: Record<string, unknown>; data: Partial<Attempt> }) => {
          const rows = attempts.filter((row) => matches(row, where));
          for (const row of rows) Object.assign(row, data);
          return { count: rows.length };
        }
      ),
    },
  };
}
