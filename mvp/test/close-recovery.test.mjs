import test from "node:test";
import assert from "node:assert/strict";
import {
  CHECKPOINT_RESUME_AFTER_SECS,
  checkpointInFlightRecord,
  closedPositionFrom,
  closePayoutFromCoin,
  closeProgress,
  isLpNoPriceError,
  isPositionGoneError,
  pendingCloseRecord,
  positionsToResume,
} from "../web/src/close-recovery.js";
import { closeAtSpotVerdict, lpSpotFromHealth, LP_SPOT_MAX_AGE_MS } from "../web/src/position-lp-check.js";
import { createWarmCache } from "../web/src/lp-health-cache.js";

test("an LP without a fresh price is asked again; other refusals are not", () => {
  assert.ok(isLpNoPriceError(new Error("no reliable BTC/USD price right now; try again later")));
  assert.ok(isLpNoPriceError(new Error("no reliable BTC/EUR price right now; try again later")));
  assert.ok(!isLpNoPriceError(new Error("position is closed")));
  assert.ok(!isLpNoPriceError(new Error("NIP-17 RPC timeout for close/propose")));
});

test("the LP, Arkade and the Nostracles saying the coin is gone all count as gone", () => {
  assert.ok(isPositionGoneError(new Error("position is closed")));
  assert.ok(isPositionGoneError(new Error("Cannot renew: the contract coin is already spent")));
  assert.ok(
    isPositionGoneError(
      new Error("Only 0/2 Nostracles signed offchain Ark dispute (Nostracle-3: the coin is already spent on Arkade)")
    )
  );
  assert.ok(!isPositionGoneError(new Error("position is open")));
  assert.ok(!isPositionGoneError(new Error("no reliable BTC/USD price right now")));
});

test("only a close coin to this wallet's own script proves a payout", () => {
  const mine = "5120" + "ab".repeat(32);
  assert.equal(closePayoutFromCoin({ script: mine, value: 4306 }, mine), 4306);
  assert.equal(closePayoutFromCoin({ script: mine.toUpperCase(), value: 4306 }, mine), 4306);
  assert.equal(closePayoutFromCoin({ script: "5120" + "cd".repeat(32), value: 4306 }, mine), null, "pays someone else");
  assert.equal(closePayoutFromCoin(null, mine), null, "not on Arkade");
  assert.equal(closePayoutFromCoin({ script: mine, value: 0 }, mine), null);
});

test("a closed record keeps the position, drops the saved close and splits the collateral", () => {
  const pos = {
    positionId: "pos-1",
    status: "open",
    totalCollateralSats: "10000",
    autoRoll: true,
    pendingClose: pendingCloseRecord({ closeTxid: "aa".repeat(32), userPayoutSats: 4306, closeSpotUsd: 92000, nowSecs: 5 }),
  };
  const closed = closedPositionFrom(pos, {
    ...pos.pendingClose,
    userPayoutSats: 4306,
    closedAt: 100,
  });
  assert.equal(closed.status, "closed");
  assert.equal(closed.closeTxid, "aa".repeat(32));
  assert.equal(closed.userPayoutSats, 4306);
  assert.equal(closed.lpPayoutSats, 5694);
  assert.equal(closed.closeSpotUsd, 92000);
  assert.equal(closed.closedAt, 100);
  assert.equal(closed.autoRoll, true);
  assert.ok(!("pendingClose" in closed));
});

test("while a close runs the status is shown at once and again every 10 s with the time", () => {
  let t = 0;
  let tick = null;
  const shown = [];
  const p = closeProgress((x) => shown.push(x), {
    everyMs: 10_000,
    now: () => t,
    setIntervalFn: (fn) => ((tick = fn), 1),
    clearIntervalFn: () => (tick = null),
  });
  tick(); // nothing set yet: nothing shown
  assert.deepEqual(shown, []);
  p.set("Asking the LP for its close price…");
  assert.deepEqual(shown, ["Asking the LP for its close price…"]);
  t = 10_000;
  tick();
  assert.equal(shown.at(-1), "Asking the LP for its close price… (10 s)");
  t = 14_000;
  p.set("Signing the close…");
  assert.equal(shown.at(-1), "Signing the close… (14 s)");
  t = 20_000;
  tick();
  assert.equal(shown.at(-1), "Signing the close… (20 s)");
  p.stop();
  assert.equal(tick, null);
});

