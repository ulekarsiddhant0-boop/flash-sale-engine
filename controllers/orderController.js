const crypto = require("crypto");
const mongoose = require("mongoose");
const { getRedisClient } = require("../config/redis");
const Product = require("../models/Product");
const Order = require("../models/Order");
const { getOrderQueue } = require("../queues/orderQueue");
const { telemetry } = require("../lib/telemetry");

const IDEMPOTENCY_TTL_SECONDS = 86400;

function isValidObjectId(value) {
  return typeof value === "string" && mongoose.Types.ObjectId.isValid(value);
}

async function ensureStockWarm(redis, productId) {
  const stockKey = `product:${productId}:stock`;
  const existing = await redis.get(stockKey);
  if (existing !== null) return Number(existing);

  const product = await Product.findById(productId).lean();
  if (!product) return null;
  await redis.set(stockKey, String(product.stock), "NX");
  if (product.stock <= 0) {
    await redis.set(`product:${productId}:sold_out`, "true");
  }
  return product.stock;
}

async function reserveAndEnqueue({ productId, quantity, idempotencyKey, buyerId }) {
  const started = Date.now();
  const redis = getRedisClient();

  if (!isValidObjectId(productId)) {
    return { httpStatus: 400, body: { error: "Invalid productId", code: "INVALID_PRODUCT_ID" } };
  }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 5) {
    return { httpStatus: 400, body: { error: "Quantity must be an integer between 1 and 5", code: "INVALID_QUANTITY" } };
  }

  const key =
    typeof idempotencyKey === "string" && idempotencyKey.trim().length > 0 && idempotencyKey.trim().length <= 128
      ? idempotencyKey.trim()
      : crypto.randomUUID();
  const orderId = `ORD-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;

  const stockKey = `product:${productId}:stock`;
  const soldOutKey = `product:${productId}:sold_out`;
  const idemKey = `idempotency:${key}`;

  let result = await redis.reserveStock(
    stockKey,
    soldOutKey,
    idemKey,
    String(quantity),
    orderId,
    String(IDEMPOTENCY_TTL_SECONDS)
  );

  // Lazy-warm stock key if Redis evicted or restarted without losing the product.
  if (result[0] === "MISSING") {
    const warmed = await ensureStockWarm(redis, productId);
    if (warmed === null) {
      return { httpStatus: 404, body: { error: "Product not found", code: "PRODUCT_NOT_FOUND" } };
    }
    result = await redis.reserveStock(
      stockKey,
      soldOutKey,
      idemKey,
      String(quantity),
      orderId,
      String(IDEMPOTENCY_TTL_SECONDS)
    );
  }

  const latencyMs = Date.now() - started;
  telemetry.recordRequest(latencyMs);

  const [outcome, detail] = result;
  if (outcome === "DUPLICATE") {
    const [cachedStatus, cachedOrderId] = String(detail).split(":");
    telemetry.recordStage("DUPLICATE", {
      orderId: cachedOrderId || orderId,
      productId,
      idempotencyKey: key,
      cachedStatus,
      latencyMs,
    });
    return {
      httpStatus: 200,
      body: {
        status: cachedStatus || "DUPLICATE",
        orderId: cachedOrderId || null,
        idempotencyKey: key,
        duplicate: true,
        message: "Duplicate request blocked by idempotency key — no extra charge or stock deducted.",
        latencyMs,
      },
    };
  }

  if (outcome !== "RESERVED") {
    telemetry.recordStage("SOLD_OUT", { productId, idempotencyKey: key, latencyMs });
    return {
      httpStatus: 409,
      body: {
        status: "SOLD_OUT",
        code: "SOLD_OUT",
        error: "Flash sale stock exhausted.",
        remainingStock: Number(detail) || 0,
        latencyMs,
      },
    };
  }

  const remainingStock = Number(detail);
  const queue = getOrderQueue();
  try {
    await queue.add(
      "create-order",
      {
        orderId,
        productId,
        quantity,
        idempotencyKey: key,
        buyerId: buyerId || "buyer",
        enqueuedAt: started,
      },
      { jobId: orderId }
    );
  } catch (err) {
    // Roll back Redis reservation immediately if enqueueing fails.
    await redis.releaseStock(
      stockKey,
      soldOutKey,
      idemKey,
      String(quantity),
      orderId,
      String(IDEMPOTENCY_TTL_SECONDS)
    );
    telemetry.recordStage("FAILED", { orderId, productId, reason: "QUEUE_ENQUEUE_FAILED" });
    return {
      httpStatus: 503,
      body: { error: "Order queue temporarily unavailable", code: "QUEUE_UNAVAILABLE" },
    };
  }

  telemetry.setStock(remainingStock);
  telemetry.recordStage("QUEUED", {
    orderId,
    productId,
    quantity,
    idempotencyKey: key,
    remainingStock,
    latencyMs,
  });

  return {
    httpStatus: 202,
    body: {
      status: "QUEUED",
      orderId,
      idempotencyKey: key,
      remainingStock,
      duplicate: false,
      latencyMs,
    },
  };
}

async function placeOrder(req, res) {
  try {
    const productId = req.body && req.body.productId;
    const quantity = req.body && req.body.quantity !== undefined ? Number(req.body.quantity) : 1;
    const idempotencyKey =
      req.headers["idempotency-key"] || (req.body && req.body.idempotencyKey) || undefined;
    const buyerId = (req.body && req.body.buyerId) || "web-buyer";

    const response = await reserveAndEnqueue({ productId, quantity, idempotencyKey, buyerId });
    return res.status(response.httpStatus).json(response.body);
  } catch (err) {
    console.error("placeOrder error:", err);
    return res.status(500).json({ error: "Internal server error", code: "INTERNAL_ERROR" });
  }
}

async function getProductDetails(req, res) {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(400).json({ error: "Invalid product ID", code: "INVALID_PRODUCT_ID" });
    }
    const redis = getRedisClient();
    const cacheKey = `product:${id}:details`;
    const cached = await redis.get(cacheKey);
    if (cached) {
      const parsed = JSON.parse(cached);
      const liveStock = await redis.get(`product:${id}:stock`);
      if (liveStock !== null) parsed.redisStock = Number(liveStock);
      return res.json(parsed);
    }
    const product = await Product.findById(id).lean();
    if (!product) {
      return res.status(404).json({ error: "Product not found", code: "PRODUCT_NOT_FOUND" });
    }
    const redisStock = await ensureStockWarm(redis, id);
    const payload = { ...product, redisStock };
    await redis.setex(cacheKey, 60, JSON.stringify(product));
    return res.json(payload);
  } catch (err) {
    console.error("getProductDetails error:", err);
    return res.status(500).json({ error: "Internal server error", code: "INTERNAL_ERROR" });
  }
}

async function getPrimaryProduct(req, res) {
  try {
    const product = await Product.findOne({ isActive: true }).sort({ createdAt: 1 }).lean();
    if (!product) {
      return res.status(404).json({ error: "No active flash sale product found" });
    }
    const redis = getRedisClient();
    const redisStock = await ensureStockWarm(redis, String(product._id));
    telemetry.setStock(redisStock, product.initialStock);
    telemetry.broadcast("telemetry", telemetry.snapshot());
    return res.json({ ...product, redisStock });
  } catch (err) {
    console.error("getPrimaryProduct error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
}

async function getRecentOrders(req, res) {
  try {
    const orders = await Order.find().sort({ createdAt: -1 }).limit(30).lean();
    return res.json(orders);
  } catch (err) {
    console.error("getRecentOrders error:", err);
    return res.status(500).json({ error: "Internal server error" });
  }
}

module.exports = {
  reserveAndEnqueue,
  placeOrder,
  getProductDetails,
  getPrimaryProduct,
  getRecentOrders,
  ensureStockWarm,
  isValidObjectId,
};
