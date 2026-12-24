import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { planFields, subscriptionRoutes } from './subscriptions.js';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-24T00:00:00Z');
const iso = ms => new Date(ms).toISOString();
const PLAN_CYCLES = { 'P-MONTH': 'monthly', 'P-YEAR': 'annual' };
const ID = 'I-ALICE1234567';

const activeSub = (extra = {}) => ({
  id: ID, status: 'ACTIVE', plan_id: 'P-MONTH', custom_id: 'alice', start_time: iso(NOW),
  billing_info: { next_billing_time: iso(Date.now() + 30 * DAY) }, ...extra,
});
const cancelledSub = (paidAt, extra = {}) => activeSub({
  status: 'CANCELLED', billing_info: { last_payment: { time: iso(paidAt) } }, ...extra,
});

// ── The plan each PayPal status leads to ──

test('an active subscription is Pro until the next billing date', () => {
  const next = NOW + 30 * DAY;
  const fields = planFields(activeSub({ billing_info: { next_billing_time: iso(next) } }), 'monthly', NOW);
  assert.deepEqual(fields, { plan: 'pro', planCancelled: false, planExpiresAt: next });
});

test('a cancelled subscription stays Pro until the paid month ends', () => {
  const fields = planFields(cancelledSub(NOW - 10 * DAY), 'monthly', NOW);
  assert.deepEqual(fields, { plan: 'pro', planCancelled: true, planExpiresAt: Date.parse('2027-01-14T00:00:00Z') });
});

test('a cancelled yearly subscription stays Pro until the paid year ends', () => {
  const fields = planFields(cancelledSub(NOW - 200 * DAY), 'annual', NOW);
  assert.equal(fields.plan, 'pro');
});

test('a cancelled subscription is free once the paid month is over', () => {
  assert.equal(planFields(cancelledSub(NOW - 40 * DAY), 'monthly', NOW).plan, 'free');
});

test('a cancelled subscription that was never paid is free', () => {
  assert.equal(planFields(activeSub({ status: 'CANCELLED', billing_info: {} }), 'monthly', NOW).plan, 'free');
});

for (const status of ['SUSPENDED', 'EXPIRED']) {
  test(`a subscription that is ${status} is free`, () => {
    assert.equal(planFields(activeSub({ status }), 'monthly', NOW).plan, 'free');
  });
}

for (const status of ['APPROVAL_PENDING', 'APPROVED']) {
  test(`a subscription that is ${status} changes nothing yet`, () => {
    assert.equal(planFields(activeSub({ status }), 'monthly', NOW), null);
  });
}

// ── Over HTTP, with PayPal and the database replaced by in-memory versions ──

let subs, saved, signatureValid, server, base;

beforeEach(async () => {
  subs = { [ID]: activeSub() };
  saved = {};
  signatureValid = true;
  const app = express();
  app.use('/api', subscriptionRoutes({
    planCycles: PLAN_CYCLES,
    paypal: {
      getSubscription: async id => subs[id] ?? null,
      verifyWebhook: async () => signatureValid,
    },
    verifyIdToken: async token => {
      if (!token.startsWith('token-')) throw new Error('bad token');
      return { uid: token.slice('token-'.length) };
    },
    profiles: {
      get: async uid => saved[uid],
      findBySubscription: async id => Object.keys(saved).find(uid => saved[uid].paypalSubscriptionId === id),
      save: async (uid, fields) => { saved[uid] = { ...saved[uid], ...fields }; },
    },
  }));
  await new Promise(done => { server = app.listen(0, '127.0.0.1', done); });
  base = `http://127.0.0.1:${server.address().port}/api`;
});
afterEach(() => new Promise(done => server.close(done)));

const post = (path, body, headers = {}) => fetch(base + path, {
  method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
});
const confirm = (uid, subscriptionId = ID) =>
  post('/subscription/confirm', { subscriptionId }, uid ? { Authorization: `Bearer token-${uid}` } : {});
const webhook = (type, resource) => post('/webhooks/paypal', { event_type: type, resource });

test('confirming a paid subscription makes its owner Pro', async () => {
  const res = await confirm('alice');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { plan: 'pro' });
  assert.equal(saved.alice.plan, 'pro');
  assert.equal(saved.alice.userId, 'alice');
  assert.equal(saved.alice.paypalSubscriptionId, ID);
  assert.equal(saved.alice.billingCycle, 'monthly');
});

