const assert = require("node:assert/strict");
const test = require("node:test");
const { TelemetryHub } = require("../lib/telemetry");

test("telemetry hub tracks queue stages, percentiles, and oversold invariant", () => {
  const hub = new TelemetryHub();
  hub.setStock(2, 2);
  hub.recordRequest(4);
  hub.recordRequest(8);
  hub.recordRequest(12);
  hub.recordStage("QUEUED", { orderId: "ORD-1" });
  hub.recordStage("PROCESSING", { orderId: "ORD-1" });
  hub.recordStage("CONFIRMED", { orderId: "ORD-1" });
  hub.recordStage("CONFIRMED", { orderId: "ORD-2" });
  hub.recordStage("DUPLICATE", { orderId: "ORD-2" });
  hub.recordStage("SOLD_OUT");

  const snap = hub.snapshot();
  assert.equal(snap.confirmed, 2);
  assert.equal(snap.oversold, 0);
  assert.equal(snap.duplicateBlocked, 1);
  assert.equal(snap.soldOut, 1);
  assert.equal(snap.avgLatencyMs, 8);
  assert.equal(snap.p50LatencyMs, 8);
  assert.equal(snap.p95LatencyMs, 12);

  // Confirming past initialStock must immediately trip the oversold detector.
  hub.recordStage("CONFIRMED", { orderId: "ORD-3" });
  assert.equal(hub.snapshot().oversold, 1);
});
