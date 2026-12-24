// Turns PayPal subscriptions into Olai plans. This is the only code that may write a user's plan:
// the Firestore rules block it from the browser.

import express from 'express';
import { createRateLimiter } from './rateLimit.js';

const SUBSCRIPTION_ID = /^I-[A-Z0-9]{8,20}$/;
const UID = /^[A-Za-z0-9_-]{1,128}$/;

function paidUntil(sub, cycle) {
  const { next_billing_time: next, last_payment: last } = sub.billing_info ?? {};
  if (next) return Date.parse(next);
  if (!last) return null;
  const end = new Date(last.time); // PayPal drops next_billing_time once cancelled
  end.setUTCMonth(end.getUTCMonth() + (cycle === 'annual' ? 12 : 1));
  return end.getTime();
}

/** Profile fields for a subscription's current status, or null if PayPal hasn't settled it yet. */
export function planFields(sub, cycle, now = Date.now()) {
  const planExpiresAt = paidUntil(sub, cycle);
  switch (sub.status) {
    case 'ACTIVE':
      return { plan: 'pro', planCancelled: false, planExpiresAt };
    case 'CANCELLED':
      return { plan: planExpiresAt > now ? 'pro' : 'free', planCancelled: true, planExpiresAt };
    case 'SUSPENDED':
    case 'EXPIRED':
      return { plan: 'free', planCancelled: true, planExpiresAt };
    default:
      return null;
  }
}

/**
 * planCycles: { [PayPal plan id]: 'monthly' | 'annual' }
 * profiles:   { get(uid), findBySubscription(id) -> uid, save(uid, fields) }
 */
export function subscriptionRoutes({ paypal, verifyIdToken, profiles, planCycles }) {
  const router = express.Router();

  // Subscriptions made before custom_id was sent belong to the profile that already holds them.
  async function ownerOf(sub) {
    if (sub.custom_id) return UID.test(sub.custom_id) ? sub.custom_id : null;
    return profiles.findBySubscription(sub.id);
  }

  async function savePlan(uid, sub) {
    const billingCycle = planCycles[sub.plan_id];
    const fields = planFields(sub, billingCycle);
    if (!fields) return null;
    const current = await profiles.get(uid);
    const replaced = current?.paypalSubscriptionId && current.paypalSubscriptionId !== sub.id;
    if (replaced && sub.status !== 'ACTIVE') return current.plan; // an old subscription winding down
    await profiles.save(uid, { userId: uid, ...fields, billingCycle, paypalSubscriptionId: sub.id, planUpdatedAt: Date.now() });
    return fields.plan;
  }

  async function requireUser(req, res, next) {
    const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
    try {
      req.uid = (await verifyIdToken(token ?? '')).uid;
    } catch {
      return res.status(401).json({ error: 'Please sign in again' });
    }
    next();
  }

  router.post('/subscription/confirm',
    requireUser,
    createRateLimiter({ windowMs: 60_000, max: 10, key: req => req.uid }),
    express.json({ limit: '4kb' }),
    async (req, res) => {
      const id = req.body?.subscriptionId;
      if (typeof id !== 'string' || !SUBSCRIPTION_ID.test(id)) return res.status(400).json({ error: 'Invalid subscription' });

      const sub = await paypal.getSubscription(id);
      if (!sub) return res.status(404).json({ error: 'Subscription not found' });
      if (!planCycles[sub.plan_id] || await ownerOf(sub) !== req.uid) {
        return res.status(403).json({ error: 'This subscription belongs to another account' });
      }
      const plan = await savePlan(req.uid, sub);
      return plan ? res.json({ plan }) : res.status(202).json({ pending: true });
    });

  // The event only says which subscription changed. Its state is read back from PayPal, so
  // repeated or out-of-order events can't leave the wrong plan behind.
  router.post('/webhooks/paypal', express.json({ limit: '64kb' }), async (req, res) => {
    const event = req.body ?? {};
    if (!await paypal.verifyWebhook(req.headers, event)) return res.status(400).json({ error: 'Invalid signature' });

    const id = event.event_type?.startsWith('BILLING.SUBSCRIPTION.') ? event.resource?.id
      : event.event_type === 'PAYMENT.SALE.COMPLETED' ? event.resource?.billing_agreement_id
      : null;
    const sub = SUBSCRIPTION_ID.test(id) ? await paypal.getSubscription(id) : null;
    const uid = sub && planCycles[sub.plan_id] ? await ownerOf(sub) : null;
    if (uid) await savePlan(uid, sub);
    res.json({ received: true });
  });

  // A 5xx makes PayPal send the webhook again later.
  router.use((err, _req, res, _next) => {
    if (err.status < 500) return res.status(err.status).json({ error: 'Invalid request' }); // unreadable body
    console.error('Subscription request failed:', err.message);
    res.status(503).json({ error: 'Could not reach the payment service' });
  });

  return router;
}
