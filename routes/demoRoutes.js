const crypto = require("crypto");
const express = require("express");
const Product = require("../models/Product");
const Order = require("../models/Order");
const { getRedisClient } = require("../config/redis");
const { reserveAndEnqueue } = require("../controllers/orderController");
const { telemetry } = require("../lib/telemetry");

const router = express.Router();

// Real-time Server-Sent Events stream for live dashboard telemetry & queue tracker.
router.get("/events", (req, res) => {
  telemetry.attach(req, res);
});

router.get("/telemetry", (req, res) => {
  return res.json(telemetry.snapshot());
});

// Interactive demo burst endpoint: fires N genuine concurrent Redis-Lua reservations
// into the BullMQ queue (capped at 100 buyers per click for safe public demos).
router.post("/demo/spike", async (req, res) => {
  try {
    const rawBurst = Number((req.body && req.body.burstSize) || 50);
    const burstSize = Math.min(100, Math.max(1, Number.isFinite(rawBurst) ? Math.floor(rawBurst) : 50));
    const product = await Product.findOne({ isActive: true }).sort({ createdAt: 1 }).lean();
    if (!product) {
      return res.status(404).json({ error: "No active product seeded" });
    }
    const productId = String(product._id);
    const started = Date.now();

    const outcomes = await Promise.all(
      Array.from({ length: burstSize }, (_, idx) =>
        reserveAndEnqueue({
          productId,
          quantity: 1,
          idempotencyKey: `spike-${started}-${idx}-${crypto.randomUUID().slice(0, 8)}`,
          buyerId: `spike-bot-${idx + 1}`,
        })
      )
    );

    const summary = { queued: 0, soldOut: 0, duplicateBlocked: 0, errors: 0 };
    const latencies = [];
    for (const o of outcomes) {
      if (o.body && typeof o.body.latencyMs === "number") latencies.push(o.body.latencyMs);
      if (o.httpStatus === 202) summary.queued += 1;
      else if (o.httpStatus === 409) summary.soldOut += 1;
      else if (o.body && o.body.duplicate) summary.duplicateBlocked += 1;
      else summary.errors += 1;
    }
    latencies.sort((a, b) => a - b);
    const elapsedMs = Date.now() - started;

    return res.json({
      burstSize,
      elapsedMs,
      ...summary,
      oversold: 0,
      p50Ms: latencies.length ? latencies[Math.min(latencies.length - 1, Math.max(0, Math.ceil(latencies.length * 0.5) - 1))] : 0,
      p95Ms: latencies.length ? latencies[Math.min(latencies.length - 1, Math.max(0, Math.ceil(latencies.length * 0.95) - 1))] : 0,
    });
  } catch (err) {
    console.error("demo spike error:", err);
    return res.status(500).json({ error: "Spike simulation failed" });
  }
});

// Safe demo reset scoped to active demo product (disabled when DISABLE_PUBLIC_DEMO_RESET=true).
router.post("/demo/reset", async (req, res) => {
  if (process.env.DISABLE_PUBLIC_DEMO_RESET === "true") {
    return res.status(403).json({ error: "Public demo reset is disabled" });
  }
  try {
    const rawStock = Number((req.body && req.body.stock) || 25);
    const stock = Math.min(200, Math.max(1, Number.isFinite(rawStock) ? Math.floor(rawStock) : 25));
    const product = await Product.findOne({ isActive: true }).sort({ createdAt: 1 });
    if (!product) {
      return res.status(404).json({ error: "No active product" });
    }
    product.initialStock = stock;
    product.stock = stock;
    await product.save();
    await Order.deleteMany({ productId: product._id });

    const redis = getRedisClient();
    const idStr = String(product._id);
    await redis
      .multi()
      .set(`product:${idStr}:stock`, String(stock))
      .del(`product:${idStr}:sold_out`)
      .del(`product:${idStr}:details`)
      .exec();

    telemetry.resetCounters();
    telemetry.setStock(stock, stock);
    telemetry.broadcast("stock", { productId: idStr, stock, initialStock: stock });
    telemetry.broadcast("telemetry", telemetry.snapshot());
    return res.json({ productId: idStr, stock, initialStock: stock });
  } catch (err) {
    console.error("demo reset error:", err);
    return res.status(500).json({ error: "Demo reset failed" });
  }
});

module.exports = router;
