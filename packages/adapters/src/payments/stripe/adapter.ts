/**
 * Stripe Payment Adapter (Refactored)
 * Facade that delegates to handler modules
 *
 * @see IFC-099: ERP/Payment/Email Connectors
 */

import { Result, DomainError } from '@intelliflow/domain';
import type {
  StripeConfig,
  StripeCustomer,
  StripePaymentMethod,
  StripePaymentIntent,
  StripeRefund,
  StripeSubscription,
  StripeInvoice,
  StripeWebhookEvent,
  CreatePaymentIntentParams,
  StripeCreateSubscriptionParams,
  StripeUpdateSubscriptionParams,
} from './types';
import type { ActivePromotionCode } from './handlers/promotion-codes';
import {
  createCustomer as createCustomerHandler,
  getCustomer as getCustomerHandler,
  updateCustomer as updateCustomerHandler,
  deleteCustomer as deleteCustomerHandler,
  attachPaymentMethod as attachPaymentMethodHandler,
  detachPaymentMethod as detachPaymentMethodHandler,
  getPaymentMethod as getPaymentMethodHandler,
  listPaymentMethods as listPaymentMethodsHandler,
  createPaymentIntent as createPaymentIntentHandler,
  confirmPaymentIntent as confirmPaymentIntentHandler,
  capturePaymentIntent as capturePaymentIntentHandler,
  cancelPaymentIntent as cancelPaymentIntentHandler,
  getPaymentIntent as getPaymentIntentHandler,
  createRefund as createRefundHandler,
  getRefund as getRefundHandler,
  createSubscription as createSubscriptionHandler,
  sendSubscription as sendSubscriptionHandler,
  subscriptionForm,
  updateSubscription as updateSubscriptionHandler,
  cancelSubscription as cancelSubscriptionHandler,
  pauseSubscription as pauseSubscriptionHandler,
  endPause as endPauseHandler,
  type PauseOptions,
  getSubscription as getSubscriptionHandler,
  listSubscriptions as listSubscriptionsHandler,
  findActivePromotionCode as findActivePromotionCodeHandler,
  getPriceProductId as getPriceProductIdHandler,
  getPrice as getPriceHandler,
  previewPlanChange as previewPlanChangeHandler,
  previewNextPeriod as previewNextPeriodHandler,
  previewNextBill as previewNextBillHandler,
  getReductions as getReductionsHandler,
  hasWaitingItem as hasWaitingItemHandler,
  previewNewPeriod as previewNewPeriodHandler,
  startNewPeriod as startNewPeriodHandler,
  chargePlanChange as chargePlanChangeHandler,
  payInvoiceWithCard as payInvoiceWithCardHandler,
  schedulePlanChange as schedulePlanChangeHandler,
  releaseSchedule as releaseScheduleHandler,
  getInvoice as getInvoiceHandler,
  listInvoices as listInvoicesHandler,
  payInvoice as payInvoiceHandler,
  voidInvoice as voidInvoiceHandler,
  retrieveUpcomingInvoice as retrieveUpcomingInvoiceHandler,
  listRenewalBills as listRenewalBillsHandler,
  giveBillBack as giveBillBackHandler,
  noteOnBill as noteOnBillHandler,
  type BillNotes,
  type RenewalBill,
  createInvoiceItem as createInvoiceItemHandler,
  createInvoice as createInvoiceHandler,
  finalizeInvoice as finalizeInvoiceHandler,
  constructWebhookEvent as constructWebhookEventHandler,
  checkConnection as checkConnectionHandler,
} from './handlers';
import type {
  ChargedPlanChange,
  CreateInvoiceItemParams,
  CreateInvoiceParams,
  PlanTarget,
} from './handlers';

/**
 * Payment Service Port Interface
 */
