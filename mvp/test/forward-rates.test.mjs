import test from "node:test";
import assert from "node:assert/strict";
import {
  COINGLASS_FUNDING_URL,
  DERIBIT_FUNDING_URL,
  FORWARD_RATE_SOURCES,
  rate8hToDailyBps,
  dailyBpsToAprPct,
  aggregateForwardRates,
  fetchLiveForwardRates,
  priceFromBpsPerDay,
  computeP2pImpliedPricing,
} from "../web/src/forward-rates.js";

test("rate8hToDailyBps and dailyBpsToAprPct convert funding rates accurately", () => {
  assert.equal(rate8hToDailyBps(0.0001), 3);
  assert.ok(Math.abs(dailyBpsToAprPct(3) - 10.95) < 1e-9);
  assert.equal(rate8hToDailyBps(-0.0001), -3);
  assert.ok(Math.abs(dailyBpsToAprPct(-3) - -10.95) < 1e-9);
});

test("aggregateForwardRates computes median across 3, 2, 1, and 0 readings", () => {
  const three = aggregateForwardRates([
    { name: "Binance", rate8h: 0.0002 },
    { name: "Deribit", rate8h: 0.0001 },
    { name: "OKX", rate8h: 0.00008 },
  ]);
  assert.equal(three.ok, true);
  assert.equal(three.count, 3);
  assert.equal(three.rate8h, 0.0001);
  assert.equal(three.bpsPerDay, 3);
  assert.ok(Math.abs(three.aprPct - 10.95) < 1e-9);
  assert.equal(three.direction, "longs_pay");

  const two = aggregateForwardRates([
    { name: "Binance", rate8h: 0.0001 },
    { name: "OKX", rate8h: 0.0002 },
  ]);
  assert.equal(two.ok, true);
  assert.equal(two.count, 2);
  assert.ok(Math.abs(two.rate8h - 0.00015) < 1e-12);
  assert.ok(Math.abs(two.bpsPerDay - 4.5) < 1e-9);

  const neg = aggregateForwardRates([{ name: "Deribit", rate8h: -0.0001 }]);
  assert.equal(neg.ok, true);
  assert.equal(neg.direction, "shorts_pay");
  assert.equal(neg.bpsPerDay, -3);

  const empty = aggregateForwardRates([
    { name: "Bad", rate8h: NaN },
    { name: "Extreme", rate8h: 0.2 },
  ]);
  assert.equal(empty.ok, false);
  assert.equal(empty.count, 0);
});

test("fetchLiveForwardRates fetches Deribit, Binance, and OKX and tolerates partial failure", async () => {
  assert.ok(COINGLASS_FUNDING_URL.startsWith("https://"));
  assert.ok(DERIBIT_FUNDING_URL.startsWith("https://"));
  assert.equal(FORWARD_RATE_SOURCES.length, 3);

  const mockFetch = async (url) => {
    if (url.includes("deribit.com")) {
      return { ok: true, json: async () => ({ result: { funding_8h: 0.0001 } }) };
    }
    if (url.includes("binance.com")) {
      return { ok: true, json: async () => ({ lastFundingRate: "0.00012" }) };
    }
    if (url.includes("okx.com")) {
      throw new Error("timeout");
    }
    return { ok: false };
  };

  const res = await fetchLiveForwardRates({ fetchImpl: mockFetch, timeoutMs: 1000 });
  assert.equal(res.ok, true);
  assert.equal(res.count, 2);
  assert.deepEqual(res.sources.sort(), ["Binance", "Deribit"]);
  assert.ok(Math.abs(res.rate8h - 0.00011) < 1e-12);

  const corruptFetch = async () => ({
    ok: true,
    json: async () => ({ unexpected: true }),
  });
  const failRes = await fetchLiveForwardRates({ fetchImpl: corruptFetch });
  assert.equal(failRes.ok, false);
});

test("priceFromBpsPerDay and computeP2pImpliedPricing match Short yield vs Long cost", () => {
  const spot = 100_000;
  // +3 bps/day for 7 days = +21 bps => 100,210
  const forwardPrice = priceFromBpsPerDay({ side: "short", spot, bpsPerDay: 3, termDays: 7 });
  assert.equal(forwardPrice, 100_210);

  const shortPricing = computeP2pImpliedPricing({
    side: "short",
    spot,
    userPrice: forwardPrice,
    bestMarketPrice: 100_210,
    termDays: 7,
    notionalFiat: 100,
  });
  assert.equal(shortPricing.metricLabel, "Implied APR Yield");
  assert.equal(shortPricing.isCost, false);
  assert.ok(Math.abs(shortPricing.makerBpsPerDay - 3) < 1e-6);
  assert.ok(Math.abs(shortPricing.displayAprPct - 10.95) < 1e-4);
  assert.ok(Math.abs(shortPricing.counterpartyAprPct - -10.95) < 1e-4);
  assert.ok(Math.abs(shortPricing.netFiat - 0.21) < 1e-6);

  const longPricing = computeP2pImpliedPricing({
    side: "long",
    spot,
    userPrice: forwardPrice,
    bestMarketPrice: 100_210,
    termDays: 7,
    notionalFiat: 100,
  });
  assert.equal(longPricing.metricLabel, "Implied APR Cost");
  assert.equal(longPricing.isCost, true);
  assert.ok(Math.abs(longPricing.makerBpsPerDay - -3) < 1e-6);
  assert.ok(Math.abs(longPricing.displayAprPct - 10.95) < 1e-4);
  assert.ok(Math.abs(longPricing.counterpartyAprPct - 10.95) < 1e-4);
  assert.ok(Math.abs(longPricing.netFiat - -0.21) < 1e-6);

  // Backwardation edge case (-3 bps/day => entry below spot = 99,790 for 7d): Short pays cost, Long earns yield!
  const backwardPrice = priceFromBpsPerDay({ side: "long", spot, bpsPerDay: -3, termDays: 7 });
  assert.equal(backwardPrice, 99_790);

  const shortBackward = computeP2pImpliedPricing({
    side: "short",
    spot,
    userPrice: backwardPrice,
    bestMarketPrice: 100_000,
    termDays: 7,
  });
  assert.equal(shortBackward.metricLabel, "Implied APR Cost");
  assert.equal(shortBackward.isCost, true);
  assert.ok(Math.abs(shortBackward.displayAprPct - 10.95) < 1e-4);

  const longBackward = computeP2pImpliedPricing({
    side: "long",
    spot,
    userPrice: backwardPrice,
    bestMarketPrice: 100_000,
    termDays: 7,
  });
  assert.equal(longBackward.metricLabel, "Implied APR Yield");
  assert.equal(longBackward.isCost, false);
  assert.ok(Math.abs(longBackward.displayAprPct - 10.95) < 1e-4);
});
