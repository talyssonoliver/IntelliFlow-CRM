# Held Checkout Runbook - IntelliFlow CRM

A customer tried to buy a plan and we do not know how it ended:

- Stripe answered with a failure of its own (5xx) and may still finish the
  request later, or
- our server or our database stopped while Stripe was being asked.

Nobody in that workspace can pay again for 24 hours: a second payment could be
charged twice.

A plain timeout is not held. It clears by itself after five minutes.

## The alerts

All have the tag `area: billing-checkout` in Sentry, with the workspace
(`tenantId`) and the attempt (`attemptId`). The first and the last also name the
Stripe customer (`stripeCustomerId`); the one about a late payment names the
subscription (`stripeSubscriptionId`) instead.

| Alert                                                             | What to do                              |
| ----------------------------------------------------------------- | --------------------------------------- |
| A payment has no clear result: checkout is held until it is clear | Follow "End a hold" below               |
| A payment we had given up went through: check for a second plan   | Follow "A payment that came late" below |
| A checkout ended without a known result                           | Follow "End a hold" below, from step 1  |

Three more are about a change of a plan that was paid. The customer has a plan
and is not held. Each names the workspace, and the bill where it is known:

- `A plan change was paid, and the plan is not the one that was sold`: the page
  told the customer that we are checking it. Compare the bill with the plan in
  Stripe, set the plan right or refund the bill, and write to the customer.
- `A planned plan change was not put back, as another one is planned now`: the
  newer one stays. Nothing to do, unless the customer asks for the older one.
- `Nobody could compare the bill of a plan change with what was confirmed`: open
  the bill of that change in Stripe, and compare its total with the amount of
  the plan. If it is higher, refund the difference.

`A paused plan was charged on its old day, and the money is not back yet` has
the same tag. Follow "A bill that is not back yet" below.

The first alert comes once for each attempt, and a second time only when our
database failed at that moment. After a failure of Stripe it comes at once. The
next try, seconds later, may still go through. Then nothing is held. After a
stop of our own it comes when someone in that workspace next tries to pay: a
customer who writes to us first may be held without an alert.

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
   - `released: true`: the workspace can buy again. What to tell the customer
     depends on what was found:
     - No `stripeSubscriptionId`: we found no payment so far. Do not say that
       nothing was paid: Stripe may still finish the old request, and then the
       late-payment alert comes.
     - `status` `incomplete`: we found no payment so far, but the customer can
       still pay this subscription, for example by approving it at their bank.
       The plan then comes on by itself and **no alert comes**. Before you tell
       them later that nothing was paid, open the subscription in Stripe and
       look at its status and its first invoice. If they buy again first, the
       next checkout makes that invoice void.
     - `status` `incomplete_expired`: it was not paid and can no longer be paid.
     - `status` `canceled`: the customer may have paid before it ended. Check
       its payments in Stripe, and refund if needed, before you say anything.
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
   - For a change of a plan, `released: true` means that nothing was paid and
     nothing can be paid any more: a bill that still waited for the customer's
     bank is void. `released: false` means that it was paid and is on.
   - `plannedChangeLost: true`: the customer had planned a smaller plan for the
     end of the period, and it could not be put back. Tell them, or plan it for
     them: otherwise they pay for the larger one.
   - `Your last plan change is still being finished`, or that a payment could
     not be confirmed: Stripe is settling the payment, or a card or a pause is
     not back yet. Nothing was given up. Try again in an hour.

Do not change the row in the database by hand: that skips the last look.

## A payment that came late

The workspace may now have two subscriptions. Count them for the workspace, not
for the Stripe customer: a colleague may have bought the other one as another
customer, and one customer may pay for several workspaces.

1. In Stripe, search the subscriptions for the workspace of the alert:
   `metadata['tenantId']:'<tenantId>'`. The search can be some minutes behind,
   so open the subscription of the alert by its id as well.
2. Leave out those with a `tenantSlug` in their metadata: they are for a client
   portal, not a plan of the workspace. Leave out `canceled`, `incomplete` and
   `incomplete_expired` ones too.
3. A subscription without a `tenantId` is not found this way. Look at the
   customers of the workspace's members for one, and in `stripe_subscriptions`
   for the workspace it belongs to.
4. If one is left, it is their plan and nothing is needed.
5. If there are two or more, agree with the customer which to keep. Cancel and
   refund the others, but only those of this workspace.
