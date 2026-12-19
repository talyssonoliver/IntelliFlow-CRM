import { vi } from 'vitest';

/**
 * The database as checkout sees it in unit tests: the lock is free and the workspace has no other
 * payer. The locks themselves are proven on a real database, in
 * tests/integration/one-subscription-per-workspace.test.ts.
 */
export function checkoutDb(user: Record<string, unknown> = {}) {
  const db = {
    user: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => []),
      update: vi.fn(),
      ...user,
    },
    stripeSubscription: { findMany: vi.fn(async () => []) },
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async () => [{ locked: true }]),
    $transaction: (work: (tx: unknown) => unknown) => work(db),
  };
  return db;
}
