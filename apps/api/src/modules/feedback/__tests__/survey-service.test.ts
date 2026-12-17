/**
 * Survey service tests (MVP-012): token lifecycle, send, answer, automatic triggers and the 30-day
 * throttle, against a small in-memory stand-in for the Prisma client. Names are invented.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { calculateNPS } from '@intelliflow/domain';
import {
  createAndSendSurvey,
  lookupPublicSurvey,
  queueAutoSurvey,
  queueSurveyForResolvedTicket,
  queueSurveyForWonDeal,
  submitPublicSurvey,
  unsubscribeFromSurveys,
  cleanComment,
  type SurveyDb,
  type SurveyEmailSender,
} from '../survey-service';
import { hashSurveyToken, tokenMatchesHash, SURVEY_TOKEN_PATTERN } from '../survey-token';
import { isValidSurveyScore, sentimentForScore } from '../survey-scoring';
import { buildSurveyEmail } from '../survey-email';
import { MockNotificationServiceAdapter } from '@intelliflow/adapters';

type Row = Record<string, any>;

const TENANT_A = 'tenant-a';
const TENANT_B = 'tenant-b';

/** The Prisma filter operators the service uses, evaluated on one value. */
const OPERATORS: Record<string, (value: any, arg: any) => boolean> = {
  gte: (value, arg) => value != null && value >= arg,
  gt: (value, arg) => value != null && value > arg,
  lt: (value, arg) => value != null && value < arg,
  not: (value, arg) => (arg === null ? value != null : value !== arg),
  endsWith: (value, arg) => typeof value === 'string' && value.endsWith(arg),
};

function matchesCondition(value: any, cond: any): boolean {
  if (cond === null) return value == null;
  if (!cond || typeof cond !== 'object' || cond instanceof Date) return value === cond;
  const op = Object.keys(cond).find((key) => key in OPERATORS);
  return op ? OPERATORS[op](value, cond[op]) : false;
}

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((branch) => matches(row, branch));
    if (key === 'NOT') return !matches(row, cond as Row);
    return matchesCondition(row[key], cond);
  });
}

const NOW_ISH = new Date('2026-11-26T10:00:00Z');

/** The time the in-memory store stamps on createdAt (Prisma's @default(now())). */
const clock = { now: new Date('2026-11-27T10:00:00Z') };

function makeDb(opts: { enabled?: boolean } = {}) {
  const surveys: Row[] = [];
  const contacts: Row[] = [
    {
      id: 'c1',
      tenantId: TENANT_A,
      ownerId: 'owner1',
      email: 'mara@example.invalid',
      firstName: 'Mara',
      lastName: 'Quill',
      accountId: 'acc1',
    },
    {
      id: 'c2',
      tenantId: TENANT_B,
      email: 'orin@example.invalid',
      firstName: 'Orin',
      lastName: 'Vale',
      accountId: null,
    },
    // The same address is also a contact of the other tenant: an unsubscribe in one must not reach it.
    {
      id: 'c3',
      tenantId: TENANT_B,
      email: 'mara@example.invalid',
      firstName: 'Mara',
      lastName: 'Quill',
      accountId: null,
    },
  ];
  const optOuts: Row[] = [];
  // Automatic surveys are OFF until a tenant enables them: no row means off.
  const settings: Row[] = opts.enabled
    ? [{ tenantId: TENANT_A, autoSendOnDealWon: true, autoSendOnTicketResolved: true }]
    : [];
  const restrictions: Row[] = [];
  const deals: Row[] = [
    { id: 'd1', tenantId: TENANT_A, contactId: 'c1', stage: 'CLOSED_WON', deletedAt: null },
    // Soft-deleted after a bulk move was read: it must never be surveyed.
    { id: 'd-gone', tenantId: TENANT_A, contactId: 'c1', stage: 'CLOSED_WON', deletedAt: NOW_ISH },
    { id: 'd-open', tenantId: TENANT_A, contactId: 'c1', stage: 'PROPOSAL', deletedAt: null },
  ];
  const tickets: Row[] = [
    { id: 't1', tenantId: TENANT_A, contactId: null, contactEmail: 'mara@example.invalid' },
  ];
  let seq = 0;
  // Rows written inside a transaction are invisible to other readers until it commits.
  let pending: Row[] = [];
  let txOpen = false;
  // Stands in for pg_advisory_xact_lock: transactions run one at a time, in arrival order.
  let lock: Promise<unknown> = Promise.resolve();
  const db: Row = {
    $executeRaw: vi.fn(async () => 0),
    $transaction: vi.fn((fn: (tx: unknown) => Promise<unknown>) => {
      const run = lock.then(async () => {
        txOpen = true;
        try {
          const out = await fn(db);
          surveys.push(...pending);
          return out;
        } finally {
          pending = [];
          txOpen = false;
        }
      });
      lock = run.catch(() => undefined);
      return run;
    }),
    contact: {
      findFirst: vi.fn(async ({ where }: any) => contacts.find((c) => matches(c, where)) ?? null),
    },
    tenant: {
      findUnique: vi.fn(async ({ where }: any) => ({
        name: where.id === TENANT_A ? 'Harbour Mill Co' : 'Other Co',
      })),
    },
    opportunity: {
      findFirst: vi.fn(async ({ where }: any) => deals.find((d) => matches(d, where)) ?? null),
    },
    ticket: {
      findFirst: vi.fn(async ({ where }: any) => tickets.find((t) => matches(t, where)) ?? null),
    },
    processingRestriction: {
      findFirst: vi.fn(
        async ({ where }: any) =>
          restrictions.find(
            (r) =>
              r.tenantId === where.tenantId &&
              r.subjectEmail === where.subjectEmail &&
              r.liftedAt == null
          ) ?? null
      ),
    },
    feedbackSurveySetting: {
      findUnique: vi.fn(
        async ({ where }: any) => settings.find((s) => s.tenantId === where.tenantId) ?? null
      ),
    },
    feedbackSurveyOptOut: {
      findFirst: vi.fn(
        async ({ where }: any) =>
          optOuts.find((o) => o.tenantId === where.tenantId && o.email === where.email) ?? null
      ),
      upsert: vi.fn(async ({ where, create }: any) => {
        const key = where.tenantId_email;
        const found = optOuts.find((o) => o.tenantId === key.tenantId && o.email === key.email);
        if (found) return found;
        optOuts.push({ ...create });
        return create;
      }),
    },
    feedbackSurvey: {
      create: vi.fn(async ({ data }: any) => {
        const row = { id: `s${++seq}`, createdAt: data.createdAt ?? clock.now, ...data };
        (txOpen ? pending : surveys).push(row);
        return { id: row.id };
      }),
      count: vi.fn(async ({ where }: any) => surveys.filter((s) => matches(s, where)).length),
      findUnique: vi.fn(async ({ where }: any) => {
        const row = surveys.find((s) =>
          where.tokenHash
            ? s.tokenHash === where.tokenHash
            : s.unsubscribeTokenHash === where.unsubscribeTokenHash
        );
        return row ?? null;
      }),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const hits = surveys.filter((s) => matches(s, where));
        hits.forEach((s) => Object.assign(s, data));
        return { count: hits.length };
      }),
    },
  };
  return { db: db as unknown as SurveyDb, surveys, settings, restrictions, optOuts, raw: db };
}