6. The workspace now has the plan of whichever event came last, which may be the
   cancelled one. Resend the latest event of the subscription you kept, and
   check that the workspace shows that plan.

## A bill that is not back yet

The alert is
`A paused plan was charged on its old day, and the money is not back yet`, with
the ids of the bills (`invoiceIds`) and the subscription. No payment is waiting,
but nobody in that workspace can change the plan until the bill is given back.
It is tried again with every event and plan action. After a failure of Stripe
itself (5xx) that does not help for 24 hours, because Stripe repeats its answer.

1. Open the bill in Stripe and see whether the money went back.
2. Find the open attempt of the workspace: the row of
   `billing_checkout_attempts` in state `ASKING`. Only read it.
3. Call `billing.releaseHeldCheckout` with the `tenantId` and that id. It asks
   Stripe once more, in a new request. `released: true` means the plan can be
   used again. If Stripe failed again, the alert below comes, and the bill is
   yours to settle. If Stripe could not be reached, nothing changed: call again.

## A bill that Stripe does not give back

The alert is
`A paused plan was charged on its old day, and Stripe does not give the money back: settle it by hand`,
with the ids of the bill and the subscription. The customer paid for a month
that was paused, and Stripe refuses the refund for good, for example because the
customer disputes that payment at their bank. The workspace is not held, and the
alert comes once.

1. Open the bill in Stripe. If its payment is disputed, accept the dispute: the
   month was not owed. The bank then returns the money.
2. Otherwise give the money back another way, and write to the customer. We have
   not told them anything.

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

## A workspace with more than one plan

The alert is
`A workspace pays for more than one plan: check which one it wants`. It has the
level of the highest one, and each of them is charged. The alert comes once
until the api starts again.

1. Find the plans as in "A payment that came late", steps 1 to 3.
2. Agree with the customer which to keep. Cancel and refund the others.

## A plan that was moved to another workspace

The alert is
`A plan was moved to another workspace in Stripe: check who pays for what`, with
the workspace of `before` and the new one (`tenantId`, empty when the label was
removed). Someone changed the label of the subscription in Stripe. The new
workspace gets the plan. The old one keeps what it had, and nobody pays for it.

1. Find out who changed it, and whether it was meant.
2. If it was a mistake, set `tenantId` in the metadata back to the workspace of
   `before`. The alert then comes once more, the other way round.
3. If it was meant, agree with the owner what the old workspace is to have.

## A plan that was set up by hand

The alert is `A customer wants to change a plan that was set up by hand`, with
the subscription and what it has that no plan of ours has. The customer was told
to write to us. The alert comes once for each plan until the api starts again.

1. Wait for the customer's message, or write to them.
2. Make the change in Stripe, and check the amount of the next bill there.
3. When the plan then has only what "What we sell" lists, the customer can
   change it alone from then on.

## The lock of a customer

Work on the plans and cards of one Stripe customer is done one at a time. Who
has the turn is in `billing_customer_locks`. A turn ends by itself after 75
seconds. After a request without an answer, only the same work may go on for
five minutes.

`The lock of a customer was lost during work at Stripe`, with the Stripe
customer (`stripeCustomerId`): our database did not answer in time. What was
begun is finished by the next event or the hourly look. Look at the api and the
database of that moment. If the workspace still cannot change its plan after an
hour, follow "End a hold".

`A plan or a card was changed without the lock`, with the kind of request: a
part of our code forgot to take its turn. The request was sent, so the customer
is not held. Find where it is sent from and put it under the lock.

## The card after a purchase

`Which card pays for a plan could not be settled`, with the workspace and the
subscription: the plan is paid and on, but we could not decide whether its card
becomes the default. It is tried again every hour, and the alert comes each
time.

1. Open the subscription in Stripe. When our Stripe key does not know it, the
   api has the key of another account: put that right first.
2. Otherwise read the cause in the alert. The plan goes on with the card that
   paid for it, so nobody is charged a wrong amount meanwhile.

## A plan change that was closed without a normal end

Every plan change that was left open is looked at again, and ends after a day at
the latest. When it ends in a way a person has to know of, one of these alerts
comes, once for each change:

- `A plan change was paid, and the plan is not the one that was sold`, with the
  bill (`invoiceId`). The customer paid for a change, and somebody has given the
  plan another price since. Ask the customer which plan they want. Then change
  the plan in Stripe, or refund the whole bill once.
