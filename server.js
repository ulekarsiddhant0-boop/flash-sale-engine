require("dotenv").config();
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const mongoose = require("mongoose");
const { getRedisClient, closeRedisClient } = require("./config/redis");
const Product = require("./models/Product");
const { startOrderWorker, stopOrderWorker } = require("./workers/orderWorker");
const { closeOrderQueue } = require("./queues/orderQueue");
const orderRoutes = require("./routes/orderRoutes");
const productRoutes = require("./routes/productRoutes");
const adminRoutes = require("./routes/adminRoutes");
const demoRoutes = require("./routes/demoRoutes");
const { telemetry } = require("./lib/telemetry");

const app = express();
app.set("trust proxy", 1);
app.use(helmet({ crossOriginResourcePolicy: { policy: "cross-origin" } }));

const allowedOrigins = (process.env.CORS_ORIGINS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
app.use(
  cors({
    origin: allowedOrigins.length > 0 ? allowedOrigins : true,
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "Idempotency-Key"],
  })
);
app.use(express.json({ limit: "64kb" }));

app.get("/health", (req, res) => res.json({ status: "ok" }));
app.get("/ready", async (req, res) => {
  try {
    const mongoReady = mongoose.connection.readyState === 1;
    const pong = await getRedisClient().ping();
    if (!mongoReady || pong !== "PONG") {
      return res.status(503).json({ status: "degraded", mongoReady, redis: pong });
    }
    return res.json({ status: "ready", mongoReady: true, redis: "PONG" });
  } catch (err) {
    return res.status(503).json({ status: "unavailable", error: err.message });
  }
});

app.use("/api", demoRoutes);
app.use("/api", orderRoutes);
app.use("/api/products", productRoutes);
app.use("/api/admin", adminRoutes);

app.use((err, req, res, next) => {
  console.error("Unhandled error:", err);
  res.status(500).json({ error: "Internal server error" });
});

async function start() {
  const port = Number(process.env.PORT || 5000);
  const mongoUri = process.env.MONGO_URI || "mongodb://127.0.0.1:27017/flashsale?replicaSet=rs0";
  await mongoose.connect(mongoUri);
  const redis = getRedisClient();
  await redis.ping();

  // Warm telemetry with existing active product if already seeded.
  const active = await Product.findOne({ isActive: true }).sort({ createdAt: 1 }).lean();
  if (active) {
    const stockKey = `product:${active._id}:stock`;
    await redis.set(stockKey, String(active.stock), "NX");
    const liveStock = Number(await redis.get(stockKey));
    telemetry.setStock(liveStock, active.initialStock);
  }

  startOrderWorker();

  const server = app.listen(port, () => {
    console.log(`Flash Sale Engine v2 listening on port ${port}`);
  });

  const shutdown = async (signal) => {
    console.log(`Received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      await stopOrderWorker();
      await closeOrderQueue();
      await closeRedisClient();
      await mongoose.disconnect();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (require.main === module) {
  start().catch((err) => {
    console.error("Startup failed:", err);
    process.exit(1);
  });
}

module.exports = app;
