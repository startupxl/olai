export function createPayPal({ baseUrl, clientId, clientSecret, webhookId, fetch = globalThis.fetch }) {
  async function call(path, options) {
    const res = await fetch(baseUrl + path, { ...options, signal: AbortSignal.timeout(10_000) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`PayPal answered ${res.status} for ${path}`);
    return res.json();
  }

  async function authorized(path, body) {
    const token = await call('/v1/oauth2/token', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
    });
    return call(path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token.access_token}`, 'Content-Type': 'application/json' },
      body: body && JSON.stringify(body),
    });
  }

  return {
    /** The subscription as PayPal has it now, or null if it doesn't exist. */
    getSubscription: id => authorized(`/v1/billing/subscriptions/${id}`),

    async verifyWebhook(headers, event) {
      if (!webhookId) throw new Error('PAYPAL_WEBHOOK_ID is not set');
      const result = await authorized('/v1/notifications/verify-webhook-signature', {
        auth_algo:         headers['paypal-auth-algo'],
        cert_url:          headers['paypal-cert-url'],
        transmission_id:   headers['paypal-transmission-id'],
        transmission_sig:  headers['paypal-transmission-sig'],
        transmission_time: headers['paypal-transmission-time'],
        webhook_id:        webhookId,
        webhook_event:     event,
      });
      return result?.verification_status === 'SUCCESS';
    },
  };
}
