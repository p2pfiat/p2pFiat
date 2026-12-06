/**
 * The activity feed (`web/src/activity.js`): rolls are listed (filterable), and every transaction
 * keeps the BTC price of its own moment.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildActivityRows,
  loadActivity,
  needsPrice,
  priceAt,
  pruneLog,
  recordPositions,
  saveActivity,
  splitRecentActivityRows,
  stampPrices,
} from "../web/src/activity.js";

const id = (c) => c.repeat(64);
const NOW = 1_796_000_000_000;
const open = (extra = {}) => ({
  positionId: "pos-1",
  status: "open",
  side: "short",
  currency: "USD",
  notional: 2,
  openedAt: 1_795_000_000,
  openSpotPrice: 90_000,
  vtxoTxid: id("a"),
  ...extra,
});
const rolled = (extra = {}) =>
  open({
    prevVtxoTxid: id("a"),
    vtxoTxid: id("b"),
    openSpotPrice: 95_000,
    lastRolledAt: 1_795_050_000,
    rollCount: 1,
    lastRollUserSurplusSats: 0,
    ...extra,
  });

test("lock, roll and close each keep their own price", () => {
  const log = {};
  assert.equal(recordPositions(log, { p: open() }), true);
  assert.equal(recordPositions(log, { p: open() }), false, "nothing new");
  recordPositions(log, { p: rolled() });
  recordPositions(log, {
    p: rolled({ status: "closed", closeTxid: id("c"), closedAt: 1_795_090_000, closeSpotUsd: 80_000 }),
  });
  assert.equal(log[id("a")].kind, "open", "the lock is not relabelled as a roll");
  assert.deepEqual(log[id("a")].px, { USD: 90_000 }, "the roll does not overwrite the lock's price");
  assert.equal(log[id("b")].kind, "roll");
  assert.equal(log[id("b")].roll, 1);
  assert.deepEqual(log[id("b")].px, { USD: 95_000 });
  assert.equal(log[id("c")].kind, "close");
  assert.deepEqual(log[id("c")].px, { USD: 80_000 });
});

test("a position first seen after its roll gets no guessed price for the lock", () => {
  const log = {};
  recordPositions(log, { p: rolled() });
  assert.equal(log[id("a")].kind, "open");
  assert.equal(log[id("a")].px, undefined);
  const later = {};
  recordPositions(later, { p: rolled({ rollCount: 3 }) });
  assert.equal(later[id("a")].kind, "roll");
  assert.equal(later[id("a")].roll, 2);
});

test("pending positions and bad txids are not logged", () => {
  const log = {};
  recordPositions(log, { p: open({ status: "pending" }), q: open({ vtxoTxid: "nope" }) });
  assert.deepEqual(log, {});
});

test("a live price is stored only with transactions that just happened", () => {
  const log = {};
  const txs = [
    { key: { arkTxid: id("d") }, createdAt: NOW - 60_000, amount: 1_000 },
    { key: { arkTxid: id("e") }, createdAt: NOW - 3_600_000, amount: 1_000 },
  ];
  assert.equal(needsPrice(log, txs, NOW), true);
  const quotes = { USD: { price: 91_000, at: NOW }, EUR: { price: 80_000, at: NOW - 3_600_000 } };
  assert.equal(stampPrices(log, txs, quotes, NOW), true);
  assert.deepEqual(log[id("d")].px, { USD: 91_000 }, "a stale EUR quote is not used");
  assert.equal(log[id("e")], undefined, "an old transaction is not priced at today's spot");
  stampPrices(log, txs, { USD: { price: 99_000, at: NOW }, EUR: { price: 81_000, at: NOW } }, NOW);
  assert.deepEqual(log[id("d")].px, { USD: 91_000, EUR: 81_000 }, "the first price stays");
  assert.equal(needsPrice(log, txs, NOW), false);
});

test("priceAt prefers the active currency and falls back to the stored one", () => {
  assert.deepEqual(priceAt({ px: { USD: 1, EUR: 2 } }, "EUR"), { currency: "EUR", price: 2 });
  assert.deepEqual(priceAt({ px: { USD: 1 } }, "EUR"), { currency: "USD", price: 1 });
  assert.equal(priceAt({}, "USD"), null);
  assert.equal(priceAt(null, "USD"), null);
});

test("rolls that moved no sats are filtered; rolls that paid out always show", () => {
  const log = {};
  recordPositions(log, { p: rolled() });
  recordPositions(log, { q: rolled({ positionId: "pos-2", prevVtxoTxid: id("1"), vtxoTxid: id("2"), lastRollUserSurplusSats: 700 }) });
  const txs = [
    { key: { arkTxid: id("a") }, createdAt: 1_795_000_000_000, amount: 2_000, type: "SENT" },
    { key: { boardingTxid: id("f") }, createdAt: 0, amount: 5_000, type: "RECEIVED" },
  ];
  const ids = (r) => r.rows.map((x) => x.id[0]);
  const hidden = buildActivityRows({ txs, log });
  assert.deepEqual(ids(hidden), ["f", "2", "a"], "unconfirmed on top, then newest first");
  assert.equal(hidden.rollCount, 1);
  const shown = buildActivityRows({ txs, log, showRolls: true });
  assert.ok(ids(shown).includes("b"));
  assert.equal(shown.rollCount, 1, "the count does not depend on the filter");
  // a roll already in the wallet history is not listed twice
  const withRollTx = [...txs, { key: { arkTxid: id("2") }, createdAt: 1_795_050_000_000, amount: 700, type: "RECEIVED" }];
  const once = buildActivityRows({ txs: withRollTx, log });
  assert.equal(ids(once).filter((x) => x === "2").length, 1);
  assert.equal(buildActivityRows({ txs, log, showRolls: true, limit: 2 }).rows.length, 2);
});

test("storage survives bad data and the log is capped", () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  assert.deepEqual(loadActivity(storage), {});
  saveActivity({ [id("a")]: { at: 1 } }, storage);
  assert.deepEqual(loadActivity(storage), { [id("a")]: { at: 1 } });
  mem.set("p2pfiat_activity_log", "[broken");
  assert.deepEqual(loadActivity(storage), {});
  assert.deepEqual(Object.keys(pruneLog({ x: { at: 1 }, y: { at: 3 }, z: { at: 2 } }, 2)), ["y", "z"]);
});

test("splitRecentActivityRows keeps 5 most recent items visible and puts older items in older", () => {
  const items = [1, 2, 3, 4, 5, 6, 7];
  assert.deepEqual(splitRecentActivityRows(items, 5), {
    recent: [1, 2, 3, 4, 5],
    older: [6, 7],
  });
  assert.deepEqual(splitRecentActivityRows([1, 2, 3], 5), {
    recent: [1, 2, 3],
    older: [],
  });
  assert.deepEqual(splitRecentActivityRows([], 5), {
    recent: [],
    older: [],
  });
});
