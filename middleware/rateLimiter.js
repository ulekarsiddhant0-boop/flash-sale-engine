const crypto = require("crypto");
const { getRedisClient } = require("../config/redis");
const { telemetry } = require("../lib/telemetry");

// Fixed sliding-window rate limiter:
// - Uses req.ip (respecting Express trust proxy) instead of raw socket address.
// - Checks ZCARD *before* ZADD so rejected clients retrying inside the window
//   do not lock themselves out indefinitely.
// - Uses crypto.randomUUID() for collision-free sorted-set member IDs.
function createRateLimiter(options = {}) {
  const windowMs =
    options.windowMs ||
    (options.windowSeconds ? options.windowSeconds * 1000 : 10_000);
  const maxRequests = options.maxRequests || options.limit || 3;
  const keyPrefix = options.keyPrefix || "rate_limit:checkout";
  const statsKey = options.statsKey || "stats:rate_limited_requests";
  const getRedis =
    options.getRedis ||
    (options.redisClient ? () => options.redisClient : getRedisClient);

  return async function checkoutRateLimiter(req, res, next) {
    // Allow internal simulator requests marked by explicit bypass flag (set only server-side).
    if (req._bypassRateLimit) return next();

    const redis = getRedis();
    const clientIp = req.ip || (req.socket && req.socket.remoteAddress) || "unknown";
    const key = `${keyPrefix}:${clientIp}`;
    const now = Date.now();
    const windowStart = now - windowMs;

    try {
      await redis.zremrangebyscore(key, 0, windowStart);
      const count = await redis.zcard(key);
      if (count >= maxRequests) {
        await redis.incr(statsKey).catch((err) => {
          console.error("Rate-limit counter increment failed:", err.message);
        });
        telemetry.recordStage("RATE_LIMITED", { clientIp });
        return res.status(429).json({
          error: "Too many checkout requests. Please wait before retrying.",
          code: "RATE_LIMITED",
        });
      }
      const member = `${now}-${crypto.randomUUID()}`;
      await redis.multi().zadd(key, now, member).pexpire(key, windowMs).exec();
      return next();
    } catch (err) {
      console.error("Rate limiting middleware error:", err.message);
      return res.status(503).json({
        error: "Rate limiter unavailable. Please retry shortly.",
        code: "RATE_LIMITER_UNAVAILABLE",
      });
    }
  };
}

const checkoutRateLimiter = createRateLimiter();

module.exports = checkoutRateLimiter;
module.exports.createRateLimiter = createRateLimiter;
module.exports.createCheckoutRateLimiter = createRateLimiter;