/** The write that confirms or releases a claim fails; the claim sweep and other writes still work. */
function failHandOffWrites(raw: Row) {
  const original = raw.feedbackSurvey.updateMany.getMockImplementation()!;
  raw.feedbackSurvey.updateMany.mockImplementation(async (args: any) => {
    if (args.where?.id && args.where.sendingAt) {
      throw new Error('db blip');
    }
    return original(args);
  });
  return original;
}

function okSender(): SurveyEmailSender & { sendEmail: ReturnType<typeof vi.fn> } {
  return { sendEmail: vi.fn(async () => ({ isFailure: false })) };
}

/** The raw token only exists inside the emailed link. */
function tokenFrom(sender: { sendEmail: ReturnType<typeof vi.fn> }): string {
  const text: string = sender.sendEmail.mock.calls.at(-1)![0].textBody;
  return /\/feedback\/([A-Za-z0-9_-]{43})/.exec(text)![1];
}

const NOW = new Date('2026-11-27T10:00:00Z');
const DAY = 86_400_000;

describe('token helpers', () => {
  it('matches only the hash of the same token', () => {
    const hash = hashSurveyToken('a'.repeat(43));
    expect(tokenMatchesHash('a'.repeat(43), hash)).toBe(true);
    expect(tokenMatchesHash('b'.repeat(43), hash)).toBe(false);
    expect(SURVEY_TOKEN_PATTERN.test('a'.repeat(43))).toBe(true);
    expect(SURVEY_TOKEN_PATTERN.test('short')).toBe(false);
  });
});

describe('scoring', () => {
  it('validates score ranges per type and maps sentiment', () => {
    expect(isValidSurveyScore('NPS', 0)).toBe(true);
    expect(isValidSurveyScore('NPS', 11)).toBe(false);
    expect(isValidSurveyScore('CSAT', 0)).toBe(false);
    expect(isValidSurveyScore('CSAT', 5)).toBe(true);
    expect(isValidSurveyScore('CSAT', 3.5)).toBe(false);
    expect(sentimentForScore('NPS', 9)).toBe('POSITIVE');
    expect(sentimentForScore('NPS', 7)).toBe('NEUTRAL');
    expect(sentimentForScore('NPS', 6)).toBe('NEGATIVE');
    expect(sentimentForScore('CSAT', 4)).toBe('POSITIVE');
    expect(sentimentForScore('CSAT', 3)).toBe('NEUTRAL');
    expect(sentimentForScore('CSAT', 1)).toBe('NEGATIVE');
  });
});

describe('survey email', () => {
  it('escapes company names and keeps the subject on one line', () => {
    const message = buildSurveyEmail({
      companyName: 'Bad <b>Co</b>\nBcc: x',
      surveyType: 'NPS',
      link: 'https://app.example.invalid/feedback/abc',
      unsubscribeLink: 'https://app.example.invalid/feedback/def?unsubscribe=1',
      recipientEmail: 'mara@example.invalid',
    });
    expect(message.subject).not.toMatch(/[\r\n]/);
    expect(message.htmlBody).not.toContain('<b>Co</b>');
    expect(message.to).toEqual(['mara@example.invalid']);
  });
});

