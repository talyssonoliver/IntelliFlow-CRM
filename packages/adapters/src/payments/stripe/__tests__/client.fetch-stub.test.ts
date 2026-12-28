/**
 * Stripe Payment Adapter unit tests (global fetch is stubbed; no real service is contacted)
 *
 * @see IFC-099: ERP/Payment/Email Connectors
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { StripeAdapter, StripeConfig } from '../client';
import { createHmac } from 'node:crypto';

// Mock global fetch
const mockFetch = vi.fn();
globalThis.fetch = mockFetch;

describe('StripeAdapter (global fetch stubbed, no network)', () => {
  let adapter: StripeAdapter;
  let config: StripeConfig;

  beforeEach(() => {
    vi.clearAllMocks();

    config = {
      secretKey: ['sk', 'test', '123456789'].join('_'),
      webhookSecret: ['whsec', 'test', 'secret'].join('_'),
      apiVersion: '2023-10-16',
    };

    adapter = new StripeAdapter(config);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('createCustomer', () => {
    it('should create customer successfully', async () => {
      const mockCustomer = {
        id: 'cus_123',
        email: 'test@example.com',
        name: 'Test Customer',
        balance: 0,
        currency: 'GBP',
        created: Math.floor(Date.now() / 1000),
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockCustomer,
      });

      const result = await adapter.createCustomer({
        email: 'test@example.com',
        name: 'Test Customer',
      });

      expect(result.isSuccess).toBe(true);
      expect(result.value?.id).toBe('cus_123');
      expect(result.value?.email).toBe('test@example.com');
    });

    it('should handle API errors', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({
          error: {
            message: 'Invalid email address',
          },
        }),
      });

      const result = await adapter.createCustomer({
        email: 'invalid',
      });

      expect(result.isFailure).toBe(true);
      expect(result.error?.code).toBe('STRIPE_INVALID_REQUEST');
    });
  });

  describe('createPaymentIntent', () => {
    it('should create payment intent successfully', async () => {
      const mockPaymentIntent = {
        id: 'pi_123',
        amount: 1000,
        currency: 'GBP',
        status: 'requires_payment_method',
        client_secret: ['pi', '123', 'secret', '456'].join('_'),
        created: Math.floor(Date.now() / 1000),
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockPaymentIntent,
      });

      const result = await adapter.createPaymentIntent({
        amount: 1000,
        currency: 'GBP',
        description: 'Test payment',
      });

      expect(result.isSuccess).toBe(true);
      expect(result.value?.id).toBe('pi_123');
      expect(result.value?.amount).toBe(1000);
      expect(result.value?.clientSecret).toBe(['pi', '123', 'secret', '456'].join('_'));
    });

    it('should handle card errors', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 402,
        json: async () => ({
          error: {
            message: 'Card was declined',
            decline_code: 'insufficient_funds',
          },
        }),
      });

      const result = await adapter.createPaymentIntent({
        amount: 1000,
        currency: 'GBP',
      });

      expect(result.isFailure).toBe(true);
      expect(result.error?.code).toBe('STRIPE_CARD_ERROR');
    });
  });

  describe('confirmPaymentIntent', () => {
    it('should confirm payment intent successfully', async () => {
      const mockPaymentIntent = {
        id: 'pi_123',
        amount: 1000,
        currency: 'GBP',
        status: 'succeeded',
        client_secret: ['pi', '123', 'secret', '456'].join('_'),
        created: Math.floor(Date.now() / 1000),
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockPaymentIntent,
      });

      const result = await adapter.confirmPaymentIntent('pi_123', 'pm_card_visa');

      expect(result.isSuccess).toBe(true);
      expect(result.value?.status).toBe('succeeded');
    });
  });

  describe('createRefund', () => {
    it('should create refund successfully', async () => {
      const mockRefund = {
        id: 're_123',
        payment_intent: 'pi_123',
        amount: 500,
        currency: 'GBP',
        status: 'succeeded',
        created: Math.floor(Date.now() / 1000),
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockRefund,
      });

      const result = await adapter.createRefund('pi_123', 500);

      expect(result.isSuccess).toBe(true);
      expect(result.value?.id).toBe('re_123');
      expect(result.value?.amount).toBe(500);
    });
  });

  describe('listSubscriptions', () => {
    it("asks for the first payment's state only when checkout needs it (#1697)", async () => {
      const page = { ok: true, json: async () => ({ data: [{ id: 'sub_1', status: 'active' }] }) };
      mockFetch.mockResolvedValue(page);
      await adapter.listSubscriptions('cus_1');
      const result = await adapter.listSubscriptions('cus_1', { withPayment: true });
      const asked = mockFetch.mock.calls.map(([url]) => new URL(url).searchParams);
      expect(asked.map((query) => query.get('limit'))).toEqual(['100', '100']);
      expect(asked.map((query) => query.getAll('expand[]'))).toEqual([
        ['data.schedule'],
        ['data.latest_invoice.payment_intent', 'data.schedule'],
      ]);
      expect(result.value.map((sub) => sub.id)).toEqual(['sub_1']);
    });
  });

  describe('createSubscription', () => {
    const started = (intent: unknown) => ({
      ok: true,
      json: async () => ({ id: 'sub_1', status: 'incomplete', latest_invoice: intent }),
    });
    const start = () => adapter.createSubscription({ customerId: 'cus_1', priceId: 'price_1' });

    it('asks for the first payment, so a bank approval can be shown (#1237)', async () => {
      const secret = ['pi', '1', 'secret'].join('_');
      mockFetch.mockResolvedValueOnce(
        started({ payment_intent: { status: 'requires_action', client_secret: secret } })
      );
      const result = await start();
      const sent = new URLSearchParams(mockFetch.mock.calls[0][1].body);
      expect(sent.get('expand[0]')).toBe('latest_invoice.payment_intent');
      expect(result.value.latestInvoicePaymentIntentClientSecret).toBe(secret);
    });

    it('gives no secret when there is nothing for the bank to approve', async () => {
      const declined = {
        payment_intent: { status: 'requires_payment_method', client_secret: 'x' },
      };
      for (const invoice of [declined, { payment_intent: null }, 'in_1', null]) {
        mockFetch.mockResolvedValueOnce(started(invoice));
        expect((await start()).value.latestInvoicePaymentIntentClientSecret).toBeUndefined();
      }
    });

    it('should create subscription successfully', async () => {
      const mockSubscription = {
        id: 'sub_123',
        customer: 'cus_123',
        status: 'active',
        items: {
          data: [
            {
              price: { id: 'price_123' },
              quantity: 1,
            },
          ],
        },
        currency: 'GBP',
        current_period_start: Math.floor(Date.now() / 1000),
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
        cancel_at_period_end: false,
      };

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => mockSubscription,
      });

      const result = await adapter.createSubscription({
        customerId: 'cus_123',
        priceId: 'price_123',
      });

      expect(result.isSuccess).toBe(true);
      expect(result.value?.id).toBe('sub_123');
      expect(result.value?.status).toBe('active');
    });
  });

  describe('constructWebhookEvent', () => {
    it('should verify and parse valid webhook', () => {
      const timestamp = String(Math.floor(Date.now() / 1000));
      const payload = JSON.stringify({
        id: 'evt_123',
        type: 'payment_intent.succeeded',
        data: {
          object: { id: 'pi_123' },
        },
        created: Math.floor(Date.now() / 1000),
        livemode: false,
      });

      // Create valid signature
      const signedPayload = `${timestamp}.${payload}`;
      const signature = createHmac('sha256', config.webhookSecret)
        .update(signedPayload)
        .digest('hex');

      const result = adapter.constructWebhookEvent(payload, `t=${timestamp},v1=${signature}`);

      expect(result.isSuccess).toBe(true);
      expect(result.value?.type).toBe('payment_intent.succeeded');
    });

    it('should reject invalid signature', () => {
      const result = adapter.constructWebhookEvent('{}', 't=1234567890,v1=invalid_signature');

      expect(result.isFailure).toBe(true);
    });
  });

  describe('checkConnection', () => {
    it('should return healthy status', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          available: [{ amount: 10000, currency: 'GBP' }],
        }),
      });

      const result = await adapter.checkConnection();

      expect(result.isSuccess).toBe(true);
      expect(result.value?.status).toBe('healthy');
    });

    it('should return unhealthy on auth failure', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({
          error: { message: 'Invalid API Key' },
        }),
      });

      const result = await adapter.checkConnection();

      expect(result.isSuccess).toBe(true);
      expect(result.value?.status).toBe('unhealthy');
    });
  });

  describe('rate limiting', () => {
    it('should handle rate limit errors', async () => {
      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: {
          get: (name: string) => (name === 'Retry-After' ? '30' : null),
        },
        json: async () => ({
          error: { message: 'Rate limit exceeded' },
        }),
      });

      const result = await adapter.getCustomer('cus_123');

      expect(result.isFailure).toBe(true);
      expect(result.error?.code).toBe('STRIPE_RATE_LIMIT');
    });
  });
});
