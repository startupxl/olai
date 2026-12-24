import { auth } from './firebase.js';

/** Has the server check a subscription with PayPal and save the plan. Undefined while PayPal is still settling it. */
export async function confirmSubscription(subscriptionId) {
  const res = await fetch('/api/subscription/confirm', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await auth.currentUser.getIdToken()}` },
    body: JSON.stringify({ subscriptionId }),
  });
  if (!res.ok) throw new Error(`Confirming the subscription failed (${res.status})`);
  return (await res.json()).plan;
}

/** True only if the server can confirm payments. A static host or an unfinished setup answers false. */
export async function paymentsAvailable() {
  try {
    return (await (await fetch('/api/health')).json()).payments === true;
  } catch {
    return false;
  }
}
