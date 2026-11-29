/**
 * Spot-price sources (`fetchBtcSpot` in src/crypto.mjs): the median includes DIA's BTC/USD
 * feed as a fourth source, and DIA is skipped for EUR (DIA has no public BTC/EUR feed).
 * Runs fully offline by stubbing global fetch.
 */

import assert from "node:assert/strict";

import { fetchBtcSpot } from "../src/crypto.mjs";

const realFetch = globalThis.fetch;

function stubFetch(pricesByHost, calls) {
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    const host = new URL(String(url)).host;
    const price = pricesByHost[host];
    if (price === undefined) throw new Error(`offline: ${host}`);
    const body = host.includes("diadata.org")
      ? { Symbol: "BTC", Price: price }
      : host.includes("kraken.com")
        ? { result: { XXBTZUSD: { c: [String(price)] } } }
        : host.includes("coinbase.com")
          ? { data: { amount: String(price) } }
          : { last: String(price) };
    return { json: async () => body };
  };
}

try {
  // USD: median of Kraken, Coinbase, Bitstamp, DIA = median(100000, 101000, 102000, 103000)
  {
    const calls = [];
    stubFetch(
      { "api.kraken.com": 100_000, "api.coinbase.com": 101_000, "www.bitstamp.net": 102_000, "api.diadata.org": 103_000 },
      calls
    );
    const spot = await fetchBtcSpot("USD", 1);
    assert.equal(spot.price, 101_500, "USD median includes DIA");
    assert.equal(spot.sources, 4, "four sources answered");
    assert.ok(calls.some((u) => u.includes("api.diadata.org")), "DIA was queried for USD");
    console.log("[PASS] USD spot median uses Kraken+Coinbase+Bitstamp+DIA");
  }

  // USD with DIA down: median of the three exchanges, still 3 sources
  {
    const calls = [];
    stubFetch(
      { "api.kraken.com": 100_000, "api.coinbase.com": 101_000, "www.bitstamp.net": 102_000 },
      calls
    );
    const spot = await fetchBtcSpot("USD", 1);
    assert.equal(spot.price, 101_000, "USD median without DIA");
    assert.equal(spot.sources, 3);
    console.log("[PASS] USD spot median tolerates DIA being down");
  }

  // EUR: DIA is never queried (no BTC/EUR feed), median of the three exchanges
  {
    const calls = [];
    stubFetch(
      { "api.kraken.com": 90_000, "api.coinbase.com": 91_000, "www.bitstamp.net": 92_000 },
      calls
    );
    const spot = await fetchBtcSpot("EUR", 1);
    assert.equal(spot.price, 91_000, "EUR median of three exchanges");
    assert.equal(spot.sources, 3);
    assert.ok(!calls.some((u) => u.includes("diadata.org")), "DIA is not queried for EUR");
    console.log("[PASS] EUR spot median skips DIA (USD-only feed)");
  }

  // All exchanges down: fallback price, 0 sources
  {
    stubFetch({}, []);
    const spot = await fetchBtcSpot("USD", 95_000);
    assert.equal(spot.price, 95_000, "fallback price when every source is down");
    assert.equal(spot.sources, 0);
    console.log("[PASS] fallback price when all sources are down");
  }
} finally {
  globalThis.fetch = realFetch;
}
