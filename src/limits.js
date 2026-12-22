import { BridgeError } from "./telegram.js";
import { digest } from "./security.js";

export const QUEUE_LIMITS = Object.freeze({
  perMuse: 100,
  perChat: 20,
  global: 1000,
});

export const clientIp = request => request.headers.get("CF-Connecting-IP") || "local";

// Fixed-window limiter backed by D1 so limits survive Worker isolate churn.
// Bucket names are hashed before storage; IPs, signal IDs and user IDs are not retained.
export async function rateLimit(db, bucket, limit, windowSeconds = 60) {
  const key = await digest("rate:" + bucket);
  const row = await db.prepare(`INSERT INTO rate_limits(bucket,count,expires)
    VALUES(?,1,unixepoch()+?)
    ON CONFLICT(bucket) DO UPDATE SET
      count=CASE WHEN expires<=unixepoch() THEN 1 ELSE count+1 END,
      expires=CASE WHEN expires<=unixepoch() THEN excluded.expires ELSE expires END
    RETURNING count,expires`).bind(key, windowSeconds).first();
  if (row.count > limit) {
    const retryAfter = Math.max(1, row.expires - Math.floor(Date.now() / 1000));
    throw new BridgeError(429, "rate_limited", retryAfter);
  }
  return row;
}

export async function rateLimitRequest(db, request, scope, limit, windowSeconds = 60) {
  return rateLimit(db, `${scope}:ip:${clientIp(request)}`, limit, windowSeconds);
}
