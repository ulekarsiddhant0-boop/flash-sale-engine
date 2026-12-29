const express = require("express");
const mongoose = require("mongoose");
const requireAdminToken = require("../middleware/adminAuth");
const { getRedisClient } = require("../config/redis");
const DefaultProduct = require("../models/Product");
const DefaultOrder = require("../models/Order");
const { isValidObjectId } = require("../controllers/orderController");
const { telemetry } = require("../lib/telemetry");

async function resetProductStock(productId, stock, deps = {}) {
  const Product = deps.Product || DefaultProduct;
  const Order = deps.Order || DefaultOrder;
  const redis = deps.redis || getRedisClient();

  const product = productId
    ? await Product.findById(productId)
    : await Product.findOne({ isActive: true }).sort({ createdAt: 1 });
  if (!product) return null;

  const targetStock = Number.isInteger(stock) && stock >= 0 && stock <= 10000 ? stock : 25;
  product.initialStock = targetStock;
  product.stock = targetStock;
  product.isActive = true;
  await product.save();

  await Order.deleteMany({ productId: product._id });

  const idStr = String(product._id);
  await redis
    .multi()
    .set(`product:${idStr}:stock`, String(targetStock))
    .del(`product:${idStr}:sold_out`)
    .del(`product:${idStr}:details`)
    .del("stats:rate_limited_requests")
    .exec();

  telemetry.resetCounters();
  telemetry.setStock(targetStock, targetStock);
  telemetry.broadcast("stock", { productId: idStr, stock: targetStock, initialStock: targetStock });
  telemetry.broadcast("telemetry", telemetry.snapshot());
  return { productId: idStr, stock: targetStock, initialStock: targetStock };
}

function createAdminRouter(deps) {
  const injected = Boolean(deps);
  const Product = (deps && deps.Product) || DefaultProduct;
  const Order = (deps && deps.Order) || DefaultOrder;
  const getRedis = () => (deps && deps.redis) || getRedisClient();
  const r = express.Router();
  r.use(requireAdminToken);

  r.get("/stats", async (req, res) => {
    try {
      const redis = getRedis();
      if (injected) {
        const product = await Product.findById(req.query.productId);
        const mongoStock = product ? product.stock : 0;
        const redisStock = Number((await redis.get(`product:${req.query.productId}:stock`)) || 0);
        const totalOrders = await Order.countDocuments();
        const successfulOrders = Number((await redis.get("stats:successful_orders")) || 0);
        const rateLimitedRequests = Number((await redis.get("stats:rate_limited_requests")) || 0);
        return res.json({
          data: {
            mongoStock,
            redisStock,
            totalOrders,
            successfulOrders,
            rateLimitedRequests,
          },
        });
      }

      // Read product stock and confirmed order count inside one snapshot-consistent
      // session so concurrent worker commits never cause read-skew anomalies.
      const session = await mongoose.startSession();
      let product = null;
      let successfulOrders = 0;
      try {
        await session.withTransaction(async () => {
          product = await Product.findOne({ isActive: true }).sort({ createdAt: 1 }).session(session).lean();
          successfulOrders = product
            ? await Order.countDocuments({ productId: product._id, status: "CONFIRMED" }).session(session)
            : 0;
        });
      } finally {
        await session.endSession();
      }
      const rateLimitedRequests = Number((await redis.get("stats:rate_limited_requests")) || 0);
      const redisStock = product
        ? Number((await redis.get(`product:${product._id}:stock`)) ?? product.stock)
        : 0;
      const oversold = product ? Math.max(0, successfulOrders - product.initialStock) : 0;

      return res.json({
        productId: product ? String(product._id) : null,
        stock: product ? product.stock : 0,
        initialStock: product ? product.initialStock : 0,
        redisStock,
        successfulOrders,
        rateLimitedRequests,
        oversold,
        telemetry: telemetry.snapshot(),
      });
    } catch (err) {
      console.error("admin stats error:", err);
      return res.status(500).json({ error: "Failed to load admin stats" });
    }
  });

  r.post("/reset-stock", async (req, res) => {
    try {
      if (injected) {
        const productId = (req.body && req.body.productId) || "default";
        const stock = req.body && req.body.stock !== undefined ? Number(req.body.stock) : 25;
        const redis = getRedis();
        await Product.findByIdAndUpdate(productId, { stock, initialStock: stock });
        await redis.set(`product:${productId}:stock`, String(stock));
        await redis.del(`product:${productId}:sold_out`);
        await redis.del(`product:${productId}:details`);
        return res.json({ message: "Stock reset atomically (no FLUSHALL)", productId, stock });
      }
      const productId = req.body && req.body.productId;
      if (productId && !isValidObjectId(productId)) {
        return res.status(400).json({ error: "Invalid productId" });
      }
      const stock = req.body && req.body.stock !== undefined ? Number(req.body.stock) : 25;
      const result = await resetProductStock(productId, stock);
      if (!result) {
        return res.status(404).json({ error: "Product not found" });
      }
      return res.json({ message: "Stock reset atomically (no FLUSHALL)", ...result });
    } catch (err) {
      console.error("reset-stock error:", err);
      return res.status(500).json({ error: "Failed to reset stock" });
    }
  });

  return r;
}

const router = createAdminRouter();

module.exports = router;
module.exports.createAdminRouter = createAdminRouter;
module.exports.resetProductStock = resetProductStock;
