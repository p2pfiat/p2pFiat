/** Orders that are taken in parts: the amounts (`web/src/order-parts.js`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { amountForOrder, lowestPart, orderLeft, orderRange, orderTakes, partsNow, pricePart, rangeText, smallestPart } from "../web/src/order-parts.js";
import { paysWatchtower } from "../web/src/p2p-open.js";

const DAY = 86_400;
const WT = "a".repeat(64);
const order = (x = {}) => ({ takerSide: "long", notional: 50, minNotional: 10, spreadBps: 0, termSecs: 30 * DAY, longLock: true, ...x });
const now = (o, x = {}) => partsNow(o, { left: o.notional, coinSats: 1e9, spotPrice: 50_000, watchtowerPubHex: WT, ...x });

test("what an order in the book can be taken for, also one of an older app", () => {
  assert.deepEqual(orderRange({ minNotionalUsd: 2, maxNotionalUsd: 50 }), { min: 2, max: 50 });
  assert.deepEqual(orderRange({ minNotionalUsd: 1, maxNotionalUsd: 9, exactNotional: 5 }), { min: 5, max: 5 });
  for (const bad of [null, {}, { minNotionalUsd: 0, maxNotionalUsd: 5 }, { minNotionalUsd: 6, maxNotionalUsd: 5 }, { minNotionalUsd: 1, maxNotionalUsd: Infinity }, { minNotionalUsd: 1 }]) {
    assert.equal(orderRange(bad), null);
    assert.equal(orderTakes(bad, 5), false);
    assert.equal(amountForOrder(bad, 5), 0);
  }
  const o = { minNotionalUsd: 2, maxNotionalUsd: 50 };
  assert.deepEqual([1.99, 2, 50, 50.01].map((x) => orderTakes(o, x)), [false, true, true, false]);
  assert.deepEqual([1, 7, 80, NaN].map((x) => amountForOrder(o, x)), [2, 7, 50, 2]);
  const money = (x) => `$${x}`;
  assert.deepEqual([rangeText(orderRange(o), money), rangeText({ min: 5, max: 5 }, money)], ["$2 to $50", "exactly $5"]);
});

test("what is left: a part counts as soon as it may be filled", () => {
  const o = order();
  const at = 1_000;
  const left = (fills, positions = {}, t = at) => orderLeft(o, fills, positions, t);
  assert.deepEqual(left([]), { left: 50, busy: false });
  const [a, b] = [{ positionId: "a", at, notional: 20.1 }, { positionId: "b", at, notional: 9.9 }];
  assert.deepEqual(left([a, b], { a: { status: "open" }, b: { status: "closed" } }), { left: 20, busy: false });
  assert.deepEqual(left([a], { a: { status: "pending" } }), { left: 29.9, busy: true }, "not known yet");
  assert.deepEqual(left([a], { a: { status: "pending", openRefused: true } }), { left: 50, busy: false });
  assert.deepEqual(left([a], {}, at + 60), { left: 29.9, busy: true });
  assert.deepEqual(left([a], {}, at + 121), { left: 50, busy: false }, "it never happened");
  assert.deepEqual(left([{ ...a, done: true }], {}, at + 1e6), { left: 29.9, busy: false }, "also without its record");
  assert.equal(orderLeft({ notional: 0.3 }, [{ notional: 0.1, done: true }, { notional: 0.1, done: true }], {}, at).left, 0.1, "in cents");
  assert.deepEqual([smallestPart(o), smallestPart(order({ minNotional: undefined })), smallestPart(order({ minNotional: 80 }))], [10, 50, 50]);
});

test("one coin fills a part, so the largest coin limits it", () => {
  const o = order();
  assert.deepEqual(now(o), { min: 10, max: 50 });
  assert.deepEqual(now(o, { left: 30 }), { min: 10, max: 30 });
  for (const coinSats of [30_000, 61_234, 99_999]) {
    const { min, max } = now(o, { coinSats });
    assert.equal(min, 10);
    assert.ok(pricePart(o, max, 50_000).lpCollateralSats <= coinSats);
    assert.ok(pricePart(o, max + 0.02, 50_000).lpCollateralSats > coinSats, "no lower than needed");
  }
  const { problem } = now(o, { coinSats: 15_000 });
  assert.match(problem.text, /no coin of [\d,]+ sats that lasts long enough/);
  assert.equal(problem.coins, true);
  assert.equal(now(order({ minNotional: 50 }), { coinSats: 99_000 }).problem.coins, true, "an order for one amount is never smaller");
});

test("a part of a locked term must pay a watchtower at the price of now", () => {
  const o = order({ minNotional: 2 });
  assert.equal(now(o).min, 2);
  const { min } = now(o, { spotPrice: 200_000 });
  assert.ok(min > 2);
  const pays = (n) => paysWatchtower(pricePart(o, n, 200_000).totalCollateralSats);
  assert.deepEqual([pays(min), pays(min - 0.01)], [true, false]);
  assert.equal(lowestPart(o, 200_000, 50), min);
  assert.match(now(o, { left: 2, spotPrice: 200_000 }).problem.text, /too small/);
  assert.match(now(o, { watchtowerPubHex: "" }).problem.text, /needs a watchtower/);
  assert.equal(lowestPart(order({ longLock: false }), 200_000, 50), 1);
  assert.equal(lowestPart(order({ longLock: false }), 200_000, 0.5), 0.5);
  assert.equal(lowestPart(o, 200_000, 2), 2, "never above the whole");
});
