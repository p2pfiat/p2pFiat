// The LP's coins, results and settings.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chooseCoin, chooseTopUpCoin, MAX_COINS, renewFee, renewSplit, splitAmounts } from "../src/lp-coins.mjs";
import { positionResult, results } from "../src/lp-result.mjs";
import { applySettings, checkOffer } from "../src/lp-settings.mjs";
import { chainHops } from "../web/src/vtxo-refresh.js";

const NOW = 1_796_000_000;
const DAY = 86_400;
const coin = (txid, value, steps, days = 6.5, extra = {}) => ({ txid, vout: 0, value, steps, expiresAt: new Date((NOW + days * DAY) * 1000), ...extra });

test("splitting adds up, keeps half in one coin and makes no crumbs", () => {
  for (const total of [1, 330, 59_999, 60_000, 100_001, 323_883, 406_059, 5_000_000]) {
    const a = splitAmounts(total);
    assert.equal(a.reduce((x, y) => x + y, 0), total);
    assert.ok(a.length <= MAX_COINS);
    if (a.length > 1) {
      assert.ok(a[0] >= total / 2 && a.slice(1).every((x) => x >= 30_000), `${total}: ${a}`);
      assert.equal(Math.max(...a), a[0]);
    }
  }
  assert.deepEqual(splitAmounts(59_999), [59_999]);
  assert.equal(splitAmounts(406_059).length, 7);
});

test("the split plan leaves nothing to the operator and pays output fees", () => {
  const sum = (a) => a.reduce((x, y) => x + y, 0n);
  assert.equal(sum(renewSplit.plan({ subtotal: 406_059n, outputFeeOn: () => 0n })), 406_059n);
  const withFee = renewSplit.plan({ subtotal: 406_059n, outputFeeOn: () => 10n });
  assert.equal(sum(withFee) + 10n * BigInt(withFee.length), 406_059n);
  assert.ok(withFee.length <= renewSplit.maxOutputs);
});

test("a top-up, which a user can leave half done, takes the smallest coin that will do", () => {
  const coins = [coin("big", 200_000, 0), coin("mid", 50_000, 0), coin("small", 34_000, 2), coin("deep", 20_000, 3)];
  assert.equal(chooseTopUpCoin(coins, 800, DAY, NOW).txid, "small", "not the one with many exit steps");
  assert.equal(chooseTopUpCoin(coins, 40_000, DAY, NOW).txid, "mid");
  assert.equal(chooseTopUpCoin([coins[3], coins[0]], 800, DAY, NOW).txid, "big");
  assert.equal(chooseTopUpCoin([coins[3]], 800, DAY, NOW).txid, "deep");
  assert.equal(chooseTopUpCoin([coin("old", 1_000, 0, 1.5), coins[2]], 800, DAY, NOW).txid, "small", "one that outlives the term");
  assert.equal(chooseTopUpCoin([], 800, DAY, NOW), null);
});

test("a new position takes the coin with the fewest steps, and spares the largest", () => {
  const big = coin("big", 200_000, 1);
  const coins = [big, coin("a", 34_000, 5), coin("b", 34_000, 3), coin("c", 20_000, 1)];
  assert.equal(chooseCoin(coins, 17_000, DAY, NOW).txid, "c");
  assert.equal(chooseCoin(coins, 30_000, DAY, NOW).txid, "b");
  assert.equal(chooseCoin(coins, 100_000, DAY, NOW).txid, "big", "only the largest is large enough");
  // equal steps: the smaller one
  assert.equal(chooseCoin([big, coin("x", 50_000, 2), coin("y", 40_000, 2)], 30_000, DAY, NOW).txid, "y");
  // not one that dies before the term, is spent or too small
  assert.equal(chooseCoin([big, coin("old", 34_000, 1, 1.5), coin("ok", 34_000, 9)], 30_000, DAY, NOW).txid, "ok");
  assert.equal(chooseCoin([big, coin("spent", 34_000, 1, 6, { isSpent: true })], 30_000, DAY, NOW).txid, "big");
  // nothing fits the term: the usual choice, which the LP then refuses with a reason
  assert.equal(chooseCoin([coin("old", 34_000, 1, 1.5)], 30_000, DAY, NOW).txid, "old");
  assert.equal(chooseCoin([], 1, DAY, NOW), null);
});

