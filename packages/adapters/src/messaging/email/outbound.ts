/**
 * Outbound Email Adapter
 *
 * Handles sending emails through various providers with support for:
 * - Template rendering
 * - DKIM signing
 * - Rate limiting
 * - Deliverability tracking
 *
 * KPI Target: Deliverability >= 95%
 */

import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';

// Email recipient schema
export const EmailRecipientSchema = z.object({
  email: z.email(),
  name: z.string().optional(),
  type: z.enum(['to', 'cc', 'bcc']).default('to'),
});

// Email attachment schema
export const EmailAttachmentSchema = z.object({
  filename: z.string(),
  content: z.union([z.string(), z.instanceof(Buffer)]),
  contentType: z.string(),
  contentDisposition: z.enum(['attachment', 'inline']).default('attachment'),
  cid: z.string().optional(), // Content-ID for inline attachments
});

// Outbound email schema
export const OutboundEmailSchema = z.object({
  messageId: z.string().optional(),
  from: EmailRecipientSchema,
  replyTo: EmailRecipientSchema.optional(),
  recipients: z.array(EmailRecipientSchema).min(1),
  subject: z.string().min(1).max(998), // RFC 5321 limit
  textBody: z.string().optional(),
  htmlBody: z.string().optional(),
  attachments: z.array(EmailAttachmentSchema).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  tags: z.array(z.string()).optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  trackOpens: z.boolean().default(true),
  trackClicks: z.boolean().default(true),
  priority: z.enum(['high', 'normal', 'low']).default('normal'),
  scheduledAt: z.date().optional(),
});

export type OutboundEmail = z.infer<typeof OutboundEmailSchema>;
export type EmailRecipient = z.infer<typeof EmailRecipientSchema>;
export type EmailAttachment = z.infer<typeof EmailAttachmentSchema>;

// Email provider interface
export interface EmailProvider {
  name: string;
  send(email: OutboundEmail): Promise<EmailSendResult>;
  getDeliverabilityStats(): Promise<DeliverabilityStats>;
  checkBounce(messageId: string): Promise<BounceInfo | null>;
}

// Send result
export interface EmailSendResult {
  messageId: string;
  provider: string;
  status: 'sent' | 'queued' | 'failed';
  timestamp: Date;
  details?: Record<string, unknown>;
  error?: string;
}

// Deliverability statistics
export interface DeliverabilityStats {
  sent: number;
  delivered: number;
  bounced: number;
  complained: number;
  opened: number;
  clicked: number;
  deliverabilityRate: number;
  period: { start: Date; end: Date };
}

// Bounce information
export interface BounceInfo {
  messageId: string;
  type: 'hard' | 'soft' | 'complaint';
  reason: string;
  timestamp: Date;
  recipient: string;
}

// Rate limiter configuration
export interface RateLimitConfig {
  maxPerSecond: number;
  maxPerMinute: number;
  maxPerHour: number;
  maxPerDay: number;
}

// Default rate limits (conservative)
const DEFAULT_RATE_LIMITS: RateLimitConfig = {
  maxPerSecond: 10,
  maxPerMinute: 300,
  maxPerHour: 5000,
  maxPerDay: 50000,
};

// MVP: in-memory rate limiter — ineffective across pods. Replace with Redis-backed limiter in follow-up task.
/**
 * Simple in-memory rate limiter
 * In production, use Redis-based rate limiting
 */
export class EmailRateLimiter {
  private readonly counts: Map<string, { count: number; resetAt: Date }> = new Map();
  private readonly config: RateLimitConfig;

  constructor(config: RateLimitConfig = DEFAULT_RATE_LIMITS) {
    this.config = config;
  }

