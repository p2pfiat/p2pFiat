import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PRICE_NEGOTIATION_ENABLED,
  DEFAULT_PRICE_TOLERANCE_PCT,
  MAX_PRICE_TOLERANCE_PCT,
  sanitizePriceNegotiation,
  loadPriceNegotiation,
  savePriceNegotiation,
  compareClientSpot,
  effectiveSpotDriftPct,
  computeSpotDriftCost,
} from "../web/src/price-negotiation.js";
import { checkSpotDrift } from "../web/src/settle-check.js";
import { fetchSpotReadings } from "../web/src/spot-methodology.js";

test("price check defaults ON at 2% and persists cleanly", () => {
  assert.equal(DEFAULT_PRICE_NEGOTIATION_ENABLED, true);
  assert.equal(DEFAULT_PRICE_TOLERANCE_PCT, 2.0);

  const mem = new Map();
  const storage = {
    getItem: (k) => mem.get(k) ?? null,
    setItem: (k, v) => mem.set(k, String(v)),
  };

  assert.deepEqual(loadPriceNegotiation(storage), { enabled: true, maxDiffPct: 2.0 });

  const saved = savePriceNegotiation({ enabled: false, maxDiffPct: 99 }, storage);
  assert.deepEqual(saved, { enabled: false, maxDiffPct: MAX_PRICE_TOLERANCE_PCT });
  assert.deepEqual(loadPriceNegotiation(storage), { enabled: false, maxDiffPct: MAX_PRICE_TOLERANCE_PCT });

  assert.deepEqual(sanitizePriceNegotiation({ enabled: true, maxDiffPct: -1 }), { enabled: true, maxDiffPct: 0 });
  assert.deepEqual(sanitizePriceNegotiation({ enabled: true, maxDiffPct: NaN }), { enabled: true, maxDiffPct: 2.0 });
});

test("compareClientSpot never lets the client's spot set the price", () => {
  // A client that reports its price just inside the tolerance, in its own favour, gains nothing.
  for (const clientSpot of [40_000 * 0.981, 40_000 * 1.019, 39_999, 40_001]) {
    const r = compareClientSpot({ lpSpot: 40_000, clientSpot, lpMaxDiffPct: 2, clientMaxDiffPct: 2 });
    assert.equal(r.spot, 40_000);
    assert.equal(r.checked, true);
    assert.equal(r.exceededTolerance, false);
  }

  // The stricter side's tolerance applies: diff 0.08% vs client 0.05% -> exceeded, price unchanged.
  const stricter = compareClientSpot({
    lpSpot: 40_032,
    clientSpot: 40_000,
    lpMaxDiffPct: 0.1,
    clientMaxDiffPct: 0.05,
  });
  assert.equal(stricter.exceededTolerance, true);
  assert.equal(stricter.spot, 40_032);

  // A spoofed price far away is flagged, price unchanged.
  const spoofed = compareClientSpot({ lpSpot: 40_000, clientSpot: 35_000 });
  assert.equal(spoofed.exceededTolerance, true);
  assert.equal(spoofed.spot, 40_000);

  // Disabled on either side or no client spot -> no check.
  const disabled = compareClientSpot({ lpSpot: 40_002, clientSpot: 30_000, clientEnabled: false });
  assert.equal(disabled.checked, false);
  assert.equal(disabled.exceededTolerance, false);
  assert.equal(disabled.spot, 40_002);
  assert.equal(compareClientSpot({ lpSpot: 40_000 }).checked, false);
  assert.throws(() => compareClientSpot({ lpSpot: 0, clientSpot: 1 }), /positive/);
});

test("effectiveSpotDriftPct keeps the wallet's 2% bound by default and allows a stricter one", () => {
  assert.equal(effectiveSpotDriftPct({ enabled: true, maxDiffPct: DEFAULT_PRICE_TOLERANCE_PCT }, 2.0), 2.0);
  assert.equal(effectiveSpotDriftPct({ enabled: false, maxDiffPct: 0.1 }, 2.0), 0.1);
  assert.equal(effectiveSpotDriftPct({ enabled: true, maxDiffPct: 2.0 }, 1.5), 1.5);

  const clientSpot = 40_000;
  const def = effectiveSpotDriftPct({ enabled: true, maxDiffPct: DEFAULT_PRICE_TOLERANCE_PCT }, 2.0);
  assert.doesNotThrow(() => checkSpotDrift("open", 40_400, clientSpot, def)); // 1%
  assert.throws(() => checkSpotDrift("open", 41_000, clientSpot, def), /deviates 2\.50%/);

  const strict = effectiveSpotDriftPct({ enabled: true, maxDiffPct: 0.1 }, 2.0);
  assert.throws(() => checkSpotDrift("close", 40_100, clientSpot, strict), /deviates 0\.25%/);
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

  // One fast feed + slow feeds: the soft timeout does not stop at a single reading (the LP
  // needs 2), it waits for a second feed and then stops.
  const oneFastFetch = (url) => {
    if (url.includes("coinbase.com")) {
      return Promise.resolve({ ok: true, json: async () => ({ data: { amount: "40050" } }) });
    }
    if (url.includes("kraken.com")) {
      return new Promise((resolve) =>
        setTimeout(() => resolve({ ok: true, json: async () => ({ result: { XXBTZUSD: { c: ["40060"] } } }) }), 300)
      );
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
  assert.equal(res2.sources, 2);
  assert.ok(elapsed2 >= 250, `expected to wait for the second feed, got ${elapsed2}ms`);
  assert.ok(elapsed2 < 1_500, `expected to stop soon after the second feed, got ${elapsed2}ms`);

  // A single feed only: the soft timeout keeps waiting, and the hard timeout returns that one reading.
  const onlyOne = (url) =>
    url.includes("coinbase.com")
      ? Promise.resolve({ ok: true, json: async () => ({ data: { amount: "40050" } }) })
      : new Promise(() => {});
  const t2 = Date.now();
  const res3 = await fetchSpotReadings("USD", { fetchFn: onlyOne, timeoutMs: 400, softTimeoutMs: 80, quorumGraceMs: 20 });
  assert.equal(res3.sources, 1);
  assert.ok(Date.now() - t2 >= 350, "expected to wait until the hard timeout");
});
