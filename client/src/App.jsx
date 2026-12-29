import { useEffect, useState } from "react";
import {
  Activity,
  CopyCheck,
  Flame,
  RotateCcw,
  ShieldCheck,
  ShoppingBag,
  Zap,
} from "lucide-react";

const API_BASE = (import.meta.env.VITE_API_URL || "http://localhost:5000/api").replace(/\/$/, "");

export default function App() {
  const [product, setProduct] = useState(null);
  const [telemetry, setTelemetry] = useState({
    rps: 0,
    avgLatencyMs: 0,
    p50LatencyMs: 0,
    p95LatencyMs: 0,
    queued: 0,
    processing: 0,
    confirmed: 0,
    soldOut: 0,
    duplicateBlocked: 0,
    rateLimited: 0,
    failed: 0,
    oversold: 0,
    currentStock: 0,
    initialStock: 25,
    recentEvents: [],
  });
  const [connected, setConnected] = useState(false);
  const [burstSize, setBurstSize] = useState(50);
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState("Ready. Trigger a spike or double-click retry demo.");

  useEffect(() => {
    fetch(`${API_BASE}/products/primary`)
      .then((res) => res.json())
      .then((data) => {
        if (data && data._id) setProduct(data);
      })
      .catch(() => {});

    const es = new EventSource(`${API_BASE}/events`);
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    es.addEventListener("snapshot", (ev) => {
      try {
        setTelemetry(JSON.parse(ev.data));
      } catch {
        // ignore malformed frame
      }
    });
    es.addEventListener("telemetry", (ev) => {
      try {
        setTelemetry(JSON.parse(ev.data));
      } catch {
        // ignore malformed frame
      }
    });
    es.addEventListener("stock", (ev) => {
      try {
        const s = JSON.parse(ev.data);
        setProduct((prev) =>
          prev ? { ...prev, stock: s.stock, redisStock: s.stock, initialStock: s.initialStock } : prev
        );
      } catch {
        // ignore malformed frame
      }
    });
    return () => es.close();
  }, []);

  const initialStock = telemetry.initialStock || product?.initialStock || 25;
  const remainingStock = telemetry.currentStock ?? product?.redisStock ?? product?.stock ?? 0;
  const pct = Math.max(0, Math.min(100, (remainingStock / Math.max(initialStock, 1)) * 100));

  async function buyOne() {
    if (!product) return;
    setBusy(true);
    try {
      const key = `buy-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const res = await fetch(`${API_BASE}/orders`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key },
        body: JSON.stringify({ productId: product._id, quantity: 1, buyerId: "ui-buyer" }),
      });
      const body = await res.json();
      setStatusMessage(
        res.status === 202
          ? `Queued ${body.orderId} (${body.latencyMs} ms) — remaining: ${body.remainingStock}`
          : `${body.status || res.status}: ${body.error || body.message}`
      );
    } finally {
      setBusy(false);
    }
  }

  async function runSpike() {
    setBusy(true);
    setStatusMessage(`Launching ${burstSize} concurrent Redis-Lua buyers into BullMQ...`);
    try {
      const res = await fetch(`${API_BASE}/demo/spike`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ burstSize }),
      });
      const body = await res.json();
      setStatusMessage(
        `Spike (${body.burstSize} concurrent in ${body.elapsedMs} ms): ${body.queued} queued, ${body.soldOut} sold out, ${body.oversold} oversold (p95 ${body.p95Ms} ms)`
      );
    } finally {
      setBusy(false);
    }
  }

  async function runIdempotencyDemo() {
    if (!product) return;
    setBusy(true);
    const sharedKey = `demo-idem-${Date.now()}`;
    try {
      const responses = await Promise.all([
        fetch(`${API_BASE}/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": sharedKey },
          body: JSON.stringify({ productId: product._id, quantity: 1, buyerId: "double-clicker" }),
        }).then(async (r) => ({ status: r.status, body: await r.json() })),
        fetch(`${API_BASE}/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Idempotency-Key": sharedKey },
          body: JSON.stringify({ productId: product._id, quantity: 1, buyerId: "double-clicker" }),
        }).then(async (r) => ({ status: r.status, body: await r.json() })),
      ]);
      const accepted = responses.filter((r) => r.status === 202).length;
      const blocked = responses.filter((r) => r.body && r.body.duplicate).length;
      setStatusMessage(
        `Double-click retry (${sharedKey.slice(0, 18)}…): ${accepted} queued, ${blocked} blocked by idempotency key (0 extra charge).`
      );
    } finally {
      setBusy(false);
    }
  }

  async function resetDemo() {
    setBusy(true);
    try {
      const res = await fetch(`${API_BASE}/demo/reset`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stock: 25 }),
      });
      const body = await res.json();
      setStatusMessage(`Demo reset: ${body.stock} units loaded atomically into MongoDB + Redis (no FLUSHALL).`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="app-shell">
      <header className="top-header">
        <div className="brand-row">
          <span className="brand-badge">GRiD v2</span>
          <h1>Flash Sale Engine</h1>
        </div>
        <div className="status-pills">
          <span className={`pill ${connected ? "live" : "danger"}`}>
            <span className="dot" />
            {connected ? "SSE Live Stream" : "Reconnecting"}
          </span>
          <span className={`pill ${telemetry.oversold === 0 ? "live" : "danger"}`}>
            <ShieldCheck size={14} />
            {telemetry.oversold} Oversold
          </span>
        </div>
      </header>

      <section className="telemetry-bar" aria-label="Live Telemetry">
        <div className="metric-card">
          <div className="metric-label">Live RPS</div>
          <div className="metric-value blue">{telemetry.rps}</div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Avg / p95 Latency</div>
          <div className="metric-value">
            {telemetry.avgLatencyMs}
            <span style={{ fontSize: "0.85rem", color: "#93a4c3" }}> / {telemetry.p95LatencyMs} ms</span>
          </div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Confirmed Orders</div>
          <div className="metric-value emerald">{telemetry.confirmed}</div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Oversold Count</div>
          <div className={`metric-value ${telemetry.oversold === 0 ? "emerald" : "rose"}`}>
            {telemetry.oversold}
          </div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Idempotency Blocks</div>
          <div className="metric-value violet">{telemetry.duplicateBlocked}</div>
        </div>
        <div className="metric-card">
          <div className="metric-label">Rate Limited (429)</div>
          <div className="metric-value amber">{telemetry.rateLimited}</div>
        </div>
      </section>

      <main className="grid-main">
        <section className="panel">
          <h2>
            <ShoppingBag size={18} />
            {product?.name || "Loading active flash drop..."}
          </h2>
          <div className="price-row">
            <span className="flash-price">₹{(product?.flashPrice ?? 34999).toLocaleString("en-IN")}</span>
            <span className="orig-price">₹{(product?.price ?? 59999).toLocaleString("en-IN")}</span>
            <span className="discount-tag">42% OFF</span>
          </div>

          <div className="stock-header">
            <span style={{ color: "#93a4c3", fontSize: "0.88rem" }}>Atomic Redis Inventory</span>
            <strong style={{ fontSize: "1.1rem" }}>
              {remainingStock} / {initialStock} units left
            </strong>
          </div>
          <div className="progress-track">
            <div
              className={`progress-fill ${pct < 25 ? "low" : ""}`}
              style={{ width: `${pct}%` }}
            />
          </div>

          <div className="burst-selector">
            <span>Spike burst:</span>
            {[25, 50, 100].map((n) => (
              <button
                key={n}
                type="button"
                className={burstSize === n ? "active" : ""}
                onClick={() => setBurstSize(n)}
              >
                {n} buyers
              </button>
            ))}
          </div>

          <div className="controls-grid">
            <button type="button" className="btn-primary" disabled={busy || remainingStock <= 0} onClick={buyOne}>
              <Zap size={16} /> Buy 1 Unit
            </button>
            <button type="button" className="btn-spike" disabled={busy} onClick={runSpike}>
              <Flame size={16} /> Simulate {burstSize}× Spike
            </button>
            <button type="button" className="btn-idem" disabled={busy} onClick={runIdempotencyDemo}>
              <CopyCheck size={16} /> Double-Click Idempotency
            </button>
            <button type="button" className="btn-ghost" disabled={busy} onClick={resetDemo}>
              <RotateCcw size={16} /> Reset Stock (25)
            </button>
          </div>

          <div className="banner" role="status">
            {statusMessage}
          </div>
        </section>

        <section className="panel">
          <h2>
            <Activity size={18} />
            Live Queue Stage Tracker
          </h2>
          <div className="stage-pipeline">
            <div className="stage-box">
              <span>Queued</span>
              <strong style={{ color: "#60a5fa" }}>{telemetry.queued}</strong>
            </div>
            <div className="stage-box">
              <span>Processing</span>
              <strong style={{ color: "#f59e0b" }}>{telemetry.processing}</strong>
            </div>
            <div className="stage-box">
              <span>Confirmed</span>
              <strong style={{ color: "#10b981" }}>{telemetry.confirmed}</strong>
            </div>
            <div className="stage-box">
              <span>Sold Out</span>
              <strong style={{ color: "#f43f5e" }}>{telemetry.soldOut}</strong>
            </div>
          </div>

          <div className="event-feed">
            {telemetry.recentEvents.length === 0 ? (
              <div style={{ color: "#93a4c3", fontSize: "0.85rem", padding: "12px 0" }}>
                No orders yet — fire a concurrent spike to watch Redis Lua → BullMQ → MongoDB transactions in real time.
              </div>
            ) : (
              telemetry.recentEvents.map((ev) => (
                <div key={ev.id} className="event-row">
                  <span className={`badge ${ev.stage}`}>{ev.stage}</span>
                  <span>{ev.orderId || ev.clientIp || "event"}</span>
                  <span style={{ color: "#93a4c3" }}>
                    {typeof ev.latencyMs === "number" ? `${ev.latencyMs}ms` : ""}
                  </span>
                </div>
              ))
            )}
          </div>
        </section>
      </main>
    </div>
  );
}