describe('createAndSendSurvey', () => {
  beforeEach(() => vi.clearAllMocks());

  it('stores only the token hash, sets an expiry, emails the link and marks it sent', async () => {
    const { db, surveys } = makeDb();
    const sender = okSender();
    const result = await createAndSendSurvey(
      db,
      sender,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    expect(result).toMatchObject({ ok: true, delivered: true });
    const token = tokenFrom(sender);
    expect(surveys[0].tokenHash).toBe(hashSurveyToken(token));
    expect(JSON.stringify(surveys[0])).not.toContain(token);
    expect(surveys[0].tokenExpiresAt.getTime()).toBe(NOW.getTime() + 14 * DAY);
    expect(surveys[0]).toMatchObject({ status: 'SENT', accountId: 'acc1', trigger: 'MANUAL' });
    expect(sender.sendEmail.mock.calls[0][0].to).toEqual(['mara@example.invalid']);
  });

  it('sends nothing to a contact under a processing restriction', async () => {
    const { db, surveys, restrictions } = makeDb();
    restrictions.push({
      tenantId: TENANT_A,
      subjectEmail: 'mara@example.invalid',
      liftedAt: null,
      blocksMarketing: true,
      createdAt: NOW,
    });
    const sender = okSender();
    const result = await createAndSendSurvey(
      db,
      sender,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    expect(result).toEqual({ ok: false, reason: 'restricted' });
    expect(surveys).toHaveLength(0);
    expect(sender.sendEmail).not.toHaveBeenCalled();
  });

  it('sends nothing when the restriction check itself fails', async () => {
    const { db, surveys, raw } = makeDb();
    raw.processingRestriction.findFirst.mockRejectedValueOnce(new Error('db down'));
    const sender = okSender();
    const result = await createAndSendSurvey(
      db,
      sender,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    expect(result).toEqual({ ok: false, reason: 'restricted' });
    expect(surveys).toHaveLength(0);
    expect(sender.sendEmail).not.toHaveBeenCalled();
  });

  it('still sends when only another tenant restricted the same address', async () => {
    const { db, restrictions } = makeDb();
    restrictions.push({ tenantId: TENANT_B, subjectEmail: 'mara@example.invalid', liftedAt: null });
    const sender = okSender();
    const result = await createAndSendSurvey(
      db,
      sender,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    expect(result).toMatchObject({ ok: true, delivered: true });
  });

  it('refuses a contact that belongs to another tenant', async () => {
    const { db, surveys } = makeDb();
    const sender = okSender();
    const result = await createAndSendSurvey(
      db,
      sender,
      { tenantId: TENANT_A, contactId: 'c2', surveyType: 'CSAT', trigger: 'MANUAL' },
      NOW
    );
    expect(result).toEqual({ ok: false, reason: 'contact_not_found' });
    expect(surveys).toHaveLength(0);
    expect(sender.sendEmail).not.toHaveBeenCalled();
  });

  it('leaves the survey pending and reports it when the email fails', async () => {
    const { db, surveys } = makeDb();
    const sender = { sendEmail: vi.fn(async () => ({ isFailure: true })) };
    const result = await createAndSendSurvey(
      db,
      sender,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    expect(result).toMatchObject({ ok: true, delivered: false });
    expect(surveys[0].status).toBe('PENDING');
    expect(surveys[0].sentAt ?? null).toBeNull();
  });

  it('only the mock mail adapter: nothing is created and nothing counts as sent', async () => {
    const { db, surveys } = makeDb({ enabled: true });
    const mock = new MockNotificationServiceAdapter();
    const result = await createAndSendSurvey(
      db,
      mock,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    expect(result).toEqual({ ok: false, reason: 'email_not_configured' });
    expect(surveys).toHaveLength(0);
    expect(mock.sentEmails).toHaveLength(0);
    const input = { tenantId: TENANT_A, trigger: 'DEAL_WON' as const, contactId: 'c1' };
    expect(await queueAutoSurvey(db, mock, input, NOW)).toBe('no_sender');
  });

  it('a regular staff member cannot survey a contact outside their owner scope', async () => {
    const { db, surveys } = makeDb();
    const sender = okSender();
    const base = {
      tenantId: TENANT_A,
      contactId: 'c1',
      surveyType: 'NPS' as const,
      trigger: 'MANUAL' as const,
    };
    const stranger = { tenantId: TENANT_A, userId: 'someone-else', role: 'USER' } as any;
    expect(await createAndSendSurvey(db, sender, { ...base, scope: stranger }, NOW)).toEqual({
      ok: false,
      reason: 'contact_not_found',
    });
    const owner = { tenantId: TENANT_A, userId: 'owner1', role: 'USER' } as any;
    expect(await createAndSendSurvey(db, sender, { ...base, scope: owner }, NOW)).toMatchObject({
      ok: true,
    });
    expect(surveys).toHaveLength(1);
  });

  it('an opt-out committed while the send is being prepared stops the send', async () => {
    const { db, surveys, optOuts, raw } = makeDb();
    raw.tenant.findUnique.mockImplementationOnce(async () => {
      optOuts.push({ tenantId: TENANT_A, email: 'mara@example.invalid' });
      return { name: 'Harbour Mill Co' };
    });
    const sender = okSender();
    const result = await createAndSendSurvey(
      db,
      sender,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    expect(result).toEqual({ ok: false, reason: 'unsubscribed' });
    expect(sender.sendEmail).not.toHaveBeenCalled();
    expect(surveys).toHaveLength(0);
  });

  it('the survey is committed before the email goes out, so the emailed link resolves', async () => {
    const { db } = makeDb();
    let resolvedDuringSend: unknown;
    const sender = {
      sendEmail: vi.fn(async (message: { textBody?: string }) => {
        const token = /\/feedback\/([A-Za-z0-9_-]{43})/.exec(message.textBody ?? '')![1];
        resolvedDuringSend = await lookupPublicSurvey(db, token, NOW);
        return { isFailure: false };
      }),
    };
    await createAndSendSurvey(
      db,
      sender,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    expect(resolvedDuringSend).toMatchObject({ status: 'ok' });
  });

  it('an unsubscribe during a slow send is saved at once, without a lock or a wait', async () => {
    const { db, optOuts, raw } = makeDb();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = {
      sendEmail: vi.fn(async () => {
        await gate;
        return { isFailure: false };
      }),
    };
    const sending = createAndSendSurvey(
      db,
      slow,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    const locksBefore = raw.$executeRaw.mock.calls.length;
    const txBefore = raw.$transaction.mock.calls.length;
    // The provider call is still out: the opt-out must not wait for it, nor take any lock.
    expect(await unsubscribeFromSurveys(db, unsubscribeTokenFrom(slow))).toEqual({ status: 'ok' });
    expect(optOuts).toHaveLength(1);
    expect(raw.$executeRaw.mock.calls.length).toBe(locksBefore);
    expect(raw.$transaction.mock.calls.length).toBe(txBefore);
    release();
    await sending;
    const next = await createAndSendSurvey(
      db,
      okSender(),
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    expect(next).toEqual({ ok: false, reason: 'unsubscribed' });
  });

  it('retries a failed confirm write after the provider accepted, so the survey is SENT', async () => {
    const { db, surveys, raw } = makeDb();
    const original = raw.feedbackSurvey.updateMany.getMockImplementation()!;
    let failures = 2;
    raw.feedbackSurvey.updateMany.mockImplementation(async (args: any) => {
      if (args.where?.id && args.where.sendingAt && failures-- > 0) throw new Error('db blip');
      return original(args);
    });
    const result = await createAndSendSurvey(
      db,
      okSender(),
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    expect(result).toMatchObject({ ok: true, delivered: true });
    expect(surveys[0]).toMatchObject({ status: 'SENT', sentAt: NOW });
  });

  it('an accepted email whose confirm kept failing still has a working link after a later send', async () => {
    const { db, surveys, raw } = makeDb();
    failHandOffWrites(raw);
    const sender = okSender();
    const result = await createAndSendSurvey(
      db,
      sender,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    expect(result).toMatchObject({ ok: true, delivered: true });
    expect(surveys[0]).toMatchObject({ status: 'PENDING' });
    const link = tokenFrom(sender);
    expect(await lookupPublicSurvey(db, link, NOW)).toMatchObject({ status: 'ok' });
    // Acceptance was recorded in its own write, so 30 minutes later the 30-day throttle still holds
    // and the old link is untouched.
    const later = new Date(NOW.getTime() + 30 * 60_000);
    const second = okSender();
    expect(
      await createAndSendSurvey(
        db,
        second,
        {
          tenantId: TENANT_A,
          contactId: 'c1',
          surveyType: 'NPS',
          trigger: 'MANUAL',
          throttle: true,
        },
        later
      )
    ).toEqual({ ok: false, reason: 'throttled' });
    expect(second.sendEmail).not.toHaveBeenCalled();
    expect(surveys[0].providerAcceptedAt).toEqual(NOW);
    expect(surveys[0].tokenExpiresAt.getTime()).toBe(NOW.getTime() + 14 * DAY);
    expect(await submitPublicSurvey(db, { token: link, score: 9 }, later)).toEqual({
      status: 'ok',
    });
    // The answer counts as a sent survey.
    expect(surveys[0]).toMatchObject({ status: 'RESPONDED', sentAt: NOW });
  });

  it('a failed opt-out read before the hand-off releases the claim, so the next trigger is not blocked', async () => {
    const { db, surveys, raw } = makeDb({ enabled: true });
    const realCheck = raw.feedbackSurveyOptOut.findFirst.getMockImplementation()!;
    let reads = 0;
    raw.feedbackSurveyOptOut.findFirst.mockImplementation(async (args: any) => {
      // Read 1 is the claim's; read 2 (just before the provider call) fails.
      if (++reads === 2) throw new Error('db blip');
      return realCheck(args);
    });
    const sender = okSender();
    const input = { tenantId: TENANT_A, trigger: 'DEAL_WON' as const, contactId: 'c1' };
    // The automatic trigger never throws and reports the failure; nothing was emailed.
    expect(await queueAutoSurvey(db, sender, input, NOW)).toBe('error');
    expect(sender.sendEmail).not.toHaveBeenCalled();
    expect(surveys[0].sendingAt ?? null).toBeNull();
    expect(await queueAutoSurvey(db, sender, input, new Date(NOW.getTime() + 1000))).toBe('queued');
    expect(sender.sendEmail).toHaveBeenCalledOnce();
  });

  it('never writes the raw token to the console', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const { db } = makeDb();
      const sender = { sendEmail: vi.fn(async () => ({ isFailure: true })) };
      await createAndSendSurvey(
        db,
        sender,
        { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
        NOW
      );
      const token = tokenFrom(sender);
      const logged = JSON.stringify([...warn.mock.calls, ...error.mock.calls]);
      expect(logged).not.toContain(token);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
});

describe('send claim: a survey counts as sent only after the provider accepted it', () => {
  beforeEach(() => vi.clearAllMocks());
  const input = {
    tenantId: TENANT_A,
    contactId: 'c1',
    surveyType: 'NPS' as const,
    trigger: 'MANUAL' as const,
  };

  it('the claim is not SENT while the provider call is out; it becomes SENT after it accepts', async () => {
    const { db, surveys } = makeDb();
    let during: Row | undefined;
    const sender = {
      sendEmail: vi.fn(async () => {
        during = { ...surveys[0] };
        return { isFailure: false };
      }),
    };
    await createAndSendSurvey(db, sender, input, NOW);
    expect(during).toMatchObject({ status: 'PENDING', sendingAt: NOW });
    expect(during?.sentAt ?? null).toBeNull();
    expect(surveys[0]).toMatchObject({ status: 'SENT', sentAt: NOW });
  });

  it('a link that cannot be built (no APP_URL) leaves no row counted as sent and no throttle', async () => {
    const { db, surveys } = makeDb({ enabled: true });
    const saved = process.env.APP_URL;
    const savedNode = process.env.NODE_ENV;
    const savedNext = process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.APP_URL;
    delete process.env.NEXT_PUBLIC_APP_URL;
    process.env.NODE_ENV = 'production';
    try {
      await expect(createAndSendSurvey(db, okSender(), input, NOW)).rejects.toThrow();
    } finally {
      if (saved !== undefined) process.env.APP_URL = saved;
      if (savedNext !== undefined) process.env.NEXT_PUBLIC_APP_URL = savedNext;
      process.env.NODE_ENV = savedNode;
    }
    expect(surveys.filter((s) => s.sentAt)).toHaveLength(0);
    expect(surveys).toHaveLength(0);
    const again = await queueAutoSurvey(
      db,
      okSender(),
      { tenantId: TENANT_A, trigger: 'DEAL_WON', contactId: 'c1' },
      NOW
    );
    expect(again).toBe('queued');
  });

  it('a refusal followed by a failed cleanup write still frees the throttle once the claim is stale', async () => {
    const { db, surveys, raw } = makeDb({ enabled: true });
    const failing = { sendEmail: vi.fn(async () => ({ isFailure: true })) };
    failHandOffWrites(raw);
    await createAndSendSurvey(db, failing, input, NOW);
    expect(surveys[0].sentAt ?? null).toBeNull();
    // Fresh claim: still counts, so two triggers cannot both send.
    const trigger = { tenantId: TENANT_A, trigger: 'DEAL_WON' as const, contactId: 'c1' };
    expect(await queueAutoSurvey(db, okSender(), trigger, new Date(NOW.getTime() + 60_000))).toBe(
      'throttled'
    );
    // Stale claim (nobody confirmed it for hours): it no longer blocks, and it is never counted as sent.
    const later = new Date(NOW.getTime() + 3 * 60 * 60_000);
    expect(await queueAutoSurvey(db, okSender(), trigger, later)).toBe('queued');
  });

  it('a stale unconfirmed claim stops counting against the throttle but is never expired', async () => {
    const { db, surveys, raw } = makeDb();
    const failing = { sendEmail: vi.fn(async () => ({ isFailure: true })) };
    const original = failHandOffWrites(raw);
    await createAndSendSurvey(db, failing, input, NOW);
    raw.feedbackSurvey.updateMany.mockImplementation(original);
    const later = new Date(NOW.getTime() + 3 * 60 * 60_000);
    const again = await createAndSendSurvey(db, okSender(), { ...input, throttle: true }, later);
    expect(again).toMatchObject({ ok: true });
    expect(surveys[0].tokenExpiresAt.getTime()).toBe(NOW.getTime() + 14 * DAY);
  });

  it('a provider refusal never overwrites an answer that arrived while the send was out', async () => {
    const { db, surveys } = makeDb();
    let token = '';
    const refusing = {
      sendEmail: vi.fn(async (message: { textBody?: string }) => {
        token = /\/feedback\/([A-Za-z0-9_-]{43})/.exec(message.textBody ?? '')![1];
        // The customer already holds the link (the provider delivered it, then reported a timeout).
        expect(await submitPublicSurvey(db, { token, score: 9, comment: 'great' }, NOW)).toEqual({
          status: 'ok',
        });
        return { isFailure: true };
      }),
    };
    const result = await createAndSendSurvey(db, refusing, input, NOW);
    // The customer answered, so the survey reached them: staff must not be told to send it again.
    expect(result).toMatchObject({ ok: true, delivered: true });
    expect(surveys[0]).toMatchObject({ status: 'RESPONDED', score: 9 });
    expect(surveys[0].tokenUsedAt).toBeTruthy();
    expect(surveys[0].tokenExpiresAt.getTime()).toBeGreaterThan(NOW.getTime());
    expect(surveys[0].sentAt).toBeTruthy();
  });

  it('an opt-out committed between the claim and the hand-off stops the send and frees the claim', async () => {
    const { db, surveys, optOuts, raw } = makeDb({ enabled: true });
    const realCheck = raw.feedbackSurveyOptOut.findFirst.getMockImplementation()!;
    let checks = 0;
    raw.feedbackSurveyOptOut.findFirst.mockImplementation(async (args: any) => {
      checks += 1;
      // Check 1 is the claim's; an older link unsubscribes right before the hand-off check (2).
      if (checks === 2) optOuts.push({ tenantId: TENANT_A, email: 'mara@example.invalid' });
      return realCheck(args);
    });
    const sender = okSender();
    const result = await createAndSendSurvey(db, sender, input, NOW);
    expect(result).toEqual({ ok: false, reason: 'unsubscribed' });
    expect(sender.sendEmail).not.toHaveBeenCalled();
    expect(surveys[0].sentAt ?? null).toBeNull();
    expect(surveys[0].tokenExpiresAt.getTime()).toBeLessThanOrEqual(NOW.getTime());
  });
});

describe('token lifecycle: lookup and answer', () => {
  async function sendOne(type: 'NPS' | 'CSAT' = 'NPS') {
    const ctx = makeDb();
    const sender = okSender();
    await createAndSendSurvey(
      ctx.db,
      sender,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: type, trigger: 'MANUAL' },
      NOW
    );
    return { ...ctx, token: tokenFrom(sender) };
  }

  it('valid token: shows the question type and only the company name', async () => {
    const { db, token } = await sendOne();
    const result = await lookupPublicSurvey(db, token, NOW);
    expect(result).toEqual({ status: 'ok', surveyType: 'NPS', companyName: 'Harbour Mill Co' });
  });

  it('unknown token reads as invalid', async () => {
    const { db } = await sendOne();
    expect(await lookupPublicSurvey(db, 'z'.repeat(43), NOW)).toEqual({ status: 'invalid' });
    expect(await submitPublicSurvey(db, { token: 'z'.repeat(43), score: 9 }, NOW)).toEqual({
      status: 'invalid',
    });
  });

  it('expired token is refused and nothing is stored', async () => {
    const { db, surveys, token } = await sendOne();
    const later = new Date(NOW.getTime() + 15 * DAY);
    expect(await lookupPublicSurvey(db, token, later)).toEqual({ status: 'expired' });
    expect(await submitPublicSurvey(db, { token, score: 9 }, later)).toEqual({ status: 'expired' });
    expect(surveys[0].status).toBe('SENT');
    expect(surveys[0].score).toBeUndefined();
  });

  it('stores the answer once; a reused token is refused', async () => {
    const { db, surveys, token } = await sendOne();
    const first = await submitPublicSurvey(
      db,
      { token, score: 9, comment: '  Great team\u0007 ' },
      NOW
    );
    expect(first).toEqual({ status: 'ok' });
    expect(surveys[0]).toMatchObject({
      status: 'RESPONDED',
      score: 9,
      comment: 'Great team',
      sentiment: 'POSITIVE',
      tenantId: TENANT_A,
    });
    expect(surveys[0].tokenUsedAt).toEqual(NOW);
    expect(await submitPublicSurvey(db, { token, score: 2 }, NOW)).toEqual({ status: 'used' });
    expect(await lookupPublicSurvey(db, token, NOW)).toEqual({ status: 'used' });
    expect(surveys[0].score).toBe(9);
  });

  it('two simultaneous submits cannot both win', async () => {
    const { db, surveys, token } = await sendOne();
    const [a, b] = await Promise.all([
      submitPublicSurvey(db, { token, score: 10 }, NOW),
      submitPublicSurvey(db, { token, score: 0 }, NOW),
    ]);
    expect([a.status, b.status].filter((s) => s === 'ok')).toHaveLength(1);
    expect(surveys.filter((s) => s.status === 'RESPONDED')).toHaveLength(1);
  });

  it('an erased survey refuses an answer and shows as invalid', async () => {
    const { db, surveys, token } = await sendOne();
    // What the data-subject erasure leaves behind on a row it could not un-hash.
    Object.assign(surveys[0], { contactEmail: 'erased@erased.invalid', comment: null });
    expect(await lookupPublicSurvey(db, token, NOW)).toEqual({ status: 'invalid' });
    expect(await submitPublicSurvey(db, { token, score: 9, comment: 'hello' }, NOW)).toEqual({
      status: 'invalid',
    });
    expect(surveys[0].comment).toBeNull();
    expect(surveys[0].status).toBe('SENT');
  });

  it('rejects a score outside the type range', async () => {
    const { db, surveys, token } = await sendOne('CSAT');
    expect(await submitPublicSurvey(db, { token, score: 0 }, NOW)).toEqual({ status: 'bad_score' });
    expect(await submitPublicSurvey(db, { token, score: 7 }, NOW)).toEqual({ status: 'bad_score' });
    expect(surveys[0].status).toBe('SENT');
  });

  it('takes the tenant from the stored row, never from the visitor', async () => {
    const { db, surveys, token } = await sendOne();
    await submitPublicSurvey(db, { token, score: 8, tenantId: TENANT_B } as any, NOW);
    expect(surveys[0].tenantId).toBe(TENANT_A);
  });

  it('answers feed the NPS the analytics page shows', async () => {
    const ctx = makeDb();
    const scores = [10, 9, 8, 3];
    for (const score of scores) {
      const sender = okSender();
      await createAndSendSurvey(
        ctx.db,
        sender,
        { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
        NOW
      );
      await submitPublicSurvey(ctx.db, { token: tokenFrom(sender), score }, NOW);
    }
    const answered = ctx.surveys.filter((s) => s.status === 'RESPONDED' && s.tenantId === TENANT_A);
    expect(answered).toHaveLength(4);
    expect(calculateNPS(answered.map((s) => s.score))).toBe(25);
    expect(answered.map((s) => s.sentiment)).toEqual([
      'POSITIVE',
      'POSITIVE',
      'NEUTRAL',
      'NEGATIVE',
    ]);
  });
});

describe('cleanComment', () => {
  it('drops control characters, trims and caps the length', () => {
    expect(cleanComment(undefined)).toBeNull();
    expect(cleanComment('   ')).toBeNull();
    expect(cleanComment('a\u0000b\nc')).toBe('ab\nc');
    expect(cleanComment('x'.repeat(5000))).toHaveLength(2000);
  });
});

describe('automatic triggers', () => {
  it('never surveys a deleted deal or a deal that is not won', async () => {
    const { db, surveys } = makeDb({ enabled: true });
    const sender = okSender();
    expect(await queueSurveyForWonDeal(db, sender, TENANT_A, 'd-gone')).toBe('no_contact');
    expect(await queueSurveyForWonDeal(db, sender, TENANT_A, 'd-open')).toBe('no_contact');
    expect(surveys).toHaveLength(0);
    expect(sender.sendEmail).not.toHaveBeenCalled();
  });

  it('won deal queues an NPS to the deal contact', async () => {
    const { db, surveys } = makeDb({ enabled: true });
    const sender = okSender();
    expect(await queueSurveyForWonDeal(db, sender, TENANT_A, 'd1')).toBe('queued');
    expect(surveys[0]).toMatchObject({ type: 'NPS', trigger: 'DEAL_WON', dealId: 'd1' });
  });

  it('resolved ticket queues a CSAT, finding the contact by the ticket email', async () => {
    const { db, surveys } = makeDb({ enabled: true });
    const sender = okSender();
    expect(await queueSurveyForResolvedTicket(db, sender, TENANT_A, 't1')).toBe('queued');
    expect(surveys[0]).toMatchObject({ type: 'CSAT', trigger: 'TICKET_RESOLVED', ticketId: 't1' });
  });

  const settingOn = { autoSendOnDealWon: true, autoSendOnTicketResolved: true };

  it('is OFF until the tenant enables it: a deal or ticket sends nothing', async () => {
    const { db, surveys } = makeDb();
    const sender = okSender();
    expect(await queueSurveyForWonDeal(db, sender, TENANT_A, 'd1')).toBe('disabled');
    expect(await queueSurveyForResolvedTicket(db, sender, TENANT_A, 't1')).toBe('disabled');
    expect(surveys).toHaveLength(0);
    expect(sender.sendEmail).not.toHaveBeenCalled();
  });

  it('sends after the switch is turned on, each trigger on its own switch', async () => {
    const { db, surveys, settings } = makeDb();
    const sender = okSender();
    // Off, then the admin turns on only the deal switch.
    expect(await queueSurveyForWonDeal(db, sender, TENANT_A, 'd1')).toBe('disabled');
    settings.push({ tenantId: TENANT_A, autoSendOnDealWon: true, autoSendOnTicketResolved: false });
    expect(await queueSurveyForResolvedTicket(db, sender, TENANT_A, 't1')).toBe('disabled');
    expect(surveys).toHaveLength(0);
    expect(await queueSurveyForWonDeal(db, sender, TENANT_A, 'd1')).toBe('queued');
    expect(surveys.map((s) => s.trigger)).toEqual(['DEAL_WON']);

    // The ticket switch alone, on a fresh tenant state.
    const other = makeDb();
    other.settings.push({
      tenantId: TENANT_A,
      autoSendOnDealWon: false,
      autoSendOnTicketResolved: true,
    });
    expect(await queueSurveyForWonDeal(other.db, sender, TENANT_A, 'd1')).toBe('disabled');
    expect(await queueSurveyForResolvedTicket(other.db, sender, TENANT_A, 't1')).toBe('queued');
    expect(other.surveys.map((s) => s.trigger)).toEqual(['TICKET_RESOLVED']);
  });

  it("another tenant's switch has no effect", async () => {
    const { db, surveys, settings } = makeDb();
    const sender = okSender();
    settings.push({ tenantId: TENANT_B, ...settingOn });
    // Tenant A never enabled it, even though tenant B did.
    expect(await queueSurveyForWonDeal(db, sender, TENANT_A, 'd1')).toBe('disabled');
    expect(surveys).toHaveLength(0);
    // And tenant B sends for its own contact.
    const input = { tenantId: TENANT_B, trigger: 'DEAL_WON' as const, contactId: 'c2' };
    expect(await queueAutoSurvey(db, sender, input, NOW)).toBe('queued');
    expect(surveys.map((s) => s.tenantId)).toEqual([TENANT_B]);
  });

  it('sends at most one survey per contact per 30 days', async () => {
    const { db, surveys } = makeDb({ enabled: true });
    const sender = okSender();
    const input = { tenantId: TENANT_A, trigger: 'DEAL_WON' as const, contactId: 'c1' };
    expect(await queueAutoSurvey(db, sender, input, NOW)).toBe('queued');
    expect(await queueAutoSurvey(db, sender, input, new Date(NOW.getTime() + 10 * DAY))).toBe(
      'throttled'
    );
    expect(surveys).toHaveLength(1);
    expect(await queueAutoSurvey(db, sender, input, new Date(NOW.getTime() + 31 * DAY))).toBe(
      'queued'
    );
    expect(surveys).toHaveLength(2);
  });

  it('skips a won deal whose contact restricted processing', async () => {
    const { db, surveys, restrictions } = makeDb({ enabled: true });
    restrictions.push({ tenantId: TENANT_A, subjectEmail: 'mara@example.invalid', liftedAt: null });
    const sender = okSender();
    expect(await queueSurveyForWonDeal(db, sender, TENANT_A, 'd1')).toBe('restricted');
    expect(surveys).toHaveLength(0);
    expect(sender.sendEmail).not.toHaveBeenCalled();
  });

  it('two triggers at the same moment send one survey, not two', async () => {
    const { db, surveys } = makeDb({ enabled: true });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slow = {
      sendEmail: vi.fn(async () => {
        await gate;
        return { isFailure: false };
      }),
    };
    const won = { tenantId: TENANT_A, trigger: 'DEAL_WON' as const, contactId: 'c1' };
    const resolved = { tenantId: TENANT_A, trigger: 'TICKET_RESOLVED' as const, contactId: 'c1' };
    const both = Promise.all([
      queueAutoSurvey(db, slow, won, NOW),
      queueAutoSurvey(db, slow, resolved, NOW),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    release();
    expect((await both).sort()).toEqual(['queued', 'throttled']);
    expect(slow.sendEmail).toHaveBeenCalledTimes(1);
    expect(surveys).toHaveLength(1);
  });

  it('a failed send does not count against the throttle', async () => {
    const { db } = makeDb({ enabled: true });
    const failing = { sendEmail: vi.fn(async () => ({ isFailure: true })) };
    const input = { tenantId: TENANT_A, trigger: 'DEAL_WON' as const, contactId: 'c1' };
    expect(await queueAutoSurvey(db, failing, input, NOW)).toBe('not_sent');
    expect(await queueAutoSurvey(db, okSender(), input, NOW)).toBe('queued');
  });

  it('skips quietly with no contact or no email sender, and never throws', async () => {
    const { db } = makeDb({ enabled: true });
    expect(
      await queueAutoSurvey(db, okSender(), {
        tenantId: TENANT_A,
        trigger: 'DEAL_WON',
        contactId: null,
      })
    ).toBe('no_contact');
    expect(
      await queueAutoSurvey(db, undefined, {
        tenantId: TENANT_A,
        trigger: 'DEAL_WON',
        contactId: 'c1',
      })
    ).toBe('no_sender');
    const broken = {
      sendEmail: vi.fn(async () => {
        throw new Error('smtp down');
      }),
    };
    expect(
      await queueAutoSurvey(db, broken, {
        tenantId: TENANT_A,
        trigger: 'DEAL_WON',
        contactId: 'c1',
      })
    ).toBe('not_sent');
  });
});

/** The unsubscribe token is the second 43-character token in the email, never the answer token. */
function unsubscribeTokenFrom(sender: { sendEmail: ReturnType<typeof vi.fn> }): string {
  const message = sender.sendEmail.mock.calls.at(-1)![0];
  const found = /\/feedback\/([A-Za-z0-9_-]{43})\?unsubscribe=1/.exec(message.textBody);
  expect(found).not.toBeNull();
  expect(message.htmlBody).toContain(`/feedback/${found![1]}?unsubscribe=1`);
  return found![1];
}

describe('unsubscribe link', () => {
  beforeEach(() => vi.clearAllMocks());

  it('every survey email carries an unsubscribe link, different from the answer link', async () => {
    const { db, surveys } = makeDb();
    const sender = okSender();
    await createAndSendSurvey(
      db,
      sender,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    const unsubscribeToken = unsubscribeTokenFrom(sender);
    expect(unsubscribeToken).not.toBe(tokenFrom(sender));
    // Only the hash is stored.
    expect(surveys[0].unsubscribeTokenHash).toBe(hashSurveyToken(unsubscribeToken));
    expect(JSON.stringify(surveys[0])).not.toContain(unsubscribeToken);
  });

  it('the email builder puts the link in both bodies', () => {
    const message = buildSurveyEmail({
      companyName: 'Harbour Mill Co',
      surveyType: 'CSAT',
      link: 'https://app.example.invalid/feedback/a',
      unsubscribeLink: 'https://app.example.invalid/feedback/b?unsubscribe=1',
      recipientEmail: 'mara@example.invalid',
    });
    expect(message.textBody).toContain('https://app.example.invalid/feedback/b?unsubscribe=1');
    expect(message.htmlBody).toContain(
      'href="https://app.example.invalid/feedback/b?unsubscribe=1"'
    );
  });

  it('after unsubscribing, no survey (manual or automatic) goes to that address again', async () => {
    const { db, surveys, optOuts } = makeDb({ enabled: true });
    const sender = okSender();
    await createAndSendSurvey(
      db,
      sender,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    const token = unsubscribeTokenFrom(sender);

    expect(await unsubscribeFromSurveys(db, token)).toEqual({ status: 'ok' });
    expect(optOuts).toEqual([
      expect.objectContaining({ tenantId: TENANT_A, email: 'mara@example.invalid' }),
    ]);
    // Doing it twice is harmless.
    expect(await unsubscribeFromSurveys(db, token)).toEqual({ status: 'ok' });
    expect(optOuts).toHaveLength(1);

    sender.sendEmail.mockClear();
    const later = new Date(NOW.getTime() + 60 * DAY);
    expect(await queueSurveyForWonDeal(db, sender, TENANT_A, 'd1')).toBe('unsubscribed');
    expect(await queueSurveyForResolvedTicket(db, sender, TENANT_A, 't1')).toBe('unsubscribed');
    expect(
      await createAndSendSurvey(
        db,
        sender,
        { tenantId: TENANT_A, contactId: 'c1', surveyType: 'CSAT', trigger: 'MANUAL' },
        later
      )
    ).toEqual({ ok: false, reason: 'unsubscribed' });
    expect(sender.sendEmail).not.toHaveBeenCalled();
    expect(surveys).toHaveLength(1);
  });

  it('is tenant-scoped: the same address in another tenant still gets its surveys', async () => {
    const { db, surveys, settings } = makeDb({ enabled: true });
    settings.push({ tenantId: TENANT_B, autoSendOnDealWon: true, autoSendOnTicketResolved: true });
    const sender = okSender();
    await createAndSendSurvey(
      db,
      sender,
      { tenantId: TENANT_A, contactId: 'c1', surveyType: 'NPS', trigger: 'MANUAL' },
      NOW
    );
    await unsubscribeFromSurveys(db, unsubscribeTokenFrom(sender));

    const result = await queueAutoSurvey(
      db,
      sender,
      { tenantId: TENANT_B, trigger: 'DEAL_WON', contactId: 'c3' },
      NOW
    );
    expect(result).toBe('queued');
    expect(surveys.at(-1)).toMatchObject({
      tenantId: TENANT_B,
      contactEmail: 'mara@example.invalid',
    });
  });

  it('an unknown or malformed token unsubscribes nobody', async () => {
    const { db, optOuts } = makeDb();
    expect(await unsubscribeFromSurveys(db, 'z'.repeat(43))).toEqual({ status: 'invalid' });
    expect(await unsubscribeFromSurveys(db, 'short')).toEqual({ status: 'invalid' });
    expect(optOuts).toHaveLength(0);
  });
});
