import { test } from "node:test";
import assert from "node:assert/strict";
import { contractEndMs, contractNames, curveOf, loadMarketRates, rateAt, rateNote, weeklyCurves } from "../web/src/market-curve.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 30, 12);
const near = (a, b, tol = 0.02) => assert.ok(Math.abs(a - b) <= tol, `${a} is not about ${b}`);
const priceFor = (apr, days, index = 48_000) => index * (1 + (apr * days) / 36_500);
const row = (name, apr, extra = {}) => ({
  instrument_name: name,
  mark_price: priceFor(apr, (contractEndMs(name) - NOW) / DAY),
  estimated_delivery_price: 48_000,
  open_interest: 50_000_000,
  ...extra,
});
const SUMMARY = [
  row("BTC-25JUN27", 3.9),
  row("BTC-26MAR27", 3.6),
  row("BTC-29JAN27", 3.5),
  { instrument_name: "BTC-PERPETUAL", mark_price: 48_010, estimated_delivery_price: 48_000, open_interest: 6e8 },
];
const memory = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) };
};

test("contract names: the last Friday of each month, and when they end", () => {
  const names = contractNames(NOW);
  assert.equal(names.length, 25);
  for (const n of ["BTC-26DEC25", "BTC-30JAN26", "BTC-25DEC26", "BTC-29JAN27", "BTC-26MAR27", "BTC-31DEC27"]) assert.ok(names.includes(n), n);
  assert.equal(contractEndMs("BTC-26MAR27"), Date.UTC(2027, 2, 26, 8));
  for (const n of ["BTC-PERPETUAL", "ETH-26MAR27", "BTC-26XXX27", undefined]) assert.equal(contractEndMs(n), null);
});

test("today's curve: yearly premium over the index, shortest term first", () => {
  const curve = curveOf(SUMMARY, NOW);
  assert.deepEqual(curve.map((p) => Math.round(p[0])), [30, 86, 177]);
  assert.deepEqual(curve.map((p) => p[1]), [3.5, 3.6, 3.9]);
});

test("today's curve leaves out what says nothing: near the end, hardly traded, absurd or broken", () => {
  const bad = [
    row("BTC-8JAN27", 3),
    row("BTC-26FEB27", 9, { open_interest: 1000 }),
    row("BTC-24SEP27", 400),
    row("BTC-31DEC27", 4, { estimated_delivery_price: 0 }),
    row("BTC-30APR27", 4, { mark_price: null }),
    null,
  ];
  assert.deepEqual(curveOf([...bad, ...SUMMARY], NOW), curveOf(SUMMARY, NOW));
  assert.deepEqual(curveOf(null, NOW), []);
});

test("rate for a term: a contract close by, interpolated between two, or the nearest one outside", () => {
  const curve = [[30, 3], [90, 4], [180, 5]];
  assert.deepEqual(rateAt(curve, 90), { apr: 4, from: [90] });
  assert.deepEqual(rateAt(curve, 92).from, [90]);
  assert.deepEqual(rateAt(curve, 135), { apr: 4.5, from: [90, 180] });
  assert.deepEqual(rateAt(curve, 7), { apr: 3, from: [30] });
  assert.deepEqual(rateAt(curve, 365), { apr: 5, from: [180] });
  assert.equal(rateAt([], 30), null);
  assert.equal(rateAt(null, 30), null);
  assert.equal(rateNote(rateAt(curve, 90), 90), "");
  assert.equal(rateNote(rateAt(curve, 135), 135), "interpolated from 3 and 6 months");
  assert.equal(rateNote(rateAt(curve, 7), 7), "shortest quote: 30 days");
  assert.equal(rateNote(rateAt(curve, 365), 365), "longest quote: 6 months");
  assert.equal(rateNote({ apr: 4, from: [12, 26] }, 14), "interpolated from 12 and 26 days");
  assert.equal(rateNote({ apr: 4, from: [26, 61] }, 45), "interpolated from 26 days and 2 months");
  assert.equal(rateNote({ apr: 4, from: [43, 73] }, 61), "interpolated from 43 days and 2 months");
  assert.equal(rateNote(null, 30), "");
});

/** Daily closes for a year in which every contract trades at `aprOf(time)`. */
function yearOf(aprOf) {
  const ticks = Array.from({ length: 366 }, (_, i) => Date.UTC(2025, 11, 30, 8) + i * DAY);
  const series = (endMs) => {
    const own = ticks.filter((t) => t + DAY < endMs && endMs - t < 280 * DAY);
    return { endMs, ticks: own, close: own.map((t) => priceFor(aprOf(t), (endMs - Math.min(t + DAY, NOW)) / DAY)) };
  };
  return {
    perp: { ticks, close: ticks.map(() => 48_000) },
    futures: contractNames(NOW).map(contractEndMs).map(series).filter((s) => s.ticks.length),
  };
}

