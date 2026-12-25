/**
 * Inbound Router tests — portal /discover -> CRM Lead intake.
 *
 * Covers:
 *  - 401 when bearer missing or wrong
 *  - 500 when PORTAL_INTERNAL_SECRET unset, or tenant/user env missing
 *  - 200 created on first call (leadService.createLead invoked with
 *    correct tenantId/ownerId/source/tags)
 *  - 200 idempotent retry returns the existing lead (created: false)
 *  - Duplicate-email path resolves to the existing lead instead of erroring
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';

// The lead AI enqueue (scoring, qualification, next best action) is detached and reads the
// lead itself; it is asserted in its own tests and must not consume this file's prisma mocks.
vi.mock('../../lead/lead-scoring-enqueue', () => ({
  enqueueLeadAiById: vi.fn(async () => undefined),
}));

import { inboundRouter } from '../inbound.router';
import { enqueueLeadAiById } from '../../lead/lead-scoring-enqueue';
import { createTestContext, prismaMock, mockServices } from '../../../test/setup';

const TENANT_ID = '00000000-0000-4000-8000-000000000900';
const SYSTEM_USER_ID = '00000000-0000-4000-8000-000000000901';
// Test-only constant — clearly labelled so the repo-policy pre-commit
// hook does not flag it as a real key. Length must be >= 16 to satisfy
// the inbound router's PORTAL_INTERNAL_SECRET min-length check.
const SECRET = 'test-bearer-do-not-use-in-production';

function headersWith(value: string | undefined): Headers {
  const h = new Headers();
  if (value !== undefined) h.set('Authorization', value);
  return h;
}

function buildCtx(authHeader: string | undefined) {
  return createTestContext({
    req: { headers: headersWith(authHeader) } as unknown as Request,
  });
}

const BASE_INPUT = {
  submissionId: 'submission_abc_123',
  email: 'jane@acme.example',
  firstName: 'Jane',
  lastName: 'Doe',
  company: 'Acme Studios',
  phone: '+44 20 7946 0000',
  website: 'https://acme.example',
  location: 'London, UK',
};

describe('inboundRouter — portal /discover intake', () => {
  beforeEach(() => {
    vi.stubEnv('PORTAL_INTERNAL_SECRET', SECRET);
    vi.stubEnv('LEANGENCY_TENANT_ID', TENANT_ID);
    vi.stubEnv('LEANGENCY_SYSTEM_USER_ID', SYSTEM_USER_ID);
  });

  it('returns 401 when Authorization header is missing', async () => {
    const caller = inboundRouter.createCaller(buildCtx(undefined) as never);
    await expect(caller.createLead(BASE_INPUT)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('returns 401 when bearer token does not match the secret', async () => {
    const caller = inboundRouter.createCaller(buildCtx('Bearer wrong-token') as never);
    await expect(caller.createLead(BASE_INPUT)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('returns 500 when PORTAL_INTERNAL_SECRET is unset', async () => {
    vi.stubEnv('PORTAL_INTERNAL_SECRET', '');
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(caller.createLead(BASE_INPUT)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  it('returns 500 when LEANGENCY_TENANT_ID is unset', async () => {
    vi.stubEnv('LEANGENCY_TENANT_ID', '');
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(caller.createLead(BASE_INPUT)).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
    });
  });

  it('creates a Lead and tags it with the submissionId on first call', async () => {
    // Dedup query: no existing lead with this submission tag
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: 'lead_new_1' } },
    });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.createLead(BASE_INPUT);

    expect(result).toEqual({
      leadId: 'lead_new_1',
      tenantId: TENANT_ID,
      submissionId: BASE_INPUT.submissionId,
      created: true,
    });

    expect(mockServices.lead.createLead).toHaveBeenCalledTimes(1);
    const call = (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call).toMatchObject({
      email: BASE_INPUT.email,
      firstName: 'Jane',
      lastName: 'Doe',
      company: 'Acme Studios',
      source: 'WEBSITE',
      ownerId: SYSTEM_USER_ID,
      tenantId: TENANT_ID,
    });
    expect(call.tags).toEqual(
      expect.arrayContaining(['portal-discover', `submission:${BASE_INPUT.submissionId}`])
    );
    // A portal lead gets the same AI work as an in-app lead (it was never scored before).
    expect(enqueueLeadAiById).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: expect.any(Function) }),
      { leadId: 'lead_new_1', tenantId: TENANT_ID, correlationId: 'portal-lead-lead_new_1' }
    );
  });

  it.each([
    // Handed over as it is stored, so the lead holds the same form as one from triage or the app.
    ['020 7946 0000', '+442079460000', 0],
    ['7700900000', undefined, 1],
  ])('keeps the enquiry when its phone is %s', async (sent, savedPhone, notes) => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    vi.mocked(mockServices.lead.createLead).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: 'lead_phone_1' } },
    } as never);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.createLead({ ...BASE_INPUT, phone: sent });

    expect(result.created).toBe(true);
    expect(vi.mocked(mockServices.lead.createLead).mock.calls[0][0].phone).toBe(savedPhone);
    expect(prismaMock.leadActivity.createMany).toHaveBeenCalledTimes(notes);
    if (notes > 0) {
      expect(prismaMock.leadActivity.createMany).toHaveBeenCalledWith({
        skipDuplicates: true,
        data: expect.objectContaining({
          type: 'NOTE',
          leadId: 'lead_phone_1',
          tenantId: TENANT_ID,
          description: expect.stringContaining(sent),
        }),
      });
    }
  });

  it('writes the note about an unread phone on a retry, with the id of the first try', async () => {
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const enquiry = { ...BASE_INPUT, phone: '7700900000' };
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    vi.mocked(mockServices.lead.createLead).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: 'lead_phone_2' } },
    } as never);
    await caller.createLead(enquiry);

    // The first run made the lead and may have stopped before the note.
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: 'lead_phone_2', phone: null } as never);
    const retry = await caller.createLead(enquiry);

    expect(retry).toMatchObject({ created: false, leadId: 'lead_phone_2' });
    const [first, second] = prismaMock.leadActivity.createMany.mock.calls.map(([args]) => args);
    expect(first?.data).toMatchObject({
      id: expect.any(String),
      leadId: 'lead_phone_2',
      description: expect.stringContaining('7700900000'),
    });
    expect(second?.skipDuplicates).toBe(true);
    expect((second?.data as { id: string }).id).toBe((first?.data as { id: string }).id);
  });

  it('writes no note on a retry when somebody has saved a phone since', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({
      id: 'lead_phone_3',
      phone: '+447700900000',
    } as never);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await caller.createLead({ ...BASE_INPUT, phone: '7700900000' });

    expect(prismaMock.leadActivity.createMany).not.toHaveBeenCalled();
  });

  it('is idempotent — second call with same submissionId returns existing lead', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: 'lead_existing_1' } as never);
    vi.mocked(enqueueLeadAiById).mockClear();

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.createLead(BASE_INPUT);

    expect(result).toEqual({
      leadId: 'lead_existing_1',
      tenantId: TENANT_ID,
      submissionId: BASE_INPUT.submissionId,
      created: false,
    });
    expect(mockServices.lead.createLead).not.toHaveBeenCalled();
    // A repeated submission creates nothing and queues nothing.
    expect(enqueueLeadAiById).not.toHaveBeenCalled();
  });

  it('on duplicate-email failure, looks up and returns the existing lead', async () => {
    // First lookup (by submission tag) returns null
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: true,
      error: { message: 'Lead with email jane@acme.example already exists' },
    });
    // Fallback lookup (by email) returns the existing lead
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: 'lead_dup_1' } as never);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.createLead(BASE_INPUT);

    expect(result).toEqual({
      leadId: 'lead_dup_1',
      tenantId: TENANT_ID,
      submissionId: BASE_INPUT.submissionId,
      created: false,
    });
  });

  it('passes extraTags through alongside the auto-applied tags', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: 'lead_tagged_1' } },
    });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await caller.createLead({ ...BASE_INPUT, extraTags: ['campaign:spring-2026', 'hot'] });

    const call = (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(call.tags).toEqual([
      'portal-discover',
      `submission:${BASE_INPUT.submissionId}`,
      'campaign:spring-2026',
      'hot',
    ]);
  });

  it('rejects BAD_REQUEST when domain validation fails (non-duplicate)', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: true,
      error: { message: 'Phone number invalid' },
    });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(caller.createLead(BASE_INPUT)).rejects.toMatchObject({
      name: 'TRPCError',
      code: 'BAD_REQUEST',
    });
  });
});

describe('inboundRouter.createLead — submission persistence', () => {
  beforeEach(() => {
    vi.stubEnv('PORTAL_INTERNAL_SECRET', SECRET);
    vi.stubEnv('LEANGENCY_TENANT_ID', TENANT_ID);
    vi.stubEnv('LEANGENCY_SYSTEM_USER_ID', SYSTEM_USER_ID);
  });

  const ATTRIBUTION = { utmSource: 'google', utmCampaign: 'spring', clickId: 'gclid_1' };
  const PAYLOAD = { brandName: 'Acme', goals: ['sales'] };

  it('persists submissionPayload and attribution as a NOTE activity on create', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: 'lead_new_2' } },
    });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await caller.createLead({
      ...BASE_INPUT,
      submissionPayload: PAYLOAD,
      attribution: ATTRIBUTION,
    });

    const arg = prismaMock.leadActivity.create.mock.calls[0]![0] as {
      data: Record<string, unknown>;
    };
    expect(arg.data).toMatchObject({
      type: 'NOTE',
      leadId: 'lead_new_2',
      tenantId: TENANT_ID,
      metadata: {
        submissionId: BASE_INPUT.submissionId,
        repeat: false,
        submissionPayload: PAYLOAD,
        attribution: ATTRIBUTION,
      },
    });
  });

  it('writes no activity when neither payload nor attribution is supplied', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: 'lead_new_3' } },
    });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await caller.createLead(BASE_INPUT);

    expect(prismaMock.leadActivity.create).not.toHaveBeenCalled();
  });

  it('records a repeat submission on the existing lead (duplicate email)', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: true,
      error: { message: 'Lead with email jane@acme.example already exists' },
    });
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: 'lead_dup_2' } as never);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.createLead({ ...BASE_INPUT, attribution: ATTRIBUTION });

    expect(result.created).toBe(false);
    const arg = prismaMock.leadActivity.create.mock.calls[0]![0] as {
      data: Record<string, unknown>;
    };
    expect(arg.data).toMatchObject({
      type: 'NOTE',
      leadId: 'lead_dup_2',
      metadata: { submissionId: BASE_INPUT.submissionId, repeat: true, attribution: ATTRIBUTION },
    });
  });

  it('does not fail the call when the submission record cannot be written', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: 'lead_new_4' } },
    });
    prismaMock.leadActivity.create.mockRejectedValueOnce(new Error('db down'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.createLead({ ...BASE_INPUT, submissionPayload: PAYLOAD });

    expect(result.created).toBe(true);
    expect(warn).toHaveBeenCalled();
  });

  it('rejects attribution values over 512 chars', async () => {
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(
      caller.createLead({ ...BASE_INPUT, attribution: { utmSource: 'x'.repeat(513) } })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('accepts an externalRef uuid and still binds the env tenant (ADR-070 TODO)', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: 'lead_new_5' } },
    });

    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.createLead({
      ...BASE_INPUT,
      externalRef: '3f1c2b7e-5d0a-4c53-9a54-6f7a9b1d2e34',
    });

    expect(result.tenantId).toBe(TENANT_ID);
  });

  it('rejects a non-uuid externalRef', async () => {
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(
      caller.createLead({ ...BASE_INPUT, externalRef: 'not-a-uuid' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('rejects a same-length wrong bearer (constant-time compare)', async () => {
    const wrong = 'Y'.repeat(SECRET.length);
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${wrong}`) as never);
    await expect(caller.createLead(BASE_INPUT)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});

describe('inboundRouter.createLead — actor class and received time', () => {
  beforeEach(() => {
    vi.stubEnv('PORTAL_INTERNAL_SECRET', SECRET);
    vi.stubEnv('LEANGENCY_TENANT_ID', TENANT_ID);
    vi.stubEnv('LEANGENCY_SYSTEM_USER_ID', SYSTEM_USER_ID);
    prismaMock.lead.updateMany.mockClear();
    prismaMock.domainEvent.createMany.mockClear();
  });

  const created = (id: string) =>
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: false,
      value: { id: { value: id } },
    });

  const stamped = (): Record<string, unknown>[] =>
    prismaMock.lead.updateMany.mock.calls.map(
      (c) => (c[0] as { data: Record<string, unknown> }).data
    );

  it('does not stamp an older lead from a duplicate-email enquiry', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    (mockServices.lead.createLead as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      isFailure: true,
      error: { message: 'Lead with email jane@acme.example already exists' },
    });
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: 'lead_dup_actor' } as never);
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.createLead({
      ...BASE_INPUT,
      actorClass: 'likely_human',
      submissionPayload: { receivedAt: new Date(Date.now() - 60_000).toISOString() },
    });
    expect(result.created).toBe(false);
    // A duplicate email is ANOTHER enquiry: its time and class are never put on the older
    // lead. With no original event vouching for the lead's age, nothing is written.
    expect(prismaMock.lead.updateMany).not.toHaveBeenCalled();
  });

  it('stores a valid class and reason on the lead row and in the inbox event', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    created('lead_actor_1');
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await caller.createLead({
      ...BASE_INPUT,
      actorClass: 'automated',
      actorReason: '  honeypot-filled ',
      submissionPayload: { receivedAt: new Date(Date.now() - 60_000).toISOString() },
    });
    expect(stamped()).toEqual([
      {
        receivedAt: expect.any(Date),
        actorClass: 'automated',
        actorReason: 'honeypot-filled',
      },
    ]);
    const event = prismaMock.domainEvent.createMany.mock.calls[0]![0] as {
      data: { payload: Record<string, unknown> };
    };
    expect(event.data.payload).toMatchObject({
      actorClass: 'automated',
      actorReason: 'honeypot-filled',
    });
  });

  it.each([
    ['human', 'a'],
    ['CONFIRMED_HUMAN', 'a'],
    [42, 'a'],
    [null, 'a'],
    [{ x: 1 }, 'a'],
    [undefined, 'x'.repeat(10_000)],
  ])('keeps the lead for wrong class %j and stores unknown', async (actorClass, actorReason) => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    created('lead_actor_2');
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    const result = await caller.createLead({ ...BASE_INPUT, actorClass, actorReason });
    expect(result).toMatchObject({ leadId: 'lead_actor_2', created: true });
    const actor = stamped().find((d) => 'actorClass' in d) as {
      actorClass: string;
      actorReason: string | null;
    };
    expect(actor.actorClass).toBe('unknown');
    expect((actor.actorReason ?? '').length).toBeLessThanOrEqual(120);
  });

  it('stores unknown when the sender sent no class at all', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    created('lead_actor_3');
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await caller.createLead(BASE_INPUT);
    expect(stamped()).toEqual([
      { receivedAt: expect.any(Date), actorClass: 'unknown', actorReason: null },
    ]);
  });

  it('a replay of the same submission only asks to fill NULL columns, with the lead and tenant', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: 'lead_existing_9' } as never);
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await caller.createLead({
      ...BASE_INPUT,
      actorClass: 'likely_human',
      submissionPayload: { receivedAt: new Date().toISOString() },
    });
    const wheres = prismaMock.lead.updateMany.mock.calls.map(
      (c) => (c[0] as { where: Record<string, unknown> }).where
    );
    expect(wheres).toEqual([
      { id: 'lead_existing_9', tenantId: TENANT_ID, receivedAt: null, actorClass: null },
    ]);
  });

  it('a replay with no source time never invents one on a lead stored before the columns', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce({ id: 'lead_existing_10' } as never);
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await caller.createLead({ ...BASE_INPUT, actorClass: 'likely_human' });
    expect(prismaMock.lead.updateMany).not.toHaveBeenCalled();
  });

  it('still creates the lead when stamping it fails', async () => {
    prismaMock.lead.findFirst.mockResolvedValueOnce(null);
    created('lead_actor_4');
    prismaMock.lead.updateMany.mockRejectedValueOnce(new Error('column missing'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const caller = inboundRouter.createCaller(buildCtx(`Bearer ${SECRET}`) as never);
    await expect(caller.createLead(BASE_INPUT)).resolves.toMatchObject({
      leadId: 'lead_actor_4',
      created: true,
    });
  });
});
