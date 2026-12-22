# Held Checkout Runbook - IntelliFlow CRM

A customer tried to buy a plan and Stripe answered with a failure of its own
(5xx). Stripe may still finish such a request later, so nobody in that workspace
can pay again for 24 hours: a second payment could be charged twice.

A plain timeout is not held. It clears by itself after five minutes.

## The alerts

All have the tag `area: billing-checkout` in Sentry, with the workspace
(`tenantId`) and the attempt (`attemptId`). The first and the last also name the
Stripe customer (`stripeCustomerId`); the one about a late payment names the
subscription (`stripeSubscriptionId`) instead.

| Alert                                                           | What to do                              |
| --------------------------------------------------------------- | --------------------------------------- |
| Stripe failed on a payment: checkout is held until it is clear  | Follow "End a hold" below               |
| A payment we had given up went through: check for a second plan | Follow "A payment that came late" below |
| A checkout ended without a known result                         | Follow "End a hold" below, from step 1  |

The first alert comes once for each attempt, before the hold is written down.
The next try, seconds later, may still go through. Then nothing is held.

## End a hold

1. In the Stripe dashboard, open the customer's subscriptions, ended ones
   included, and look for one whose metadata has this `attemptId`. Look at the
   customer's payments of that time as well.
2. If it is there, change nothing in Stripe and go to step 4.
3. If it is not there, wait until at least five minutes after the last try. The
   longer you wait, the surer it is that Stripe will not finish it.
4. As a platform operator (a verified email on `PLATFORM_ADMIN_EMAILS`), call
   `billing.releaseHeldCheckout` with the `tenantId` and `attemptId`. It looks
   in Stripe once more by itself:
   - `released: true`: the workspace can buy again. Without a
     `stripeSubscriptionId`, or with `status` `incomplete` or
     `incomplete_expired`, tell the customer that nothing was paid; the next
     checkout closes what is left. With `status` `canceled` the customer may
     have paid before it ended: check its payments in Stripe, and refund if
     needed, before you say anything.
   - `released: false` with `planSwitchedOn: true`: the payment had gone through
     and the workspace has its plan. In Stripe, check that the subscription's
     latest event was delivered, and resend it if not: the billing table is
     filled from it.
   - `released: false` with `planSwitchedOn: false`: look at `status`. For
     `active` or `trialing` the customer has paid and has no plan yet: resend
     the subscription's latest event in Stripe, then check the plan.
     `incomplete` means the payment is being settled now: look again in an hour.
     For `past_due`, `unpaid` or `paused` the customer must settle that
     subscription first.
   - `This checkout is not held`: it already ended, or was never held.

Do not change the row in the database by hand: that skips the last look.

## A payment that came late

The workspace may now have two subscriptions. Open the subscription in Stripe,
then its customer.

1. If there is only one active subscription, it is their plan and nothing is
   needed.
2. If there are two, agree with the customer which to keep. Cancel and refund
   the other.
3. The workspace now has the plan of whichever event came last, which may be the
   cancelled one. Resend the latest event of the subscription you kept, and
   check that the workspace shows that plan.

## A payment for a workspace that is gone

The alert is
`A plan is paid for a workspace that no longer exists: end it and refund it`,
with the ids of the subscription, the customer and the workspace. The workspace
was deleted while its payment was still open, or while it had a plan. Deleting
it also deletes its checkout attempts, so nothing here can settle the payment.
The alert comes with every event of the subscription, renewals too, until the
subscription is ended.

1. Open the subscription in Stripe and check that its `tenantId` really is a
   workspace that no longer exists.
2. Cancel the subscription and refund what was paid after the deletion.
3. Tell the customer. Their address is on the Stripe customer.

Before you delete a workspace, cancel its subscription in Stripe and make sure
it has no checkout in the last 24 hours. Then this alert does not come.
