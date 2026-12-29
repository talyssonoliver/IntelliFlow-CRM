/**
 * Purchases made before we wrote down that their card is settled (#1697) — real database. The
 * migration's own UPDATE, read from disk, must close them: otherwise the first look after a deploy
 * would decide for every old customer again which card pays. It runs in a transaction that is rolled
 * back, because it touches every row and other test files share this database.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createIsolatedTestPrismaClient } from './setup';

const describeDb = process.env.DATABASE_URL ? describe : describe.skip;
const TAG = `settled_${Date.now()}`;
const MIGRATION = resolve(
  __dirname,
  '../../packages/db/prisma/migrations/20261227110000_billing_card_settled/migration.sql'
);
const ROLLBACK = new Error('rolled back');

/** The UPDATE of the file, as it is. */
function backfill(): string {
  const update = /^UPDATE [^;]+/m.exec(readFileSync(MIGRATION, 'utf8'))?.[0];
  if (!update) throw new Error('The migration has no UPDATE');
  return update;
}

describeDb('purchases from before their card was written down (real database)', () => {
  let prisma: any;
  const settledAt = new Date('2026-12-20T10:00:00.123Z');

  beforeAll(async () => {
    prisma = createIsolatedTestPrismaClient();
    await prisma.tenant.create({ data: { id: TAG, name: TAG, slug: TAG } });
    const row = (id: string, state: string, at: Date | null) => ({
      ...{ id: `${TAG}_${id}`, tenantId: TAG, userId: 'u1', stripeCustomerId: `cus_${TAG}` },
      ...{ request: 'customer=cus_1', state, settledAt: at, workedOnUntil: settledAt },
    });
    const data = [
      row('settled', 'SETTLED', settledAt),
      row('failed', 'FAILED', settledAt),
      row('open', 'ASKING', null),
    ];
    await prisma.billingCheckoutAttempt.createMany({ data });
  });
  afterAll(async () => {
    if (!prisma) return;
    await prisma.tenant.deleteMany({ where: { id: TAG } });
    await prisma.$disconnect();
  });

  it('are settled since they were bought, and nothing else is touched', async () => {
    let after: { id: string; cardSettledAt: Date | null }[] = [];
    const work = prisma.$transaction(async (tx: any) => {
      await tx.$executeRawUnsafe(backfill());
      after = await tx.billingCheckoutAttempt.findMany({
        where: { tenantId: TAG },
        select: { id: true, cardSettledAt: true },
      });
      throw ROLLBACK;
    });
    await expect(work).rejects.toBe(ROLLBACK);
    const times = Object.fromEntries(
      after.map(({ id, cardSettledAt }) => [id.replace(`${TAG}_`, ''), cardSettledAt])
    );
    expect(times).toEqual({ settled: settledAt, failed: null, open: null });
  });
});
