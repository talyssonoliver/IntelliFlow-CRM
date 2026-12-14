/**
 * PG-074: archive and unarchive move a deal between two states with one conditional update. The
 * update matches only the archive state the request read, so a request that lost a race never
 * overwrites what the winner stored. These tests change the deal between the request's read and
 * its update, on the real database, so the real predicate decides the outcome. Runs the real router
 * on the local test database (DATABASE_URL); skips when it is not set.
 */
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import { opportunityRouter } from '../../apps/api/src/modules/opportunity/opportunity.router';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

const RUN = `pg074arch_${Date.now()}`;
const TENANT = `${RUN}_t`;
const USER = `${RUN}_u`;

const A = new Date('2026-12-01T10:00:00.000Z');
const B = new Date('2026-12-02T11:30:00.000Z');

describeDb('archive and unarchive under a race (real database)', () => {
  let prisma: PrismaClient;
  let accountId: string;

  /** A caller whose first deal read is followed by `betweenReadAndUpdate`. */
  function callerWith(betweenReadAndUpdate?: () => Promise<void>) {
    let fired = false;
    const client = prisma.$extends({
      query: {
        opportunity: {
          async findFirst({ args, query }) {
            const result = await query(args);
            if (betweenReadAndUpdate && !fired) {
              fired = true;
              await betweenReadAndUpdate();
            }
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

  async function newDeal(archivedAt: Date | null): Promise<string> {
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
        archivedAt,
      },
    });
    return id;
  }

  const stored = async (id: string) =>
    (await prisma.opportunity.findUniqueOrThrow({ where: { id } })).archivedAt;
  const setArchivedAt = (id: string, archivedAt: Date | null) => async () => {
    // like a real archive or unarchive, it bumps the revision
    await prisma.opportunity.update({
      where: { id },
      data: { archivedAt, archiveRevision: { increment: 1 } },
    });
  };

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
    await prisma.opportunity.deleteMany({ where: { tenantId: TENANT } });
    await prisma.account.deleteMany({ where: { tenantId: TENANT } });
    await prisma.tenant.deleteMany({ where: { id: TENANT } });
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.$disconnect();
  });

  it('archives a deal and unarchives it again', async () => {
    const id = await newDeal(null);
    const archived = await callerWith().archive({ id });
    expect(archived.archivedAt).toBeInstanceOf(Date);
    expect(await stored(id)).toEqual(archived.archivedAt);

    await expect(callerWith().unarchive({ id })).resolves.toEqual({ id, archivedAt: null });
    expect(await stored(id)).toBeNull();
  });

  it('a stale unarchive does not clear a newer archive: CONFLICT, and B stays stored', async () => {
    const id = await newDeal(A);
    // the request read A; others unarchive and archive again (B) before its update runs
    const request = callerWith(async () => {
      await setArchivedAt(id, null)();
      await setArchivedAt(id, B)();
    }).unarchive({ id });

    await expect(request).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await stored(id)).toEqual(B);
  });

  it('a stale unarchive does not clear a newer archive that carries the same timestamp', async () => {
    const id = await newDeal(A);
    // Two archive requests can stamp the same millisecond: the request read archive A, others then
    // unarchive and archive again and the new archive is stamped A too.
    const request = callerWith(async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(A);
        await callerWith().unarchive({ id });
        await callerWith().archive({ id });
      } finally {
        vi.useRealTimers();
      }
    }).unarchive({ id });

    await expect(request).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await stored(id)).toEqual(A);
  });

  it('an archive that lost to another archive answers with the winner timestamp, unchanged', async () => {
    const id = await newDeal(null);
    const request = callerWith(setArchivedAt(id, A)).archive({ id });

    await expect(request).resolves.toEqual({ id, archivedAt: A });
    expect(await stored(id)).toEqual(A);
  });

  it('an archive whose deal was archived and unarchived meanwhile is a CONFLICT, nothing is written', async () => {
    const id = await newDeal(null);
    const request = callerWith(async () => {
      await setArchivedAt(id, A)();
      await setArchivedAt(id, null)();
    }).archive({ id });

    // the deal looks as the request read it, but it changed twice since: the revision tells
    await expect(request).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await stored(id)).toBeNull();
  });

  it('an unarchive that lost to another unarchive answers with the stored state', async () => {
    const id = await newDeal(A);
    const request = callerWith(setArchivedAt(id, null)).unarchive({ id });

    await expect(request).resolves.toEqual({ id, archivedAt: null });
  });
});
