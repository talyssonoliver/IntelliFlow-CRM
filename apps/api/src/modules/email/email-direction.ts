/**
 * Which way a stored email went: the one rule "Log to contact" and the lead and contact email
 * lists (PG-084) both read, so a row never says "Sent" for mail the CRM received.
 */

/** Statuses only mail the CRM user sent can have. */
const OUTBOUND_STATUSES = new Set(['PENDING', 'SENT', 'FAILED', 'BOUNCED', 'OPENED', 'CLICKED']);

/**
 * Whether the user sent this email (then its sender is the user, never the counterparty).
 * DELIVERED is shared: received mail (inbound, or synced from an Outlook inbox) has it too, and
 * there its sender IS the counterparty. A delivered email is the user's own only when it has a
 * user and was not synced from an inbox; received inbound mail has no user.
 */
export function isOutbound(email: {
  status: string;
  userId: string | null;
  metadata: unknown;
}): boolean {
  if (OUTBOUND_STATUSES.has(email.status)) return true;
  if (email.status !== 'DELIVERED' || !email.userId) return false;
  return (email.metadata as { folder?: unknown } | null)?.folder !== 'inbox';
}

export function directionOf(email: {
  status: string;
  userId: string | null;
  metadata: unknown;
}): 'inbound' | 'outbound' {
  return isOutbound(email) ? 'outbound' : 'inbound';
}
