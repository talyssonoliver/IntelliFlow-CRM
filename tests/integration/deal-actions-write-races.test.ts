/**
 * PG-074 review: two deal actions that checked the deal, then wrote, with room in between.
 *
 * - backdated-archive-history: an archive was stamped when the request arrived, before it read the
 *   deal. Another archive and unarchive landing in that gap left two archive periods that overlap,
 *   the later one starting before the earlier one ended.
 * - soft-delete-race: adding a line item checked the deal was not deleted, then wrote the line with
 *   no lock, so a deletion in between left a line on a deleted deal.
 *
 * Runs the real router on the local test database (DATABASE_URL); skips when it is not set.
 */
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import { opportunityRouter } from '../../apps/api/src/modules/opportunity/opportunity.router';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

const RUN = `pg074race_${Date.now()}`;
const TENANT = `${RUN}_t`;
const USER = `${RUN}_u`;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Hook = { before?: () => Promise<void>; after?: () => Promise<void> };

describeDb('deal actions that check and then write (real database)', () => {
  let prisma: PrismaClient;
  let accountId: string;

  /** A caller whose first deal read runs `hook.before` first and `hook.after` once it returns. */
  function callerWith(hook: Hook = {}) {
    let fired = false;
    const client = prisma.$extends({
      query: {
        opportunity: {
          async findFirst({ args, query }) {
            const first = !fired;
            fired = true;
            if (first && hook.before) await hook.before();
            const result = await query(args);
            if (first && hook.after) await hook.after();
            return result;
          },
        },
      },
    });
    return opportunityRouter.createCaller({
      prisma: client,
      user: {
        userId: USER,
        email: `${USER}@example.invalid`,
        role: 'ADMIN',
        tenantId: TENANT,
        emailVerified: true,
      },
      services: { opportunity: {} },
    } as never);
  }

  async function newDeal(): Promise<string> {
    const id = randomUUID();
    await prisma.opportunity.create({
      data: {
        id,
        name: `Deal ${id}`,
        value: 1000,
        stage: 'PROSPECTING',
        tenantId: TENANT,
        ownerId: USER,
        accountId,
      },
    });
    return id;
  }

  beforeAll(async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL! }) });
    await prisma.tenant.create({ data: { id: TENANT, name: TENANT, slug: TENANT } });
    await prisma.user.create({
      data: { id: USER, tenantId: TENANT, email: `${USER}@example.invalid`, name: 'Seed User' },
    });
    accountId = (
      await prisma.account.create({ data: { name: 'Acme', tenantId: TENANT, ownerId: USER } })
    ).id;
  }, 60_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    if (!prisma) return;
    await prisma.dealProduct.deleteMany({ where: { tenantId: TENANT } });
    await prisma.opportunityArchivePeriod.deleteMany({ where: { tenantId: TENANT } });
    await prisma.opportunity.deleteMany({ where: { tenantId: TENANT } });
    await prisma.account.deleteMany({ where: { tenantId: TENANT } });
    await prisma.tenant.deleteMany({ where: { id: TENANT } });
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.$disconnect();
  });

  it('an archive is stamped when it is written: its period never overlaps an earlier one', async () => {
    const id = await newDeal();
    // The request arrives; before it reads the deal, another archive and unarchive complete.
    const request = callerWith({
      before: async () => {
        await pause(25);
        await callerWith().archive({ id });
        await pause(25);
        await callerWith().unarchive({ id });
      },
    }).archive({ id });

    const archived = await request;

    const periods = await prisma.opportunityArchivePeriod.findMany({
      where: { opportunityId: id },
      orderBy: { archivedAt: 'asc' },
    });
    expect(periods).toHaveLength(2);
    const [earlier, latest] = periods;
    expect(earlier.unarchivedAt).not.toBeNull();
    // The open period starts after the earlier one ended, and is the archive the deal carries.
    expect(latest.unarchivedAt).toBeNull();
    expect(latest.archivedAt.getTime()).toBeGreaterThanOrEqual(earlier.unarchivedAt!.getTime());
    expect(archived.archivedAt).toEqual(latest.archivedAt);
    const stored = await prisma.opportunity.findUniqueOrThrow({ where: { id } });
    expect(stored.archivedAt).toEqual(latest.archivedAt);
  });

  it('a line item is not added to a deal deleted after the check', async () => {
    const id = await newDeal();
    const request = callerWith({
      after: async () => {
        await prisma.opportunity.update({ where: { id }, data: { deletedAt: new Date() } });
      },
    }).addProduct({ opportunityId: id, name: 'Licence', quantity: 2, unitPrice: 50 });

    await expect(request).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(await prisma.dealProduct.count({ where: { opportunityId: id } })).toBe(0);
  });

  it('a line item is added to a live deal', async () => {
    const id = await newDeal();

    const product = await callerWith().addProduct({
      opportunityId: id,
      name: 'Licence',
      quantity: 2,
      unitPrice: 50,
    });

    expect(Number(product.totalPrice)).toBe(100);
    expect(await prisma.dealProduct.count({ where: { opportunityId: id } })).toBe(1);
  });
});
