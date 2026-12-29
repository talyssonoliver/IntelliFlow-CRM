/**
 * Owner 25/12: the approval pages list the replies Aurora drafted. Who sees which draft is decided
 * in the query (through the lead's or contact's owner), which only a real database can show.
 *
 * Skips cleanly when DATABASE_URL is not set.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import { replyDraftRouter } from '../../apps/api/src/modules/contact/reply-draft.router';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

describeDb('replyDraft.listWaiting', () => {
  const run = randomUUID().slice(0, 8);
  const home = `waiting-home-${run}`;
  const other = `waiting-other-${run}`;
  const owner = `waiting-owner-${run}`;
  const colleague = `waiting-colleague-${run}`;
  const stranger = `waiting-stranger-${run}`;
  const manager = `waiting-manager-${run}`;
  const otherManager = `waiting-other-manager-${run}`;
  const workspaceId = `waiting-workspace-${run}`;
  const leadId = `waiting-lead-${run}`;
  const contactId = `waiting-contact-${run}`;
  let prisma: PrismaClient;

  const draft = (subject: string, over: Record<string, unknown> = {}) =>
    prisma.contactReplyDraft.create({
      data: {
        tenantId: home,
        leadId,
        draftSubject: subject,
        draftBody: 'Hello.',
        confidence: 0.9,
        modelVersion: 'test',
        ...over,
      } as never,
    });

  const waiting = (userId: string, tenantId: string, role = 'SALES_REP') =>
    replyDraftRouter
      .createCaller({
        prisma,
        prismaWithTenant: prisma,
        // tenantProcedure builds its own context from `user`.
        tenant: {
          tenantId,
          tenantType: 'user',
          userId,
          role,
          canAccessAllTenantData: role === 'ADMIN',
        },
        user: { userId, email: `${userId}@example.invalid`, role, tenantId, emailVerified: true },
        container: {},
        services: {},
        security: {},
        adapters: {},
      } as never)
      .listWaiting();
  const subjects = (list: Awaited<ReturnType<typeof waiting>>) =>
    list.drafts.map((d) => d.draftSubject).sort((a, b) => a.localeCompare(b));

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
    for (const id of [home, other]) {
      await prisma.tenant.create({ data: { id, name: id, slug: id } });
    }
    for (const [id, tenantId] of [
      [owner, home],
      [colleague, home],
      [manager, home],
      [otherManager, home],
      [stranger, other],
    ] as const) {
      await prisma.user.create({ data: { id, tenantId, email: `${id}@example.invalid` } });
    }
    const person = { tenantId: home, ownerId: owner, firstName: 'Sam', lastName: 'Field' };
    await prisma.lead.create({
      data: { ...person, id: leadId, email: `${leadId}@example.invalid` },
    });
    await prisma.contact.create({
      data: { ...person, id: contactId, email: `${contactId}@example.invalid` },
    });
    // Two teams in the same workspace: only `manager` leads the one the leads' owner is in.
    await prisma.workspace.create({
      data: { id: workspaceId, name: workspaceId, slug: workspaceId },
    });
    for (const [leaderId, memberId] of [
      [manager, owner],
      [otherManager, colleague],
    ] as const) {
      await prisma.team.create({
        data: {
          name: leaderId,
          workspaceId,
          leaderId,
          tenantId: home,
          members: { create: { userId: memberId, tenantId: home } },
        },
      });
    }
    await draft('to the lead');
    await draft('to the contact', { leadId: null, contactId });
    for (const status of ['SENDING', 'SENT', 'EDITED', 'DISMISSED'])
      await draft(status, { status });
  });

  afterAll(async () => {
    await prisma.contactReplyDraft.deleteMany({ where: { tenantId: home } });
    await prisma.workspace.deleteMany({ where: { id: workspaceId } });
    await prisma.lead.deleteMany({ where: { tenantId: home } });
    await prisma.contact.deleteMany({ where: { tenantId: home } });
    await prisma.user.deleteMany({ where: { tenantId: { in: [home, other] } } });
    await prisma.tenant.deleteMany({ where: { id: { in: [home, other] } } });
    await prisma.$disconnect();
  });

  it('gives the owner their waiting drafts only, with a count that matches', async () => {
    const list = await waiting(owner, home);
    expect(subjects(list)).toEqual(['to the contact', 'to the lead']);
    expect(list.total).toBe(2);
  });

  it('hides them from a colleague without the lead, and shows them to an admin', async () => {
    expect(await waiting(colleague, home)).toEqual({ drafts: [], total: 0 });
    expect((await waiting(colleague, home, 'ADMIN')).total).toBe(2);
  });

  // tenantProcedure does not load a manager's team yet, so a manager opens only their own leads
  // and contacts. This list follows the same rule: it never names a draft they could not open.
  it('shows a manager only what they can open today, never another team’s', async () => {
    expect(await waiting(manager, home, 'MANAGER')).toEqual({ drafts: [], total: 0 });
    expect(await waiting(otherManager, home, 'MANAGER')).toEqual({ drafts: [], total: 0 });
    expect((await waiting(owner, home, 'MANAGER')).total).toBe(2);
  });

  it('shows another workspace nothing, even its admin', async () => {
    expect(await waiting(stranger, other, 'ADMIN')).toEqual({ drafts: [], total: 0 });
  });

  it.each(['SENT', 'DISMISSED'])('drops a draft once it is %s', async (status) => {
    const { id } = await draft('one more');
    expect((await waiting(owner, home)).total).toBe(3);
    await prisma.contactReplyDraft.update({ where: { id }, data: { status } });
    expect(subjects(await waiting(owner, home))).not.toContain('one more');
  });

  it('lists at most 50, newest first, and still counts them all', async () => {
    const at = Date.now();
    for (let i = 0; i < 52; i++) {
      await draft(`bulk ${i}`, { createdAt: new Date(at + 1000 * (i + 1)) });
    }
    const list = await waiting(owner, home);
    expect(list.drafts).toHaveLength(50);
    expect(list.drafts[0]?.draftSubject).toBe('bulk 51');
    expect(list.total).toBe(54);
  });
});
