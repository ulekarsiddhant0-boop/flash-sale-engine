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
  Asserts `confirmedOrders === stock`, `mongoStock === 0`, `redisStock === 0`, `oversold === 0`, `idempotencyAccepted === 1 / idempotencyBlocked === 4`, and `rateLimited === 1` (4th request from same IP).
- Frontend ESLint + Vite production build.

### Verified CI Stress-Test Results (`ubuntu-latest`, Run [`52577105657`](https://github.com/ulekarsiddhant0-boop/flash-sale-engine/actions/runs/52577105657))

Measured against **Redis 7.4.12** and **MongoDB 7 single-node replica set (`rs0`)** on GitHub Actions `ubuntu-latest` (Node.js 22):

| Metric | Value | Notes |
|---|---:|---|
| Unit & Redis integration tests | **8 / 8 pass** | `695 ms` (`adminAuth`, `rateLimiter`, real Redis integration, `telemetry`) |
| Seeded stock | `25` | Atomic reset (no `FLUSHALL`) |
| Total burst buyers | `120` | 1 from idempotency probe + 119 via `/api/demo/spike` (chunks of 100 + 19) |
| Queued / Sold Out | `25` / `95` | Exact admission cut-off via `lua/reserveStock.lua` |
| Confirmed orders (MongoDB txns) | **`25`** | Drained asynchronously by BullMQ worker |
| Final `mongoStock` / `redisStock` | **`0` / `0`** | Exact parity |
| Oversold count | **`0`** | Zero overselling verified |
| Parallel idempotency probe (5 reqs, 5 IPs) | `1` accepted, **`4` blocked** | Same `Idempotency-Key` |
| Per-IP rate-limit probe (4 seq reqs, 1 IP) | **`1` HTTP 429** | 3 reqs / 10s sliding window |
| Burst admission wall time | `20 ms` (`6,000` req/s burst) | Short in-process loopback burst, **not** sustained external WAN throughput |
| Per-call Lua+enqueue latency | **`p50: 3 ms`**, **`p95: 4 ms`** | Loopback Redis + BullMQ enqueue (excludes async MongoDB drain) |

*Methodology caveat:* Throughput (`6,000` req/s) reflects a short loopback admission burst inside `/api/demo/spike` on a single CI runner (not sustained multi-client HTTP load over WAN or production traffic).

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