test("history: a weekly average per term, oldest first, without gaps", () => {
  const { perp, futures } = yearOf((t) => (t < Date.UTC(2026, 6, 1) ? 2 : 5));
  const weeks = weeklyCurves(perp, futures, NOW);
  assert.equal(weeks.length, 52);
  assert.ok(weeks.every((w, i) => i === 0 || w.at > weeks[i - 1].at));
  for (const days of [30, 100, 365]) {
    near(rateAt(weeks[2].curve, days).apr, 2);
    near(rateAt(weeks[50].curve, days).apr, 5);
  }
  assert.deepEqual(weeklyCurves(null, futures, NOW), []);
});

/** Deribit's WebSocket as it answers: an error for a contract that never existed. */
function deribit({ down = false, silent = false } = {}) {
  const calls = [];
  const sockets = [];
  const { perp, futures } = yearOf(() => 3);
  const answer = ({ method, params }) => {
    calls.push(method);
    if (method === "public/get_book_summary_by_currency") return { result: SUMMARY };
    assert.equal(method, "public/get_tradingview_chart_data");
    if (params.instrument_name === "BTC-PERPETUAL") return { result: perp };
    const f = futures.find((x) => x.endMs === contractEndMs(params.instrument_name));
    return f && params.instrument_name !== "BTC-30JAN26" ? { result: f } : { error: { code: -32602, message: "Invalid params" } };
  };
  class WebSocketImpl {
    constructor(url) {
      assert.equal(url, "wss://www.deribit.com/ws/api/v2");
      sockets.push(this);
      this.open = true;
      setImmediate(() => (down ? this.onerror?.() : this.onopen()));
    }
    send(text) {
      const { id, ...req } = JSON.parse(text);
      if (!silent) setImmediate(() => this.onmessage({ data: JSON.stringify({ jsonrpc: "2.0", id, ...answer(req) }) }));
    }
    close() {
      this.open = false;
    }
  }
  return { WebSocketImpl, calls, sockets };
}

test("loading: today first, then the history, over one connection; then from the cache", async () => {
  const { WebSocketImpl, calls, sockets } = deribit();
  const storage = memory();
  let first = null;
  const rates = await loadMarketRates({ WebSocketImpl, storage, nowMs: NOW, onToday: (r) => (first ??= { r, calls: calls.length }) });
  assert.equal(first.calls, 1);
  assert.equal(first.r.today.length, 3);
  assert.equal(first.r.weeks.length, 0);
  assert.equal(rates.weeks.length, 52);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0].open, false, "the connection is closed");

  const n = calls.length;
  assert.deepEqual(await loadMarketRates({ WebSocketImpl, storage, nowMs: NOW + 60_000 }), rates);
  assert.equal(sockets.length, 1, "nothing is fetched again within minutes");
  await loadMarketRates({ WebSocketImpl, storage, nowMs: NOW + 3_600_000 });
  assert.equal(calls.length, n + 1, "after an hour only today's rates");
});

test("no made-up rate: without Deribit there is none, and an old one is not shown as today's", async () => {
  class Refused {
    constructor() {
      throw new Error("blocked");
    }
  }
  class ClosesAtOnce extends deribit().WebSocketImpl {
    send() {
      throw new Error("closed");
    }
  }
  for (const WebSocketImpl of [ClosesAtOnce, deribit({ down: true }).WebSocketImpl, deribit({ silent: true }).WebSocketImpl, Refused]) {
    const storage = memory();
    assert.deepEqual(await loadMarketRates({ WebSocketImpl, storage, nowMs: NOW, timeoutMs: 50 }), { today: null, weeks: [] });
    await loadMarketRates({ WebSocketImpl: deribit().WebSocketImpl, storage, nowMs: NOW });
    const later = await loadMarketRates({ WebSocketImpl, storage, nowMs: NOW + DAY, timeoutMs: 50 });
    assert.equal(later.today, null);
    assert.equal(later.weeks.length, 52, "the past stays the past");
  }
});

test("a broken cache or a full storage does no harm", async () => {
  for (const text of ["{", "null", '{"today":[["x"]],"todayAt":1e18,"weeks":[{"at":1}],"weeksAt":1e18}']) {
    const rates = await loadMarketRates({ WebSocketImpl: deribit().WebSocketImpl, storage: { getItem: () => text, setItem: () => { throw new Error("full"); } }, nowMs: NOW });
    assert.equal(rates.today.length, 3);
    assert.equal(rates.weeks.length, 52);
  }
});
