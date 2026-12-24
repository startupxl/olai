/**
 * Olai: production server
 *
 * Serves the Vite build (dist/) and keeps users' plans in step with PayPal:
 *   POST /api/subscription/confirm  the browser, right after a purchase
 *   POST /api/webhooks/paypal       PayPal, on every later change
 *   GET  /api/health                shows whether payments are set up
 *
 * Environment variables: see .env.example. Without them the site still works, but nobody can
 * become Pro.
 */

import express    from 'express';
import path       from 'path';
import { fileURLToPath } from 'url';
import { initializeApp, cert } from 'firebase-admin/app';
import { getAuth }      from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { createPayPal } from './server/paypal.js';
import { DEFAULT_PLAN_IDS } from './server/paypalPlans.js';
import { subscriptionRoutes } from './server/subscriptions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app       = express();
const PORT      = process.env.PORT || 3000;

// ── CORS — allow the marketing site to call /api/* ───────────────────────────
app.use('/api', (req, res, next) => {
  const allowed = ['https://olainotes.com', 'https://www.olainotes.com'];
  const origin = req.headers.origin;
  if (allowed.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// ── Security headers ──────────────────────────────────────────────────────────
app.use((_req, res, next) => {
  // HSTS — force HTTPS for 1 year (only effective once served over TLS)
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains; preload');

  // Prevent MIME sniffing
  res.setHeader('X-Content-Type-Options', 'nosniff');

  // Disallow embedding in iframes (clickjacking protection)
  res.setHeader('X-Frame-Options', 'DENY');

  // Basic XSS filter for old browsers
  res.setHeader('X-XSS-Protection', '1; mode=block');

  // Don't leak referrer to third parties
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');

  // Restrict browser features
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), interest-cohort=()');

  // Content Security Policy
  // Allowlists: PayPal, Google Analytics (GA4), Firebase, Google Fonts, self
  const csp = [
    "default-src 'self'",
    // Scripts: self, PayPal SDK, Google Analytics (GA4), Firebase, Google APIs
    "script-src 'self' 'unsafe-inline' https://www.paypal.com https://www.paypalobjects.com https://www.googletagmanager.com https://apis.google.com https://www.gstatic.com",
    // Styles: self + Google Fonts
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net",
    // Fonts: self + Google Fonts
    "font-src 'self' https://fonts.gstatic.com https://cdn.jsdelivr.net",
    // Images: self + data URIs + PayPal + Google + GA4 pixel
    "img-src 'self' data: blob: https://*.paypal.com https://*.paypalobjects.com https://*.google.com https://*.gstatic.com https://*.google-analytics.com",
    // Fetch/XHR: self + Firebase + PayPal API + Google APIs + GA4 collection endpoints
    "connect-src 'self' https://*.firebaseio.com https://*.googleapis.com wss://*.firebaseio.com https://api-m.paypal.com https://www.paypal.com https://www.google-analytics.com https://analytics.google.com https://*.analytics.google.com https://www.googletagmanager.com",
    // Frames: Firebase sign-in, PayPal checkout
    "frame-src https://olai-dc635.firebaseapp.com https://www.paypal.com https://www.sandbox.paypal.com",
    // Workers (Firestore uses a service worker)
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "upgrade-insecure-requests",
  ].join('; ');
  res.setHeader('Content-Security-Policy', csp);

  next();
});

// ── Subscriptions ─────────────────────────────────────────────────────────────
const { env } = process;
const missing = ['FIREBASE_SERVICE_ACCOUNT', 'PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_WEBHOOK_ID']
  .filter(name => !env[name]);

app.get('/api/health', (_req, res) => res.json({ status: 'ok', payments: missing.length === 0 }));

if (missing.length) {
  console.warn(`Payments are off. Missing: ${missing.join(', ')}`);
  app.use('/api', (_req, res) => res.status(503).json({ error: 'Payments are not set up' }));
} else {
  initializeApp({ credential: cert(JSON.parse(env.FIREBASE_SERVICE_ACCOUNT)) });
  const profiles = getFirestore().collection('profiles');

  app.use('/api', subscriptionRoutes({
    paypal: createPayPal({
      baseUrl:      env.PAYPAL_API_URL || 'https://api-m.paypal.com',
      clientId:     env.PAYPAL_CLIENT_ID,
      clientSecret: env.PAYPAL_CLIENT_SECRET,
      webhookId:    env.PAYPAL_WEBHOOK_ID,
    }),
    verifyIdToken: token => getAuth().verifyIdToken(token),
    planCycles: {
      [env.VITE_PAYPAL_PLAN_ID_MONTHLY || DEFAULT_PLAN_IDS.monthly]: 'monthly',
      [env.VITE_PAYPAL_PLAN_ID_ANNUAL  || DEFAULT_PLAN_IDS.annual]:  'annual',
    },
    profiles: {
      get: async uid => (await profiles.doc(uid).get()).data(),
      findBySubscription: async id =>
        (await profiles.where('paypalSubscriptionId', '==', id).limit(1).get()).docs[0]?.id,
      save: (uid, fields) => profiles.doc(uid).set(fields, { merge: true }),
    },
  }));
}

// ── Static SPA serving ────────────────────────────────────────────────────────
app.use(express.static(path.join(__dirname, 'dist')));

// SPA fallback — all non-API routes return index.html
app.use((_req, res) => {
  res.sendFile(path.join(__dirname, 'dist', 'index.html'));
});

app.listen(PORT, () => {
  console.log(`✓ Olai server running on port ${PORT}`);
});