- `A plan change was closed without a result, as the plan is another one or nobody can tell: nothing was put back`.
  Open the subscription in Stripe. When a bill is named and is still open, make
  it void. When it was paid, check that the plan is the one it was for. A
  smaller plan the customer had planned for the end of the period is not there
  any more: ask them whether they still want it.
- `An open plan change could not be followed`, with the workspace. Stripe or our
  database could not be read, so nothing was closed. It is tried again every
  hour, and the alert does not come again until it has worked once. When Stripe
  does not know the subscription, the api has the key of another account: put
  that right first.

## The card of a plan after a change

While a change is paid with another card, that card is on the plan for a moment.
Each alert comes once for each change:

- `The card of a plan could not be put back after a plan change`: it is tried
  again every hour. After a day, or at once when the card was typed for one
  payment only, the plan goes on with the default card of its payer. Look which
  card the plan names, and tell its payer when it is not the one from before.
- `A card typed for one payment could not be removed`: it is still saved on the
  payer, who does not see it in the product. Remove it from the customer in
  Stripe. The hourly look then ends the change.
- **`A plan is charged to a card of somebody else, and its payer has no other`**:
  deal with this one the same day. The next bill of the plan would go to the
  card of the person who paid for the change. Ask the payer to add a card and to
  make it the default. The hourly look then moves the plan to it and removes the
  other one.

## A bill that was higher than confirmed

The alert is `A bill was higher than the customer confirmed`, with the workspace
(`tenantId`), the bill (`invoiceId`) and both amounts in pence: `confirmed` and
`charged`. Both are before the customer's credit. It comes once for each
purchase, change or resumed month. The payment went through and the plan is on.
Nothing was given back, and the customer was not told.

The usual cause is a discount that ended in the seconds between our last look at
the price and the payment. Credit that another plan of the same payer used first
does not cause this alert: the payer pays the same in all.

1. Open the bill in Stripe and compare its lines with the amount the customer
   confirmed.
2. Give back `charged` less `confirmed`, once: make a credit note for that
   amount on this bill, paid to the card. What the credit paid of it goes back
   to the credit.
3. Write to the customer: what was taken, what came back, and why.
4. If the discount had not ended, somebody changed something in Stripe. Find out
   what before the next customer pays.

## A purchase that was refused because of an amount to settle

The alert is `A customer wants to buy a plan and has an amount to settle first`,
with the workspace and the Stripe customer (`stripeCustomerId`). The customer
has a balance to pay, or somebody added something to their next bill. The first
bill of the plan would have taken it too. Nothing was charged, the card was not
saved, and the customer was told to write to us. The alert comes once for each
customer until the api starts again.

1. Open the customer in Stripe and look at the balance and the pending items.
2. Agree with the customer how it is settled. Then bill it on its own, or remove
   what is not owed.
3. Tell the customer that they can buy the plan now.

## What we sell, and what not to do by hand

A plan the pages can change has all of this:

- one item, at a configured price (`STRIPE_PRICE_<PLAN>_<MONTHLY|ANNUAL>`, or
  one no longer sold in `STRIPE_PRICE_<PLAN>_OLD`), in GBP, charged to a card;
- no tax rate and no automatic tax;
- a discount on the subscription or the customer, not on the item;
- at most one planned change;
- nothing added to the customer's next bill.

The quantity can be more than one. A trial works too, except that no smaller
plan can be planned while it runs.

Every plan can be cancelled in the product, however it was set up.

Do not do this in Stripe by hand. The product cannot see what was meant, and
shows or charges something else:

- change or remove `tenantId`, `attemptId` or another label on a subscription;
- delete a customer who has a plan;
- point the webhook of one Stripe account at an api that has the key of another:
  its events for our workspaces are refused, and a paid plan is not switched on;
- change a plan, or answer its open payment, while the customer is changing it;
- mark a bill as paid outside Stripe;
- void a bill that was not tried yet;
- give back a part of a bill, or give one back twice in two ways: refund the
  whole bill once. The only part that is given back is the one in "A bill that
  was higher than confirmed";
- refund a bill of a paused plan: that is done by the product, see "A bill that
  is not back yet";
- make a coupon for certain products and put it on a plan that may move to
  another product. As a promotion code for a purchase it is checked.

## Pausing a plan is switched off

Nobody can start a pause unless `BILLING_PAUSE_ENABLED` is `true` on the api.
While it is off the cancel page goes straight to the end of the plan and offers
no pause, and the server refuses one. A pause that exists already can still be
taken off or ended by the customer. Do not switch it on before what a paused
workspace may do has been settled.
