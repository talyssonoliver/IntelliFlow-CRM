import { findUnfilledPlaceholders } from '@intelliflow/domain';

/**
 * Text in square brackets still in an email about to be sent (owner 25/12).
 *  - 'block': Aurora wrote it, so it never goes out with a gap to fill.
 *  - 'ask': nobody knows who wrote it, so the person is asked first.
 *  - none: an ordinary email. The person is asked too, but not about brackets that were already in
 *    the email they are answering or passing on.
 */
export type GapRule = 'block' | 'ask';

interface GapSource {
  isDraft?: boolean;
  status?: string;
  isAuroraReply?: boolean;
}

/**
 * The server says whose email it is; one from before that release says nothing, so then the link
 * that opened it does (`aurora=1`, still there after a reload). An unsent email that was archived
 * or binned is no longer a draft, but it is still PENDING.
 */
export function gapRuleFor(
  email: GapSource | null | undefined,
  openedAsAuroraReply = false
): GapRule | undefined {
  if (!email) return undefined;
  if (email.isAuroraReply) return 'block';
  const unsent = email.isDraft || email.status === 'PENDING';
  if (!unsent || email.isAuroraReply === false) return undefined;
  return openedAsAuroraReply ? 'block' : 'ask';
}

/** The gaps to stop or ask about, in reading order. */
export function openGaps(
  rule: GapRule | undefined,
  subject: string,
  body: string,
  original?: Readonly<{ subject: string; htmlBody?: string; textBody?: string }>
): string[] {
  const gaps = findUnfilledPlaceholders(subject, body);
  if (rule || gaps.length === 0 || !original) return gaps;
  const already = new Set(
    findUnfilledPlaceholders(original.subject, original.htmlBody, original.textBody)
  );
  return gaps.filter((gap) => !already.has(gap));
}
