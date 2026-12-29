const { Worker } = require("bullmq");
const mongoose = require("mongoose");
const { createRedisClient, getRedisClient } = require("../config/redis");
const Product = require("../models/Product");
const Order = require("../models/Order");
const { ORDER_QUEUE_NAME } = require("../queues/orderQueue");
const { telemetry } = require("../lib/telemetry");

const IDEMPOTENCY_TTL_SECONDS = 86400;
let worker = null;
let workerConnection = null;

async function processOrderJob(job) {
  const { orderId, productId, quantity, idempotencyKey, buyerId, enqueuedAt } = job.data;
  const redis = getRedisClient();

  telemetry.recordStage("PROCESSING", { orderId, productId, quantity, idempotencyKey });

  const session = await mongoose.startSession();
  try {
    let savedOrder = null;
    let updatedProduct = null;

    await session.withTransaction(async () => {
      // Idempotency guard at DB layer in case a job is retried after commit.
      const existing = await Order.findOne({ idempotencyKey }).session(session);
      if (existing) {
        savedOrder = existing;
        updatedProduct = await Product.findById(productId).session(session);
        return;
      }

      updatedProduct = await Product.findOneAndUpdate(
        { _id: productId, stock: { $gte: quantity } },
        { $inc: { stock: -quantity } },
        { returnDocument: "after", session }
      );

      if (!updatedProduct) {
        const err = new Error("INSUFFICIENT_DB_STOCK");
        err.unrecoverable = true;
        throw err;
      }

      const latencyMs = Math.max(0, Date.now() - (enqueuedAt || Date.now()));
      const [created] = await Order.create(
        [
          {
            orderId,
            productId,
            buyerId: buyerId || "anonymous",
            idempotencyKey,
            quantity,
            unitPrice: updatedProduct.flashPrice,
            status: "CONFIRMED",
            latencyMs,
          },
        ],
        { session }
      );
      savedOrder = created;
    });

    await redis.set(
      `idempotency:${idempotencyKey}`,
      `CONFIRMED:${orderId}`,
      "EX",
      IDEMPOTENCY_TTL_SECONDS
    );
    await redis.del(`product:${productId}:details`);

    if (updatedProduct) {
      telemetry.setStock(updatedProduct.stock, updatedProduct.initialStock);
    }
    telemetry.recordStage("CONFIRMED", {
      orderId,
      productId,
      quantity,
      idempotencyKey,
      remainingStock: updatedProduct ? updatedProduct.stock : null,
      latencyMs: savedOrder ? savedOrder.latencyMs : 0,
    });
    return { status: "CONFIRMED", orderId };
  } catch (err) {
    const isFinalAttempt = err.unrecoverable || job.attemptsMade + 1 >= (job.opts.attempts || 1);
    if (isFinalAttempt) {
      // Compensate Redis reservation atomically so stock never leaks on permanent failure.
      await redis.releaseStock(
        `product:${productId}:stock`,
        `product:${productId}:sold_out`,
        `idempotency:${idempotencyKey}`,
        String(quantity),
        orderId,
        String(IDEMPOTENCY_TTL_SECONDS)
      );
      await Order.updateOne(
        { idempotencyKey },
        {
          $setOnInsert: {
            orderId,
            productId,
            buyerId: buyerId || "anonymous",
            idempotencyKey,
            quantity,
            unitPrice: 0,
          },
          $set: { status: "FAILED", failureReason: err.message },
        },
        { upsert: true }
      ).catch(() => {});
      telemetry.recordStage("FAILED", { orderId, productId, reason: err.message });
      if (err.unrecoverable) {
        return { status: "FAILED", orderId, reason: err.message };
      }
    }
    throw err;
  } finally {
    await session.endSession();
  }
}

function startOrderWorker() {
  if (worker) return worker;
  workerConnection = createRedisClient();
  worker = new Worker(ORDER_QUEUE_NAME, processOrderJob, {
    connection: workerConnection,
    concurrency: Number(process.env.WORKER_CONCURRENCY || 8),
  });
  worker.on("failed", (job, err) => {
    console.error(`Order job ${job ? job.id : "unknown"} failed:`, err.message);
  });
  return worker;
}

async function stopOrderWorker() {
  if (worker) {
    const w = worker;
    worker = null;
    await w.close();
  }
  if (workerConnection) {
    const c = workerConnection;
    workerConnection = null;
    await c.quit();
  }
}

module.exports = { processOrderJob, startOrderWorker, stopOrderWorker };
