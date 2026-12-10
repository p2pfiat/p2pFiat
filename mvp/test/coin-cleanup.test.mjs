import test from "node:test";
import assert from "node:assert/strict";
import { batchEventText, cleanupPlan, freeFromSecs, inHowLong } from "../web/src/coin-cleanup.js";
import { EXIT_STEP_VBYTES } from "../web/src/l1-exit.js";
import { FREE_REFRESH_SECS } from "../web/src/vtxo-refresh.js";

const DAY = 86_400;
const NOW = 1_800_000_000;
const coin = (txid, value, daysLeft, isPreconfirmed = true) => ({
  txid,
  vout: 0,
  value,
  isPreconfirmed,
  expiresAt: new Date((NOW + daysLeft * DAY) * 1000),
});

test("renewing is free from the moment the newest coin has less than 6 days left", () => {
  const coins = [coin("a", 1000, 3), coin("b", 2000, 6.8)];
  assert.equal(freeFromSecs(coins), NOW + 6.8 * DAY - FREE_REFRESH_SECS);
  assert.equal(freeFromSecs([]), null);
});

test("many fresh coins: cost now, saving, and when it becomes free", () => {
  const coins = [coin("a", 1000, 6.9), coin("b", 2000, 6.5), coin("c", 3000, 3, false)];
  const steps = { a: 5, b: 4, c: 2 };
  const plan = cleanupPlan({ coins, stepsOf: (c) => steps[c.txid], feeRate: 2, renewFeeSats: 42, nowSecs: NOW });
  assert.equal(plan.count, 3);
  assert.equal(plan.totalSats, 6000);
  assert.equal(plan.stepsNow, 11);
  assert.equal(plan.stepsAfter, 2, "as deep as the settled coin");
  assert.equal(plan.exitCostNow, 11 * EXIT_STEP_VBYTES * 2);
  assert.equal(plan.exitCostAfter, 2 * EXIT_STEP_VBYTES * 2);
  assert.equal(plan.savingSats, 9 * EXIT_STEP_VBYTES * 2);
  assert.equal(plan.renewFeeSats, 42);
  assert.equal(plan.freeNow, false);
  assert.equal(plan.freeFromSecs, NOW + 6.9 * DAY - FREE_REFRESH_SECS);
  assert.equal(plan.needed, true);
});

test("coins with less than 6 days left renew for free", () => {
  const coins = [coin("a", 1000, 4), coin("b", 2000, 5.5)];
  const plan = cleanupPlan({ coins, stepsOf: () => 3, feeRate: 1, renewFeeSats: 0, nowSecs: NOW });
  assert.equal(plan.freeNow, true);
});

test("one coin with a short exit needs no clean-up", () => {
  const plan = cleanupPlan({ coins: [coin("a", 5000, 6, false)], stepsOf: () => 2, feeRate: 3, renewFeeSats: 10, nowSecs: NOW });
  assert.equal(plan.needed, false);
  const none = cleanupPlan({ coins: [], stepsOf: () => 0, feeRate: 1, renewFeeSats: 0, nowSecs: NOW });
  assert.equal(none.count, 0);
  assert.equal(none.needed, false);
});

test("times and batch steps read plainly", () => {
  assert.equal(inHowLong(NOW + 30, NOW), "now");
  assert.equal(inHowLong(NOW + 20 * 60, NOW), "in 20 min");
  assert.equal(inHowLong(NOW + 5 * 3600, NOW), "in 5 h");
  assert.equal(inHowLong(NOW + 3 * DAY, NOW), "in 3 days");
  assert.match(batchEventText({ type: "batch_started" }), /batch started/);
  assert.match(batchEventText({ type: "tree_signing_started" }), /Signing/);
  assert.equal(batchEventText({ type: "something_else" }), null);
});
