/** The 2x Long BTC payoff chart (`web/src/long-payoff.js`) and the guard feeds per currency. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { axisLabels, compactFiat, fiatMultiple, layoutLabels, payoffScale, satsMultiple } from "../web/src/long-payoff.js";
import { PUBLIC_SPOT_FEEDS, spotFeedsFor } from "../web/src/autoroll.js";

const E = 59_943;
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} != ${b}`);

test("sats and fiat multiples of the payout", () => {
  near(satsMultiple(E / 2, E), 0);
  near(satsMultiple(E, E), 1);
  near(satsMultiple(2 * E, E), 1.5);
  assert.equal(satsMultiple(E / 4, E), 0, "never negative");
  assert.equal(satsMultiple(0, E), 0);
  near(fiatMultiple(E / 2, E), 0);
  near(fiatMultiple(E, E), 1);
  near(fiatMultiple(2 * E, E), 3);
  // 0.01 BTC of margin: 1.5x the sats at double the price
  const margin = 0.01 * E;
  near(margin * fiatMultiple(2 * E, E), 1.5 * 0.01 * 2 * E, 1e-6);
  near(margin * fiatMultiple(44_957, E), satsMultiple(44_957, E) * 0.01 * 44_957, 1e-6);
});

test("each view draws its own curve within the chart", () => {
  const base = { entry: E, maxPrice: 2 * E, yBottom: 78, yTop: 10 };
  const btc = payoffScale({ mode: "btc", ...base });
  const fiat = payoffScale({ mode: "fiat", ...base });
  assert.equal(btc.max, 2);
  near(fiat.max, 3);
  near(btc.toY(1), 44);
  near(fiat.toY(fiat.multAt(2 * E)), 10);
  near(fiat.toY(fiat.multAt(E / 2)), 78);
  const pts = fiat.points(E / 2, 2 * E, (p) => p / 1000, 8).map((s) => s.split(",").map(Number));
  assert.equal(pts.length, 9);
  for (const [, y] of pts) assert.ok(y >= 10 && y <= 78);
  // the fiat payoff is a straight line in the price
  const steps = pts.slice(1).map(([, y], i) => pts[i][1] - y);
  for (const d of steps) near(d, steps[0], 0.11);
});

test("axis labels: amounts with a position, multiples without", () => {
  const base = { entry: E, maxPrice: 2 * E, yBottom: 78, yTop: 10 };
  const fiat = payoffScale({ mode: "fiat", ...base });
  const texts = (ls) => Object.fromEntries(ls.map((l) => [l.key, l.text]));
  assert.deepEqual(texts(axisLabels({ mode: "fiat", scale: fiat, marginFiat: 599.43 })), { "0x": "$0", "1x": "$599", "15x": "$1.8k", "2x": "$1.2k" });
  assert.deepEqual(texts(axisLabels({ mode: "fiat", scale: fiat })), { "0x": "0×", "1x": "1×", "15x": "3×", "2x": "2×" });
  const btc = payoffScale({ mode: "btc", ...base });
  assert.deepEqual(texts(axisLabels({ mode: "btc", scale: btc, marginFiat: 599 })), { "0x": "0×", "1x": "1×", "15x": "1.5×", "2x": "2×" });
  // far above entry the labels would overlap: those are left out
  const high = payoffScale({ mode: "fiat", ...base, maxPrice: 10 * E });
  const ys = axisLabels({ mode: "fiat", scale: high }).map((l) => l.y);
  for (let i = 0; i < ys.length; i++) for (let j = 0; j < i; j++) assert.ok(Math.abs(ys[i] - ys[j]) >= 9);
});

test("compact amounts fit the axis", () => {
  const cases = [[0, "$0"], [2.5, "$2.50"], [9.996, "$10"], [599.43, "$599"], [999.6, "$1.0k"], [1_798.3, "$1.8k"], [9_960, "$10k"], [12_345, "$12k"], [999_600, "$1.0M"], [-5, "$0"]];
  for (const [n, want] of cases) assert.equal(compactFiat(n), want);
  for (const [n] of cases) assert.ok(compactFiat(n, "€").length <= 5);
});

test("guard feeds without a pair for the currency are left out", () => {
  assert.deepEqual(spotFeedsFor("USD").map((f) => f.name), ["Coinbase", "Kraken", "Bitstamp", "DIA"]);
  assert.deepEqual(spotFeedsFor("EUR").map((f) => f.name), ["Coinbase", "Kraken", "Bitvavo"]);
  assert.equal(PUBLIC_SPOT_FEEDS.length, 5);
});

test("price labels sit at their points, inside the chart, without overlapping", () => {
  const at = (r, id) => r.items.find((i) => i.id === id);
  const wide = [
    { id: "liq", centre: 30, width: 60 },
    { id: "now", centre: 300, width: 100 },
    { id: "2x", centre: 590, width: 90 },
  ];
  const w = layoutLabels(wide, 600);
  assert.equal(w.rows, 1);
  assert.equal(at(w, "now").left, 250, "centred on its point");
  assert.equal(at(w, "liq").left, 0);
  assert.equal(at(w, "2x").left, 510, "kept inside");

  // a phone: entry and now close together
  const narrow = [
    { id: "2x", centre: 290, width: 92 },
    { id: "now", centre: 125, width: 130 },
    { id: "entry", centre: 105, width: 78 },
    { id: "liq", centre: 27, width: 62 },
  ];
  const n = layoutLabels(narrow, 300);
  assert.ok(n.rows >= 2);
  const box = (id) => {
    const l = narrow.find((x) => x.id === id);
    const i = at(n, id);
    return { l: i.left, r: i.left + l.width, row: i.row };
  };
  const ids = narrow.map((x) => x.id);
  for (const a of ids) {
    assert.ok(box(a).l >= 0 && box(a).r <= 300, a);
    for (const b of ids) if (a < b && box(a).row === box(b).row) assert.ok(box(a).r <= box(b).l || box(b).r <= box(a).l, `${a}/${b}`);
  }
  assert.deepEqual(layoutLabels([], 300), { items: [], rows: 0 });
});
