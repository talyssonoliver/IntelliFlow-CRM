/**
 * Request scope — Real-Database Integration Test
 *
 * Runs the real API router with the real container services against Postgres, with two
 * workspaces, and checks that each call works on the rows of its own request. The control cases
 * prove that the ids and inputs are valid.
 *
 * Skips (like the other DB suites) when there is no DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIsolatedTestPrismaClient } from './setup';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

if (!DB_URL) {
  console.log('Skipping request-scope integration test: DATABASE_URL not set');
}

const TAG = `rscope${Date.now()}`;

interface Workspace {
  tenantId: string;
  userId: string;
  accountId: string;
  leadId: string;
  contactId: string;
  taskId: string;
  ticketId: string;
  slaPolicyId: string;
  experimentId: string;
  notificationId: string;
  opportunityId: string;
  appointmentId: string;
  versionId: string;
}

describeDb('services act for the workspace of the request (real database)', () => {
  let prisma: any;
  let appRouter: any;
  let services: any;
  let container: any;
  let apiPrisma: any;
  let scope: typeof import('../../apps/api/src/security/request-scope');
  let a: Workspace;
  let b: Workspace;

  const callerFor = (ws: Workspace | null) =>
    appRouter.createCaller({
      prisma: apiPrisma,
      container,
      services,
      security: container.security,
      adapters: container.adapters,
      user: ws && {
        userId: ws.userId,
        email: `${ws.userId}@example.invalid`,
        role: 'ADMIN',
        tenantId: ws.tenantId,
        emailVerified: true,
      },
    });

  async function seedWorkspace(name: string): Promise<{ tenantId: string; userId: string }> {
    const slug = `${TAG}-${name}`;
    const tenant = await prisma.tenant.create({ data: { name: slug, slug } });
    const user = await prisma.user.create({
      data: { email: `${slug}@example.invalid`, tenantId: tenant.id, role: 'ADMIN' },
    });
    // Tickets belong to a module that a new workspace does not have.
    await prisma.tenantModule.create({
      data: { tenantId: tenant.id, moduleId: 'SUPPORT', origin: 'OVERRIDE' },
    });
    return { tenantId: tenant.id, userId: user.id };
  }

  async function seedRows(name: string, ids: { tenantId: string; userId: string }) {
    const { tenantId, userId } = ids;
    const owned = { tenantId, ownerId: userId };
    const label = `${TAG}-${name}`;
    const email = `${label}@example.invalid`;
    const account = await prisma.account.create({ data: { ...owned, name: label } });
    const lead = await prisma.lead.create({ data: { ...owned, email: `lead-${email}` } });
    const contact = await prisma.contact.create({
      data: { ...owned, email: `contact-${email}`, firstName: 'First', lastName: 'Last' },
    });
    const task = await prisma.task.create({ data: { ...owned, title: label } });
    const policy = await prisma.sLAPolicy.create({ data: { tenantId, name: label } });
    const ticket = await prisma.ticket.create({
      data: {
        tenantId,
        ticketNumber: label,
        subject: label,
        slaPolicyId: policy.id,
        contactName: 'First Last',
        contactEmail: email,
      },
    });
    const experiment = await prisma.experiment.create({
      data: {
        tenantId,
        name: label,
        type: 'AI_VS_MANUAL',
        status: 'RUNNING',
        hypothesis: 'One variant does better than the other.',
      },
    });
    await prisma.experimentAssignment.create({
      data: { experimentId: experiment.id, leadId: lead.id, variant: 'control' },
    });
    const notification = await prisma.notification.create({
      data: { tenantId, recipientId: userId, subject: label, body: label },
    });
    const opportunity = await prisma.opportunity.create({
      data: { ...owned, name: label, value: 100, accountId: account.id },
    });
    const startTime = new Date('2031-01-01T10:00:00Z');
    const appointment = await prisma.appointment.create({
      data: {
        tenantId,
        organizerId: userId,
        title: label,
        startTime,
        endTime: new Date(startTime.getTime() + 30 * 60_000),
      },
    });
    const version = await prisma.chainVersion.create({
      data: {
        tenantId,
        chainType: 'SCORING',
        version: '9.0.0',
        prompt: 'Score this lead from its details.',
        promptHash: label,
        createdBy: userId,
      },
    });
    return {
      ...ids,
      accountId: account.id,
      leadId: lead.id,
      contactId: contact.id,
      taskId: task.id,
      ticketId: ticket.id,
      slaPolicyId: policy.id,
      experimentId: experiment.id,
      notificationId: notification.id,
      opportunityId: opportunity.id,
      appointmentId: appointment.id,
      versionId: version.id,
    };
  }

  async function clearRows() {
    const tenantId = { in: [a.tenantId, b.tenantId] };
    await prisma.experiment.deleteMany({ where: { tenantId } });
    await prisma.chainVersion.deleteMany({ where: { tenantId } });
    await prisma.appointment.deleteMany({ where: { tenantId } });
    await prisma.notification.deleteMany({ where: { tenantId } });
    await prisma.ticket.deleteMany({ where: { tenantId } });
    await prisma.sLAPolicy.deleteMany({ where: { tenantId } });
    await prisma.task.deleteMany({ where: { tenantId } });
    await prisma.opportunity.deleteMany({ where: { tenantId } });
    await prisma.contact.deleteMany({ where: { tenantId } });
    await prisma.lead.deleteMany({ where: { tenantId } });
    await prisma.account.deleteMany({ where: { tenantId } });
  }

  /** Every row of a workspace that a call below could touch. */
  async function rowsOf(ws: Workspace) {
    const where = { tenantId: ws.tenantId };
    const orderBy = { id: 'asc' as const };
    return {
      leads: await prisma.lead.findMany({ where, orderBy }),
      contacts: await prisma.contact.findMany({ where, orderBy }),
      accounts: await prisma.account.findMany({ where, orderBy }),
      opportunities: await prisma.opportunity.findMany({ where, orderBy }),
      tasks: await prisma.task.findMany({ where, orderBy }),
      tickets: await prisma.ticket.findMany({ where, orderBy }),
      ticketActivities: await prisma.ticketActivity.count({ where }),
      experiments: await prisma.experiment.findMany({ where, orderBy }),
      assignments: await prisma.experimentAssignment.findMany({
        where: { experimentId: ws.experimentId },
        orderBy,
      }),
      notifications: await prisma.notification.findMany({ where, orderBy }),
      attendees: await prisma.appointmentAttendee.count({ where }),
      versions: await prisma.chainVersion.findMany({ where, orderBy }),
    };
  }

  beforeAll(async () => {
    prisma = createIsolatedTestPrismaClient();
    if (!prisma) return;
    const [routerModule, contextModule, containerModule, scopeModule] = await Promise.all([
      import('../../apps/api/src/router'),
      import('../../apps/api/src/context'),
      import('../../apps/api/src/container'),
      import('../../apps/api/src/security/request-scope'),
    ]);
    await containerModule.containerReady;
    appRouter = routerModule.appRouter;
    container = containerModule.container;
    apiPrisma = containerModule.apiPrisma;
    services = contextModule.buildServicesFromContainer();
    scope = scopeModule;
    a = (await seedWorkspace('a')) as Workspace;
    b = (await seedWorkspace('b')) as Workspace;
    // Under Vitest `prismaWithTenant` is the plain client; the real one is what runs in production.
    vi.stubEnv('VITEST', 'false');
    vi.stubEnv('NODE_ENV', 'development');
  }, 180_000);

  beforeEach(async (ctx) => {
    if (!prisma) ctx.skip();
    await clearRows();
    a = await seedRows('a', a);
    b = await seedRows('b', b);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!prisma) return;
    try {
      if (a && b) {
        await clearRows();
        await prisma.user.deleteMany({ where: { email: { startsWith: TAG } } });
        await prisma.tenant.deleteMany({ where: { slug: { startsWith: TAG } } });
      }
    } finally {
      await prisma.$disconnect();
    }
  });

  type Call = (api: any, own: Workspace, target: Workspace) => Promise<unknown>;
  const later = () => new Date(Date.now() + 86_400_000);
  const newTicket = {
    subject: `${TAG} new`,
    priority: 'LOW',
    contactName: 'First Last',
    contactEmail: 'someone@example.invalid',
  };

  const byId: Record<string, Call> = {
    'ticket.getById': (api, _own, t) => api.ticket.getById({ id: t.ticketId }),
    'ticket.update': (api, _own, t) => api.ticket.update({ id: t.ticketId, subject: 'changed' }),
    'ticket.delete': (api, _own, t) => api.ticket.delete({ id: t.ticketId }),
    'ticket.addResponse': (api, _own, t) =>
      api.ticket.addResponse({ ticketId: t.ticketId, content: 'text', authorName: 'Someone' }),
    'lead.getById': (api, _own, t) => api.lead.getById({ id: t.leadId }),
    'lead.update': (api, _own, t) => api.lead.update({ id: t.leadId, firstName: 'Changed' }),
    'lead.delete': (api, _own, t) => api.lead.delete({ id: t.leadId }),
    'lead.qualify': (api, _own, t) =>
      api.lead.qualify({ leadId: t.leadId, reason: 'They asked for a quote.' }),
    'task.getById': (api, _own, t) => api.task.getById({ id: t.taskId }),
    'task.update': (api, _own, t) => api.task.update({ id: t.taskId, title: 'changed' }),
    'task.delete': (api, _own, t) => api.task.delete({ id: t.taskId }),
    'task.start': (api, _own, t) => api.task.start({ taskId: t.taskId }),
    'task.complete': (api, _own, t) => api.task.complete({ taskId: t.taskId }),
    'task.cancel': (api, _own, t) => api.task.cancel({ taskId: t.taskId, reason: 'No longer due' }),
    'task.reschedule': (api, _own, t) =>
      api.task.reschedule({ taskId: t.taskId, newDueDate: later() }),
    'task.assign to a lead': (api, own, t) =>
      api.task.assign({ taskId: own.taskId, entityType: 'lead', entityId: t.leadId }),
    'task.assign to a contact': (api, own, t) =>
      api.task.assign({ taskId: own.taskId, entityType: 'contact', entityId: t.contactId }),
    'task.create for a lead': (api, _own, t) =>
      api.task.create({ title: `${TAG} new`, leadId: t.leadId }),
    'contact.linkToLead': (api, own, t) =>
      api.contact.linkToLead({ contactId: own.contactId, leadId: t.leadId }),
    'contact.linkToLead of a contact': (api, own, t) =>
      api.contact.linkToLead({ contactId: t.contactId, leadId: own.leadId }),
    'experiment.pause': (api, _own, t) => api.experiment.pause({ experimentId: t.experimentId }),
    'experiment.analyze': (api, _own, t) =>
      api.experiment.analyze({ experimentId: t.experimentId }),
    'experiment.getStatus': (api, _own, t) =>
      api.experiment.getStatus({ experimentId: t.experimentId }),
    'experiment.getResults': (api, _own, t) =>
      api.experiment.getResults({ experimentId: t.experimentId }),
    'experiment.getVariant': (api, _own, t) =>
      api.experiment.getVariant({ experimentId: t.experimentId, leadId: t.leadId }),
    'experiment.recordScore': (api, _own, t) =>
      api.experiment.recordScore({ experimentId: t.experimentId, leadId: t.leadId, score: 50 }),
    'experiment.recordConversion': (api, _own, t) =>
      api.experiment.recordConversion({ experimentId: t.experimentId, leadId: t.leadId }),
    'experiment.assignVariant of a lead': (api, own, t) =>
      api.experiment.assignVariant({ experimentId: own.experimentId, leadId: t.leadId }),
    'routing.assignLead to a user': (api, own, t) =>
      api.routing.assignLead({ leadId: own.leadId, userId: t.userId, reason: 'Best match' }),
    'ticket.update assignee': (api, own, t) =>
      api.ticket.update({ id: own.ticketId, assigneeId: t.userId }),
    'account.generateInsight': (api, _own, t) =>
      api.account.generateInsight({ accountId: t.accountId }),
    'ticket.archive': (api, _own, t) => api.ticket.archive({ id: t.ticketId }),
    'ticket.create with an assignee': (api, _own, t) =>
      api.ticket.create({ ...newTicket, assigneeId: t.userId }),
    'ticket.create with a contact': (api, _own, t) =>
      api.ticket.create({ ...newTicket, contactId: t.contactId }),
    'ticket.create with a policy': (api, _own, t) =>
      api.ticket.create({ ...newTicket, slaPolicyId: t.slaPolicyId }),
    'ticket.bulkAssign to a user': (api, own, t) =>
      api.ticket.bulkAssign({ ticketIds: [own.ticketId], assigneeId: t.userId }),
    'ticketRouting.autoRoute': (api, _own, t) =>
      api.ticketRouting.autoRoute({ ticketId: t.ticketId }),
    'appointments.addAttendee': (api, own, t) =>
      api.appointments.addAttendee({ appointmentId: own.appointmentId, userId: t.userId }),
    'appointments.addAttendee to an appointment': (api, own, t) =>
      api.appointments.addAttendee({ appointmentId: t.appointmentId, userId: own.userId }),
    'routing.autoRouteLead': (api, _own, t) => api.routing.autoRouteLead({ leadId: t.leadId }),
    'experiment.update': (api, _own, t) =>
      api.experiment.update({ experimentId: t.experimentId, data: { name: 'changed' } }),
    'experiment.start': (api, _own, t) => api.experiment.start({ experimentId: t.experimentId }),
    'experiment.complete': (api, _own, t) =>
      api.experiment.complete({ experimentId: t.experimentId }),
    'experiment.archive': (api, _own, t) =>
      api.experiment.archive({ experimentId: t.experimentId }),
    'experiment.assignVariant of an experiment': (api, own, t) =>
      api.experiment.assignVariant({ experimentId: t.experimentId, leadId: own.leadId }),
    'lead.convertToDeal': (api, _own, t) => api.lead.convertToDeal({ leadId: t.leadId }),
    'lead.scoreWithAI': (api, _own, t) => api.lead.scoreWithAI({ leadId: t.leadId }),
    'task.archive': (api, _own, t) => api.task.archive({ id: t.taskId }),
    'task.assign to an opportunity': (api, own, t) =>
      api.task.assign({
        taskId: own.taskId,
        entityType: 'opportunity',
        entityId: t.opportunityId,
      }),
    'contact.getById': (api, _own, t) => api.contact.getById({ id: t.contactId }),
    'contact.update': (api, _own, t) =>
      api.contact.update({ id: t.contactId, firstName: 'Changed' }),
    'contact.updateEmail': (api, _own, t) =>
      api.contact.updateEmail({ id: t.contactId, email: `new-${TAG}@example.invalid` }),
    'contact.delete': (api, _own, t) => api.contact.delete({ id: t.contactId }),
    'contact.linkToAccount': (api, own, t) =>
      api.contact.linkToAccount({ contactId: own.contactId, accountId: t.accountId }),
    'contact.linkToAccount of a contact': (api, own, t) =>
      api.contact.linkToAccount({ contactId: t.contactId, accountId: own.accountId }),
    'contact.unlinkFromAccount': (api, _own, t) =>
      api.contact.unlinkFromAccount({ contactId: t.contactId }),
    'contact.unlinkFromLead': (api, _own, t) =>
      api.contact.unlinkFromLead({ contactId: t.contactId }),
    'account.getById': (api, _own, t) => api.account.getById({ id: t.accountId }),
    'account.update': (api, _own, t) => api.account.update({ id: t.accountId, name: 'changed' }),
    'account.updateRevenue': (api, _own, t) =>
      api.account.updateRevenue({ id: t.accountId, revenue: 5 }),
    'account.updateEmployeeCount': (api, _own, t) =>
      api.account.updateEmployeeCount({ id: t.accountId, employees: 5 }),
    'account.categorizeIndustry': (api, _own, t) =>
      api.account.categorizeIndustry({ id: t.accountId, industry: 'Retail' }),
    'account.delete': (api, _own, t) => api.account.delete({ id: t.accountId }),
    'account.getContacts': (api, _own, t) => api.account.getContacts({ accountId: t.accountId }),
    'account.getOpportunities': (api, _own, t) =>
      api.account.getOpportunities({ accountId: t.accountId }),
    'account.getActivity': (api, _own, t) => api.account.getActivity({ accountId: t.accountId }),
    'account.getHierarchy': (api, _own, t) => api.account.getHierarchy({ accountId: t.accountId }),
    'account.setParent': (api, own, t) =>
      api.account.setParent({ accountId: own.accountId, parentAccountId: t.accountId }),
    'account.setParent of an account': (api, own, t) =>
      api.account.setParent({ accountId: t.accountId, parentAccountId: own.accountId }),
    'opportunity.update': (api, _own, t) =>
      api.opportunity.update({ id: t.opportunityId, name: 'changed' }),
    'opportunity.delete': (api, _own, t) => api.opportunity.delete({ id: t.opportunityId }),
    'opportunity.restore': (api, _own, t) => api.opportunity.restore({ id: t.opportunityId }),
    'opportunity.permanentDelete': (api, _own, t) =>
      api.opportunity.permanentDelete({ id: t.opportunityId }),
    'opportunity.moveStage': (api, _own, t) =>
      api.opportunity.moveStage({ id: t.opportunityId, targetStage: 'QUALIFICATION' }),
    'chainVersion.getById': (api, _own, t) => api.chainVersion.getById({ versionId: t.versionId }),
    'chainVersion.update': (api, _own, t) =>
      api.chainVersion.update({ versionId: t.versionId, data: { description: 'changed' } }),
    'chainVersion.compare': (api, own, t) =>
      api.chainVersion.compare({ versionIdA: own.versionId, versionIdB: t.versionId }),
  };

  describe.each(Object.entries(byId))('%s', (_name, call) => {
    it('keeps to the request scope', async () => {
      const before = await rowsOf(b);
      const own = await rowsOf(a);
      await expect(call(callerFor(a), a, b)).rejects.toMatchObject({ code: 'NOT_FOUND' });
      expect(await rowsOf(b)).toEqual(before);
      expect(await rowsOf(a)).toEqual(own);
    });
  });

  // Calls that end in a queue or need another state first have no control here.
  const noControl = new Set([
    'account.generateInsight',
    'account.delete',
    'account.setParent',
    'account.setParent of an account',
    'contact.unlinkFromAccount',
    'experiment.update',
    'experiment.start',
    'experiment.archive',
    'lead.convertToDeal',
    'opportunity.restore',
    'opportunity.permanentDelete',
    'routing.autoRouteLead',
    'task.archive',
    'task.complete',
    'ticket.archive',
    'ticketRouting.autoRoute',
  ]);
  it.each(Object.entries(byId).filter(([name]) => !noControl.has(name)))(
    'control: %s works inside the workspace',
    async (_name, call) => {
      await call(callerFor(b), b, b);
    }
  );

  it('experiment.getById keeps to the request scope', async () => {
    const input = { experimentId: b.experimentId };
    expect(await callerFor(a).experiment.getById(input)).toBeNull();
    expect(await callerFor(b).experiment.getById(input)).toMatchObject({ id: b.experimentId });
  });

  it('keeps bulk ticket calls to the request scope', async () => {
    const before = await rowsOf(b);
    const api = callerFor(a);
    const ticketIds = [b.ticketId];
    for (const result of [
      await api.ticket.bulkAssign({ ticketIds, assigneeId: a.userId }),
      await api.ticket.bulkUpdateStatus({ ticketIds, status: 'IN_PROGRESS' }),
      await api.ticket.bulkResolve({ ticketIds }),
      await api.ticket.bulkEscalate({ ticketIds }),
      await api.ticket.bulkClose({ ticketIds }),
    ]) {
      expect(result.updated).toBe(0);
    }
    expect(await rowsOf(b)).toEqual(before);
  });

  it('marks the notifications of the caller as read', async () => {
    const before = await rowsOf(b);
    const result = await callerFor(a).notifications.markAsRead({
      notificationIds: [a.notificationId, b.notificationId],
    });
    expect(result.updatedCount).toBe(1);
    expect(await rowsOf(b)).toEqual(before);
  });

  it('keeps simultaneous requests apart', async () => {
    const [apiA, apiB] = [callerFor(a), callerFor(b)];
    const rounds = Array.from({ length: 10 }, (_, i) => i);
    const results = await Promise.allSettled(
      rounds.flatMap(() => [
        apiA.ticket.getById({ id: a.ticketId }),
        apiB.ticket.getById({ id: b.ticketId }),
        apiA.ticket.getById({ id: b.ticketId }),
        apiB.ticket.getById({ id: a.ticketId }),
      ])
    );
    results.forEach((r, i) => {
      if (i % 4 === 0) expect(r).toMatchObject({ value: { id: a.ticketId } });
      else if (i % 4 === 1) expect(r).toMatchObject({ value: { id: b.ticketId } });
      else expect(r).toMatchObject({ reason: { code: 'NOT_FOUND' } });
    });
  });

  it('keeps the scope inside a transaction', async () => {
    const input = (leadId: string) => ({ leadId, createAccount: false });
    const before = await rowsOf(b);
    await expect(callerFor(a).lead.convert(input(b.leadId))).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(await rowsOf(b)).toEqual(before);

    await prisma.lead.update({ where: { id: a.leadId }, data: { status: 'QUALIFIED' } });
    await callerFor(a).lead.convert(input(a.leadId));
    const lead = await prisma.lead.findUnique({ where: { id: a.leadId } });
    expect(lead.status).toBe('CONVERTED');
    expect(await rowsOf(b)).toEqual(before);
  });

  it('lets a public call reach the services as system work', async () => {
    // An unmarked call would answer INTERNAL_SERVER_ERROR instead of "invalid link".
    await expect(
      callerFor(null).privacy.verify({
        requestId: '00000000-0000-4000-8000-000000000009',
        token: 'A'.repeat(43),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('refuses a service call that nobody marked, and allows marked system work', async () => {
    await expect(services.ticket.findById(b.ticketId)).rejects.toThrow(
      scope.MissingRequestScopeError
    );
    await expect(
      scope.runAsSystem('test', () => services.ticket.findById(b.ticketId))
    ).resolves.toMatchObject({ id: b.ticketId });
  });
});