test("the renewal fee: free for coins older than a day", () => {
  assert.equal(renewFee([coin("a", 100_000, 1, 6.5), coin("b", 100_000, 1, 5.9)], NOW), 200);
  assert.equal(renewFee([coin("a", 100_000, 1, 5.9)], NOW), 0);
  assert.equal(renewFee([coin("a", 100_000, 1, 6.5, { isSpent: true })], NOW), 0);
});

test("shared steps are counted once", async () => {
  const chain = ["a", "b", "a", "c"].map((txid) => ({ txid, type: "ARK" })).concat({ txid: "z", type: "COMMITMENT" });
  assert.equal(await chainHops({ getVtxoChain: async () => ({ chain }) }, [{ txid: "x", vout: 0, isPreconfirmed: true }]), 3);
});

const pos = (extra) => ({ positionId: "p", status: "closed", lpCollateralSats: 10_000, userCollateralSats: 10_000, totalCollateralSats: 20_000, closedAt: NOW, ...extra });

test("the result of a position, rolls included", () => {
  assert.equal(positionResult(pos({ lpPayoutSats: 9_500 })).resultSats, -500);
  assert.equal(positionResult(pos({ status: "open" }), 10_300).resultSats, 300);
  // rolled: 20,000 went in, 18,000 is left, the user got 800, so the LP got 1,200 on the way
  const rolled = pos({ totalCollateralSats: 18_000, totalPaidInterestSats: 800, rollCount: 2, lpPayoutSats: 9_000 });
  assert.deepEqual(positionResult(rolled), { resultSats: 200, paidToLpSats: 1_200, exitFeesSats: 0 });
  // a forced exit costs fees
  assert.equal(positionResult(pos({ lpPayoutSats: 9_500, settledOnchain: true, forcedExit: { estimatedCostSats: 700 } })).resultSats, -1_200);
  // records that do not say
  assert.equal(positionResult(pos({})), null);
  assert.equal(positionResult(pos({ status: "open" })), null);
  assert.equal(positionResult(pos({ lpPayoutSats: 1, lpCollateralSats: undefined })), null);
  assert.equal(positionResult(pos({ lpPayoutSats: 1, totalPaidInterestSats: 500 })), null, "more paid than went in");
});

test("totals, per day, and what is unknown", () => {
  const all = {
    a: pos({ positionId: "a", lpPayoutSats: 9_000 }),
    b: pos({ positionId: "b", lpPayoutSats: 10_400, closedAt: NOW - DAY }),
    c: pos({ positionId: "c" }),
    d: pos({ positionId: "d", status: "open" }),
    e: pos({ positionId: "e", status: "submitted" }),
  };
  const r = results(all, [{ positionId: "d", lpSats: 10_050 }], { faucetClaims: { x: { amountSats: 17_000 }, y: {} }, limit: 2 });
  assert.deepEqual([r.realisedSats, r.unrealisedSats, r.unknown, r.faucetSats], [-600, 50, 1, 17_000]);
  assert.equal(r.closed.length, 2);
  assert.deepEqual(r.perDay.map((d) => d.resultSats), [-1_000, 400]);
  assert.deepEqual(r.perOpen, { d: 50 });
  assert.equal(results({}, []).realisedSats, 0);
});

const tiers = [{ termSecs: 86_400, fundingRateBpsPerDay: 3, spreadBps: 1 }, { termSecs: 3_600, fundingRateBpsPerDay: 0.27, spreadBps: 1 }];

