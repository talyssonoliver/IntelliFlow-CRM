/**
 * Survey routers (MVP-012): the staff `send` / settings calls and the public answer router.
 * Invented names only.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { feedbackSurveyRouter } from '../feedbackSurvey.router';
import {
  publicSurveyRouter,
  surveyLookupLimiter,
  surveySubmitLimiter,
} from '../publicSurvey.router';
import { hashSurveyToken } from '../survey-token';
import { MockNotificationServiceAdapter } from '@intelliflow/adapters';

const TENANT = '00000000-0000-4000-8000-000000000001';
const TOKEN = 'k'.repeat(43);

function staffCtx(overrides: Record<string, unknown> = {}) {
  const prismaWithTenant = {
    contact: {
      // c1 belongs to u-owner: a regular staff member (u1) only sees it when the where carries
      // their own ownerId, the same predicate the contact router applies.
      findFirst: vi.fn(async ({ where }: any) =>
        where.id === 'c1' &&
        where.tenantId === TENANT &&
        (where.ownerId === undefined || where.ownerId === 'u-owner')
          ? {
              id: 'c1',
              email: 'mara@example.invalid',
              firstName: 'Mara',
              lastName: 'Quill',
              accountId: null,
            }
          : null
      ),
      findMany: vi.fn(async ({ where }: any) =>
        (where.id?.in ?? [])
          .filter(
            (id: string) =>
              where.ownerId === undefined || (id === 'c1' && where.ownerId === 'u-owner')
          )
          .map((id: string) => ({ id }))
      ),
    },
    tenant: { findUnique: vi.fn(async () => ({ name: 'Harbour Mill Co' })) },
    feedbackSurvey: {
      create: vi.fn(async () => ({ id: 's1' })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      // Two answers: one from c1 (the owner's contact) and one from a contact nobody here owns.
      findMany: vi.fn(async ({ where }: any = {}) =>
        [
          {
            id: 's9',
            contactId: 'c1',
            type: 'NPS',
            score: 9,
            comment: 'Setup took one afternoon.',
            sentiment: 'POSITIVE',
            contactName: 'Mara Quill',
            respondedAt: new Date('2026-11-20T10:00:00Z'),
          },
          {
            id: 's10',
            contactId: 'c-hidden',
            type: 'NPS',
            score: 3,
            comment: 'Billing was a mess.',
            sentiment: 'NEGATIVE',
            contactName: 'Orin Vale',
            respondedAt: new Date('2026-11-19T10:00:00Z'),
          },
        ].filter((r) => !where?.contactId?.in || where.contactId.in.includes(r.contactId))
      ),
    },
    processingRestriction: { findFirst: vi.fn(async () => null) },
    feedbackSurveyOptOut: { findFirst: vi.fn(async () => null) },
    $executeRaw: vi.fn(async () => 0),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prismaWithTenant)),
    feedbackSurveySetting: {
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async () => ({})),
    },
  };
  return {
    // The tenant middleware derives prismaWithTenant from prisma, so the stand-in goes here.
    prisma: prismaWithTenant,
    prismaWithTenant,
    user: {
      userId: 'u1',
      email: 'a@example.invalid',
      role: 'ADMIN',
      tenantId: TENANT,
      emailVerified: true,
    },
    tenant: {
      tenantId: TENANT,
      tenantType: 'user',
      userId: 'u1',
      role: 'ADMIN',
      canAccessAllTenantData: false,
    },
    adapters: { notificationService: { sendEmail: vi.fn(async () => ({ isFailure: false })) } },
    services: {},
    ...overrides,
  } as any;
}

describe('feedbackSurvey.recentComments', () => {
  it('reads only this tenant answered surveys with a comment, newest first, at most 20', async () => {
    const ctx = staffCtx();
    const caller = feedbackSurveyRouter.createCaller(ctx);
    const from = new Date('2026-09-01T00:00:00Z');
    const to = new Date('2026-11-28T00:00:00Z');
    const rows = await caller.recentComments({ dateFrom: from, dateTo: to, surveyType: 'NPS' });
    expect(rows.map((r: any) => r.id)).toEqual(['s9', 's10']);
    const args = ctx.prismaWithTenant.feedbackSurvey.findMany.mock.calls[0][0];
    expect(args.where).toMatchObject({
      tenantId: TENANT,
      status: { in: ['RESPONDED', 'FOLLOWED_UP', 'CLOSED'] },
      comment: { not: null },
      type: 'NPS',
      // The same cohort the scores use (createdAt), so comments and cards never disagree.
      createdAt: { gte: from, lte: to },
    });
    // respondedAt only orders the list; the period is never applied to it.
    expect(args.where.respondedAt).toEqual({ not: null });
    expect(args.orderBy).toEqual([{ respondedAt: 'desc' }, { id: 'desc' }]);
    expect(args.take).toBe(20);
    expect(args.select).not.toHaveProperty('contactEmail');
    expect(args.select).not.toHaveProperty('tokenHash');
  });
});

describe('feedbackSurvey.recentComments contact scope', () => {
  const staff = {
    user: {
      userId: 'u1',
      email: 's@example.invalid',
      role: 'USER',
      tenantId: TENANT,
      emailVerified: true,
    },
    tenant: {
      tenantId: TENANT,
      tenantType: 'user',
      userId: 'u1',
      role: 'USER',
      canAccessAllTenantData: false,
    },
  };

  it('a regular staff member sees only comments from contacts they can access', async () => {
    const ctx = staffCtx({ ...staff });
    // The staff user owns nothing visible: the ownership predicate must reach the contact lookup.
    const rows = await feedbackSurveyRouter.createCaller(ctx).recentComments({});
    expect(rows).toEqual([]);
    const lookup = ctx.prismaWithTenant.contact.findMany.mock.calls[0][0];
    expect(lookup.where).toMatchObject({ tenantId: TENANT, ownerId: 'u1' });
  });

  it('an admin sees every comment in the tenant', async () => {
    const ctx = staffCtx();
    const rows = await feedbackSurveyRouter.createCaller(ctx).recentComments({});
    expect(rows).toHaveLength(2);
    expect(ctx.prismaWithTenant.contact.findMany).not.toHaveBeenCalled();
  });
});

/** Evaluates the Prisma filters recentComments uses against one stored row. */
function matchesWhere(row: Record<string, any>, where: Record<string, any>): boolean {
  const same = (a: any, b: any) =>
    a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b;
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as any[]).some((branch) => matchesWhere(row, branch));
    if (key === 'NOT') return !matchesWhere(row, cond);
    const value = row[key];
    if (cond === null || typeof cond !== 'object' || cond instanceof Date) return same(value, cond);
    return Object.entries(cond).every(([op, arg]: [string, any]) => {
      if (op === 'in') return arg.includes(value);
      if (op === 'not') return arg === null ? value != null : !same(value, arg);
      if (op === 'lt') return value != null && value < arg;
      if (op === 'gte') return value != null && value >= arg;
      if (op === 'lte') return value != null && value <= arg;
      throw new Error(`operator not modelled: ${op}`);
    });
  });
}

