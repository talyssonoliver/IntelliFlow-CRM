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
  const fits = (value: unknown, wanted: unknown) => {
    if (!wanted || typeof wanted !== 'object') return text(value) === text(wanted);
    if ('lte' in wanted) return text(value) <= text(wanted.lte);
    if ('gt' in wanted) return text(value) > text(wanted.gt);
    if ('startsWith' in wanted) return text(value).startsWith(text(wanted.startsWith));
    if ('contains' in wanted) return text(value).includes(text(wanted.contains));
    return text(value) === text(wanted);
  };
  const matches = (row: Attempt, where: Record<string, unknown>) =>
    Object.entries(where).every(([field, wanted]) => fits(row[field], wanted));
  return {
    attempts,
    $queryRaw: vi.fn(async () => [{ now: new Date() }]),
    user: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 1 })),
      ...user,
    },
    stripeSubscription: { findMany: vi.fn(async () => []) },
    billingCheckoutAttempt: {
      findMany: vi.fn(async ({ where, take }: { where: Record<string, unknown>; take?: number }) =>
        attempts.filter((row) => matches(row, where)).slice(0, take)
      ),
      findFirst: vi.fn(
        async ({ where, orderBy }: { where: Record<string, unknown>; orderBy?: object }) => {
          const found = attempts.filter((row) => matches(row, where));
          // Rows are kept in the order they were made: the only other order asked for is the last.
          return (orderBy ? found.at(-1) : found[0]) ?? null;
        }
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
