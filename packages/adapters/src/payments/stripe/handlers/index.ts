/**
 * Stripe Handler Modules
 */

export { createCustomer, getCustomer, updateCustomer, deleteCustomer } from './customers';

export {
  attachPaymentMethod,
  detachPaymentMethod,
  getPaymentMethod,
  listPaymentMethods,
} from './payment-methods';

export {
  createPaymentIntent,
  confirmPaymentIntent,
  capturePaymentIntent,
  cancelPaymentIntent,
  getPaymentIntent,
} from './payment-intents';

export { createRefund, getRefund } from './refunds';

export {
  createSubscription,
  sendSubscription,
  subscriptionForm,
  updateSubscription,
  cancelSubscription,
  pauseSubscription,
  endPause,
  type PauseOptions,
  getSubscription,
  listSubscriptions,
} from './subscriptions';

export {
  getInvoice,
  listInvoices,
  payInvoice,
  voidInvoice,
  retrieveUpcomingInvoice,
  createInvoiceItem,
  createInvoice,
  finalizeInvoice,
} from './invoices';
export type { CreateInvoiceItemParams, CreateInvoiceParams } from './invoices';

export { listRenewalBills, giveBillBack, noteOnBill } from './renewal-bills';
export type { BillNotes, RenewalBill } from './renewal-bills';

export { getReductions, hasWaitingItem } from './discounts';
export type { PlanDiscount, PlanReductions } from './discounts';

export { findActivePromotionCode, getPriceProductId } from './promotion-codes';
export type { ActivePromotionCode } from './promotion-codes';

export {
  getPrice,
  previewPlanChange,
  previewNextPeriod,
  previewNextBill,
  previewNewPeriod,
  startNewPeriod,
  chargePlanChange,
  payInvoiceWithCard,
  schedulePlanChange,
  releaseSchedule,
} from './plan-changes';
export type { ChargedPlanChange, PlanTarget, StripePrice } from './plan-changes';

export { constructWebhookEvent } from './webhooks';

export { checkConnection } from './health';
