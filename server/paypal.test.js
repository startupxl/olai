import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPayPal } from './paypal.js';

const config = { baseUrl: 'https://paypal.test', clientId: 'id', clientSecret: 'secret', webhookId: 'WH-1' };

/** Answers the token request, then `reply` for whatever is asked next. */
function fakeFetch(reply) {
  const calls = [];
  const fetch = async (url, options = {}) => {
    if (url.endsWith('/v1/oauth2/token')) return Response.json({ access_token: 'T' });
    calls.push({ url, ...options });
    return reply();
  };
  return { fetch, calls };
}

test('reads a subscription', async () => {
  const { fetch, calls } = fakeFetch(() => Response.json({ id: 'I-1', status: 'ACTIVE' }));
  assert.equal((await createPayPal({ ...config, fetch }).getSubscription('I-1')).status, 'ACTIVE');
  assert.equal(calls[0].url, 'https://paypal.test/v1/billing/subscriptions/I-1');
  assert.equal(calls[0].headers.Authorization, 'Bearer T');
});

test('a subscription PayPal does not know is null', async () => {
  const { fetch } = fakeFetch(() => new Response('{}', { status: 404 }));
  assert.equal(await createPayPal({ ...config, fetch }).getSubscription('I-1'), null);
});

test('a PayPal outage is an error, not a missing subscription', async () => {
  const { fetch } = fakeFetch(() => new Response('{}', { status: 500 }));
  await assert.rejects(createPayPal({ ...config, fetch }).getSubscription('I-1'));
});

test('refused credentials are an error', async () => {
  const fetch = async () => new Response('{}', { status: 401 });
  await assert.rejects(createPayPal({ ...config, fetch }).getSubscription('I-1'));
});

test('a webhook is genuine only when PayPal says SUCCESS', async () => {
  for (const [status, expected] of [['SUCCESS', true], ['FAILURE', false]]) {
    const { fetch, calls } = fakeFetch(() => Response.json({ verification_status: status }));
    const event = { id: 'WH-EVENT' };
    assert.equal(await createPayPal({ ...config, fetch }).verifyWebhook({ 'paypal-transmission-id': 'X' }, event), expected);
    const sent = JSON.parse(calls[0].body);
    assert.equal(sent.webhook_id, 'WH-1');
    assert.equal(sent.transmission_id, 'X');
    assert.deepEqual(sent.webhook_event, event);
  }
});

test('without a webhook id, webhooks are refused rather than trusted', async () => {
  const { fetch } = fakeFetch(() => Response.json({ verification_status: 'SUCCESS' }));
  await assert.rejects(createPayPal({ ...config, webhookId: '', fetch }).verifyWebhook({}, {}));
});
