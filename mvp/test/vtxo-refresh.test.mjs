/** Renewing Arkade coins and choosing coins for a contract (`web/src/vtxo-refresh.js`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FREE_REFRESH_SECS,
  LOCKED_COIN_SECS,
  REFRESH_SECS,
  chainHops,
  coinTermSecs,
  isLiveCoin,
  outlivesTerm,
  pickCoin,
  refreshPlan,
  secsLeft,
} from "../web/src/vtxo-refresh.js";
import { createCoinReservations } from "../web/src/tx-queue.js";
import { positionSummary, positionsNeedingAttention } from "../web/src/simple-view.js";
import { sumSpendableVtxos } from "../src/lp.mjs";

const NOW = 1_796_000_000;
const DAY = 86_400;
const coin = (days, value = 10_000, extra = {}) => ({
  txid: `t${days}-${value}`,
  vout: 0,
  value,
  isSpent: false,
  isSwept: false,
  isUnrolled: false,
  isPreconfirmed: true,
  expiresAt: new Date((NOW + days * DAY) * 1000),
  ...extra,
});

test("time left reads the SDK's fields", () => {
  assert.equal(secsLeft(coin(2), NOW), 2 * DAY);
  assert.equal(secsLeft({ expiresAt: "2026-12-01T19:40:02.000Z" }, 1_796_154_002 - 60), 60);
  assert.equal(secsLeft({}, NOW), null);
  assert.equal(secsLeft({ expiresAt: new Date(NaN) }, NOW), null);
});

test("renews before expiry, with every coin that is free to renew", () => {
  // LP-Home on 2026-11-29: one fresh coin, the rest with 1.9 days left
  const plan = refreshPlan([coin(6.9, 100_000), coin(1.9), coin(1.9)], { nowSecs: NOW });
  assert.equal(plan.reason, "coins expire in 1.9 days");
  assert.equal(plan.thresholdSeconds, FREE_REFRESH_SECS);
  assert.ok(plan.thresholdSeconds < 518_656, "the fresh coin is left out: it would cost 0.2%");
  assert.ok(refreshPlan([coin(-1)], { nowSecs: NOW }), "an expired coin is worth a try too");
  assert.ok(refreshPlan([coin(1, 5, { isSwept: true })], { nowSecs: NOW }), "a swept one may be recoverable");
});

test("does not renew without a reason, or at a fee", () => {
  assert.equal(refreshPlan([coin(6.9), coin(6.5)], { nowSecs: NOW, maxHops: 54 }), null, "not free yet");
  assert.equal(refreshPlan([coin(5.5)], { nowSecs: NOW, maxHops: 4 }), null);
  assert.ok(refreshPlan([coin(5.5)], { nowSecs: NOW, maxHops: 7 }), "long chain, free to renew");
  assert.equal(refreshPlan([], { nowSecs: NOW }), null);
  assert.equal(refreshPlan([coin(1, 5, { isSpent: true }), coin(1, 5, { isUnrolled: true })], { nowSecs: NOW }), null);
  assert.equal(refreshPlan([{ value: 1 }], { nowSecs: NOW }), null, "unknown expiry");
});

test("a contract is opened with the coin that lives longest", () => {
  const coins = [coin(1.9, 200_000), coin(6.9, 100_000), coin(6.9, 50_000), coin(6.95, 1_000)];
  assert.equal(pickCoin(coins, 20_000, NOW).value, 100_000);
  assert.equal(pickCoin(coins, 150_000, NOW).value, 200_000);
  assert.equal(pickCoin(coins, 300_000, NOW), null);
  assert.equal(pickCoin([coin(-1, 9e9), coin(3, 9e9, { isSwept: true })], 1, NOW), null, "expired or swept");
  assert.ok(isLiveCoin(coin(1), NOW) && !isLiveCoin(coin(0), NOW));

  const r = createCoinReservations();
  const first = r.pick(coins, 20_000, NOW * 1000);
  const second = r.pick(coins, 20_000, NOW * 1000);
  assert.deepEqual([first.value, second.value], [100_000, 50_000], "reserved coins are skipped");
});

test("a contract must outlive its term by a day", () => {
  assert.equal(outlivesTerm(coin(1.9), DAY, NOW), false);
  assert.equal(outlivesTerm(coin(2), DAY, NOW), true);
  assert.equal(outlivesTerm(coin(6.9), 7 * DAY, NOW), false);
  assert.equal(outlivesTerm({}, DAY, NOW), true, "unknown");
});

test("the coin of a term that locks the long side is renewed on the way: it needs three days", () => {
  const month = coinTermSecs({ termSecs: 28 * DAY, longLock: true });
  assert.equal(outlivesTerm(coin(2.9), month, NOW), false);
  assert.equal(outlivesTerm(coin(3), month, NOW), true);
  assert.equal(outlivesTerm(coin(2), coinTermSecs({ termSecs: DAY, longLock: true }), NOW), true, "a short term needs no more");
  assert.equal(outlivesTerm(coin(6.9), coinTermSecs({ termSecs: 28 * DAY }), NOW), false, "without the lock nothing changes");
  // renewed at five days, the coin of an open contract never comes near that limit
  assert.ok(REFRESH_SECS > LOCKED_COIN_SECS);
});

test("exit chain length", async () => {
  const indexer = {
    getVtxoChain: async () => ({
      chain: [{ type: "INDEXER_CHAINED_TX_TYPE_COMMITMENT" }, { type: "INDEXER_CHAINED_TX_TYPE_ARK" }, { type: "INDEXER_CHAINED_TX_TYPE_CHECKPOINT" }],
    }),
  };
  assert.equal(await chainHops(indexer, [coin(1)]), 2);
  assert.equal(await chainHops(indexer, [coin(1, 5, { isPreconfirmed: false })]), 0);
  assert.equal(await chainHops({ getVtxoChain: async () => { throw new Error("down"); } }, [coin(1)]), 0);
});

test("LP balance with the SDK's current fields", () => {
  const bal = sumSpendableVtxos([
    coin(3, 100),
    coin(3, 200, { isPreconfirmed: false }),
    coin(3, 400, { isSwept: true }),
    coin(3, 800, { isSpent: true }),
  ]);
  assert.deepEqual(bal, { available: 300, settled: 200, preconfirmed: 100 });
});

test("a contract coin about to expire counts as refreshing, and a swept/blocked one needs attention", () => {
  const map = { a: { positionId: "a", status: "open", openedAt: NOW - 10, termSecs: DAY } };
  assert.deepEqual(positionSummary(map, { nowSecs: NOW }), { attention: 0, refreshing: 0 });
  assert.deepEqual(positionSummary(map, { nowSecs: NOW, expiringIds: ["a"] }), { attention: 0, refreshing: 1 });
  assert.deepEqual(positionSummary(map, { nowSecs: NOW, sweptIds: ["a"] }), { attention: 1, refreshing: 0 });
  assert.equal(positionsNeedingAttention(map, { nowSecs: NOW, sweptIds: ["a"] }), 1);
  assert.deepEqual(
    positionSummary(map, { nowSecs: NOW, expiringIds: ["a"], blockedIds: ["a"] }),
    { attention: 1, refreshing: 0 },
    "counted once as attention when also blocked"
  );
});
