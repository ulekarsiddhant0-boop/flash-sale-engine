const assert = require("node:assert/strict");
const test = require("node:test");
const { createRateLimiter } = require("../middleware/rateLimiter");

function makeFakeRedis(shouldFail = false) {
  const members = new Map();
  const counters = new Map();
  return {
    async zremrangebyscore(key, min, max) {
      if (shouldFail) throw new Error("Fake Redis failure");
      const list = members.get(key) || [];
      members.set(key, list.filter((item) => item.score < min || item.score > max));
    },
    async zcard(key) {
      if (shouldFail) throw new Error("Fake Redis failure");
      return (members.get(key) || []).length;
    },
    multi() {
      const ops = [];
      return {
        zadd(key, score, value) {
          ops.push(() => {
            const list = members.get(key) || [];
            list.push({ score, value });
            members.set(key, list);
          });
          return this;
        },
        pexpire() {
          return this;
        },
        async exec() {
          if (shouldFail) throw new Error("Fake Redis failure");
          ops.forEach((fn) => fn());
          return [];
        },
      };
    },
    async incr(key) {
      counters.set(key, (counters.get(key) || 0) + 1);
      return counters.get(key);
    },
  };
}

function invoke(middleware, ip = "203.0.113.10") {
  return new Promise((resolve) => {
    const req = { ip, socket: { remoteAddress: ip } };
    const res = {
      statusCode: 200,
      payload: null,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(body) {
        this.payload = body;
        resolve({ allowed: false, statusCode: this.statusCode, body });
      },
    };
    middleware(req, res, () => resolve({ allowed: true, statusCode: 200 }));
  });
}

test("allows first three requests and rejects fourth without extending lockout", async () => {
  const redis = makeFakeRedis();
  const mw = createRateLimiter({ maxRequests: 3, windowMs: 10_000, getRedis: () => redis });
  assert.equal((await invoke(mw)).allowed, true);
  assert.equal((await invoke(mw)).allowed, true);
  assert.equal((await invoke(mw)).allowed, true);
  const blocked = await invoke(mw);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.statusCode, 429);
  assert.equal(await redis.zcard("rate_limit:checkout:203.0.113.10"), 3);
});

test("fails closed with 503 when Redis is unavailable", async () => {
  const mw = createRateLimiter({ getRedis: () => makeFakeRedis(true) });
  const res = await invoke(mw);
  assert.equal(res.allowed, false);
  assert.equal(res.statusCode, 503);
});
