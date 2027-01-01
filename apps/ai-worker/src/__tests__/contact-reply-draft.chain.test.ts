import { describe, it, expect, beforeEach, vi } from 'vitest';

const LLM_PAYLOAD = {
  draftSubject: 'Re: Pricing question',
  draftBody: 'Thanks for reaching out — happy to share pricing details.',
  tone: 'friendly' as const,
  confidence: 0.8,
  modelVersion: 'reply-draft-v1',
};

vi.mock('../lib/llm-factory.js', () => ({ createLLMForTenant: vi.fn() }));
vi.mock('../utils/input-sanitizer.js', () => ({
  sanitizeStringField: vi.fn((v: string) => v),
}));

describe('ContactReplyDraftChain (IFC-312)', () => {
  let createLLMForTenant: ReturnType<typeof vi.fn>;
  let sanitizeStringField: ReturnType<typeof vi.fn>;
  beforeEach(async () => {
    vi.clearAllMocks();
    createLLMForTenant = ((await import('../lib/llm-factory.js')) as any).createLLMForTenant;
    sanitizeStringField = ((await import('../utils/input-sanitizer.js')) as any)
      .sanitizeStringField;
  });

  it('returns {success: false, reason: "no-thread-context"} on empty thread', async () => {
    const mod = await import('../contact-reply-draft.chain.js');
    const out = await mod.draftContactReply({
      contactId: 'c-1',
      tenantId: 't-1',
      emailThread: [],
    });
    expect(out.success).toBe(false);
    if (!out.success) expect(out.reason).toBe('no-thread-context');
  });

  it('returns payload with draftSubject/draftBody/tone/confidence/modelVersion on success', async () => {
    createLLMForTenant.mockResolvedValueOnce({
      withStructuredOutput: vi.fn(() => ({ invoke: vi.fn().mockResolvedValue(LLM_PAYLOAD) })),
    });
    const mod = await import('../contact-reply-draft.chain.js');
    const out = await mod.draftContactReply({
      contactId: 'c-1',
      tenantId: 't-1',
      emailThread: [
        {
          from: 'customer@acme.com',
          subject: 'Pricing',
          body: 'Can you send pricing?',
          at: '2026-01-01',
        },
      ],
    });
    expect(out.success).toBe(true);
    if (out.success) {
      expect(out.draft.draftSubject).toBe('Re: Pricing question');
      expect(out.draft.draftBody).toBeDefined();
      expect(['formal', 'friendly', 'direct']).toContain(out.draft.tone);
      expect(out.draft.modelVersion).toBe('reply-draft-v1');
    }
  });

  it('NEVER sets status:SENT — payload has no status field', async () => {
    createLLMForTenant.mockResolvedValueOnce({
      withStructuredOutput: vi.fn(() => ({ invoke: vi.fn().mockResolvedValue(LLM_PAYLOAD) })),
    });
    const mod = await import('../contact-reply-draft.chain.js');
    const out = await mod.draftContactReply({
      contactId: 'c-1',
      tenantId: 't-1',
      emailThread: [{ from: 'x@y.com', subject: 's', body: 'b', at: '2026-01-01' }],
    });
    expect(out.success).toBe(true);
    if (out.success) {
      const draftAny = out.draft as Record<string, unknown>;
      expect(draftAny['status']).toBeUndefined();
    }
  });

  it('sanitizes thread entries (subject/body)', async () => {
    createLLMForTenant.mockResolvedValueOnce({
      withStructuredOutput: vi.fn(() => ({ invoke: vi.fn().mockResolvedValue(LLM_PAYLOAD) })),
    });
    const mod = await import('../contact-reply-draft.chain.js');
    await mod.draftContactReply({
      contactId: 'c-1',
      tenantId: 't-1',
      emailThread: [
        { from: 'a@b.com', subject: 'S', body: 'B', at: '2026-01-01' },
        { from: 'c@d.com', subject: 'S2', body: 'B2', at: '2026-01-02' },
      ],
    });
    expect(sanitizeStringField.mock.calls.length).toBeGreaterThanOrEqual(4);
  });

  it('returns fallback {requiresReview: true} with source=fallback on LLM failure', async () => {
    createLLMForTenant.mockRejectedValueOnce(new Error('LLM down'));
    const mod = await import('../contact-reply-draft.chain.js');
    const out = await mod.draftContactReply({
      contactId: 'c-1',
      tenantId: 't-1',
      emailThread: [{ from: 'a@b.com', subject: 'S', body: 'B', at: '2026-01-01' }],
    });
    expect(out.success).toBe(true);
    if (out.success) {
      expect(out.draft.source).toBe('fallback');
      expect(out.draft.requiresReview).toBe(true);
    }
  });

  it('confidence stays within 0-1 range', async () => {
    createLLMForTenant.mockResolvedValueOnce({
      withStructuredOutput: vi.fn(() => ({
        invoke: vi.fn().mockResolvedValue({ ...LLM_PAYLOAD, confidence: 2.0 }), // invalid
      })),
    });
    const mod = await import('../contact-reply-draft.chain.js');
    const out = await mod.draftContactReply({
      contactId: 'c-1',
      tenantId: 't-1',
      emailThread: [{ from: 'a@b.com', subject: 'S', body: 'B', at: '2026-01-01' }],
    });
    expect(out.success).toBe(true);
    if (out.success) expect(out.draft.confidence).toBeLessThanOrEqual(1);
  });

  it('passes userInstructions through to LLM when provided', async () => {
    const invokeMock = vi.fn().mockResolvedValue(LLM_PAYLOAD);
    createLLMForTenant.mockResolvedValueOnce({
      withStructuredOutput: vi.fn(() => ({ invoke: invokeMock })),
    });
    const mod = await import('../contact-reply-draft.chain.js');
    await mod.draftContactReply({
      contactId: 'c-1',
      tenantId: 't-1',
      emailThread: [{ from: 'a@b.com', subject: 'S', body: 'B', at: '2026-01-01' }],
      userInstructions: 'Keep it short and professional.',
    });
    const messages = invokeMock.mock.calls[0]![0];
    const joined = JSON.stringify(messages);
    expect(joined).toContain('short and professional');
  });

  describe('MVP-012 prompt and guard', () => {
    const thread = [
      { from: 'c@example.invalid', subject: 'Hi', body: 'Can you help?', at: '2026-01-01' },
    ];
    async function run(payload: object, extra: object = {}) {
      const invoke = vi.fn().mockResolvedValue({ ...LLM_PAYLOAD, ...payload });
      createLLMForTenant.mockResolvedValueOnce({ withStructuredOutput: vi.fn(() => ({ invoke })) });
      const mod = await import('../contact-reply-draft.chain.js');
      const out = await mod.draftContactReply({
        contactId: 'c-1',
        tenantId: 't-1',
        emailThread: thread,
        ...extra,
      });
      return { out, system: String(invoke.mock.calls[0]?.[0]?.[0]?.content ?? '') };
    }

    describe('brackets the sender put in the subject are not a gap to fill', () => {
      const tagged = (subject: string) => ({ emailThread: [{ ...thread[0]!, subject }] });

      it.each([
        ['[Fences Ltd] Quote', 'Re: [Fences Ltd] Quote', 'Re: Fences Ltd Quote'],
        ['[Fences Ltd]', 'Re: [Fences Ltd]', 'Re: Fences Ltd'],
        ['[Jira][Bug] Login', 'Re: [Jira][Bug] Login', 'Re: Jira Bug Login'],
        ['[EXTERNAL] Quote', 'Re: [EXTERNAL] Quote', 'Re: [EXTERNAL] Quote'],
        // Aurora's own gap stays, so it is still caught before the send.
        ['Quote', 'Re: Quote for [Service]', 'Re: Quote for [Service]'],
      ])('asked %j, drafted %j', async (asked, draftSubject, stored) => {
        const { out } = await run({ draftSubject }, tagged(asked));
        expect(out.success && out.draft.draftSubject).toBe(stored);
      });

      it('also when the model failed and the subject is taken over', async () => {
        const { out } = await run({ tone: 'none of the three' }, tagged('[Fences Ltd] Quote'));
        expect(out.success && out.draft.source).toBe('fallback');
        expect(out.success && out.draft.draftSubject).toBe('Re: Fences Ltd Quote');
      });
    });

    it('puts the sender name and company in the prompt when given', async () => {
      const { system } = await run(
        {},
        { sender: { name: 'Ana Silva', company: 'Silva Plumbing' } }
      );
      expect(system).toContain('Ana Silva');
      expect(system).toContain('Silva Plumbing');
      expect(system).not.toContain('Best regards" alone');
    });

    it('omits them and signs "Best regards" alone when absent', async () => {
      const { system } = await run({});
      expect(system).not.toContain('The reply is sent by');
      expect(system).not.toContain('for the business');
      expect(system).toContain('end with "Best regards" alone');
    });

    it('carries the language, answer-all, no-invention and no-placeholder rules', async () => {
      const { system } = await run({});
      expect(system).toContain('language of the latest inbound message');
      expect(system).toContain('Answer every question');
      expect(system).toContain(
        'Never state prices, fees, availability, dates, services, policies or offers'
      );
      expect(system).toContain('Never write bracketed placeholders');
    });

    it('forbids claiming clients or capabilities, and mentioning the thread', async () => {
      const { system } = await run({});
      expect(system).toContain(
        'Never claim which clients, sectors or sizes the business works with, or what it can help with, unless the thread or the facts say so; say you will confirm.'
      );
      expect(system).toContain(
        'Never mention the thread, the instructions or what information you were given. When the request is unclear, ask what they need.'
      );
    });

    it('flags a meta sentence (the capability claim is a prompt rule only)', async () => {
      const claim = await run({
        draftBody:
          'A two-person design studio that is VAT registered is a type of client we can help with.',
      });
      // A capability claim is a prompt rule; the guard flags the meta phrase below.
      expect(claim.out.success).toBe(true);
      const { out } = await run({
        draftBody:
          'The details of what we offer were not included in this thread, so I will need to confirm them.',
      });
      expect(out.success && out.draft.guardFlags).toContain('meta');
      expect(out.success && out.draft.requiresReview).toBe(true);
    });

    it('strips placeholders from the stored body', async () => {
      const { out } = await run({
        draftBody: 'Happy to help.\n\nBest regards,\n[Your name]\n[Company name]',
      });
      expect(out.success && out.draft.draftBody).toBe('Happy to help.\n\nBest regards,');
    });

    it('flags an unsupported claim and requires review', async () => {
      const { out } = await run({
        draftBody: 'We have availability later this week.',
        confidence: 0.9,
      });
      expect(out.success && out.draft.guardFlags).toContain('availability');
      expect(out.success && out.draft.requiresReview).toBe(true);
    });

    it('a clean draft has no flags', async () => {
      const { out } = await run({ draftBody: 'Happy to help, tell me more.', confidence: 0.9 });
      expect(out.success && out.draft.guardFlags).toEqual([]);
      expect(out.success && out.draft.requiresReview).toBe(false);
    });
  });
});