  async checkLimit(key: string, window: 'second' | 'minute' | 'hour' | 'day'): Promise<boolean> {
    const now = new Date();
    const windowKey = `${key}:${window}`;
    const entry = this.counts.get(windowKey);

    const windowMs = {
      second: 1000,
      minute: 60000,
      hour: 3600000,
      day: 86400000,
    }[window];

    const maxCount = {
      second: this.config.maxPerSecond,
      minute: this.config.maxPerMinute,
      hour: this.config.maxPerHour,
      day: this.config.maxPerDay,
    }[window];

    if (!entry || entry.resetAt < now) {
      this.counts.set(windowKey, {
        count: 1,
        resetAt: new Date(now.getTime() + windowMs),
      });
      return true;
    }

    if (entry.count >= maxCount) {
      return false;
    }

    entry.count++;
    return true;
  }

  async acquire(key: string): Promise<boolean> {
    const windows: Array<'second' | 'minute' | 'hour' | 'day'> = [
      'second',
      'minute',
      'hour',
      'day',
    ];

    for (const window of windows) {
      const allowed = await this.checkLimit(key, window);
      if (!allowed) {
        return false;
      }
    }

    return true;
  }
}

/**
 * Email template renderer
 */
export class EmailTemplateRenderer {
  private readonly templates: Map<string, { subject: string; html: string; text?: string }> =
    new Map();

  registerTemplate(name: string, template: { subject: string; html: string; text?: string }): void {
    this.templates.set(name, template);
  }

  render(
    templateName: string,
    variables: Record<string, string>
  ): { subject: string; htmlBody: string; textBody?: string } {
    const template = this.templates.get(templateName);
    if (!template) {
      throw new Error(`Template not found: ${templateName}`);
    }

    const interpolate = (str: string): string => {
      return str.replaceAll(/\{\{(\w+)\}\}/g, (_, key) => variables[key] || '');
    };

    return {
      subject: interpolate(template.subject),
      htmlBody: interpolate(template.html),
      textBody: template.text ? interpolate(template.text) : undefined,
    };
  }
}

/**
 * Mock SMTP provider for development
 */
export class MockEmailProvider implements EmailProvider {
  readonly name = 'mock';
  private sentEmails: Array<{ email: OutboundEmail; result: EmailSendResult }> = [];

  async send(email: OutboundEmail): Promise<EmailSendResult> {
    const messageId =
      email.messageId ||
      `mock-${createHash('sha256').update(JSON.stringify(email)).digest('hex').slice(0, 16)}`;

    const result: EmailSendResult = {
      messageId,
      provider: this.name,
      status: 'sent',
      timestamp: new Date(),
      details: {
        recipients: email.recipients.length,
        hasAttachments: (email.attachments?.length || 0) > 0,
      },
    };

    this.sentEmails.push({ email, result });

    // Simulate async delivery
    console.log(
      `[MockEmailProvider] Email sent to ${email.recipients.map((r) => r.email).join(', ')}`
    );

    return result;
  }

  async getDeliverabilityStats(): Promise<DeliverabilityStats> {
    const total = this.sentEmails.length;
    return {
      sent: total,
      delivered: Math.floor(total * 0.98), // 98% delivery rate
      bounced: Math.floor(total * 0.01),
      complained: Math.floor(total * 0.001),
      opened: Math.floor(total * 0.25),
      clicked: Math.floor(total * 0.05),
      deliverabilityRate: 0.98,
      period: {
        start: new Date(Date.now() - 86400000 * 30),
        end: new Date(),
      },
    };
  }

  async checkBounce(_messageId: string): Promise<BounceInfo | null> {
    return null;
  }

  getSentEmails(): Array<{ email: OutboundEmail; result: EmailSendResult }> {
    return this.sentEmails;
  }

  clearSentEmails(): void {
    this.sentEmails = [];
  }
}

/**
 * SendGrid email provider
 */
/** Shared "no pull-API" deliverability stub used by HTTP providers. */
function defaultDeliverabilityStats(): DeliverabilityStats {
  return {
    sent: 0,
    delivered: 0,
    bounced: 0,
    complained: 0,
    opened: 0,
    clicked: 0,
    deliverabilityRate: 0,
    period: { start: new Date(Date.now() - 86400000 * 30), end: new Date() },
  };
}