describe('feedbackSurvey.recentComments for a scoped user with many other answers', () => {
  it('keeps looking past the first batches until it finds their own contact comments', async () => {
    const ctx = staffCtx({
      user: {
        userId: 'u1',
        email: 's@example.invalid',
        role: 'USER',
        tenantId: TENANT,
        emailVerified: true,
      },
      tenant: {
        tenantId: TENANT,
        tenantType: 'user',
        userId: 'u1',
        role: 'USER',
        canAccessAllTenantData: false,
      },
    });
    // 700 answers, all answered at the same instant (ties). u1 owns two contacts: one answer is the
    // last row of the first batch of 200, the other is beyond the second and third batches.
    const tie = new Date('2026-11-01T00:00:00Z');
    const mk = (id: string, contactId: string, at: Date) => ({
      id,
      contactId,
      tenantId: TENANT,
      status: 'RESPONDED',
      type: 'NPS',
      score: 5,
      comment: 'x',
      sentiment: 'NEUTRAL',
      contactName: id,
      respondedAt: at,
      createdAt: at,
    });
    // Newest id first on a tie (the order the query asks for): o0699 ... o0500 are the first 200.
    const mine = new Set(['o0500', 'o0050']);
    const store = Array.from({ length: 700 }, (_, i) => {
      const id = `o${String(i).padStart(4, '0')}`;
      return mk(id, mine.has(id) ? `cmine-${id}` : `x${i}`, tie);
    });
    const reads: any[] = [];
    ctx.prismaWithTenant.feedbackSurvey.findMany = vi.fn(
      async ({ where, orderBy, skip = 0, take }: any) => {
        reads.push(where);
        // A newer answer arrives from someone else between the first and the second read.
        if (reads.length === 2) {
          store.unshift(mk('zz-new', 'x-new', new Date('2026-12-01T00:00:00Z')));
        }
        expect(orderBy).toEqual([{ respondedAt: 'desc' }, { id: 'desc' }]);
        // The whole predicate is evaluated, so a wrong timestamp or id in the cursor drops rows.
        return [...store]
          .filter((row) => matchesWhere(row, where))
          .sort(
            (x, y) => y.respondedAt.getTime() - x.respondedAt.getTime() || y.id.localeCompare(x.id)
          )
          .slice(skip, skip + take);
      }
    );
    ctx.prismaWithTenant.contact.findMany = vi.fn(async ({ where }: any) =>
      where.id.in.filter((id: string) => id.startsWith('cmine-')).map((id: string) => ({ id }))
    );
    const rows = await feedbackSurveyRouter.createCaller(ctx).recentComments({});
    // Both visible answers, once each, in order: nothing repeated or skipped by the newer answer.
    expect(rows.map((r: any) => r.id)).toEqual(['o0500', 'o0050']);
    // The second read starts strictly after the last row of the first (o0500), tie-break included.
    expect(reads[0]).not.toHaveProperty('OR');
    expect(reads[1].OR).toEqual([
      { respondedAt: { lt: tie } },
      { respondedAt: tie, id: { lt: 'o0500' } },
    ]);
    expect(reads.length).toBeGreaterThanOrEqual(4);
  });
});

