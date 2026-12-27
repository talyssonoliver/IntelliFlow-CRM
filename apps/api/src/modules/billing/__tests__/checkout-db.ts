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
    if ('not' in wanted) return text(value) !== text(wanted.not);
    if ('gte' in wanted) return value instanceof Date && text(value) >= text(wanted.gte);
    if ('lte' in wanted) return text(value) <= text(wanted.lte);
    if ('gt' in wanted) return text(value) > text(wanted.gt);
    if ('startsWith' in wanted) return text(value).startsWith(text(wanted.startsWith));
    if ('contains' in wanted) return text(value).includes(text(wanted.contains));
    return text(value) === text(wanted);
  };
  const matches = (row: Attempt, { OR: some, NOT, ...where }: Record<string, unknown>): boolean =>
    Object.entries(where).every(([field, wanted]) => fits(row[field], wanted)) &&
    (!NOT || !matches(row, NOT as Record<string, unknown>)) &&
    (!some || (some as Record<string, unknown>[]).some((one) => matches(row, one)));
  /** The lock of each Stripe customer, as customer-lock.ts writes it. Proven on a real database. */
  const customers = new Map<string, { holder: string; until: number; askedAt: number | null }>();
  const ours = (customer: string, holder: string) =>
    customers.get(customer)?.holder === holder ? customers.get(customer) : undefined;
  const executeRaw = async (sql: TemplateStringsArray, ...values: unknown[]) => {
    const now = Date.now();
    if (values.length > 1) {
      const [ms, isWrite, isOpen, customer, holder] = values as [
        ...[number, boolean, boolean],
        ...[string, string],
      ];
      const held = ours(customer, holder);
      if (!held || held.until <= now) return 0;
      held.until = now + ms;
      if (isWrite) held.askedAt = now;
      else if (!isOpen) held.askedAt = null;
      return 1;
    }
    const [customer, holder] = (values[0] as Prisma.Sql).values as [string, string];
    const held = ours(customer, holder);
    if (!held) return 0;
    if (sql[0]!.includes('DELETE')) customers.delete(customer);
    else held.until = now;
    return 1;
  };
  const queryRaw = async (sql: TemplateStringsArray, ...values: unknown[]) => {
    const now = Date.now();
    if (!sql[0]!.includes('INSERT')) return [{ now: new Date(now) }];
    const [customer, holder, ms] = values as [string, string, number];
    const held = customers.get(customer);
    const isAsked = !!held?.askedAt && held.askedAt > now - 5 * 60_000;
    const work = holder.split('/')[0];
    const isSameWork = !!work && held?.holder.split('/')[0] === work;
    if (held && (held.until > now || (isAsked && !isSameWork))) return [];
    customers.set(customer, { holder, until: now + ms, askedAt: isAsked ? held.askedAt : null });
    return [{ isAsked }];
  };
  return {
    attempts,
    customers,
    $executeRaw: vi.fn(executeRaw),
    $queryRaw: vi.fn(queryRaw),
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