test("offers can be changed within limits, and only existing ones", () => {
  assert.deepEqual(checkOffer(tiers, { termSecs: 3_600, fundingRateBpsPerDay: "-1.5", spreadBps: 5 }), { termSecs: 3_600, fundingRateBpsPerDay: -1.5, spreadBps: 5 });
  const bad = [{ termSecs: 60, fundingRateBpsPerDay: 1, spreadBps: 1 }, { termSecs: 3_600, fundingRateBpsPerDay: 51, spreadBps: 1 }, { termSecs: 3_600, fundingRateBpsPerDay: 1, spreadBps: -1 }, { termSecs: 3_600, fundingRateBpsPerDay: "", spreadBps: 1 }, { termSecs: 3_600, fundingRateBpsPerDay: null, spreadBps: 1 }, { termSecs: 3_600, fundingRateBpsPerDay: 1 }, undefined];
  for (const b of bad) assert.throws(() => checkOffer(tiers, b), /must be between|no offer/, JSON.stringify(b));
  assert.deepEqual(applySettings(tiers, { tiers: [{ termSecs: 3_600, fundingRateBpsPerDay: 2, spreadBps: 9 }, { termSecs: 7, fundingRateBpsPerDay: 1, spreadBps: 1 }] })[1], { termSecs: 3_600, fundingRateBpsPerDay: 2, spreadBps: 9 });
  assert.deepEqual(applySettings(tiers, undefined), tiers);
});

test("a running LP: pause, resume, change an offer, and keep it after a restart", async () => {
  const sdk = await import("@arkade-os/sdk");
  const { askLp } = await import("../src/lp-admin-channel.mjs");
  const { createLpServer } = await import("../src/lp.mjs");
  const info = await fetch("https://mutinynet.arkade.sh/v1/info").then((r) => r.json()).catch(() => null);
  if (!info?.signerPubkey) return; // needs the network, like the other LP tests
  void sdk;
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lp-ctl-"));
  const start = () => createLpServer({ enableHttp: false, dataDir, lpName: "t", lpKeyHex: "7".repeat(64), relays: [], offerTiers: structuredClone(tiers) });
  let lp = await start();
  const ask = (c, p) => askLp(path.join(dataDir, "admin"), c, p, { timeoutMs: 60_000 });
  const quote = () => lp.handleRpc("quote", { notional: 2, currency: "USD", termSecs: 3_600 });
  await ask("setPaused", { paused: true });
  await assert.rejects(quote(), /not taking new positions/);
  await assert.rejects(lp.handleRpc("open/propose", { quoteId: "x" }), /not taking new positions/);
  assert.equal((await lp.publishOffer()).paused, true);
  await assert.rejects(ask("setPaused", { paused: "no" }), /true or false/);
  await ask("setOffer", { termSecs: 3_600, fundingRateBpsPerDay: 2, spreadBps: 7 });
  await assert.rejects(ask("setOffer", { termSecs: 3_600, fundingRateBpsPerDay: 99, spreadBps: 7 }), /between/);
  await lp.close();

  lp = await start();
  await assert.rejects(quote(), /not taking new positions/, "still paused");
  await ask("setPaused", { paused: false });
  const q = await quote();
  assert.deepEqual([q.fundingRateBpsPerDay, q.spreadBps], [2, 7]);
  const o = await ask("overview");
  assert.equal(o.paused, false);
  assert.deepEqual(o.tiers[1], { termSecs: 3_600, fundingRateBpsPerDay: 2, spreadBps: 7 });
  assert.equal(o.result.realisedSats, 0);

  // renewing: refuses a fee that was not accepted, and passes the split on
  let asked = null;
  lp.wallet.getVtxos = async () => [{ txid: "a".repeat(64), vout: 0, value: 400_000, expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) }];
  lp.wallet.getVtxoManager = async () => ({ renewVtxos: async (_c, o2) => ((asked = o2), "batch") });
  await assert.rejects(ask("renewCoins", {}), /costs about 800 sats/);
  assert.equal(asked, null);
  assert.deepEqual(await ask("renewCoins", { maxFee: 800 }), { batch: "batch", feeSats: 800 });
  assert.equal(asked.split, renewSplit);
  // by itself only when it is free
  asked = null;
  await lp.compactLpVtxos();
  assert.equal(asked, null);
  lp.wallet.getVtxos = async () => [{ txid: "b".repeat(64), vout: 0, value: 400_000, expiresAt: new Date(Date.now() + 4 * DAY * 1000) }];
  await lp.compactLpVtxos();
  assert.equal(asked.split, renewSplit);
  await lp.close();
  setTimeout(() => process.exit(process.exitCode || 0), 300).unref();
});
