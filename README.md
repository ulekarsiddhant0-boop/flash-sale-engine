# Flash Sale Engine v2

A **zero-oversell distributed flash-sale engine** built with **Node.js (Express 5)**, **Redis 7 Lua scripts**, **BullMQ**, **MongoDB 7 transactions**, **Server-Sent Events (SSE)**, and a real-time **React 19 + Vite** control dashboard.

## Architecture

```mermaid
flowchart LR
    UI["React 19 Live Dashboard\nSSE Telemetry · Spike Simulator"] -->|"POST /api/orders\nIdempotency-Key"| RL["Sliding-Window Rate Limiter\n(ZCARD before ZADD)"]
    RL --> LUA["Redis Lua: reserveStock.lua\nAtomic Idempotency + DECRBY"]
    LUA -->|"202 Accepted"| Q["BullMQ Queue (flash-orders)"]
    LUA -.->|"Duplicate / Sold Out"| UI
    Q --> W["BullMQ Worker\nMongoDB Transaction"]
    W --> MONGO[("MongoDB 7\nConditional $inc + Unique Key")]
    W -.->|"Permanent Failure"| REL["Redis Lua: releaseStock.lua\nAtomic Rollback"]
    W --> SSE["SSE TelemetryHub\nGET /api/events"] --> UI
```

## Key Guarantees & Engineering Fixes (v2)

1. **Atomic Redis Lua stock reservation (`lua/reserveStock.lua`):** Checks `idempotency:<key>`, checks stock existence (no missing-key auto-lock), verifies `stock >= qty`, decrements stock, flags `sold_out` at 0, and records `QUEUED:<orderId>` in **one atomic Redis operation**.
2. **Real BullMQ async queue + worker (`queues/orderQueue.js`, `workers/orderWorker.js`):** Exponential backoff retries, graceful shutdown, and atomic compensation (`lua/releaseStock.lua`) if enqueueing or MongoDB fails permanently.
3. **MongoDB multi-document transactions:** Unique `idempotencyKey` index + conditional `findOneAndUpdate({ _id, stock: { $gte: qty } }, { $inc: { stock: -qty } })` + `Order.create` inside `session.withTransaction`.
4. **Fixed rate limiter (`middleware/rateLimiter.js`):** Checks `ZCARD` *before* `ZADD` so throttled retries do not permanently lock clients out; uses `crypto.randomUUID()` and Express `trust proxy` (`req.ip`).
5. **Security & hygiene:** `helmet`, configurable `CORS_ORIGINS`, ObjectId validation, single shared Redis client, **zero `redis.flushall()`**, and fixed `seed.js` schema.
6. **Real-time React 19 dashboard (`client/`):** Live stock bar (based on actual `initialStock`), SSE queue stage tracker (`Queued → Processing → Confirmed / Sold Out`), telemetry bar (RPS, avg/p95 latency, Confirmed, `0` Oversold, Idempotency Blocks, 429s), **"Simulate Concurrent Spike"** panel (25 / 50 / 100 buyers), and **Double-Click Idempotency Retry Demo**.

## Verification & Stress Test

Reproducible CI workflow ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs against **real Redis 7 + MongoDB 7 replica set (`rs0`)**:
- Unit tests (`npm test`) + Redis integration tests
- Live concurrency burst + idempotency stress test:
  ```bash
  ADMIN_TOKEN=... node scripts/stress-test.js --url http://127.0.0.1:5000 --stock 25 --burst 120
  ```
  Asserts `confirmedOrders === stock`, `mongoStock === 0`, `redisStock === 0`, `oversold === 0`, and `idempotencyAccepted === 1 / idempotencyBlocked === 4`.
- Frontend ESLint + Vite production build.

*(Verified CI stress-test numbers will be pasted directly from the `ubuntu-latest` GitHub Actions log.)*

## Local Setup

```bash
# Requires Redis 7 and MongoDB 7 configured as replica set rs0
export REDIS_URL=redis://127.0.0.1:6379
export MONGO_URI="mongodb://127.0.0.1:27017/flashsale?replicaSet=rs0"
export ADMIN_TOKEN="replace-with-strong-secret-min-16-chars"

npm install
npm run seed
npm start

# In a separate terminal:
cd client && npm install && npm run dev
```
