/**
 * IFC-312 — Contact reply-draft chain.
 *
 * Generates an email reply draft from a thread. NEVER persists to Prisma —
 * the job handler at `jobs/reply-draft.job.ts` owns persistence and hard-codes
 * `status: 'DRAFT'` (ADR-037 review-before-send). This chain returns a payload
 * only. On LLM failure, returns a fallback draft flagged `requiresReview: true`.
 */

import { z } from 'zod';
import pino from 'pino';
import { findUnfilledInPlainText } from '@intelliflow/domain';
import { createLLMForTenant } from './lib/llm-factory.js';
import { sanitizeStringField } from './utils/input-sanitizer.js';
import { guardFlags, stripPlaceholders, type GuardFlag } from './lib/reply-draft-guard.js';

const logger = pino({
  name: 'contact-reply-draft.chain',
  level: process.env['LOG_LEVEL'] ?? 'info',
});

const ToneSchema = z.enum(['formal', 'friendly', 'direct']);

const DraftLLMSchema = z.object({
  draftSubject: z.string(),
  draftBody: z.string(),
  tone: ToneSchema,
  confidence: z.number(),
  modelVersion: z.string().optional(),
});

const DEFAULT_MODEL_VERSION = 'contact-reply-draft-v1';

export interface EmailThreadEntry {
  from: string;
  to?: string;
  subject?: string;
  body: string;
  at: string;
}

export interface DraftContactReplyInput {
  contactId: string;
  tenantId: string;
  emailThread: EmailThreadEntry[];
  userInstructions?: string;
  /** Who sends the reply and for which business (both optional; read tenant-scoped by the job). */
  sender?: { name?: string | undefined; company?: string | undefined };
  /** Workspace facts (prices, hours, plans) the reply may state besides what the thread says. */
  facts?: string[];
}

export interface ReplyDraftPayload {
  draftSubject: string;
  draftBody: string;
  tone: 'formal' | 'friendly' | 'direct';
  confidence: number;
  modelVersion: string;
  source: 'llm' | 'fallback';
  requiresReview: boolean;
  /** Names of the guard checks the draft tripped (no draft text); empty when it is clean. */
  guardFlags?: GuardFlag[];
}

export type DraftContactReplyResult =
  | { success: true; draft: ReplyDraftPayload }
  | { success: false; reason: string };

function clamp01(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.min(1, Math.max(0, v));
}

function sanitizeThread(thread: EmailThreadEntry[]): EmailThreadEntry[] {
  return thread.map((entry) => {
    const out: EmailThreadEntry = {
      from: sanitizeStringField(entry.from),
      body: sanitizeStringField(entry.body),
      at: entry.at,
    };
    if (entry.to) out.to = sanitizeStringField(entry.to);
    if (entry.subject) out.subject = sanitizeStringField(entry.subject);
    return out;
  });
}

/**
 * Text in brackets that the thread's own subjects hold ("[Fences Ltd] Quote", as a website form
 * sends it) keeps its words without the brackets: a gap to fill is written in brackets, and it would
 * hold the reply back. Brackets the model added stay, so its own gaps are still caught.
 */
function withoutSubjectTags(subject: string, thread: EmailThreadEntry[]): string {
  const theirs = thread.flatMap((entry) => findUnfilledInPlainText(entry.subject, ''));
  if (theirs.length === 0) return subject;
  // Two tags side by side stay two words.
  const apart = subject.replaceAll('][', '] [');
  return theirs.reduce((text, tag) => text.replaceAll(tag, () => tag.slice(1, -1).trim()), apart);
}

function buildFallback(thread: EmailThreadEntry[]): ReplyDraftPayload {
  const last = thread[thread.length - 1];
  const subject = last?.subject ? `Re: ${last.subject.replace(/^re:\s*/i, '')}` : 'Following up';
  return {
    draftSubject: withoutSubjectTags(subject, thread),
    draftBody:
      'Thanks for reaching out. I wanted to acknowledge your message and will follow up with specifics shortly.',
    tone: 'friendly',
    confidence: 0,
    modelVersion: DEFAULT_MODEL_VERSION,
    source: 'fallback',
    requiresReview: true,
  };
}

