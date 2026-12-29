// In-process telemetry store + SSE fan-out for live dashboard updates.
// Tracks rolling RPS, latency percentiles (p50/p95/avg), queue stage counts,
// duplicate idempotency blocks, rate-limited 429s, and the live oversold invariant.

const MAX_LATENCY_SAMPLES = 500;
const RPS_WINDOW_MS = 1000;
const MAX_RECENT_EVENTS = 40;

class TelemetryHub {
  constructor() {
    this.clients = new Set();
    this.resetCounters();
  }

  resetCounters() {
    this.counters = {
      totalRequests: 0,
      queued: 0,
      processing: 0,
      confirmed: 0,
      soldOut: 0,
      duplicateBlocked: 0,
      rateLimited: 0,
      failed: 0,
      oversold: 0,
    };
    this.latencies = [];
    this.timestamps = [];
    this.recentEvents = [];
    this.currentStock = 0;
    this.initialStock = 0;
  }

  setStock(currentStock, initialStock) {
    this.currentStock = currentStock;
    if (typeof initialStock === "number") {
      this.initialStock = initialStock;
    }
    this.recomputeOversold();
  }

  recomputeOversold() {
    if (this.initialStock > 0) {
      this.counters.oversold = Math.max(0, this.counters.confirmed - this.initialStock);
    } else {
      this.counters.oversold = 0;
    }
  }

  recordRequest(latencyMs) {
    const now = Date.now();
    this.counters.totalRequests += 1;
    this.timestamps.push(now);
    const cutoff = now - RPS_WINDOW_MS;
    while (this.timestamps.length > 0 && this.timestamps[0] < cutoff) {
      this.timestamps.shift();
    }
    if (typeof latencyMs === "number" && Number.isFinite(latencyMs)) {
      this.latencies.push(latencyMs);
      if (this.latencies.length > MAX_LATENCY_SAMPLES) {
        this.latencies.shift();
      }
    }
  }

  recordStage(stage, payload = {}) {
    switch (stage) {
      case "QUEUED":
        this.counters.queued += 1;
        break;
      case "PROCESSING":
        this.counters.processing += 1;
        break;
      case "CONFIRMED":
        this.counters.confirmed += 1;
        this.recomputeOversold();
        break;
      case "SOLD_OUT":
        this.counters.soldOut += 1;
        break;
      case "DUPLICATE":
        this.counters.duplicateBlocked += 1;
        break;
      case "RATE_LIMITED":
        this.counters.rateLimited += 1;
        break;
      case "FAILED":
        this.counters.failed += 1;
        break;
      default:
        break;
    }
    const event = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      stage,
      timestamp: new Date().toISOString(),
      ...payload,
    };
    this.recentEvents.unshift(event);
    if (this.recentEvents.length > MAX_RECENT_EVENTS) {
      this.recentEvents.pop();
    }
    this.broadcast("order_stage", event);
    this.broadcast("telemetry", this.snapshot());
  }

  snapshot() {
    const now = Date.now();
    const cutoff = now - RPS_WINDOW_MS;
    while (this.timestamps.length > 0 && this.timestamps[0] < cutoff) {
      this.timestamps.shift();
    }
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const avg = sorted.length
      ? sorted.reduce((acc, v) => acc + v, 0) / sorted.length
      : 0;
    const percentile = (p) => {
      if (!sorted.length) return 0;
      const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
      return sorted[idx];
    };
    const p50 = percentile(0.5);
    const p95 = percentile(0.95);
    return {
      ...this.counters,
      rps: this.timestamps.length,
      avgLatencyMs: Number(avg.toFixed(2)),
      p50LatencyMs: Number(p50.toFixed(2)),
      p95LatencyMs: Number(p95.toFixed(2)),
      currentStock: this.currentStock,
      initialStock: this.initialStock,
      recentEvents: this.recentEvents.slice(0, 18),
    };
  }

  attach(req, res) {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    if (typeof res.flushHeaders === "function") res.flushHeaders();

    res.write(`event: snapshot\ndata: ${JSON.stringify(this.snapshot())}\n\n`);
    this.clients.add(res);

    const heartbeat = setInterval(() => {
      try {
        res.write(": ping\n\n");
      } catch {
        clearInterval(heartbeat);
        this.clients.delete(res);
      }
    }, 15000);

    req.on("close", () => {
      clearInterval(heartbeat);
      this.clients.delete(res);
    });
  }

  broadcast(eventName, data) {
    if (this.clients.size === 0) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of this.clients) {
      try {
        res.write(frame);
      } catch {
        this.clients.delete(res);
      }
    }
  }
}

const telemetry = new TelemetryHub();

module.exports = { TelemetryHub, telemetry };