/**
 * Shared HTTP transport for JSON email APIs (SendGrid, Resend). Handles the
 * AbortController timeout, Bearer auth, error mapping that never leaks the response
 * body or the API key, and the success/failure {@link EmailSendResult} shape.
 */
async function deliverViaHttpJson(args: {
  url: string;
  apiKey: string;
  payload: unknown;
  providerName: string;
  fallbackMessageId: string;
  timeoutMs?: number;
  extractMessageId?: (body: unknown) => string | undefined;
}): Promise<EmailSendResult> {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), args.timeoutMs ?? 10_000);
  try {
    const response = await fetch(args.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${args.apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args.payload),
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Email delivery failed (provider error ${response.status})`);
    }
    let messageId = args.fallbackMessageId;
    if (args.extractMessageId) {
      const body = await response.json().catch(() => ({}));
      messageId = args.extractMessageId(body) || args.fallbackMessageId;
    }
    return {
      messageId,
      provider: args.providerName,
      status: 'queued',
      timestamp: new Date(),
      details: { statusCode: response.status },
    };
  } catch (error) {
    let errorMessage = 'Unknown error';
    if (error instanceof Error) {
      errorMessage = error.message.replaceAll(args.apiKey, '[REDACTED]');
    }
    return {
      messageId: args.fallbackMessageId,
      provider: args.providerName,
      status: 'failed',
      timestamp: new Date(),
      error: errorMessage,
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export class SendGridProvider implements EmailProvider {
  readonly name = 'sendgrid';
  private readonly apiKey: string;
  private readonly baseUrl = 'https://api.sendgrid.com/v3';

  constructor(apiKey: string) {
    if (!apiKey) {
      throw new Error('SendGrid API key is required');
    }
    if (!apiKey.startsWith('SG.')) {
      throw new Error('SendGrid API key format invalid (expected SG. prefix)');
    }
    this.apiKey = apiKey;
  }

  async send(email: OutboundEmail): Promise<EmailSendResult> {
    const messageId = email.messageId || `sg-${Date.now()}-${randomUUID().replaceAll('-', '')}`;

    const payload = {
      personalizations: [
        {
          to: email.recipients
            .filter((r) => r.type === 'to')
            .map((r) => ({ email: r.email, name: r.name })),
          cc: email.recipients
            .filter((r) => r.type === 'cc')
            .map((r) => ({ email: r.email, name: r.name })),
          bcc: email.recipients
            .filter((r) => r.type === 'bcc')
            .map((r) => ({ email: r.email, name: r.name })),
        },
      ],
      from: { email: email.from.email, name: email.from.name },
      reply_to: email.replyTo
        ? { email: email.replyTo.email, name: email.replyTo.name }
        : undefined,
      subject: email.subject,
      content: [
        email.textBody ? { type: 'text/plain', value: email.textBody } : null,
        email.htmlBody ? { type: 'text/html', value: email.htmlBody } : null,
      ].filter(Boolean),
      attachments: email.attachments?.map((a) => ({
        content: Buffer.isBuffer(a.content)
          ? a.content.toString('base64')
          : Buffer.from(a.content).toString('base64'),
        filename: a.filename,
        type: a.contentType,
        disposition: a.contentDisposition,
        content_id: a.cid,
      })),
      tracking_settings: {
        click_tracking: { enable: email.trackClicks },
        open_tracking: { enable: email.trackOpens },
      },
      custom_args: email.metadata,
      categories: email.tags,
      send_at: email.scheduledAt ? Math.floor(email.scheduledAt.getTime() / 1000) : undefined,
    };

    return deliverViaHttpJson({
      url: `${this.baseUrl}/mail/send`,
      apiKey: this.apiKey,
      payload,
      providerName: this.name,
      fallbackMessageId: messageId,
    });
  }

  async getDeliverabilityStats(): Promise<DeliverabilityStats> {
    // In production, call SendGrid Stats API.
    return defaultDeliverabilityStats();
  }

  async checkBounce(_messageId: string): Promise<BounceInfo | null> {
    // In production, call SendGrid Bounces API
    return null;
  }
}

/**
 * Resend provider — sends over the Resend HTTP API (POST https://api.resend.com/emails,
 * HTTPS/443). This is the IntelliFlow stack's provider (SendGrid was superseded; see
 * ADR-041 + the Resend decision). Mirrors the Resend transport apps/ai-worker's
 * notification-email-worker.ts now uses (folded from the former notifications-worker,
 * #230) so the API-originated emails (receipts, welcome, auto-response, DSAR) actually
 * send instead of falling back to the mock provider. See git issue #360.
 */
export class ResendProvider implements EmailProvider {
  readonly name = 'resend';
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(apiKey: string, baseUrl = 'https://api.resend.com') {
    if (!apiKey) {
      throw new Error('Resend API key is required');
    }
    this.apiKey = apiKey;
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  /**
   * "Name <address>". A name holding a character with a meaning in an address header (a
   * comma, quotes, brackets...) goes inside double quotes, with `\` and `"` escaped, so the
   * provider reads one sender and not a list. Line breaks never reach the header.
   */
  private static formatRecipient(r: EmailRecipient): string {
    const name = r.name?.replace(/[\r\n]+/g, ' ').trim();
    if (!name) return r.email;
    if (!/[",;:<>@()[\]\\.]/.test(name)) return `${name} <${r.email}>`;
    return `"${name.replace(/[\\"]/g, '\\$&')}" <${r.email}>`;
  }

  async send(email: OutboundEmail): Promise<EmailSendResult> {
    const messageId = email.messageId || `re-${Date.now()}-${randomUUID().replaceAll('-', '')}`;
    const pick = (type: 'to' | 'cc' | 'bcc') =>
      email.recipients.filter((r) => r.type === type).map(ResendProvider.formatRecipient);

    const to = pick('to');
    const cc = pick('cc');
    const bcc = pick('bcc');

    const payload: Record<string, unknown> = {
      from: ResendProvider.formatRecipient(email.from),
      to,
      subject: email.subject,
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      ...(email.replyTo ? { reply_to: email.replyTo.email } : {}),
      ...(email.htmlBody ? { html: email.htmlBody } : {}),
      ...(email.textBody ? { text: email.textBody } : {}),
      ...(email.headers ? { headers: email.headers } : {}),
      ...(email.attachments
        ? {
            attachments: email.attachments.map((a) => ({
              filename: a.filename,
              content: Buffer.isBuffer(a.content)
                ? a.content.toString('base64')
                : Buffer.from(a.content).toString('base64'),
              ...(a.cid ? { content_id: a.cid } : {}),
            })),
          }
        : {}),
    };

    return deliverViaHttpJson({
      url: `${this.baseUrl}/emails`,
      apiKey: this.apiKey,
      payload,
      providerName: this.name,
      fallbackMessageId: messageId,
      extractMessageId: (body) => (body as { id?: string }).id,
    });
  }

  async getDeliverabilityStats(): Promise<DeliverabilityStats> {
    // Resend exposes deliverability via webhooks/dashboard, not a pull API.
    return defaultDeliverabilityStats();
  }

  async checkBounce(_messageId: string): Promise<BounceInfo | null> {
    // Resend reports bounces via webhooks, not a pull API.
    return null;
  }
}

/**
 * Outbound email service
 * Orchestrates email sending with rate limiting, templates, and provider failover
 */
export class OutboundEmailService {
  private readonly providers: EmailProvider[];
  private readonly rateLimiter: EmailRateLimiter;
  private readonly templateRenderer: EmailTemplateRenderer;
  private readonly deliverabilityThreshold: number;

  constructor(options: {
    providers: EmailProvider[];
    rateLimiter?: EmailRateLimiter;
    templateRenderer?: EmailTemplateRenderer;
    deliverabilityThreshold?: number;
  }) {
    this.providers = options.providers;
    this.rateLimiter = options.rateLimiter || new EmailRateLimiter();
    this.templateRenderer = options.templateRenderer || new EmailTemplateRenderer();
    this.deliverabilityThreshold = options.deliverabilityThreshold || 0.95;

    if (this.providers.length === 0) {
      throw new Error('At least one email provider is required');
    }
  }

  async sendEmail(email: OutboundEmail): Promise<EmailSendResult> {
    // Validate email
    const validated = OutboundEmailSchema.parse(email);

    // Check rate limit
    const fromDomain = validated.from.email.split('@')[1];
    const canSend = await this.rateLimiter.acquire(fromDomain);
    if (!canSend) {
      return {
        messageId: validated.messageId || 'rate-limited',
        provider: 'none',
        status: 'failed',
        timestamp: new Date(),
        error: 'Rate limit exceeded',
      };
    }

    // Try providers in order (failover)
    let lastError: string | undefined;
    for (const provider of this.providers) {
      try {
        const result = await provider.send(validated);
        if (result.status !== 'failed') {
          return result;
        }
        lastError = result.error;
      } catch (error) {
        lastError = error instanceof Error ? error.message : 'Unknown error';
      }
    }

    return {
      messageId: validated.messageId || 'all-providers-failed',
      provider: 'none',
      status: 'failed',
      timestamp: new Date(),
      error: lastError || 'All providers failed',
    };
  }

  async sendTemplatedEmail(
    templateName: string,
    variables: Record<string, string>,
    emailConfig: Omit<OutboundEmail, 'subject' | 'htmlBody' | 'textBody'>
  ): Promise<EmailSendResult> {
    const rendered = this.templateRenderer.render(templateName, variables);

    return this.sendEmail({
      ...emailConfig,
      subject: rendered.subject,
      htmlBody: rendered.htmlBody,
      textBody: rendered.textBody,
    });
  }

  async sendBulkEmails(
    emails: OutboundEmail[],
    options?: { concurrency?: number; delayMs?: number }
  ): Promise<EmailSendResult[]> {
    const concurrency = options?.concurrency || 5;
    const delayMs = options?.delayMs || 100;
    const results: EmailSendResult[] = [];

    for (let i = 0; i < emails.length; i += concurrency) {
      const batch = emails.slice(i, i + concurrency);
      const batchResults = await Promise.all(batch.map((email) => this.sendEmail(email)));
      results.push(...batchResults);

      if (i + concurrency < emails.length) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }

    return results;
  }

  async checkDeliverability(): Promise<{
    healthy: boolean;
    stats: DeliverabilityStats;
    provider: string;
  }> {
    const provider = this.providers[0];
    const stats = await provider.getDeliverabilityStats();

    return {
      healthy: stats.deliverabilityRate >= this.deliverabilityThreshold,
      stats,
      provider: provider.name,
    };
  }

  registerTemplate(name: string, template: { subject: string; html: string; text?: string }): void {
    this.templateRenderer.registerTemplate(name, template);
  }
}

// Export factory function
export function createOutboundEmailService(
  config: {
    resendApiKey?: string;
    sendgridApiKey?: string;
    useMock?: boolean;
    rateLimits?: RateLimitConfig;
  } = {}
): OutboundEmailService {
  const providers: EmailProvider[] = [];

  // Resend is the IntelliFlow stack's provider (SendGrid superseded — ADR-041 / #360).
  // Prefer Resend; keep SendGrid as a configurable fallback for failover.
  if (config.resendApiKey) {
    providers.push(new ResendProvider(config.resendApiKey));
  }
  if (config.sendgridApiKey) {
    providers.push(new SendGridProvider(config.sendgridApiKey));
  }
  if (providers.length === 0 && (config.useMock || process.env.NODE_ENV === 'development')) {
    providers.push(new MockEmailProvider());
  }

  if (providers.length === 0) {
    providers.push(new MockEmailProvider());
  }

  return new OutboundEmailService({
    providers,
    rateLimiter: new EmailRateLimiter(config.rateLimits),
  });
}
