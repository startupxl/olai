/** In-memory limiter: resets on restart, and counts per process. */
export function createRateLimiter({ windowMs, max, key }) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, res, next) => {
    const count = (hits.get(key(req)) ?? 0) + 1;
    hits.set(key(req), count);
    if (count > max) return res.status(429).json({ error: 'Too many requests' });
    next();
  };
}