export interface PaymentServicePort {
  createCustomer(
    params: {
      email?: string;
      name?: string;
      metadata?: Record<string, string>;
    },
    idempotencyKey?: string
  ): Promise<Result<StripeCustomer, DomainError>>;
  getCustomer(customerId: string): Promise<Result<StripeCustomer | null, DomainError>>;
  updateCustomer(
    customerId: string,
    params: Partial<{ email: string; name: string; metadata: Record<string, string> }>
  ): Promise<Result<StripeCustomer, DomainError>>;
  deleteCustomer(customerId: string): Promise<Result<void, DomainError>>;
  attachPaymentMethod(
    paymentMethodId: string,
    customerId: string
  ): Promise<Result<StripePaymentMethod, DomainError>>;
  detachPaymentMethod(paymentMethodId: string): Promise<Result<void, DomainError>>;
  listPaymentMethods(customerId: string): Promise<Result<StripePaymentMethod[], DomainError>>;
  createPaymentIntent(
    params: CreatePaymentIntentParams
  ): Promise<Result<StripePaymentIntent, DomainError>>;
  confirmPaymentIntent(
    paymentIntentId: string,
    paymentMethodId?: string
  ): Promise<Result<StripePaymentIntent, DomainError>>;
  capturePaymentIntent(
    paymentIntentId: string,
    amount?: number
  ): Promise<Result<StripePaymentIntent, DomainError>>;
  cancelPaymentIntent(paymentIntentId: string): Promise<Result<StripePaymentIntent, DomainError>>;
  getPaymentIntent(
    paymentIntentId: string
  ): Promise<Result<StripePaymentIntent | null, DomainError>>;
  createRefund(
    paymentIntentId: string,
    amount?: number,
    reason?: StripeRefund['reason']
  ): Promise<Result<StripeRefund, DomainError>>;
  getRefund(refundId: string): Promise<Result<StripeRefund | null, DomainError>>;
  createSubscription(
    params: StripeCreateSubscriptionParams
  ): Promise<Result<StripeSubscription, DomainError>>;
  /** The exact form of a new subscription: kept, so that it can be sent again unchanged. */
  subscriptionForm(params: StripeCreateSubscriptionParams): string;
  sendSubscription(
    form: string,
    idempotencyKey: string
  ): Promise<Result<StripeSubscription, DomainError>>;
  updateSubscription(
    subscriptionId: string,
    params: StripeUpdateSubscriptionParams
  ): Promise<Result<StripeSubscription, DomainError>>;
  cancelSubscription(
    subscriptionId: string,
    atPeriodEnd?: boolean
  ): Promise<Result<StripeSubscription, DomainError>>;
  pauseSubscription(
    subscriptionId: string,
    resumesAt: Date,
    options?: PauseOptions
  ): Promise<Result<StripeSubscription, DomainError>>;
  endPause(
    subscriptionId: string,
    options?: PauseOptions & { cancelAtPeriodEnd?: true }
  ): Promise<Result<StripeSubscription, DomainError>>;
  getSubscription(subscriptionId: string): Promise<Result<StripeSubscription | null, DomainError>>;
  /** #1220: the active promotion code with this exact code, or null. */
  findActivePromotionCode(
    code: string,
    customerId?: string
  ): Promise<Result<ActivePromotionCode | null, DomainError>>;
  /** #1220: the product a price belongs to. */
  getPriceProductId(priceId: string): Promise<Result<string | null, DomainError>>;
  listSubscriptions(
    customerId: string,
    options?: { withPayment?: boolean; ended?: boolean }
  ): Promise<Result<StripeSubscription[], DomainError>>;
  getInvoice(invoiceId: string): Promise<Result<StripeInvoice | null, DomainError>>;
  listInvoices(customerId: string): Promise<Result<StripeInvoice[], DomainError>>;
  payInvoice(invoiceId: string): Promise<Result<StripeInvoice, DomainError>>;
  voidInvoice(invoiceId: string): Promise<Result<StripeInvoice, DomainError>>;
  retrieveUpcomingInvoice(customerId: string): Promise<Result<StripeInvoice | null, DomainError>>;
  createInvoiceItem(params: CreateInvoiceItemParams): Promise<Result<{ id: string }, DomainError>>;
  createInvoice(params: CreateInvoiceParams): Promise<Result<StripeInvoice, DomainError>>;
  finalizeInvoice(invoiceId: string): Promise<Result<StripeInvoice, DomainError>>;
  constructWebhookEvent(
    payload: string,
    signature: string
  ): Result<StripeWebhookEvent, DomainError>;
  checkConnection(): Promise<
    Result<{ status: 'healthy' | 'degraded' | 'unhealthy'; latencyMs: number }, DomainError>
  >;
}

