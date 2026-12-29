/* Reproducible concurrency & zero-oversell stress test against a running Flash Sale Engine v2.
 *
 * Usage:
 *   node scripts/stress-test.js --url http://127.0.0.1:5000 --stock 25 --burst 120
 */
const crypto = require("crypto");

function parseArg(name, fallback) {
  const idx = process.argv.indexOf(`--${name}`);
  return idx !== -1 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const baseUrl = parseArg("url", "http://127.0.0.1:5000").replace(/\/$/, "");
const stock = Number(parseArg("stock", "25"));
const burst = Number(parseArg("burst", "120"));
const adminToken = process.env.ADMIN_TOKEN || "";

async function requestJson(url, options = {}) {
  const start = Date.now();
  const res = await fetch(url, options);
  const latencyMs = Date.now() - start;
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, latencyMs };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
}

async function main() {
  if (!adminToken) {
    throw new Error("ADMIN_TOKEN env var is required for stress test reset & verification.");
  }
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${adminToken}`,
  };

  // 1. Reset stock atomically.
  const reset = await requestJson(`${baseUrl}/api/admin/reset-stock`, {
    method: "POST",
    headers,
    body: JSON.stringify({ stock }),
  });
  if (reset.status !== 200) {
    throw new Error(`Reset failed (${reset.status}): ${JSON.stringify(reset.body)}`);
  }
  const productId = reset.body.productId;
  console.log(`Stress test start: productId=${productId} stock=${stock} burst=${burst}`);

  // 2. Send duplicate-key idempotency check (5 parallel requests with the exact same key).
  const dupKey = `idem-stress-${crypto.randomUUID()}`;
  const dupResults = await Promise.all(
    Array.from({ length: 5 }, () =>
      requestJson(`${baseUrl}/api/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": dupKey },
        body: JSON.stringify({ productId, quantity: 1, buyerId: "idem-tester" }),
      })
    )
  );
  const dupAccepted = dupResults.filter((r) => r.status === 202).length;
  const dupBlocked = dupResults.filter((r) => r.status === 200 && r.body.duplicate).length;
  console.log(`Idempotency check: accepted=${dupAccepted} duplicateBlocked=${dupBlocked}`);
  if (dupAccepted !== 1 || dupBlocked !== 4) {
    throw new Error(`Idempotency invariant failed: accepted=${dupAccepted} blocked=${dupBlocked}`);
  }

  // 3. Fire concurrent burst via /api/demo/spike (uses internal Lua+BullMQ pipeline).
  // Split into chunks of 100 because /api/demo/spike caps per-call burst at 100.
  let remaining = burst - 1;
  const latencies = [];
  let totalQueued = dupAccepted;
  let totalSoldOut = 0;
  const started = Date.now();
  while (remaining > 0) {
    const chunk = Math.min(100, remaining);
    const res = await requestJson(`${baseUrl}/api/demo/spike`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ burstSize: chunk }),
    });
    if (res.status !== 200) {
      throw new Error(`Spike chunk failed (${res.status}): ${JSON.stringify(res.body)}`);
    }
    latencies.push(res.body.p50Ms, res.body.p95Ms);
    totalQueued += res.body.queued;
    totalSoldOut += res.body.soldOut;
    remaining -= chunk;
  }
  const wallMs = Date.now() - started;

  // 4. Wait until BullMQ worker finishes processing all queued orders into MongoDB.
  let stats = null;
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const check = await requestJson(`${baseUrl}/api/admin/stats`, { headers });
    if (check.status !== 200) {
      throw new Error(`Stats failed (${check.status})`);
    }
    stats = check.body;
    if (stats.successfulOrders >= stock && stats.redisStock === 0) {
      break;
    }
    await new Promise((r) => setTimeout(r, 200));
  }

  const report = {
    stock,
    burst,
    wallMs,
    rps: Number(((burst * 1000) / Math.max(wallMs, 1)).toFixed(1)),
    queued: totalQueued,
    soldOut: totalSoldOut,
    idempotencyAccepted: dupAccepted,
    idempotencyBlocked: dupBlocked,
    mongoStock: stats.stock,
    redisStock: stats.redisStock,
    confirmedOrders: stats.successfulOrders,
    oversold: stats.oversold,
    p50ChunkMs: percentile([...latencies].sort((a, b) => a - b), 0.5),
    p95ChunkMs: percentile([...latencies].sort((a, b) => a - b), 0.95),
  };
  console.log(JSON.stringify(report, null, 2));

  if (stats.successfulOrders !== stock) {
    throw new Error(`Expected exactly ${stock} confirmed orders, got ${stats.successfulOrders}`);
  }
  if (stats.stock !== 0 || stats.redisStock !== 0) {
    throw new Error(`Stock mismatch: mongo=${stats.stock} redis=${stats.redisStock}`);
  }
  if (stats.oversold !== 0) {
    throw new Error(`OVERSELL DETECTED: ${stats.oversold}`);
  }
  console.log("PASS: zero overselling, exact stock parity, and idempotency verified.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
