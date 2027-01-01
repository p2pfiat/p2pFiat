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
  plainError,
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

test("the user reads plain words when the other side does not answer", () => {
  assert.equal(plainError("NIP-17 RPC timeout for close/propose"), "no answer in time");
  assert.equal(plainError("Not renewed: NIP-17 RPC timeout for close_l1/finalize."), "Not renewed: no answer in time.");
  assert.equal(plainError("x (NIP-17 RPC timeout for roll/finalize (another copy of the other app: unknown positionId)) — y"), "x (no answer in time) — y");
  assert.equal(plainError("Only 1/2 signed (NIP-17 RPC timeout for sign_dispute, NIP-17 RPC timeout)"), "Only 1/2 signed (no answer in time, no answer in time)");
  for (const same of ["position is closed", "the other side did not answer in time", ""]) assert.equal(plainError(same), same);
  assert.equal(plainError(undefined), "");
  const shown = [];
  const progress = closeProgress((t) => shown.push(t), { setIntervalFn: () => 0, clearIntervalFn: () => {} });
  progress.set("The LP did not give a quote (NIP-17 RPC timeout for quote); asking again in 3 s…");
  assert.deepEqual(shown, ["The LP did not give a quote (no answer in time); asking again in 3 s…"]);
  assert.match(closeAtSpotVerdict({ state: "unreachable", error: "NIP-17 RPC timeout for health" }, null).title, /^The LP cannot be reached \(no answer in time\)\./);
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

test("each party refuses a late finish only for a price move that costs itself more than its limit", async () => {
  const {
    DEFAULT_STALE_FINISH_MAX_LOSS_BPS,
    normalizeStaleFinishBps,
    staleFinishLossBps,
    staleFinishRefusal,
    loadStaleFinishMaxLossBps,
    saveStaleFinishMaxLossBps,
  } = await import("../web/src/stale-finish.js");
  // short user = stable side: a rise costs the LP, a fall costs the user
  assert.equal(Math.round(staleFinishLossBps("lp", "short", 100, 101)), 100);
  assert.equal(staleFinishLossBps("user", "short", 100, 101), 0);
  assert.equal(Math.round(staleFinishLossBps("user", "short", 100, 99)), 100);
  assert.equal(staleFinishLossBps("lp", "short", 100, 99), 0);
  // long user: the other way round
  assert.equal(Math.round(staleFinishLossBps("user", "long", 100, 101)), 100);
  assert.equal(Math.round(staleFinishLossBps("lp", "long", 100, 99)), 100);
  assert.equal(staleFinishLossBps("lp", "long", 100, 101), 0);
  assert.equal(staleFinishLossBps("user", "short", 0, 100), Infinity, "no agreed price");

  assert.equal(staleFinishRefusal({ party: "lp", userSide: "short", agreedSpot: 100, nowSpot: 100.5, maxLossBps: 50 }), null);
  assert.match(
    staleFinishRefusal({ party: "lp", userSide: "short", agreedSpot: 100, nowSpot: 100.6, maxLossBps: 50, what: "close" }),
    /0\.60% against the LP since this close was priced \(limit 0\.50%\)/
  );
  assert.ok(staleFinishRefusal({ party: "user", userSide: "short", agreedSpot: 100, nowSpot: 99.99, maxLossBps: 0 }), "0 never finishes at a loss");
  assert.equal(staleFinishRefusal({ party: "user", userSide: "short", agreedSpot: 100, nowSpot: 100, maxLossBps: 0 }), null);

  assert.equal(DEFAULT_STALE_FINISH_MAX_LOSS_BPS, 50);
  assert.equal(normalizeStaleFinishBps(undefined), 50);
  assert.equal(normalizeStaleFinishBps(""), 50);
  assert.equal(normalizeStaleFinishBps("abc"), 50);
  assert.equal(normalizeStaleFinishBps("0"), 0);
  assert.equal(normalizeStaleFinishBps(-5), 0);
  assert.equal(normalizeStaleFinishBps(999), 200);
  assert.equal(normalizeStaleFinishBps(24.6), 25);

  const mem = new Map();
  const store = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)) };
  assert.equal(loadStaleFinishMaxLossBps(store), 50);
  assert.equal(saveStaleFinishMaxLossBps(25, store), 25);
  assert.equal(loadStaleFinishMaxLossBps(store), 25);
});
