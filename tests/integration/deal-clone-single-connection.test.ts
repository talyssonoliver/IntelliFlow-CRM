/**
 * PG-074: cloning a deal writes the new deal and its line items in one transaction. On the
 * serverless default pool (one connection) every read made outside that transaction waits for the
 * connection the transaction holds, so the account and contact checks of the create must run on
 * the transaction too. Runs the real router, service and repositories on the local test database
 * (DATABASE_URL); skips when it is not set.
 */
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import { OpportunityService } from '../../packages/application/src';
import { PrismaOpportunityRepository } from '../../packages/adapters/src/repositories/PrismaOpportunityRepository';
import { PrismaAccountRepository } from '../../packages/adapters/src/repositories/PrismaAccountRepository';
import { PrismaContactRepository } from '../../packages/adapters/src/repositories/PrismaContactRepository';
import { opportunityRouter } from '../../apps/api/src/modules/opportunity/opportunity.router';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

const RUN = `pg074clone_${Date.now()}`;
const TENANT = `${RUN}_t`;
const USER = `${RUN}_u`;

describeDb('cloning a deal on a one-connection pool (real database)', () => {
  let prisma: PrismaClient;
  // the serverless default: a read made outside the transaction waits on the connection the
  // transaction holds until the transaction times out
  let single: PrismaClient;
  let accountId: string;
  let contactId: string;
  let dealId: string;

  const eventBus = {
    publish: vi.fn().mockResolvedValue(undefined),
    publishAll: vi.fn().mockResolvedValue(undefined),
    subscribe: vi.fn(),
    unsubscribe: vi.fn(),
  };

  function caller(client: PrismaClient) {
    const opportunity = new OpportunityService(
      new PrismaOpportunityRepository(client as never),
      new PrismaAccountRepository(client as never),
      new PrismaContactRepository(client as never),
      eventBus as never
    );
    return opportunityRouter.createCaller({
      prisma: client,
      user: {
        userId: USER,
        email: `${USER}@example.invalid`,
        role: 'ADMIN',
        tenantId: TENANT,
        emailVerified: true,
      },
      services: { opportunity },
    } as never);
  }

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL! }) });
    await prisma.tenant.create({ data: { id: TENANT, name: TENANT, slug: TENANT } });
    await prisma.user.create({
      data: { id: USER, tenantId: TENANT, email: `${USER}@example.invalid`, name: 'Seed User' },
    });
    accountId = (
      await prisma.account.create({ data: { name: 'Acme', tenantId: TENANT, ownerId: USER } })
    ).id;
    contactId = (
      await prisma.contact.create({
        data: {
          email: `${RUN}@example.invalid`,
          firstName: 'Ada',
          lastName: 'Buyer',
          tenantId: TENANT,
          ownerId: USER,
          accountId,
        },
      })
    ).id;
    dealId = randomUUID();
    await prisma.opportunity.create({
      data: {
        id: dealId,
        name: 'Source deal',
        value: 1000,
        stage: 'NEGOTIATION',
        tenantId: TENANT,
        ownerId: USER,
        accountId,
        contactId,
      },
    });
    await prisma.dealProduct.create({
      data: {
        name: 'Seat',
        quantity: 2,
        unitPrice: 10.5,
        totalPrice: 21,
        opportunityId: dealId,
        tenantId: TENANT,
      },
    });
    single = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL!, max: 1 }) });
  }, 60_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.dealProduct.deleteMany({ where: { tenantId: TENANT } });
    await prisma.opportunity.deleteMany({ where: { tenantId: TENANT } });
    await prisma.contact.deleteMany({ where: { tenantId: TENANT } });
    await prisma.account.deleteMany({ where: { tenantId: TENANT } });
    await prisma.tenant.deleteMany({ where: { id: TENANT } });
    await prisma.user.deleteMany({ where: { id: USER } });
    await prisma.$disconnect();
    await single?.$disconnect();
  });

  it('clones the deal and its lines without waiting on its own connection', async () => {
    const clone = await caller(single).clone({ id: dealId });

    const stored = await prisma.opportunity.findUniqueOrThrow({ where: { id: clone.id } });
    expect(stored).toMatchObject({ tenantId: TENANT, accountId, contactId, stage: 'PROSPECTING' });
    const lines = await prisma.dealProduct.findMany({ where: { opportunityId: clone.id } });
    expect(lines).toHaveLength(1);
    // the events go out once, after the commit
    expect(eventBus.publishAll).toHaveBeenCalledTimes(1);
  }, 30_000);

  it('clones without a contact that is no longer on the account, and says it was dropped', async () => {
    const otherAccount = await prisma.account.create({
      data: { name: 'Other', tenantId: TENANT, ownerId: USER },
    });
    const stray = await prisma.opportunity.create({
      data: {
        name: 'Mismatched',
        value: 5,
        stage: 'PROSPECTING',
        tenantId: TENANT,
        ownerId: USER,
        accountId: otherAccount.id,
        contactId,
      },
    });
    eventBus.publishAll.mockClear();

    // c0e415341: a contact that left the deal's account no longer blocks the clone
    const clone = await caller(single).clone({ id: stray.id });

    expect(clone.contactDropped).toBe(true);
    const stored = await prisma.opportunity.findUniqueOrThrow({ where: { id: clone.id } });
    expect(stored).toMatchObject({
      name: 'Mismatched (copy)',
      accountId: otherAccount.id,
      contactId: null,
      stage: 'PROSPECTING',
    });
    // the clone is announced once, after the commit, and nothing it announces names the
    // dropped contact
    expect(eventBus.publishAll).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(eventBus.publishAll.mock.calls)).not.toContain(contactId);
  }, 30_000);
});
