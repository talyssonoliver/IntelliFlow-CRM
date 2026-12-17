/**
 * FIN-02 alert (LAOS WP-W1-05): a deposit invoice was requested over 24 h ago and none exists.
 * One in-app notification to the deal owner per deal.
 */
import type { PrismaClient } from '@intelliflow/db';
import { DEPOSIT_INVOICE_REQUESTED_EVENT } from '../handlers/portal-delivery-sync.handler';

const DAY_MS = 24 * 60 * 60 * 1000;
const ALERT_TITLE = 'Deposit invoice overdue';

export async function alertOverdueDepositInvoices(
  prisma: PrismaClient,
  now: Date = new Date()
): Promise<number> {
  const requests = await prisma.domainEvent.findMany({
    where: {
      eventType: DEPOSIT_INVOICE_REQUESTED_EVENT,
      occurredAt: { lte: new Date(now.getTime() - DAY_MS) },
    },
    select: { aggregateId: true, tenantId: true },
    distinct: ['aggregateId'],
  });

  let alerted = 0;
  for (const { aggregateId: opportunityId, tenantId } of requests) {
    const deal = await prisma.opportunity.findFirst({
      where: {
        id: opportunityId,
        tenantId,
        stage: 'CLOSED_WON',
        activities: { none: { title: ALERT_TITLE } },
        setupInstalments: { none: { n: 1, invoiceFinalizedAt: { not: null } } },
        release: { is: { depositInvoiceRef: null, releasedAt: null } },
      },
      select: { name: true, ownerId: true },
    });
    if (!deal) continue;
    const body = `No deposit invoice for "${deal.name}" 24 hours after it was requested.`;
    await prisma.$transaction([
      prisma.activityEvent.create({
        data: { type: 'SYSTEM', title: ALERT_TITLE, description: body, opportunityId, tenantId },
      }),
      prisma.notification.create({
        data: {
          tenantId,
          recipientId: deal.ownerId,
          channel: 'IN_APP',
          subject: ALERT_TITLE,
          body,
          status: 'PENDING',
          priority: 'HIGH',
          metadata: { notificationType: 'deposit_invoice_overdue', opportunityId },
        },
      }),
    ]);
    alerted += 1;
  }
  return alerted;
}