test("an LP price older than 2 minutes keeps Close at Spot off", () => {
  const own = { price: 92_000, source: "own", stale: false };
  const health = { spots: { USD: 92_050 }, spotAgesMs: { USD: LP_SPOT_MAX_AGE_MS + 1 } };
  const check = { state: "answered", ...lpSpotFromHealth(health, "USD"), at: 0 };
  const v = closeAtSpotVerdict(check, own, { nowMs: 0 });
  assert.equal(v.ok, false);
  assert.equal(v.kind, "nolpprice", "counts towards offering the Nostracle exit");
  assert.match(v.text, /no fresh price/);

  const fresh = { state: "answered", ...lpSpotFromHealth({ spots: { USD: 92_050 }, spotAgesMs: { USD: 20_000 } }, "USD") };
  assert.equal(closeAtSpotVerdict(fresh, own, { nowMs: 0 }).ok, true);
  // an older LP that does not say how old its price is: as before
  const old = { state: "answered", ...lpSpotFromHealth({ spotUsd: 92_050 }, "USD") };
  assert.equal(old.lpSpotAgeMs, null);
  assert.equal(closeAtSpotVerdict(old, own, { nowMs: 0 }).ok, true);
});

test("the LP's price cache says how old its price is, and a close may use it up to 2 min", async () => {
  let t = 0;
  let fail = false;
  const cache = createWarmCache({
    fetcher: async () => (fail ? { price: 1, sources: 0 } : { price: 92_000, sources: 3 }),
    ttlMs: 15_000,
    now: () => t,
    accept: (s) => s.sources >= 2,
  });
  assert.equal(cache.ageMs(), null);
  await cache.refreshNow();
  fail = true;
  t = 90_000;
  assert.equal(cache.ageMs(), 90_000);
  assert.equal(await cache.refreshFresh(30_000), null, "quotes and rolls: too old");
  assert.equal((await cache.refreshFresh(120_000)).price, 92_000, "a close: still usable");
  t = 121_000;
  assert.equal(await cache.refreshFresh(120_000), null);
});

test("a half-done roll or close is saved with what is needed to finish it, and resumed only when left behind", () => {
  const rec = checkpointInFlightRecord({
    kind: "roll",
    method: "roll/finalize",
    target: { url: "", pubkey: "ab", preferNip17: true, relays: ["wss://r"] },
    arkTxid: "AA".repeat(32),
    signedArkTxB64: "c2lnbmVk",
    ckB64: "Y2s=",
    partyKeys: ["CC", "dd"],
    rolled: { positionId: "p", vtxoTxid: "aa".repeat(32), checkpointInFlight: { kind: "roll" } },
    nowSecs: 1000,
  });
  assert.equal(rec.arkTxid, "aa".repeat(32));
  assert.deepEqual(rec.partyKeys, ["cc", "dd"]);
  assert.equal(rec.rolled.checkpointInFlight, undefined, "no record inside the record");
  assert.throws(() => checkpointInFlightRecord({ kind: "open", arkTxid: "a", nowSecs: 0 }), /unknown two-step kind/);

  const at = 1000 + CHECKPOINT_RESUME_AFTER_SECS;
  const positions = {
    a: { positionId: "a", status: "open", checkpointInFlight: rec },
    b: { positionId: "b", status: "open", checkpointInFlight: { ...rec, startedAt: at - 5 } },
    c: { positionId: "c", status: "closed", checkpointInFlight: rec },
    d: { positionId: "d", status: "open" },
  };
  assert.deepEqual(positionsToResume(positions, at).map((p) => p.positionId), ["a"]);
  assert.deepEqual(positionsToResume(positions, at - 1).map((p) => p.positionId), []);
});

test("a closed position keeps no half-done record", () => {
  const closed = closedPositionFrom(
    { positionId: "p", totalCollateralSats: 100, pendingClose: {}, checkpointInFlight: { kind: "close" } },
    { closeTxid: "t", userPayoutSats: 60, closeSpotUsd: 1, closedAt: 2 }
  );
  assert.equal(closed.checkpointInFlight, undefined);
  assert.equal(closed.lpPayoutSats, 40);
});
