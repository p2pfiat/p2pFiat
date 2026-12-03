/**
 * Unit tests for instant pending balance deltas across wallet tiers
 * (`mvp/web/src/pending-deltas.js`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createPendingDeltaTracker,
  formatPendingDelta,
  resolveIncomingPendingDeltas,
} from "../web/src/pending-deltas.js";

test("createPendingDeltaTracker tracks immediate deltas across multiple tiers and removes by id", () => {
  const tracker = createPendingDeltaTracker();
  const base = { stable: 10, spending: 5_000, vault: 25_000, long: 0 };

  const id1 = tracker.add({
    deltas: { vault: -10_000, spending: 10_000 },
    baseline: base,
    sticky: true,
    nowMs: 1_000,
  });
  assert.ok(id1);
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 10_000, vault: -10_000, long: 0 });

  // Concurrent second pending transaction sums cleanly
  const id2 = tracker.add({
    deltas: { spending: -2_000, stable: 1.2 },
    baseline: base,
    sticky: false,
    nowMs: 2_000,
  });
  assert.deepEqual(tracker.totals(), { stable: 1.2, spending: 8_000, vault: -10_000, long: 0 });

  assert.equal(tracker.remove(id2), true);
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 10_000, vault: -10_000, long: 0 });
});

test("reconcile clears sticky deltas per tier only when that tier's real balance moves", () => {
  const tracker = createPendingDeltaTracker({ maxTtlMs: 30 * 60_000 });
  const base = { stable: 0, spending: 5_000, vault: 25_000, long: 0 };

  tracker.add({
    deltas: { vault: -10_000, spending: 10_000 },
    baseline: base,
    sticky: true,
    nowMs: 10_000,
  });

  // Unchanged balances -> both stay pending
  tracker.reconcile({ stable: 0, spending: 5_000, vault: 25_000, long: 0 }, 15_000);
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 10_000, vault: -10_000, long: 0 });

  // Vault L1 UTXO spent (dropped to 14,700), while Spending hasn't received 1-conf + onboard yet
  tracker.reconcile({ stable: 0, spending: 5_000, vault: 14_700, long: 0 }, 20_000);
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 10_000, vault: 0, long: 0 });

  // After 1 conf + auto-onboard, Spending increases -> Spending pending delta clears too
  tracker.reconcile({ stable: 0, spending: 14_700, vault: 14_700, long: 0 }, 60_000);
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 0, vault: 0, long: 0 });
  assert.equal(tracker.size(), 0);
});

test("reconcile drops expired entries and clearAll empties tracker", () => {
  const tracker = createPendingDeltaTracker({ maxTtlMs: 5_000 });
  tracker.add({
    deltas: { vault: 15_000 },
    baseline: { stable: 0, spending: 15_000, vault: 0, long: 0 },
    sticky: true,
    nowMs: 1_000,
  });
  assert.equal(tracker.size(), 1);
  tracker.reconcile({ stable: 0, spending: 15_000, vault: 0, long: 0 }, 7_000);
  assert.equal(tracker.size(), 0);

  tracker.add({ deltas: { spending: -1_000 }, baseline: {}, sticky: false, nowMs: 8_000 });
  assert.equal(tracker.size(), 1);
  tracker.clearAll();
  assert.equal(tracker.size(), 0);
});

test("formatPendingDelta formats sats and fiat with pos/neg tones and hides dust/zero", () => {
  assert.deepEqual(formatPendingDelta("spending", 10_000), {
    tone: "pos",
    text: "pending +10,000 sats",
  });
  assert.deepEqual(formatPendingDelta("vault", -10_000), {
    tone: "neg",
    text: "pending -10,000 sats",
  });
  assert.deepEqual(formatPendingDelta("long", 5_500), {
    tone: "pos",
    text: "pending +5,500 sats",
  });
  assert.deepEqual(formatPendingDelta("stable", 5), {
    tone: "pos",
    text: "pending +$5.00",
  });
  assert.deepEqual(formatPendingDelta("stable", -4, "€"), {
    tone: "neg",
    text: "pending -€4.00",
  });
  assert.equal(formatPendingDelta("spending", 0), null);
  assert.equal(formatPendingDelta("spending", 0.4), null);
  assert.equal(formatPendingDelta("stable", 0.004), null);
});

test("upsert deduplicates by key, deletes on zero, and totals supports excludeKey", () => {
  const tracker = createPendingDeltaTracker();
  const base = { stable: 0, spending: 0, vault: 0, long: 0 };

  assert.equal(
    tracker.upsert("incoming-boarding", { deltas: { spending: 20_000 }, baseline: base, nowMs: 1_000 }),
    "incoming-boarding"
  );
  // Updating the same key replaces instead of duplicating
  tracker.upsert("incoming-boarding", { deltas: { stable: 18 }, baseline: base, nowMs: 2_000 });
  assert.equal(tracker.size(), 1);
  assert.deepEqual(tracker.totals(), { stable: 18, spending: 0, vault: 0, long: 0 });

  // Concurrent bridge transfer excludes incoming-boarding cleanly when queried
  tracker.add({ deltas: { vault: -20_000, spending: 20_000 }, baseline: base, sticky: true });
  assert.deepEqual(tracker.totals({ excludeKey: "incoming-boarding" }), {
    stable: 0,
    spending: 20_000,
    vault: -20_000,
    long: 0,
  });

  // Zeroing deletes the keyed entry
  assert.equal(tracker.upsert("incoming-boarding", { deltas: {} }), null);
  assert.equal(tracker.size(), 1);
});

test("resolveIncomingPendingDeltas routes directly to stable only when autoStabilize qualifies", () => {
  // Receive in USD open, spot $100,000, 10,000 sats = $10.00 -> directly stable, zero spending
  assert.deepEqual(
    resolveIncomingPendingDeltas({ sats: 10_000, autoStabilize: true, spotPrice: 100_000 }),
    { stable: 10 }
  );

  // Below $1.00 minimum -> falls back to spending sats
  assert.deepEqual(
    resolveIncomingPendingDeltas({ sats: 500, autoStabilize: true, spotPrice: 100_000 }),
    { spending: 500 }
  );

  // Missing spot price -> cannot compute fiat safely, falls back to spending
  assert.deepEqual(
    resolveIncomingPendingDeltas({ sats: 10_000, autoStabilize: true, spotPrice: 0 }),
    { spending: 10_000 }
  );

  // Auto-Stabilize off -> routes to spending
  assert.deepEqual(
    resolveIncomingPendingDeltas({ sats: 10_000, autoStabilize: false, spotPrice: 100_000 }),
    { spending: 10_000 }
  );
});

test("end-to-end Receive in USD pending handoff keeps spending at 0 and never doubles stable", () => {
  const tracker = createPendingDeltaTracker();
  const base = { stable: 10, spending: 0, vault: 0, long: 0 };

  // 1. Boarding detected while Receive USD is open -> shown directly on USD wallet
  const d1 = resolveIncomingPendingDeltas({ sats: 10_000, autoStabilize: true, spotPrice: 100_000 });
  tracker.upsert("incoming-boarding", { deltas: d1, baseline: base });
  assert.deepEqual(tracker.totals(), { stable: 10, spending: 0, vault: 0, long: 0 });

  // 2. Auto-onboard hands off immediately into Auto-Stabilize lock -> still $10 stable, 0 spending
  tracker.remove("incoming-boarding");
  tracker.upsert("incoming-receive", { deltas: { stable: 10 }, baseline: base });
  assert.deepEqual(tracker.totals(), { stable: 10, spending: 0, vault: 0, long: 0 });

  // 3. Position opened & refreshed -> cleared
  tracker.remove("incoming-receive");
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 0, vault: 0, long: 0 });
  assert.equal(tracker.size(), 0);
});

test("clearOnArkRefresh clears delayed SSE pending delta on live refresh even when balance equals baseline", () => {
  const tracker = createPendingDeltaTracker({ maxTtlMs: 30 * 60_000 });
  const base = { stable: 0, spending: 20_000, vault: 0, long: 0 };

  tracker.upsert("incoming-receive", {
    deltas: { spending: 10_000 },
    baseline: base,
    sticky: false,
    clearOnArkRefresh: true,
    ttlMs: 15_000,
    nowMs: 1_000,
  });

  // Offline cached refresh must NOT prematurely clear it
  tracker.reconcile(base, 2_000, { liveArkRefresh: false });
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 10_000, vault: 0, long: 0 });

  // Live Arkade refresh clears it immediately even if spending === baseline (delayed SSE bug)
  tracker.reconcile(base, 3_000, { liveArkRefresh: true });
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 0, vault: 0, long: 0 });
  assert.equal(tracker.size(), 0);
});

test("per-entry ttlMs expires short-lived entries without dropping longer ones", () => {
  const tracker = createPendingDeltaTracker({ maxTtlMs: 30 * 60_000 });
  tracker.upsert("short", { deltas: { spending: 5_000 }, ttlMs: 15_000, nowMs: 1_000 });
  tracker.upsert("long", { deltas: { vault: 25_000 }, sticky: true, ttlMs: 3 * 60_000, nowMs: 1_000 });

  tracker.reconcile({}, 20_000, { liveArkRefresh: false });
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 0, vault: 25_000, long: 0 });
  assert.equal(tracker.size(), 1);
});

test("clearWhenNoBoarding clears Vault->Spending pending leg once boarding drops back to 0", () => {
  const tracker = createPendingDeltaTracker();
  const base = { stable: 0, spending: 10_000, vault: 30_000, long: 0 };

  const id = tracker.add({
    deltas: { vault: -15_000, spending: 15_000 },
    baseline: base,
    sticky: true,
    clearWhenNoBoarding: true,
    nowMs: 1_000,
  });
  assert.ok(id);

  // Vault tx broadcast + seen as boarding -> both legs still pending
  tracker.reconcile({ stable: 0, spending: 10_000, vault: 15_000, long: 0 }, 5_000, {
    liveArkRefresh: true,
    boardingTotalSats: 15_000,
    autoOnboardInFlight: false,
  });
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 15_000, vault: 0, long: 0 });

  // While autoOnboardInFlight is still true, keep spending pending
  tracker.reconcile({ stable: 0, spending: 10_000, vault: 15_000, long: 0 }, 10_000, {
    liveArkRefresh: true,
    boardingTotalSats: 0,
    autoOnboardInFlight: true,
  });
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 15_000, vault: 0, long: 0 });

  // Boarding finished & auto-onboard done; even if user spent simultaneously (cur <= base), spending clears!
  tracker.reconcile({ stable: 0, spending: 8_000, vault: 15_000, long: 0 }, 15_000, {
    liveArkRefresh: true,
    boardingTotalSats: 0,
    autoOnboardInFlight: false,
  });
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 0, vault: 0, long: 0 });
  assert.equal(tracker.size(), 0);
});

test("updateAmount drops settled spending leg while keeping vault leg pending", () => {
  const tracker = createPendingDeltaTracker();
  const id = tracker.add({
    deltas: { spending: -20_000, vault: 20_000 },
    baseline: { stable: 0, spending: 20_000, vault: 0, long: 0 },
    sticky: true,
  });
  tracker.updateAmount(id, { spending: 0 });
  assert.deepEqual(tracker.totals(), { stable: 0, spending: 0, vault: 20_000, long: 0 });
});
