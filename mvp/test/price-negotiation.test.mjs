import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PRICE_NEGOTIATION_ENABLED,
  DEFAULT_PRICE_TOLERANCE_PCT,
  MAX_PRICE_TOLERANCE_PCT,
  sanitizePriceNegotiation,
  loadPriceNegotiation,
  savePriceNegotiation,
  negotiateMidpointSpot,
  effectiveSpotDriftPct,
  computeSpotDriftCost,
} from "../web/src/price-negotiation.js";
import { checkSpotDrift } from "../web/src/settle-check.js";
import { fetchSpotReadings } from "../web/src/spot-methodology.js";

test("price negotiation defaults ON at 0.1% and persists cleanly", () => {
  assert.equal(DEFAULT_PRICE_NEGOTIATION_ENABLED, true);
  assert.equal(DEFAULT_PRICE_TOLERANCE_PCT, 0.1);

  const mem = new Map();
  const storage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, String(v)),
  };

  assert.deepEqual(loadPriceNegotiation(storage), { enabled: true, maxDiffPct: 0.1 });

  const saved = savePriceNegotiation({ enabled: false, maxDiffPct: 99 }, storage);
  assert.deepEqual(saved, { enabled: false, maxDiffPct: MAX_PRICE_TOLERANCE_PCT });
  assert.deepEqual(loadPriceNegotiation(storage), { enabled: false, maxDiffPct: MAX_PRICE_TOLERANCE_PCT });

  assert.deepEqual(sanitizePriceNegotiation({ enabled: true, maxDiffPct: -1 }), { enabled: true, maxDiffPct: 0 });
  assert.deepEqual(sanitizePriceNegotiation({ enabled: true, maxDiffPct: NaN }), { enabled: true, maxDiffPct: 0.1 });
});

test("negotiateMidpointSpot settles on midpoint (40002 vs 40000 -> 40001) within min tolerance", () => {
  // User's exact example: LP 40,002 vs Wallet 40,000, both allow 0.1% -> 40,001
  const exact = negotiateMidpointSpot({
    lpSpot: 40_002,
    clientSpot: 40_000,
    lpEnabled: true,
    lpMaxDiffPct: 0.1,
    clientEnabled: true,
    clientMaxDiffPct: 0.1,
  });
  assert.equal(exact.negotiated, true);
  assert.equal(exact.spot, 40_001);

  // Respects stricter side: LP 0.1%, Client 0.05%, diff = 0.08% -> rejected, falls back to lpSpot
  const stricter = negotiateMidpointSpot({
    lpSpot: 40_032,
    clientSpot: 40_000,
    lpEnabled: true,
    lpMaxDiffPct: 0.1,
    clientEnabled: true,
    clientMaxDiffPct: 0.05,
  });
  assert.equal(stricter.negotiated, false);
  assert.equal(stricter.exceededTolerance, true);
  assert.equal(stricter.spot, 40_032);

  // Out-of-tolerance spoofed price (40000 vs 35000) -> rejected safely
  const spoofed = negotiateMidpointSpot({
    lpSpot: 40_000,
    clientSpot: 35_000,
    lpEnabled: true,
    lpMaxDiffPct: 0.1,
    clientEnabled: true,
    clientMaxDiffPct: 0.1,
  });
  assert.equal(spoofed.negotiated, false);
  assert.equal(spoofed.exceededTolerance, true);
  assert.equal(spoofed.spot, 40_000);

  // Disabled on either side -> no midpoint negotiation
  const disabled = negotiateMidpointSpot({
    lpSpot: 40_002,
    clientSpot: 40_000,
    lpEnabled: true,
    clientEnabled: false,
  });
  assert.equal(disabled.negotiated, false);
  assert.equal(disabled.spot, 40_002);
});

test("effectiveSpotDriftPct enforces strict tolerance in checkSpotDrift (accepts midpoint, rejects out-of-range LP spot)", () => {
  assert.equal(effectiveSpotDriftPct({ enabled: true, maxDiffPct: 0.1 }, 2.0), 0.1);
  assert.equal(effectiveSpotDriftPct({ enabled: false, maxDiffPct: 0.1 }, 2.0), 0.1);
  assert.equal(effectiveSpotDriftPct({ enabled: true, maxDiffPct: 2.0 }, 1.5), 1.5);

  const clientSpot = 40_000;
  const maxDriftPct = effectiveSpotDriftPct({ enabled: true, maxDiffPct: 0.1 }, 2.0);
  const maxDriftOff = effectiveSpotDriftPct({ enabled: false, maxDiffPct: 0.1 }, 2.0);

  // Negotiated midpoint (40001 vs 40000 = 0.0025% <= 0.1%) is accepted cleanly.
  const neg = negotiateMidpointSpot({ lpSpot: 40_002, clientSpot, lpMaxDiffPct: 0.1, clientMaxDiffPct: 0.1 });
  assert.equal(neg.spot, 40_001);
  assert.doesNotThrow(() => checkSpotDrift("open", neg.spot, clientSpot, maxDriftPct));
  assert.doesNotThrow(() => checkSpotDrift("close", neg.spot, clientSpot, maxDriftPct));

  // Out-of-tolerance un-negotiated LP spot (40100 vs 40000 = 0.25% > 0.1%) is strictly refused whether midpoint is on or off.
  const tooFar = negotiateMidpointSpot({ lpSpot: 40_100, clientSpot, lpMaxDiffPct: 0.1, clientMaxDiffPct: 0.1 });
  assert.equal(tooFar.exceededTolerance, true);
  assert.equal(tooFar.spot, 40_100);
  assert.throws(() => checkSpotDrift("open", tooFar.spot, clientSpot, maxDriftPct), /deviates 0\.25%/);
  assert.throws(() => checkSpotDrift("close", tooFar.spot, clientSpot, maxDriftPct), /deviates 0\.25%/);
  assert.throws(() => checkSpotDrift("open", tooFar.spot, clientSpot, maxDriftOff), /deviates 0\.25%/);
});

