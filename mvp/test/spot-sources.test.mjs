/**
 * Spot-price sources (`fetchBtcSpot` in src/crypto.mjs): the median includes DIA's BTC/USD
 * feed — directly for USD, and for EUR converted (usd ÷ usd-per-eur) with the median of the
 * exchanges' EUR/USD pairs, but only when at least 3 of them agree within 1%.
 * Runs fully offline by stubbing global fetch.
 */

import assert from "node:assert/strict";

import { fetchBtcSpot } from "../src/crypto.mjs";

import { PUBLIC_SPOT_FEEDS, parseFeedSpot } from "../web/src/autoroll.js";

const realFetch = globalThis.fetch;

// routes: map of url-substring -> price. Bodies are shaped per endpoint.
function stubFetch(routes, calls) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    calls.push(u);
    const hit = Object.entries(routes).find(([frag]) => u.includes(frag));
    if (!hit) throw new Error(`offline: ${u}`);
    const price = hit[1];
    let body;
    if (u.includes("api.kraken.com")) {
      body = { result: { PAIR: { c: [String(price)] } } };
    } else if (u.includes("api.coinbase.com")) {
      body = { data: { amount: String(price) } };
    } else if (u.includes("www.bitstamp.net")) {
      body = { last: String(price) };
    } else {
      body = { Symbol: "BTC", Price: price };
    }
    return { json: async () => body };
  };
}

try {
  // USD: median of Kraken, Coinbase, Bitstamp, DIA = median(100000, 101000, 102000, 103000)
  {
    const calls = [];
    stubFetch(
      { "pair=XBTUSD": 100_000, "prices/BTC-USD": 101_000, "ticker/btcusd": 102_000, "api.diadata.org": 103_000 },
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
    stubFetch({ "pair=XBTUSD": 100_000, "prices/BTC-USD": 101_000, "ticker/btcusd": 102_000 }, []);
    const spot = await fetchBtcSpot("USD", 1);
    assert.equal(spot.price, 101_000, "USD median without DIA");
    assert.equal(spot.sources, 3);
    console.log("[PASS] USD spot median tolerates DIA being down");
  }

  // EUR with 3 agreeing FX feeds: DIA's USD quote is cross-converted (usd / usd-per-eur)
  // and joins the median. The FX pairs quote USD per EUR (~1.09), so DIA EUR = 100000/1.09.
  {
    const calls = [];
    stubFetch(
      {
        "pair=XBTEUR": 90_000,
        "prices/BTC-EUR": 91_000,
        "ticker/btceur": 92_000,
        "api.diadata.org": 100_000,
        "pair=ZEURZUSD": 1.085,
        "prices/EUR-USD": 1.09,
        "ticker/eurusd": 1.095,
      },
      calls
    );
    const spot = await fetchBtcSpot("EUR", 1);
    const expected = Math.round((91_000 + 100_000 / 1.09) / 2);
    assert.equal(spot.price, expected, "EUR median includes DIA cross-converted by dividing by usd-per-eur");
    assert.equal(spot.sources, 4, "DIA joined the EUR median via the FX cross rate");
    assert.ok(calls.some((u) => u.includes("pair=ZEURZUSD")), "EUR/USD FX feeds were queried");
    console.log("[PASS] EUR spot median includes DIA via median USD-per-EUR rate (divide, 3 FX feeds)");
  }

  // One exchange + DIA only: the median cannot hide an inverted rate.
  // kraken BTC-EUR 54849, DIA USD 100000, FX 1.085/1.09/1.095 -> rate 1.09 -> DIA EUR 100000/1.09.
  // (Multiplying instead of dividing would give a different median.)
  {
    stubFetch(
      {
        "pair=XBTEUR": 54_849,
        "api.diadata.org": 100_000,
        "pair=ZEURZUSD": 1.085,
        "prices/EUR-USD": 1.09,
        "ticker/eurusd": 1.095,
      },
      []
    );
    const spot = await fetchBtcSpot("EUR", 1);
    assert.equal(spot.sources, 2);
    assert.equal(spot.price, Math.round((54_849 + 100_000 / 1.09) / 2), "single-exchange EUR price proves the division");
    console.log("[PASS] EUR conversion divides by the FX rate (single-exchange case catches inversion)");
  }

  // EUR with only 2 FX feeds: no reliable cross rate, DIA is skipped
  {
    stubFetch(
      {
        "pair=XBTEUR": 90_000,
        "prices/BTC-EUR": 91_000,
        "ticker/btceur": 92_000,
        "api.diadata.org": 100_000,
        "pair=ZEURZUSD": 1.085,
        "prices/EUR-USD": 1.09,
      },
      []
    );
    const spot = await fetchBtcSpot("EUR", 1);
    assert.equal(spot.price, 91_000, "EUR median of three exchanges");
    assert.equal(spot.sources, 3, "DIA not converted with fewer than 3 FX feeds");
    console.log("[PASS] EUR skips DIA when fewer than 3 EUR/USD feeds answer");
  }

  // EUR with an outlier FX feed (2.0): only 2 agree within 1% -> no cross rate -> DIA skipped
  {
    stubFetch(
      {
        "pair=XBTEUR": 90_000,
        "prices/BTC-EUR": 91_000,
        "ticker/btceur": 92_000,
        "api.diadata.org": 100_000,
        "pair=ZEURZUSD": 1.085,
        "prices/EUR-USD": 1.09,
        "ticker/eurusd": 2.0,
      },
      []
    );
    const spot = await fetchBtcSpot("EUR", 1);
    assert.equal(spot.sources, 3, "outlier FX feed leaves fewer than 3 agreeing feeds");
    console.log("[PASS] EUR cross rate rejects an outlier FX feed (needs 3 agreeing)");
  }

  // All exchanges down: fallback price, 0 sources
  {
    stubFetch({}, []);
    const spot = await fetchBtcSpot("USD", 95_000);
    assert.equal(spot.price, 95_000, "fallback price when every source is down");
    assert.equal(spot.sources, 0);
    console.log("[PASS] fallback price when all sources are down");
  }

  // Web auto-roll guard feeds: DIA is present, USD-only, and parses its response
  {
    const dia = PUBLIC_SPOT_FEEDS.find((f) => f.name === "DIA");
    assert.ok(dia, "DIA is in PUBLIC_SPOT_FEEDS");
    assert.ok(dia.url("USD").includes("api.diadata.org"), "DIA serves USD");
    assert.equal(dia.url("EUR"), null, "DIA has no EUR pair and is skipped for EUR");
    assert.equal(parseFeedSpot(dia, { Symbol: "BTC", Price: 97_123.4 }, "USD"), 97_123.4);
    assert.equal(parseFeedSpot(dia, { Symbol: "BTC" }, "USD"), 0, "missing Price is unusable");
    console.log("[PASS] auto-roll guard PUBLIC_SPOT_FEEDS includes DIA (USD only)");
  }
} finally {
  globalThis.fetch = realFetch;
}
