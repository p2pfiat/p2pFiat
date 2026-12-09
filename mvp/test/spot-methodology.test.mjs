/**
 * Unit tests for unified LP & Web App spot-price methodology (`mvp/web/src/spot-methodology.js`):
 *  - Identical BTC/USD feed set (Coinbase, Kraken, Bitstamp, DIA) across LP and Web App.
 *  - Aligned BTC/EUR methodology: Bitvavo + Coinbase + Kraken + DIA (via 3-feed EUR/USD median),
 *    while browser mode skips non-CORS Bitstamp `btceur` and server/LP mode includes it.
 *  - >5% outlier filtering for both spot tracker and fetched spot readings.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { fetchBtcSpot } from "../src/crypto.mjs";
import {
  aggregateSpotPrices,
  fetchSpotReadings,
  filterSpotOutliers,
  PUBLIC_SPOT_FEEDS,
} from "../web/src/spot-methodology.js";
import { createLiveSpotTracker, streamPublicSpotFeeds } from "../web/src/live-spot.js";

function makeStubFetch(routes, calls = []) {
  return async (url) => {
    const u = String(url);
    calls.push(u);
    const hit = Object.entries(routes).find(([frag]) => u.includes(frag));
    if (!hit) return { ok: false, status: 404, async json() { return {}; } };
    const price = hit[1];
    let body;
    if (u.includes("api.kraken.com")) {
      body = { result: { PAIR: { c: [String(price)] } } };
    } else if (u.includes("api.coinbase.com")) {
      body = { data: { amount: String(price) } };
    } else if (u.includes("www.bitstamp.net")) {
      body = { last: String(price) };
    } else if (u.includes("api.bitvavo.com")) {
      body = { market: "BTC-EUR", price: String(price) };
    } else {
      body = { Symbol: "BTC", Price: price };
    }
    return { ok: true, status: 200, async json() { return body; } };
  };
}

test("filterSpotOutliers & aggregateSpotPrices drop >5% outliers when >=3 readings exist", () => {
  assert.deepEqual(filterSpotOutliers([95_000, 950_000]), [95_000, 950_000]);
  assert.deepEqual(filterSpotOutliers([95_000, 95_200, 950_000]), [95_000, 95_200]);
  assert.deepEqual(filterSpotOutliers([9_500, 95_000, 95_200, 95_400]), [95_000, 95_200, 95_400]);

  const clean = aggregateSpotPrices([95_000, 95_100, 95_200, 95_300]);
  assert.equal(clean.droppedCount, 0);
  assert.equal(clean.price, 95_150);

  const spiked = aggregateSpotPrices([95_000, 95_100, 95_200, 9_500_000]);
  assert.equal(spiked.droppedCount, 1);
  assert.equal(spiked.price, 95_100);
});

test("LP and Web App produce identical BTC/USD spot from the same 4 feeds", async () => {
  const realFetch = globalThis.fetch;
  const routes = {
    "prices/BTC-USD": 96_000,
    "pair=XBTUSD": 96_100,
    "ticker/btcusd": 96_200,
    "api.diadata.org": 96_300,
  };
  try {
    const lpCalls = [];
    globalThis.fetch = makeStubFetch(routes, lpCalls);
    const lpSpot = await fetchBtcSpot("USD", 1);

    const webCalls = [];
    const webSpot = await fetchSpotReadings("USD", {
      browserOnly: true,
      fetchFn: makeStubFetch(routes, webCalls),
    });

    assert.equal(lpSpot.sources, 4);
    assert.equal(webSpot.sources, 4);
    assert.equal(webSpot.price, lpSpot.price);
    assert.equal(webSpot.price, 96_150);
    assert.equal(PUBLIC_SPOT_FEEDS.find((f) => f.name === "Bitstamp").url("USD"), "https://www.bitstamp.net/api/v2/ticker/btcusd/");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("BTC/EUR adds Bitvavo + DIA cross-rate in browser without calling non-CORS Bitstamp btceur", async () => {
  const realFetch = globalThis.fetch;
  const routes = {
    "prices/BTC-EUR": 88_000,
    "pair=XBTEUR": 88_100,
    "api.bitvavo.com": 88_200,
    "ticker/btceur": 88_300, // LP/server only (no browser CORS)
    "api.diadata.org": 96_000,
    "pair=ZEURZUSD": 1.09,
    "prices/EUR-USD": 1.09,
    "ticker/eurusd": 1.09,
  };
  try {
    const webCalls = [];
    const webSpot = await fetchSpotReadings("EUR", {
      browserOnly: true,
      fetchFn: makeStubFetch(routes, webCalls),
    });

    assert.ok(!webCalls.some((u) => u.includes("ticker/btceur")), "browser mode must skip non-CORS bitstamp btceur");
    assert.equal(webSpot.sources, 4, "Coinbase + Kraken + Bitvavo + DIA cross-converted");
    const names = webSpot.readings.map((r) => r.name).sort();
    assert.deepEqual(names, ["Bitvavo", "Coinbase", "DIA", "Kraken"]);

    const lpCalls = [];
    globalThis.fetch = makeStubFetch(routes, lpCalls);
    const lpSpot = await fetchBtcSpot("EUR", 1);
    assert.ok(lpCalls.some((u) => u.includes("ticker/btceur")), "LP server mode includes bitstamp btceur");
    assert.equal(lpSpot.sources, 5, "Kraken + Coinbase + Bitstamp + Bitvavo + DIA");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("streamPublicSpotFeeds('EUR') emits direct CORS feeds and cross-converted DIA EUR", async () => {
  const seen = [];
  const fetchFn = makeStubFetch({
    "prices/BTC-EUR": 88_000,
    "pair=XBTEUR": 88_100,
    "api.bitvavo.com": 88_200,
    "api.diadata.org": 95_920,
    "pair=ZEURZUSD": 1.09,
    "prices/EUR-USD": 1.09,
    "ticker/eurusd": 1.09,
  });

  const all = await streamPublicSpotFeeds("EUR", {
    fetchFn,
    onPrice: (item) => seen.push(item),
  });

  assert.equal(all.length, 4);
  assert.equal(seen.length, 4);
  const dia = all.find((x) => x.name === "DIA");
  assert.ok(dia && Math.round(dia.price) === 88_000);
});

test("createLiveSpotTracker: an own median of the Nostracles' exchanges, a non-source outlier left out", () => {
  const tracker = createLiveSpotTracker();
  const t0 = 1_796_400_000_000;
  tracker.recordPublic({ name: "Coinbase", currency: "USD", price: 95_000 }, t0);
  tracker.recordPublic({ name: "Kraken", currency: "USD", price: 95_200 }, t0);
  tracker.recordPublic({ name: "Bitstamp", currency: "USD", price: 95_400 }, t0);
  const res = tracker.recordPublic({ name: "Glitched", currency: "USD", price: 950_000 }, t0);
  assert.equal(res.source, "own");
  assert.equal(res.price, 95_200);
  assert.equal(res.count, 3);
});
