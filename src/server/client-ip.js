// No imports on purpose: this file is unit-tested directly with node --test.

// The left-most X-Forwarded-For entry is whatever the client typed, so it is never used. Behind N trusted reverse
// proxies (TRUST_PROXY=N, e.g. 1 on Render or behind one nginx) each proxy appends the address it saw, so the
// entry N places from the right is the real client. Without TRUST_PROXY the server is assumed to face clients
// directly; Next.js then fills the header with the socket address only when the client did not send one, so the
// value is best effort and nothing that matters for security keys on it alone.
export function clientIp(req, trustProxy = process.env.TRUST_PROXY) {
  const hops = Math.max(parseInt(trustProxy ?? "0", 10) || 0, 0);
  const list = (req.headers.get("x-forwarded-for") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  if (!list.length) return "local";
  if (hops > 0) return list[Math.max(list.length - hops, 0)];
  return list[list.length - 1];
}