describe('feedbackSurvey.send', () => {
  it('emails the contact and reports delivery', async () => {
    const ctx = staffCtx();
    const caller = feedbackSurveyRouter.createCaller(ctx);
    const result = await caller.send({ contactId: 'c1', surveyType: 'CSAT' });
    expect(result).toEqual({ surveyId: 's1', delivered: true });
    expect(ctx.adapters.notificationService.sendEmail).toHaveBeenCalledOnce();
    const created = ctx.prismaWithTenant.feedbackSurvey.create.mock.calls[0][0].data;
    expect(created).toMatchObject({
      tenantId: TENANT,
      type: 'CSAT',
      trigger: 'MANUAL',
      sentById: 'u1',
    });
  });

  it('an unverified session is FORBIDDEN before the sender is called', async () => {
    const ctx = staffCtx();
    ctx.user.emailVerified = false;
    const caller = feedbackSurveyRouter.createCaller(ctx);
    await expect(caller.send({ contactId: 'c1', surveyType: 'NPS' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(ctx.adapters.notificationService.sendEmail).not.toHaveBeenCalled();
    expect(ctx.prismaWithTenant.feedbackSurvey.create).not.toHaveBeenCalled();
  });

  it('a regular staff member cannot survey a contact they do not own (NOT_FOUND)', async () => {
    const ctx = staffCtx({
      user: {
        userId: 'u1',
        email: 's@example.invalid',
        role: 'USER',
        tenantId: TENANT,
        emailVerified: true,
      },
      tenant: {
        tenantId: TENANT,
        tenantType: 'user',
        userId: 'u1',
        role: 'USER',
        canAccessAllTenantData: false,
      },
    });
    const caller = feedbackSurveyRouter.createCaller(ctx);
    await expect(caller.send({ contactId: 'c1', surveyType: 'NPS' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(ctx.adapters.notificationService.sendEmail).not.toHaveBeenCalled();
    expect(ctx.prismaWithTenant.contact.findFirst.mock.calls[0][0].where).toMatchObject({
      id: 'c1',
      tenantId: TENANT,
      ownerId: 'u1',
    });
  });

  it('a contact outside the tenant is NOT_FOUND', async () => {
    const caller = feedbackSurveyRouter.createCaller(staffCtx());
    await expect(caller.send({ contactId: 'c-other', surveyType: 'NPS' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('refuses CES (not a sendable type) and body tenant ids', async () => {
    const caller = feedbackSurveyRouter.createCaller(staffCtx());
    await expect(caller.send({ contactId: 'c1', surveyType: 'CES' } as any)).rejects.toThrow();
    await expect(
      caller.send({ contactId: 'c1', surveyType: 'NPS', tenantId: 'x' } as any)
    ).rejects.toThrow();
  });

  it('says so when email sending is not set up', async () => {
    const caller = feedbackSurveyRouter.createCaller(staffCtx({ adapters: {} }));
    await expect(caller.send({ contactId: 'c1', surveyType: 'NPS' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  });

  it('with only the mock mail adapter it is PRECONDITION_FAILED and creates no survey', async () => {
    const mock = new MockNotificationServiceAdapter();
    const ctx = staffCtx({ adapters: { notificationService: mock } });
    const caller = feedbackSurveyRouter.createCaller(ctx);
    await expect(caller.send({ contactId: 'c1', surveyType: 'NPS' })).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
    expect(ctx.prismaWithTenant.feedbackSurvey.create).not.toHaveBeenCalled();
    expect(mock.sentEmails).toHaveLength(0);
  });
});

describe('feedbackSurvey.searchContacts', () => {
  it('uses every word of a long full name, none are dropped', async () => {
    const ctx = staffCtx();
    ctx.prismaWithTenant.contact.findMany = vi.fn(async () => []);
    await feedbackSurveyRouter
      .createCaller(ctx)
      .searchContacts({ search: 'Maria Clara de Souza Lima Santos' });
    expect(ctx.prismaWithTenant.contact.findMany.mock.calls[0][0].where.AND).toHaveLength(6);
  });

  it('finds a contact by full name: every word must match the name or email', async () => {
    const ctx = staffCtx();
    ctx.prismaWithTenant.contact.findMany = vi.fn(async () => []);
    await feedbackSurveyRouter.createCaller(ctx).searchContacts({ search: ' Mara  Quill ' });
    const where = ctx.prismaWithTenant.contact.findMany.mock.calls[0][0].where;
    expect(where.tenantId).toBe(TENANT);
    expect(where.AND).toHaveLength(2);
    expect(JSON.stringify(where.AND[0])).toContain('Mara');
    expect(JSON.stringify(where.AND[1])).toContain('Quill');
  });

  it('applies the owner predicate for a regular staff member', async () => {
    const ctx = staffCtx({
      user: {
        userId: 'u1',
        email: 's@example.invalid',
        role: 'USER',
        tenantId: TENANT,
        emailVerified: true,
      },
      tenant: {
        tenantId: TENANT,
        tenantType: 'user',
        userId: 'u1',
        role: 'USER',
        canAccessAllTenantData: false,
      },
    });
    ctx.prismaWithTenant.contact.findMany = vi.fn(async () => []);
    await feedbackSurveyRouter.createCaller(ctx).searchContacts({ search: 'mara' });
    expect(ctx.prismaWithTenant.contact.findMany.mock.calls[0][0].where.ownerId).toBe('u1');
  });
});

describe('feedbackSurvey settings', () => {
  it('defaults both switches OFF when the tenant has no row', async () => {
    const caller = feedbackSurveyRouter.createCaller(staffCtx());
    expect(await caller.getSettings()).toEqual({
      autoSendOnDealWon: false,
      autoSendOnTicketResolved: false,
    });
  });

  it("saves only the switch that changed, so another admin's change is not undone", async () => {
    const ctx = staffCtx();
    const caller = feedbackSurveyRouter.createCaller(ctx);
    await caller.updateSettings({ autoSendOnTicketResolved: true });
    expect(ctx.prismaWithTenant.feedbackSurveySetting.upsert).toHaveBeenCalledWith({
      where: { tenantId: TENANT },
      create: { tenantId: TENANT, autoSendOnTicketResolved: true },
      update: { autoSendOnTicketResolved: true },
    });
  });

  it('refuses a save that changes nothing', async () => {
    const caller = feedbackSurveyRouter.createCaller(staffCtx());
    await expect(caller.updateSettings({})).rejects.toThrow();
  });
});

describe('publicSurvey.unsubscribe', () => {
  const unsubRow = { id: 's1', tenantId: TENANT, contactEmail: 'Mara@Example.invalid' };

  function ctxFor(found: unknown) {
    const prisma = {
      feedbackSurvey: {
        findUnique: vi.fn(async ({ where }: any) =>
          found && where.unsubscribeTokenHash === hashSurveyToken(TOKEN) ? found : null
        ),
      },
      feedbackSurveyOptOut: { upsert: vi.fn(async () => ({})) },
      $executeRaw: vi.fn(async () => 0),
      $transaction: vi.fn(async (fn: (tx: unknown) => unknown) => fn(prisma)),
    };
    return {
      prisma,
      ctx: {
        prisma,
        req: new Request('http://x', { headers: { 'x-forwarded-for': '8.8.8.8' } }),
      } as any,
    };
  }

  beforeEach(() => surveySubmitLimiter.reset());

  it('records the opt-out for the survey tenant and the lower-cased address', async () => {
    const { ctx, prisma } = ctxFor(unsubRow);
    expect(await publicSurveyRouter.createCaller(ctx).unsubscribe({ token: TOKEN })).toEqual({
      status: 'ok',
    });
    expect(prisma.feedbackSurveyOptOut.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { tenantId_email: { tenantId: TENANT, email: 'mara@example.invalid' } },
      })
    );
  });

  it('an unknown token answers invalid and writes nothing; body tenant ids are refused', async () => {
    const { ctx, prisma } = ctxFor(null);
    const caller = publicSurveyRouter.createCaller(ctx);
    expect(await caller.unsubscribe({ token: TOKEN })).toEqual({ status: 'invalid' });
    await expect(caller.unsubscribe({ token: TOKEN, tenantId: 'x' } as any)).rejects.toThrow();
    expect(prisma.feedbackSurveyOptOut.upsert).not.toHaveBeenCalled();
  });
});

describe('publicSurvey router', () => {
  const row = {
    id: 's1',
    tenantId: TENANT,
    type: 'NPS',
    status: 'SENT',
    tokenExpiresAt: new Date(Date.now() + 86_400_000),
    tokenUsedAt: null,
  };

  function publicCtx(found: unknown = row) {
    const prisma = {
      tenant: { findUnique: vi.fn(async () => ({ name: 'Harbour Mill Co' })) },
      feedbackSurvey: {
        findUnique: vi.fn(async ({ where }: any) =>
          found && where.tokenHash === hashSurveyToken(TOKEN) ? found : null
        ),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    };
    return {
      ctx: {
        prisma,
        req: new Request('http://x', { headers: { 'x-forwarded-for': '9.9.9.9' } }),
      } as any,
      prisma,
    };
  }

  beforeEach(() => {
    surveyLookupLimiter.reset();
    surveySubmitLimiter.reset();
  });

  it('get returns the company name and nothing else about the tenant', async () => {
    const { ctx } = publicCtx();
    const result = await publicSurveyRouter.createCaller(ctx).get({ token: TOKEN });
    expect(result).toEqual({ status: 'ok', surveyType: 'NPS', companyName: 'Harbour Mill Co' });
  });

  it('get for an unknown token says invalid', async () => {
    const { ctx } = publicCtx(null);
    expect(await publicSurveyRouter.createCaller(ctx).get({ token: TOKEN })).toEqual({
      status: 'invalid',
    });
  });

  it('rejects malformed tokens and extra fields before any database read', async () => {
    const { ctx, prisma } = publicCtx();
    const caller = publicSurveyRouter.createCaller(ctx);
    await expect(caller.get({ token: 'short' })).rejects.toThrow();
    await expect(caller.submit({ token: TOKEN, score: 5, tenantId: 'x' } as any)).rejects.toThrow();
    await expect(caller.submit({ token: TOKEN, score: 11 })).rejects.toThrow();
    expect(prisma.feedbackSurvey.findUnique).not.toHaveBeenCalled();
  });

  it('submit stores the answer', async () => {
    const { ctx, prisma } = publicCtx();
    const result = await publicSurveyRouter
      .createCaller(ctx)
      .submit({ token: TOKEN, score: 10, comment: 'Lovely' });
    expect(result).toEqual({ status: 'ok' });
    expect((prisma.feedbackSurvey.updateMany.mock.calls as any)[0][0].data).toMatchObject({
      score: 10,
      comment: 'Lovely',
      status: 'RESPONDED',
    });
  });

  it('two visitors behind the same proxy are throttled separately (x-real-ip wins)', async () => {
    const { prisma } = publicCtx();
    const asVisitor = (ip: string) =>
      publicSurveyRouter.createCaller({
        prisma,
        req: new Request('http://x', {
          // One shared proxy chain for everybody; only x-real-ip tells the visitors apart.
          headers: { 'x-real-ip': ip, 'x-forwarded-for': '10.0.0.9, 10.0.0.1' },
        }),
      } as any);
    await asVisitor('7.7.7.1').submit({ token: TOKEN, score: 10 });
    await expect(asVisitor('7.7.7.2').submit({ token: TOKEN, score: 10 })).resolves.toBeDefined();
    await expect(asVisitor('7.7.7.1').submit({ token: TOKEN, score: 10 })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
  });

  it('throttles a second submit from the same address', async () => {
    const { ctx } = publicCtx();
    const caller = publicSurveyRouter.createCaller(ctx);
    await caller.submit({ token: TOKEN, score: 10 });
    await expect(caller.submit({ token: TOKEN, score: 10 })).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
  });
});
