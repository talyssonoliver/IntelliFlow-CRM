/**
 * Whose words an unsent email holds (owner 25/12: a reply Aurora drafted never goes out with a gap
 * to fill). `replyDraftId` names the AI reply it came from; `aiDrafted` marks an email an agent
 * drafted. An enquiry carries the id of the reply drafted to it, but it was received, not written
 * here: it has no user and is not PENDING.
 */
export function namesAurora(metadata: unknown): boolean {
  const meta = metadata as { replyDraftId?: unknown; aiDrafted?: unknown } | null | undefined;
  return !!meta?.replyDraftId || meta?.aiDrafted === true;
}

/** Still true once the draft was archived, binned or marked as spam: that does not send it. */
export function isUnsentAuroraDraft(
  record: Readonly<{ status?: unknown; userId?: unknown; metadata?: unknown }>
): boolean {
  return record.status === 'PENDING' && !!record.userId && namesAurora(record.metadata);
}
