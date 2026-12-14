/**
 * MVP-012 - a survey counts as sent only after the provider accepted it, and an unsubscribe is
 * serialised with the hand-off: real-Database integration test.
 *
 * Runs the real survey service against a real Postgres (real transactions and advisory locks), with
 * a mail sender the test holds open, so the in-flight state is observable.
 *
 * Skips only when DATABASE_URL is not set.
 */

import { randomBytes } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import {
  createAndSendSurvey,
  submitPublicSurvey,
  unsubscribeFromSurveys,
  type SurveyDb,
} from '../../apps/api/src/modules/feedback/survey-service';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

const RUN = randomBytes(4).toString('hex');
const TENANT = `fc-${RUN}`;
const CONTACT = `fc-c-${RUN}`;
const EMAIL = `orin.${RUN}@example.invalid`;
const INPUT = {
  tenantId: TENANT,
  contactId: CONTACT,
  surveyType: 'NPS' as const,
  trigger: 'MANUAL' as const,
};

type Message = { textBody?: string };
const tokenIn = (m: Message, tail: string) =>
  new RegExp(`/feedback/([A-Za-z0-9_-]{43})${tail}`).exec(m.textBody ?? '')![1];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describeDb('feedback survey send claim (MVP-012)', () => {
  let prisma: PrismaClient;
  const db = () => prisma as unknown as SurveyDb;

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL! }) });
    const ownerId = `owner-${RUN}`;
    await prisma.tenant.create({ data: { id: TENANT, name: TENANT, slug: TENANT } });
    await prisma.user.create({
      data: { id: ownerId, tenantId: TENANT, email: `${ownerId}@example.invalid` },
    });
    await prisma.contact.create({
      data: {
        id: CONTACT,
        tenantId: TENANT,
        ownerId,
        email: EMAIL,
        firstName: 'Orin',
        lastName: 'Vale',
      },
    });
  }, 120_000);

  afterAll(async () => {
    if (!prisma) return;
    await prisma.tenant.deleteMany({ where: { id: TENANT } });
    await prisma.$disconnect();
  });

  it('is claimed (PENDING, no sentAt) while the provider call is out, SENT once it accepts', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let during: { status: string; sentAt: Date | null; sendingAt: Date | null } | null = null;
    const sender = {
      sendEmail: async () => {
        during = await prisma.feedbackSurvey.findFirst({
          where: { tenantId: TENANT },
          orderBy: { createdAt: 'desc' },
          select: { status: true, sentAt: true, sendingAt: true },
        });
        await gate;
        return { isFailure: false };
      },
    };
    const sending = createAndSendSurvey(db(), sender, INPUT);
    await wait(300);
    release();
    const result = await sending;
    expect(result).toMatchObject({ ok: true, delivered: true });
    expect(during).toMatchObject({ status: 'PENDING', sentAt: null });
    expect(during!.sendingAt).toBeInstanceOf(Date);
    const row = await prisma.feedbackSurvey.findFirstOrThrow({ where: { tenantId: TENANT } });
    expect(row.status).toBe('SENT');
    expect(row.sentAt).toBeInstanceOf(Date);
    await prisma.feedbackSurvey.deleteMany({ where: { tenantId: TENANT } });
  });

  it('an unsubscribe during the hand-off waits for it, and the next send is refused', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let message: Message = {};
    const slow = {
      sendEmail: async (m: Message) => {
        message = m;
        await gate;
        return { isFailure: false };
      },
    };
    const sending = createAndSendSurvey(db(), slow, INPUT);
    await wait(500);
    let unsubscribed = false;
    const unsub = unsubscribeFromSurveys(db(), tokenIn(message, '\\?unsubscribe=1')).then((r) => {
      unsubscribed = true;
      return r;
    });
    await wait(500);
    // The real advisory lock is held by the hand-off: the opt-out has not been written yet.
    expect(unsubscribed).toBe(false);
    expect(await prisma.feedbackSurveyOptOut.count({ where: { tenantId: TENANT } })).toBe(0);
    release();
    expect(await sending).toMatchObject({ ok: true, delivered: true });
    expect(await unsub).toEqual({ status: 'ok' });
    expect(await prisma.feedbackSurveyOptOut.count({ where: { tenantId: TENANT } })).toBe(1);
    const next = { sendEmail: async () => ({ isFailure: false }) };
    expect(await createAndSendSurvey(db(), next, INPUT)).toEqual({
      ok: false,
      reason: 'unsubscribed',
    });
    await prisma.feedbackSurveyOptOut.deleteMany({ where: { tenantId: TENANT } });
    await prisma.feedbackSurvey.deleteMany({ where: { tenantId: TENANT } });
  });

  it('a provider refusal never turns an answered survey back to PENDING', async () => {
    const refusing = {
      sendEmail: async (m: Message) => {
        const token = tokenIn(m, '(?!\\?unsubscribe)');
        // The customer already holds the link (delivered, then the provider reported a timeout).
        expect(await submitPublicSurvey(db(), { token, score: 9, comment: 'quick' })).toEqual({
          status: 'ok',
        });
        return { isFailure: true };
      },
    };
    const result = await createAndSendSurvey(db(), refusing, INPUT);
    expect(result).toMatchObject({ ok: true, delivered: false });
    const row = await prisma.feedbackSurvey.findFirstOrThrow({ where: { tenantId: TENANT } });
    expect(row).toMatchObject({ status: 'RESPONDED', score: 9 });
    expect(row.tokenUsedAt).toBeInstanceOf(Date);
    expect(row.sentAt).toBeInstanceOf(Date);
  });
});