/**
 * Stripe Payment Adapter
 */
export class StripeAdapter implements PaymentServicePort {
  private readonly config: StripeConfig;

  constructor(config: StripeConfig) {
    this.config = config;
  }

  // Customer Operations
  createCustomer(
    params: { email?: string; name?: string; metadata?: Record<string, string> },
    idempotencyKey?: string
  ) {
    return createCustomerHandler(this.config, params, idempotencyKey);
  }

  getCustomer(customerId: string) {
    return getCustomerHandler(this.config, customerId);
  }

  updateCustomer(
    customerId: string,
    params: Partial<{ email: string; name: string; metadata: Record<string, string> }>
  ) {
    return updateCustomerHandler(this.config, customerId, params);
  }

  deleteCustomer(customerId: string) {
    return deleteCustomerHandler(this.config, customerId);
  }

  // Payment Method Operations
  attachPaymentMethod(paymentMethodId: string, customerId: string) {
    return attachPaymentMethodHandler(this.config, paymentMethodId, customerId);
  }

  detachPaymentMethod(paymentMethodId: string) {
    return detachPaymentMethodHandler(this.config, paymentMethodId);
  }

  getPaymentMethod(paymentMethodId: string) {
    return getPaymentMethodHandler(this.config, paymentMethodId);
  }

  listPaymentMethods(customerId: string) {
    return listPaymentMethodsHandler(this.config, customerId);
  }

  // Payment Intent Operations
  createPaymentIntent(params: CreatePaymentIntentParams) {
    return createPaymentIntentHandler(this.config, params);
  }

  confirmPaymentIntent(paymentIntentId: string, paymentMethodId?: string) {
    return confirmPaymentIntentHandler(this.config, paymentIntentId, paymentMethodId);
  }

  capturePaymentIntent(paymentIntentId: string, amount?: number) {
    return capturePaymentIntentHandler(this.config, paymentIntentId, amount);
  }

  cancelPaymentIntent(paymentIntentId: string) {
    return cancelPaymentIntentHandler(this.config, paymentIntentId);
  }

  getPaymentIntent(paymentIntentId: string) {
    return getPaymentIntentHandler(this.config, paymentIntentId);
  }

  // Refund Operations
  createRefund(paymentIntentId: string, amount?: number, reason?: StripeRefund['reason']) {
    return createRefundHandler(this.config, paymentIntentId, amount, reason);
  }

  getRefund(refundId: string) {
    return getRefundHandler(this.config, refundId);
  }

  // Subscription Operations
  createSubscription(params: StripeCreateSubscriptionParams) {
    return createSubscriptionHandler(this.config, params);
  }

  subscriptionForm(params: StripeCreateSubscriptionParams) {
    return subscriptionForm(params);
  }

  sendSubscription(form: string, idempotencyKey: string) {
    return sendSubscriptionHandler(this.config, form, idempotencyKey);
  }

  findActivePromotionCode(code: string, customerId?: string) {
    return findActivePromotionCodeHandler(this.config, code, customerId);
  }

  getPriceProductId(priceId: string) {
    return getPriceProductIdHandler(this.config, priceId);
  }

  getPrice(priceId: string) {
    return getPriceHandler(this.config, priceId);
  }

  previewPlanChange(subscriptionId: string, change: ChargedPlanChange) {
    return previewPlanChangeHandler(this.config, subscriptionId, change);
  }

  previewNextPeriod(subscriptionId: string, target: PlanTarget & { itemId: string }) {
    return previewNextPeriodHandler(this.config, subscriptionId, target);
  }

  previewNextBill(plan: { id: string; scheduleId?: string }) {
    return previewNextBillHandler(this.config, plan);
  }

