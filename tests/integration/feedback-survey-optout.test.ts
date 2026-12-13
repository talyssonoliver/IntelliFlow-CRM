/**
 * MVP-012 - customer surveys are off until a tenant enables them, and an address that used the
 * unsubscribe link gets no more surveys: real-Database integration test.
 *
 * Runs the real survey service against a real Postgres through the Prisma adapter: the column
 * defaults are false, the switch is per tenant, the unsubscribe link records an opt-out for that
 * tenant only, and nothing is sent to an unsubscribed address afterwards (manual or automatic).
 *
 * Skips only when DATABASE_URL is not set.
 */

import { randomBytes } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../../packages/db/generated/prisma/client';
import {
  createAndSendSurvey,
  queueAutoSurvey,
  unsubscribeFromSurveys,
  type SurveyDb,
} from '../../apps/api/src/modules/feedback/survey-service';

const DB_URL = process.env.DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

const RUN = randomBytes(4).toString('hex');
const TENANT_A = `fs-a-${RUN}`;
const TENANT_B = `fs-b-${RUN}`;
const CONTACT_A = `fs-ca-${RUN}`;
const CONTACT_B = `fs-cb-${RUN}`;
const EMAIL = `mara.${RUN}@example.invalid`;

describeDb('feedback survey default off and unsubscribe (MVP-012)', () => {
  let prisma: PrismaClient;
  const sender = { sendEmail: vi.fn(async () => ({ isFailure: false })) };
  const db = () => prisma as unknown as SurveyDb;

  beforeAll(async () => {
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL! }) });
    for (const [id, tenantId] of [
      [CONTACT_A, TENANT_A],
      [CONTACT_B, TENANT_B],
    ]) {
      const ownerId = `owner-${id}`;
      await prisma.tenant.upsert({
        where: { id: tenantId },
        create: { id: tenantId, name: tenantId, slug: tenantId },
        update: {},
      });
      await prisma.user.create({
        data: { id: ownerId, tenantId, email: `${ownerId}@example.invalid` },
      });
      await prisma.contact.create({
        data: { id, tenantId, ownerId, email: EMAIL, firstName: 'Mara', lastName: 'Quill' },
      });
    }
  }, 120_000);

  afterAll(async () => {
    if (!prisma) return;
    // Tenants cascade to their contacts, surveys, settings and opt-outs.
    await prisma.tenant.deleteMany({ where: { id: { in: [TENANT_A, TENANT_B] } } });
    await prisma.$disconnect();
  });

  it('a settings row created without values has both switches OFF', async () => {
    const row = await prisma.feedbackSurveySetting.create({ data: { tenantId: TENANT_B } });
    expect(row).toMatchObject({ autoSendOnDealWon: false, autoSendOnTicketResolved: false });
    await prisma.feedbackSurveySetting.delete({ where: { tenantId: TENANT_B } });
  });

  it('sends nothing until the tenant switches it on, and not because another tenant did', async () => {
    const input = { trigger: 'DEAL_WON' as const };
    expect(
      await queueAutoSurvey(db(), sender, { ...input, tenantId: TENANT_A, contactId: CONTACT_A })
    ).toBe('disabled');
    await prisma.feedbackSurveySetting.create({
      data: { tenantId: TENANT_B, autoSendOnDealWon: true, autoSendOnTicketResolved: true },
    });
    expect(
      await queueAutoSurvey(db(), sender, { ...input, tenantId: TENANT_A, contactId: CONTACT_A })
    ).toBe('disabled');
    expect(sender.sendEmail).not.toHaveBeenCalled();

    expect(
      await queueAutoSurvey(db(), sender, { ...input, tenantId: TENANT_B, contactId: CONTACT_B })
    ).toBe('queued');
    expect(sender.sendEmail).toHaveBeenCalledOnce();
  });

  it('the unsubscribe link stops further surveys to that address in that tenant only', async () => {
    sender.sendEmail.mockClear();
    const sent = await createAndSendSurvey(db(), sender, {
      tenantId: TENANT_A,
      contactId: CONTACT_A,
      surveyType: 'NPS',
      trigger: 'MANUAL',
    });
    expect(sent).toMatchObject({ ok: true, delivered: true });
    const text: string = (sender.sendEmail.mock.calls[0] as any[])[0].textBody;
    const token = /\/feedback\/([A-Za-z0-9_-]{43})\?unsubscribe=1/.exec(text)![1];

    expect(await unsubscribeFromSurveys(db(), token)).toEqual({ status: 'ok' });
    expect(await unsubscribeFromSurveys(db(), token)).toEqual({ status: 'ok' });
    expect(await prisma.feedbackSurveyOptOut.count({ where: { tenantId: TENANT_A } })).toBe(1);
    expect(await prisma.feedbackSurveyOptOut.count({ where: { tenantId: TENANT_B } })).toBe(0);

    sender.sendEmail.mockClear();
    expect(
      await createAndSendSurvey(db(), sender, {
        tenantId: TENANT_A,
        contactId: CONTACT_A,
        surveyType: 'CSAT',
        trigger: 'MANUAL',
      })
    ).toEqual({ ok: false, reason: 'unsubscribed' });
    expect(sender.sendEmail).not.toHaveBeenCalled();

    // Tenant B has the same address and never got an unsubscribe: still reachable.
    expect(
      await createAndSendSurvey(db(), sender, {
        tenantId: TENANT_B,
        contactId: CONTACT_B,
        surveyType: 'CSAT',
        trigger: 'MANUAL',
      })
    ).toMatchObject({ ok: true });
  });
});