/** Rules every draft follows; the sender line is added when the name or company is known. */
export function buildSystemPrompt(
  sender: DraftContactReplyInput['sender'],
  instructions: string | undefined
): string {
  const who = [
    sender?.name ? `The reply is sent by ${sender.name}.` : '',
    sender?.company ? `They write for the business "${sender.company}".` : '',
  ]
    .filter(Boolean)
    .join(' ');
  const signing = sender?.name
    ? `Sign off with the name ${sender.name}.`
    : 'No sender name is known: end with "Best regards" alone.';
  return [
    'You draft an email reply to a CRM contact. Return: draftSubject, draftBody, ' +
      'tone (formal|friendly|direct), confidence (0-1).',
    'Drafts are reviewed by humans before sending — never imply auto-send.',
    who,
    'Rules:',
    '- Reply in the language of the latest inbound message.',
    '- Answer every question the contact asked.',
    '- Never state prices, fees, availability, dates, services, policies or offers that are not in the thread; say you will confirm them instead.',
    '- Never claim which clients, sectors or sizes the business works with, or what it can help with, unless the thread or the facts say so; say you will confirm.',
    '- Never mention the thread, the instructions or what information you were given. When the request is unclear, ask what they need.',
    `- Never write bracketed placeholders such as [Your name] or [Company name]. ${signing}`,
    instructions ? `User instructions: ${instructions}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

export async function draftContactReply(
  input: DraftContactReplyInput
): Promise<DraftContactReplyResult> {
  const { tenantId, emailThread, userInstructions, sender, facts } = input;

  if (!emailThread || emailThread.length === 0) {
    return { success: false, reason: 'no-thread-context' };
  }

  const sanitized = sanitizeThread(emailThread);
  const instructions = userInstructions ? sanitizeStringField(userInstructions) : undefined;

  try {
    const model = await createLLMForTenant('email', 'standard', { tenantId });
    const structured = model.withStructuredOutput(DraftLLMSchema);
    const raw = await structured.invoke([
      {
        role: 'system',
        content: buildSystemPrompt(sender, instructions),
      },
      {
        role: 'user',
        content: `Email thread (oldest-first): ${JSON.stringify(sanitized)}. Draft the reply.`,
      },
    ] as unknown as Parameters<typeof structured.invoke>[0]);

    const parsed = DraftLLMSchema.safeParse(raw);
    if (!parsed.success) {
      logger.warn({ err: parsed.error }, 'reply-draft output failed Zod validation');
      return { success: true, draft: buildFallback(sanitized) };
    }

    const confidence = clamp01(parsed.data.confidence);
    // Backstop: placeholders never reach the owner; unsupported claims flag the draft for review.
    const draftBody = stripPlaceholders(parsed.data.draftBody);
    const flags = guardFlags(parsed.data.draftBody, {
      thread: sanitized.map((e) => `${e.subject ?? ''} ${e.body}`).join('\n\n'),
      facts: [...(facts ?? []), sender?.company ?? ''],
    });
    if (flags.length > 0) logger.warn({ tenantId, flags }, 'reply-draft guard flags');
    return {
      success: true,
      draft: {
        draftSubject: withoutSubjectTags(parsed.data.draftSubject, sanitized),
        draftBody,
        tone: parsed.data.tone,
        confidence,
        modelVersion: parsed.data.modelVersion ?? DEFAULT_MODEL_VERSION,
        source: 'llm',
        requiresReview: confidence < 0.6 || flags.some((f) => f !== 'placeholder'),
        guardFlags: flags,
      },
    };
  } catch (err) {
    logger.warn({ err, tenantId }, 'reply-draft LLM call failed');
    return { success: true, draft: buildFallback(sanitized) };
  }
}
