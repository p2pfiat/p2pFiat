/**
 * Unit tests for instant pending balance deltas across wallet tiers
 * (`mvp/web/src/pending-deltas.js`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createPendingDeltaTracker, formatPendingDelta } from "../web/src/pending-deltas.js";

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