test('confirming needs a valid sign-in', async () => {
  assert.equal((await confirm(null)).status, 401);
  assert.equal((await post('/subscription/confirm', { subscriptionId: ID }, { Authorization: 'Bearer forged' })).status, 401);
  assert.deepEqual(saved, {});
});

test("someone else's subscription cannot be used", async () => {
  assert.equal((await confirm('mallory')).status, 403);
  assert.deepEqual(saved, {});
});

test('a made-up subscription is refused', async () => {
  assert.equal((await confirm('alice', 'I-DOESNOTEXIST')).status, 404);
  assert.deepEqual(saved, {});
});

test('an id that could change the PayPal address is refused', async () => {
  for (const id of ['../../v1/billing/plans', 'I-abc?x=1', '', null, { a: 1 }]) {
    assert.equal((await confirm('alice', id)).status, 400);
  }
});

test('a subscription to some other product is refused', async () => {
  subs[ID] = activeSub({ plan_id: 'P-CHEAP' });
  assert.equal((await confirm('alice')).status, 403);
  assert.deepEqual(saved, {});
});

test('a payment PayPal has not finished yet is reported as pending', async () => {
  subs[ID] = activeSub({ status: 'APPROVED' });
  assert.equal((await confirm('alice')).status, 202);
  assert.deepEqual(saved, {});
});

test('a subscription from before the fix works for the profile that holds it', async () => {
  subs[ID] = activeSub({ custom_id: undefined });
  saved.alice = { plan: 'free', planCancelled: true, paypalSubscriptionId: ID };
  assert.equal((await confirm('alice')).status, 200);
  assert.equal(saved.alice.plan, 'pro');
  assert.equal((await confirm('mallory')).status, 403);
});

test('one user asking too often is slowed down without blocking others', async () => {
  let last;
  for (let i = 0; i < 11; i++) last = await confirm('mallory');
  assert.equal(last.status, 429);
  assert.equal((await confirm('alice')).status, 200);
});

test('a webhook makes the buyer Pro even if they closed the page', async () => {
  assert.equal((await webhook('BILLING.SUBSCRIPTION.ACTIVATED', { id: ID })).status, 200);
  assert.equal(saved.alice.plan, 'pro');
});

test('a renewal payment moves the end date on', async () => {
  saved.alice = { plan: 'pro', planExpiresAt: 1, paypalSubscriptionId: ID };
  await webhook('PAYMENT.SALE.COMPLETED', { id: 'SALE1', billing_agreement_id: ID });
  assert.ok(saved.alice.planExpiresAt > Date.now());
});

test('a webhook with a bad signature changes nothing', async () => {
  signatureValid = false;
  assert.equal((await webhook('BILLING.SUBSCRIPTION.ACTIVATED', { id: ID })).status, 400);
  assert.deepEqual(saved, {});
});

test("a webhook's own claims are not trusted, only what PayPal reports", async () => {
  subs[ID] = activeSub({ status: 'SUSPENDED' });
  saved.alice = { plan: 'pro', paypalSubscriptionId: ID };
  await webhook('BILLING.SUBSCRIPTION.ACTIVATED', { id: ID, status: 'ACTIVE' });
  assert.equal(saved.alice.plan, 'free');
});

test('an old subscription ending does not end a newer one', async () => {
  saved.alice = { plan: 'pro', planCancelled: false, paypalSubscriptionId: 'I-NEWER1234567' };
  subs[ID] = activeSub({ status: 'EXPIRED' });
  assert.equal((await webhook('BILLING.SUBSCRIPTION.EXPIRED', { id: ID })).status, 200);
  assert.equal(saved.alice.plan, 'pro');
  assert.equal(saved.alice.paypalSubscriptionId, 'I-NEWER1234567');
});

test('webhooks about unknown subscriptions or other events are accepted and ignored', async () => {
  assert.equal((await webhook('BILLING.SUBSCRIPTION.EXPIRED', { id: 'I-UNKNOWN12345' })).status, 200);
  assert.equal((await webhook('CUSTOMER.DISPUTE.CREATED', { id: 'PP-D-1' })).status, 200);
  assert.deepEqual(saved, {});
});