test("computeSpotDriftCost computes implied USD/EUR cost and directional impact accurately", () => {
  // $100 position, $40,080 vs $40,000 -> 0.20% -> $0.20
  const openShortUp = computeSpotDriftCost({
    notionalFiat: 100,
    proposedSpot: 40_080,
    walletSpot: 40_000,
    side: "short",
    action: "open",
  });
  assert.ok(Math.abs(openShortUp.diffPct - 0.2) < 1e-9);
  assert.equal(openShortUp.impliedCostFiat, 0.2);
  assert.equal(openShortUp.favorable, true); // opening short at higher spot locks fewer sats

  const openLongUp = computeSpotDriftCost({
    notionalFiat: 100,
    proposedSpot: 40_080,
    walletSpot: 40_000,
    side: "long",
    action: "open",
  });
  assert.equal(openLongUp.impliedCostFiat, 0.2);
  assert.equal(openLongUp.favorable, false);

  const closeShortUp = computeSpotDriftCost({
    notionalFiat: 100,
    proposedSpot: 40_080,
    walletSpot: 40_000,
    side: "short",
    action: "close",
  });
  assert.equal(closeShortUp.impliedCostFiat, 0.2);
  assert.equal(closeShortUp.favorable, false); // closing short at higher spot pays fewer sats

  const closeLongUp = computeSpotDriftCost({
    notionalFiat: 100,
    proposedSpot: 40_080,
    walletSpot: 40_000,
    side: "long",
    action: "close",
  });
  assert.equal(closeLongUp.impliedCostFiat, 0.2);
  assert.equal(closeLongUp.favorable, true);
});

test("fetchSpotReadings drops slow straggler feeds instead of waiting for full timeoutMs", async () => {
  let abortedSignals = 0;
  const mockFetch = (url, opts) => {
    opts?.signal?.addEventListener?.("abort", () => {
      abortedSignals++;
    });
    if (url.includes("coinbase.com")) {
      return Promise.resolve({ ok: true, json: async () => ({ data: { amount: "40000" } }) });
    }
    if (url.includes("kraken.com")) {
      return Promise.resolve({ ok: true, json: async () => ({ result: { XXBTZUSD: { c: ["40010"] } } }) });
    }
    if (url.includes("bitstamp.net")) {
      return Promise.resolve({ ok: true, json: async () => ({ last: "40020" }) });
    }
    // DIA hangs forever unless aborted
    return new Promise((resolve) => {
      setTimeout(() => resolve({ ok: true, json: async () => ({ Price: 99999 }) }), 10_000);
    });
  };

  const t0 = Date.now();
  const res = await fetchSpotReadings("USD", {
    fetchFn: mockFetch,
    timeoutMs: 4_000,
    softTimeoutMs: 1_000,
    quorumCount: 3,
    quorumGraceMs: 40,
  });
  const elapsed = Date.now() - t0;

  assert.equal(res.sources, 3);
  assert.equal(res.price, 40_010); // median of 40000, 40010, 40020
  assert.ok(elapsed < 800, `expected early resolve under 800ms, got ${elapsed}ms`);
  assert.ok(abortedSignals >= 1, "expected hanging feed signal to be aborted");

  // Single fast feed + 3 slow feeds resolves shortly after softTimeoutMs (80ms)
  const oneFastFetch = (url) => {
    if (url.includes("coinbase.com")) {
      return Promise.resolve({ ok: true, json: async () => ({ data: { amount: "40050" } }) });
    }
    return new Promise(() => {});
  };
  const t1 = Date.now();
  const res2 = await fetchSpotReadings("USD", {
    fetchFn: oneFastFetch,
    timeoutMs: 4_000,
    softTimeoutMs: 80,
    quorumCount: 3,
    quorumGraceMs: 20,
  });
  const elapsed2 = Date.now() - t1;
  assert.equal(res2.sources, 1);
  assert.equal(res2.price, 40_050);
  assert.ok(elapsed2 < 800, `expected soft-timeout resolve under 800ms, got ${elapsed2}ms`);
});