  getReductions(subscriptionId: string) {
    return getReductionsHandler(this.config, subscriptionId);
  }

  hasWaitingItem(customerId: string) {
    return hasWaitingItemHandler(this.config, customerId);
  }

  previewNewPeriod(subscriptionId: string) {
    return previewNewPeriodHandler(this.config, subscriptionId);
  }

  startNewPeriod(subscriptionId: string, metadata: Record<string, string>, idempotencyKey: string) {
    return startNewPeriodHandler(this.config, subscriptionId, metadata, idempotencyKey);
  }

  chargePlanChange(subscriptionId: string, change: ChargedPlanChange, idempotencyKey: string) {
    return chargePlanChangeHandler(this.config, subscriptionId, change, idempotencyKey);
  }

  payInvoiceWithCard(invoiceId: string, paymentMethodId: string, idempotencyKey: string) {
    return payInvoiceWithCardHandler(this.config, invoiceId, paymentMethodId, idempotencyKey);
  }

  schedulePlanChange(
    plan: { id: string; scheduleId?: string; defaultPaymentMethodId?: string },
    target: PlanTarget,
    idempotencyKey?: string
  ) {
    return schedulePlanChangeHandler(this.config, plan, target, idempotencyKey);
  }

  releaseSchedule(scheduleId: string) {
    return releaseScheduleHandler(this.config, scheduleId);
  }

  updateSubscription(subscriptionId: string, params: StripeUpdateSubscriptionParams) {
    return updateSubscriptionHandler(this.config, subscriptionId, params);
  }

  cancelSubscription(subscriptionId: string, atPeriodEnd?: boolean) {
    return cancelSubscriptionHandler(this.config, subscriptionId, atPeriodEnd);
  }

  pauseSubscription(subscriptionId: string, resumesAt: Date, options?: PauseOptions) {
    return pauseSubscriptionHandler(this.config, subscriptionId, resumesAt, options);
  }

  endPause(subscriptionId: string, options?: PauseOptions & { cancelAtPeriodEnd?: true }) {
    return endPauseHandler(this.config, subscriptionId, options);
  }

  getSubscription(subscriptionId: string) {
    return getSubscriptionHandler(this.config, subscriptionId);
  }

  listSubscriptions(customerId: string, options?: { withPayment?: boolean; ended?: boolean }) {
    return listSubscriptionsHandler(this.config, customerId, options);
  }

  // Invoice Operations
  getInvoice(invoiceId: string) {
    return getInvoiceHandler(this.config, invoiceId);
  }

  listInvoices(customerId: string) {
    return listInvoicesHandler(this.config, customerId);
  }

  payInvoice(invoiceId: string) {
    return payInvoiceHandler(this.config, invoiceId);
  }

  voidInvoice(invoiceId: string) {
    return voidInvoiceHandler(this.config, invoiceId);
  }

  listRenewalBills(subscriptionId: string, made: { from: Date; until: Date }) {
    return listRenewalBillsHandler(this.config, subscriptionId, made);
  }

  noteOnBill(invoiceId: string, notes: BillNotes) {
    return noteOnBillHandler(this.config, invoiceId, notes);
  }

  giveBillBack(bill: Pick<RenewalBill, 'id' | 'total' | 'paidByCard'>, idempotencyKey: string) {
    return giveBillBackHandler(this.config, bill, idempotencyKey);
  }

  createInvoiceItem(params: CreateInvoiceItemParams) {
    return createInvoiceItemHandler(this.config, params);
  }

  createInvoice(params: CreateInvoiceParams) {
    return createInvoiceHandler(this.config, params);
  }

  finalizeInvoice(invoiceId: string) {
    return finalizeInvoiceHandler(this.config, invoiceId);
  }

  retrieveUpcomingInvoice(customerId: string) {
    return retrieveUpcomingInvoiceHandler(this.config, customerId);
  }

  // Webhook Operations
  constructWebhookEvent(payload: string, signature: string) {
    return constructWebhookEventHandler(this.config, payload, signature);
  }

  // Health Check
  checkConnection() {
    return checkConnectionHandler(this.config);
  }
}
