import test from "node:test";
import assert from "node:assert/strict";
import { autoExitBegun, autoExitOf, autoUnrollDue, autoUnrollStart, chainExpiresAt, FUND_RETRY_MS, halfDone, nextAutoUnroll, unrollFunding, watchtowerWillExit } from "../web/src/auto-unroll.js";
import { autoRenewal } from "../web/src/renew.js";
import { STALE_FINISH_AFTER_MS } from "../web/src/stale-finish.js";
import { base64 } from "@scure/base";
import { Transaction } from "@arkade-os/sdk";

const m = new Map();
globalThis.localStorage = { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
const W = await import("../web/src/wallet.js");

const HOUR = 3_600;
const DAY = 24 * HOUR;
const NOW = 1_796_000_000;
const TX = (s) => s.repeat(32);
const TOWER = "ab".repeat(32);

/** A locked position with weeks to go; its coin was renewed five days ago and has `left` seconds. */
const position = (left, extra = {}) => ({
  positionId: "pos-1", status: "open", side: "short", vtxoTxid: TX("c1"), vtxoVout: 0, totalCollateralSats: 33_400,
  openedAt: NOW - 10 * DAY, renewedAt: NOW - 5 * DAY, termSecs: 28 * DAY,
  disputeManifest: { manifest_version: 9, ends_at: NOW + 18 * DAY, watchtower_start_at: NOW + left - 22 * HOUR },
  ...extra,
});
const due = (left, opts = {}, extra = {}) => autoUnrollDue(position(left, extra), { expiresAt: NOW + left, nowSecs: NOW, ...opts }).due;

test("without a watchtower the app exits 22 hours before expiry, after a renewal failed", () => {
  assert.equal(autoUnrollStart(position(40 * HOUR), NOW + 40 * HOUR), NOW + 18 * HOUR);
  assert.equal(due(23 * HOUR, { lastTryAt: NOW - 60 }), false);
  assert.equal(due(21 * HOUR, { lastTryAt: NOW - 60 }), true);
  assert.equal(due(21 * HOUR), false, "first try to renew");
  assert.equal(due(21 * HOUR, { lastTryAt: NOW - 3 * DAY }), false, "a try from before does not count");
  assert.equal(due(10 * HOUR), true, "no renewal could even be tried: Arkade or the relays are away");
  assert.equal(due(-60, { lastTryAt: NOW - 60 }), false, "expired: the operator sweeps it");
  assert.equal(autoUnrollDue(position(5 * HOUR), { expiresAt: 0, nowSecs: NOW }).due, false, "expiry not known");
});

test("a watchtower gets half of its time first; one that cannot do it gets none", () => {
  const tried = { lastTryAt: NOW - 60 };
  assert.equal(due(12 * HOUR, { ...tried, watched: true }), false);
  assert.equal(due(10.9 * HOUR, { ...tried, watched: true }), true);
  const pos = position(12 * HOUR, { watchtower: { state: "registered", outpoint: `${TX("c1")}:0`, pubkey: TOWER } });
  assert.equal(watchtowerWillExit(pos, TOWER, 3), true);
  assert.equal(watchtowerWillExit(pos, TOWER, 0), true, "steps not known yet");
  assert.equal(watchtowerWillExit(pos, TOWER, 4), false, "more steps than it can pay for");
  assert.equal(watchtowerWillExit(pos, "", 1), false);
  assert.equal(watchtowerWillExit(pos, "cd".repeat(32), 1), false, "another watchtower");
  assert.equal(watchtowerWillExit({ ...pos, vtxoTxid: TX("c2") }, TOWER, 1), false, "it has the coin from before a renewal");
  assert.equal(watchtowerWillExit({ ...pos, totalCollateralSats: 2_000 }, TOWER, 1), false, "no bounty");
});

test("nothing is exited that is closed, onchain, swept, being settled, or of the old format", () => {
  const tried = { lastTryAt: NOW - 60 };
  for (const extra of [{ status: "closed" }, { onchain: true }, { pendingDispute: {} }, { pendingBlindExit: {} }, { pendingClose: {} }]) {
    assert.equal(due(5 * HOUR, tried, extra), false, JSON.stringify(extra));
  }
  assert.equal(due(5 * HOUR, { ...tried, swept: true }), false);
  assert.equal(due(5 * HOUR, { ...tried, legacy: true }), false);
  const gone = (at) => ({ autoExit: { coin: TX("c1"), state: "gone", at } });
  assert.equal(due(5 * HOUR, tried, gone(NOW * 1000 - 60_000)), false);
  assert.equal(due(5 * HOUR, tried, gone(NOW * 1000 - 61 * 60_000)), true, "looked at again after an hour");
});

test("an exit that has begun is finished, also after the expiry, and is not renewed any more", () => {
  const begun = { autoExit: { coin: TX("c1"), state: "unrolling", steps: 1 } };
  assert.equal(due(-HOUR, {}, begun), true);
  assert.equal(due(-HOUR, {}, { ...begun, onchain: true }), false);
  assert.equal(due(-HOUR, {}, { autoExit: { ...begun.autoExit, state: "gone", at: NOW * 1000 } }), false, "swept halfway");
  const coin = { expiresAt: (NOW + 5 * HOUR) * 1000, swept: false, steps: 1 };
  assert.equal(autoRenewal(position(5 * HOUR), coin, { nowSecs: NOW }), "renew");
  assert.equal(autoRenewal(position(5 * HOUR, begun), coin, { nowSecs: NOW }), null);
  // the record of an earlier coin says nothing about this one
  const other = position(5 * HOUR, { autoExit: { coin: TX("c0"), state: "unrolling", steps: 1 } });
  assert.equal(autoExitOf(other), null);
  assert.equal(autoExitBegun(other), false);
  assert.equal(autoRenewal(other, coin, { nowSecs: NOW }), "renew");
});

test("one position at a time: the one on its way first, and a stuck one holds up no other", () => {
  const at = NOW * 1000;
  const p = (id, autoExit) => position(5 * HOUR, { positionId: id, autoExit: autoExit && { coin: TX("c1"), ...autoExit } });
  const moving = p("moving", { steps: 1, at, stepAt: at - 60_000 });
  const stuck = p("stuck", { steps: 1, at: at - 60_000, stepAt: at - 2 * HOUR * 1000 });
  const waiting = p("waiting", { state: "no_funds", at: at - 120_000 });
  const fresh = p("new");
  assert.equal(nextAutoUnroll([stuck, waiting, fresh, moving], at).positionId, "moving");
  assert.equal(nextAutoUnroll([stuck, waiting, fresh], at).positionId, "new");
  assert.equal(nextAutoUnroll([stuck, waiting], at).positionId, "waiting");
  assert.equal(nextAutoUnroll([stuck], at).positionId, "stuck");
  assert.equal(nextAutoUnroll([], at), null);
});

test("the expiry of a cached chain is that of its first transaction to expire", () => {
  assert.equal(chainExpiresAt([{ expiresAt: "1799137681" }, { expiresAt: "1799130000" }, { expiresAt: "" }]), 1_799_130_000);
  assert.equal(chainExpiresAt([{ expiresAt: "1799137681000" }]), 1_799_137_681);
  assert.equal(chainExpiresAt([{ txid: "aa" }]), 0);
  assert.equal(chainExpiresAt(undefined), 0);
});

test("fees come from one key's confirmed sats; what is missing is moved once", () => {
  assert.equal(unrollFunding(1_000, { vault: { confirmed: 1_000 } }).state, "ready");
  assert.equal(unrollFunding(1_000, { vault: { confirmed: 400 }, payouts: { confirmed: 1_200 } }).state, "ready");
  assert.equal(unrollFunding(1_000, { vault: { confirmed: 600 }, payouts: { confirmed: 600 }, spending: 9_000 }).state, "move", "one key at a time");
  assert.equal(unrollFunding(1_000, { vault: { confirmed: 400, unconfirmed: 2_100 } }).state, "wait");
  const spending = 50_000;
  assert.deepEqual(unrollFunding(1_000, { vault: { confirmed: 400 }, spending }), { state: "move", sats: 2_100 });
  assert.deepEqual(unrollFunding(1_000, { spending }), { state: "move", sats: 2_500 });
});

test("a small Spending balance pays with all it has when that covers the fees", () => {
  // live 2026-12-29: 2,153 sats, of which Arkade kept 5; leaving 8 behind was refused
  assert.deepEqual(unrollFunding(1_900, { vault: { confirmed: 883 }, spending: 2_153 }), { state: "move", sats: 2_148, all: true });
  assert.deepEqual(unrollFunding(1_000, { spending: 2_700 }), { state: "move", sats: 2_694, all: true }, "too little would stay behind");
  assert.deepEqual(unrollFunding(1_000, { spending: 1_001 }), { state: "short", sats: 2_500 }, "the fee leaves too little");
  assert.deepEqual(unrollFunding(1_000, { vault: { confirmed: 900 }, spending: 300 }), { state: "short", sats: 1_600 }, "below what goes onchain");
  assert.deepEqual(unrollFunding(1_000), { state: "short", sats: 2_500 });
});

/** The wallet's own code for a step, on a chain of `hops` transactions that confirm when told to. */
function harness({ hops = 2, vault = 0, spending = 0, coin = {}, feePerHop = 350 } = {}) {
  const s = { vault: vault ? [{ value: vault, payout: false, status: { confirmed: true } }] : [], sent: 0, confirmed: 0, moved: [], accept: true, coin, spending, moveFails: false };
  const pos = { ...position(10 * HOUR), openedAt: 1 };
  m.set("p2pfiat_user_positions", JSON.stringify({ "pos-1": pos }));
  const wallet = Object.assign(Object.create(W.BrowserP2pFiatWallet.prototype), {
    arkOnline: true,
    vaultPayment: { address: "tb1pvault" },
    indexerProvider: { getVtxos: async ({ outpoints: [o] }) => ({ vtxos: o.txid !== pos.vtxoTxid ? s.made || [] : s.coin ? [{ txid: pos.vtxoTxid, vout: 0, ...s.coin }] : [] }) },
    wallet: { getBalance: async () => ({ available: s.spending }) },
    getVaultBalance: async () => (s.explorerDown ? { utxos: [], error: true } : { utxos: s.vault }),
    moveArkadeToVault: async (sats) => {
      if (s.moveFails) throw new Error("no batch");
      s.moved.push(sats);
      s.vault.push({ value: sats, payout: false, status: { confirmed: false } });
      return TX("f0");
    },
    planUnroll: async () => ({ alreadyConfirmed: s.confirmed === hops, estimatedFeeSats: (hops - s.confirmed) * feePerHop }),
    executeUnrollStep: async () => {
      const set = (l1Exit, more = {}) => {
        const map = JSON.parse(m.get("p2pfiat_user_positions"));
        Object.assign(map["pos-1"], { l1Exit }, more);
        m.set("p2pfiat_user_positions", JSON.stringify(map));
      };
      if (s.confirmed === hops) return set({ stage: "waiting_csv" }, { onchain: true }), { done: true };
      if (s.sent > s.confirmed) return { waitingConfirm: true };
      if (!s.vault.some((u) => u.status.confirmed)) throw new Error("Insufficient funds");
      set({ stage: "unrolling" });
      if (s.accept) s.sent++;
      return { txid: TX("d1"), waitingConfirm: false };
    },
    _txKnown: async () => s.accept,
  });
  return { s, step: (opts) => wallet.autoUnrollStep("pos-1", opts), mine: () => JSON.parse(m.get("p2pfiat_user_positions"))["pos-1"], wallet };
}

test("a user without onchain sats: the fees come from Spending, then each step waits for its block", async () => {
  const { s, step, mine } = harness({ spending: 20_000 });
  assert.equal((await step()).state, "funding");
  assert.deepEqual(s.moved, [2_050]);
  assert.equal((await step()).state, "funding", "not confirmed yet");
  assert.equal(s.sent, 0);
  s.vault[0].status.confirmed = true;
  assert.equal((await step()).state, "unrolling");
  assert.equal(autoExitBegun(mine()), true);
  assert.equal((await step()).state, "unrolling");
  assert.equal(s.sent, 1, "the second transaction waits for the first");
  s.confirmed = 1;
  await step();
  assert.equal(mine().autoExit.steps, 2);
  s.confirmed = 2;
  assert.equal((await step()).state, "onchain");
  assert.equal(mine().onchain, true);
  assert.equal(mine().status, "open");
  assert.deepEqual(s.moved, [2_050], "moved once");
});

test("no sats anywhere: it asks for them, and goes on by itself once they arrive", async () => {
  const { s, step, mine } = harness({ spending: 500 });
  const e = await step();
  assert.deepEqual([e.state, e.needSats, e.address], ["no_funds", 2_050, "tb1pvault"]);
  assert.deepEqual([s.moved.length, s.sent], [0, 0]);
  assert.equal(mine().l1Exit, undefined);
  s.vault.push({ value: 3_000, payout: false, status: { confirmed: true } });
  assert.equal((await step()).state, "unrolling");
});

test("fees the wallet cannot pay after all are topped up, though the estimate says there is enough", async () => {
  // live 2026-12-29: 3,031 sats in two coins, 1,780 estimated, more needed at 5 sat/vB
  assert.equal(unrollFunding(1_780, { vault: { confirmed: 3_031 } }).state, "ready");
  assert.equal(unrollFunding(1_780, { vault: { confirmed: 3_031 }, refused: true }).state, "short");
  assert.equal(unrollFunding(1_780, { vault: { confirmed: 3_031, unconfirmed: 2_000 }, refused: true }).state, "wait");
  // the top-up is for the fees, not for what the wallet holds already
  for (const held of [{ vault: { confirmed: 100_000 } }, { payouts: { confirmed: 100_000 } }]) {
    assert.deepEqual(unrollFunding(1_000, { ...held, spending: 500_000, refused: true }), { state: "move", sats: 2_500 });
  }
  const { s, step, wallet } = harness({ vault: 3_031, spending: 20_000 });
  wallet.executeUnrollStep = async () => {
    throw new Error("Insufficient funds");
  };
  assert.equal((await step()).state, "funding");
  assert.equal(s.moved.length, 1);
  // before the first transaction the limit holds here too
  const small = harness({ vault: 3_031, spending: 20_000 });
  const { planUnroll } = small.wallet;
  Object.assign(small.wallet, { executeUnrollStep: wallet.executeUnrollStep, planUnroll: async () => ({ ...(await planUnroll()), bumperBalanceSats: 3_031 }) });
  assert.equal((await small.step({ maxCostSats: 3_000 })).state, "too_costly");
  assert.equal(small.s.moved.length, 0);
});

test("an exit whose first transaction is on the network has begun, whoever sent it", async () => {
  const { s, step, mine } = harness({ vault: 50_000 });
  s.sent = 1;
  assert.equal((await step()).state, "unrolling");
  assert.deepEqual([autoExitBegun(mine()), mine().autoExit.steps], [true, 1]);
  await step();
  assert.equal(mine().autoExit.steps, 1, "counted once");
});

test("fees are paid by the key with the most confirmed sats", async () => {
  const w = Object.create(W.BrowserP2pFiatWallet.prototype);
  const key = (k) => ({ privHex: k.repeat(32) });
  Object.assign(w, { info: { network: "mutinynet" }, vaultKey: key("11"), userKey: key("22"), vaultPayment: { address: "vault" }, exitPayment: { address: "payouts" } });
  const coins = (list) => list.map(([value, confirmed]) => ({ txid: TX("aa"), vout: 0, value, status: { confirmed } }));
  const pick = async (vault, payouts) => {
    let first = null;
    w.esploraProvider = { getCoins: async (address) => ((first ??= address), coins(address === first ? vault : payouts)) };
    const { address, balanceSats } = await w.getVaultBumper();
    return [address, balanceSats];
  };
  assert.deepEqual(await pick([[2_500, true]], [[5_000, false]]), ["vault", 2_500]);
  assert.deepEqual(await pick([[9_000, false], [100, true]], [[2_500, true]]), ["payouts", 2_500]);
  assert.deepEqual(await pick([[1_000, false]], [[2_000, false]]), ["payouts", 2_000]);
  assert.deepEqual(await pick([], []), ["vault", 0]);
});

test("a wallet with little in Spending moves all of it", async () => {
  const { s, step, mine } = harness({ spending: 1_500 });
  assert.equal((await step()).state, "funding");
  assert.deepEqual([s.moved, mine().autoExit.movedSats], [["all"], 1_497]);
});

test("a move from Spending that fails is not tried again at once", async () => {
  const { s, step, mine, wallet } = harness({ spending: 20_000 });
  s.moveFails = true;
  assert.equal((await step()).state, "no_funds");
  s.moveFails = false;
  assert.equal((await step()).state, "no_funds");
  assert.equal(s.moved.length, 0);
  const map = { "pos-1": mine() };
  map["pos-1"].autoExit.fundAt -= FUND_RETRY_MS;
  m.set("p2pfiat_user_positions", JSON.stringify(map));
  assert.equal((await step()).state, "funding");
  assert.equal(s.moved.length, 1);
  // with Arkade offline there is no batch to move them in
  const off = harness({ spending: 20_000 });
  off.wallet.arkOnline = false;
  assert.equal((await off.step()).state, "no_funds");
  assert.equal(off.s.moved.length, 0);
  // and an explorer that does not answer decides nothing
  const blind = harness({ spending: 20_000 });
  blind.s.explorerDown = true;
  await assert.rejects(blind.step(), /could not be read/);
  assert.equal(blind.s.moved.length, 0);
});

test("an exit that costs too much is not started, but one that has begun is finished", async () => {
  const { s, step, mine } = harness({ vault: 50_000 });
  assert.deepEqual([(await step({ maxCostSats: 699 })).state, s.sent], ["too_costly", 0]);
  assert.equal((await step({ maxCostSats: 700 })).state, "unrolling");
  s.confirmed = 1;
  await step({ maxCostSats: 1 });
  assert.equal(s.sent, 2);
  assert.equal(mine().autoExit.steps, 2);
});

test("a step the network refuses leaves no trace, and is tried again", async () => {
  const { s, step, mine } = harness({ vault: 50_000 });
  s.accept = false;
  assert.equal((await step()).state, "retry");
  assert.equal(mine().l1Exit, undefined, "the position can still be renewed and recovered");
  assert.equal(autoExitBegun(mine()), false);
  s.accept = true;
  assert.equal((await step()).state, "unrolling");
  assert.equal(mine().l1Exit.stage, "unrolling");
});

test("a coin that was settled, swept, or perhaps spent is not exited", async () => {
  for (const coin of [{ isSpent: true }, { isSwept: true }]) {
    const { s, step } = harness({ vault: 50_000, coin });
    assert.deepEqual([(await step()).state, s.sent], ["gone", 0]);
  }
  const { s, step, wallet, mine } = harness({ vault: 50_000 });
  wallet.arkOnline = false;
  m.set("p2pfiat_user_positions", JSON.stringify({ "pos-1": { ...mine(), pendingRenew: { at: 1 } } }));
  assert.deepEqual([(await step()).state, s.sent], ["unsure", 0]);
  m.set("p2pfiat_user_positions", JSON.stringify({ "pos-1": { ...mine(), pendingRenew: undefined } }));
  assert.equal((await step()).state, "unrolling", "offline, the cached exit is enough");
});

/** A roll or close that Arkade has, `secs` ago, and that the LP did not finish. */
const flight = (secs, kind = "roll") => ({ checkpointInFlight: { kind, arkTxid: TX("a7"), startedAt: Math.floor(Date.now() / 1000) - secs, failed: true } });
const locked = { isSpent: true, spentBy: TX("cc"), arkTxId: TX("a7") }; // as Arkade shows it, live 2026-12-30
const patchPos = (mine, patch) => m.set("p2pfiat_user_positions", JSON.stringify({ "pos-1": { ...mine(), ...patch } }));
const LONG_AGO = STALE_FINISH_AFTER_MS / 1000 + 60;

test("a coin that a half-done roll or close holds goes to Bitcoin, though Arkade calls it spent", async () => {
  for (const kind of ["roll", "close"]) {
    const { s, step, mine } = harness({ vault: 50_000, coin: locked });
    patchPos(mine, { ...flight(30, kind), ...(kind === "close" ? { pendingClose: { closeTxid: TX("a7") } } : {}) });
    assert.deepEqual([(await step()).state, s.sent], ["locked", 0], "the LP may still finish it");
    patchPos(mine, flight(LONG_AGO, kind));
    assert.deepEqual([(await step()).state, s.sent], ["unrolling", 1]);
    s.confirmed = 1;
    assert.deepEqual([(await step()).state, s.sent], ["unrolling", 2], "and it is finished");
    s.confirmed = 2;
    assert.equal((await step()).state, "onchain");
    assert.deepEqual([mine().onchain, mine().status], [true, "open"]);
  }
});

test("without a record of the half-done step the app waits as long from when it saw it", async () => {
  const { s, step, mine } = harness({ vault: 50_000, coin: locked });
  assert.deepEqual([(await step()).state, (await step()).state, s.sent], ["locked", "locked", 0]);
  const at = mine().autoExit;
  const waited = { ...at, lockedAt: at.lockedAt - STALE_FINISH_AFTER_MS };
  patchPos(mine, { autoExit: waited });
  s.coin = { ...locked, arkTxId: TX("a8") };
  assert.deepEqual([(await step()).state, s.sent], ["locked", 0], "another transaction gets its own time");
  s.coin = locked;
  patchPos(mine, { autoExit: waited });
  assert.deepEqual([(await step()).state, s.sent], ["unrolling", 1]);
});

test("a step that went through is not exited, also when the exit had begun", async () => {
  for (const begun of [false, true]) {
    const { s, step, mine, wallet } = harness({ vault: 50_000, coin: locked });
    s.made = [{ txid: TX("a7"), vout: 0 }];
    patchPos(mine, { ...flight(LONG_AGO), ...(begun ? { autoExit: { coin: TX("c1"), steps: 1 }, l1Exit: { stage: "unrolling" } } : {}) });
    const rolled = { ...mine(), vtxoTxid: TX("a7") };
    delete rolled.l1Exit;
    delete rolled.autoExit;
    patchPos(mine, { checkpointInFlight: { ...mine().checkpointInFlight, rolled } });
    wallet.cachePositionUnroll = async () => {};
    assert.deepEqual([(await step()).state, s.sent], ["gone", 0]);
    assert.deepEqual([mine().vtxoTxid, mine().checkpointInFlight, mine().l1Exit], [TX("a7"), undefined, undefined], "the app goes on with the new contract");
  }
  // settled in a batch, or by a transaction whose first payout is too small to be a coin
  for (const [coin, made] of [[{ ...locked, settledBy: TX("bb") }, []], [locked, [{ txid: TX("a7"), vout: 1 }]]]) {
    const { s, step } = harness({ vault: 50_000, coin });
    s.made = made;
    assert.deepEqual([(await step()).state, s.sent], ["gone", 0]);
  }
});

test("the exit signs nothing for a half-done step, and applies a close without a payout to the user", async () => {
  const tx = new Transaction({ allowUnknownOutputs: true });
  tx.addInput({ txid: TX("c1"), index: 0 });
  tx.addOutput({ script: new Uint8Array([0x6a]), amount: 0n }); // too small to be a coin
  tx.addOutput({ script: new Uint8Array([0x51]), amount: 33_400n });
  const close = (secs) => {
    const f = flight(secs, "close");
    f.checkpointInFlight.signedArkTxB64 = base64.encode(tx.toPSBT());
    return { ...f, pendingClose: { closeTxid: TX("a7"), userPayoutSats: 0, closeSpotUsd: 40_000 } };
  };
  for (const secs of [30, LONG_AGO]) {
    for (const [coin, made, status] of [[locked, [{ txid: TX("a7"), vout: 1 }], "closed"], [{ ...locked, settledBy: TX("bb") }, [], "open"]]) {
      const { s, step, mine, wallet } = harness({ vault: 50_000, coin });
      let asked = 0;
      wallet._twoStepFinalize = async () => void asked++;
      s.made = made;
      patchPos(mine, close(secs));
      assert.deepEqual([(await step()).state, s.sent, asked], ["gone", 0, 0]);
      assert.equal(mine().status, status);
      if (status === "closed") assert.deepEqual([mine().userPayoutSats, mine().checkpointInFlight, mine().pendingClose, mine().autoExit?.state], [0, undefined, undefined, undefined]);
    }
  }
});

test("a half-done step is no reason to wait: the coin cannot be renewed any more", () => {
  const old = (secs) => ({ checkpointInFlight: { arkTxid: TX("a7"), startedAt: NOW - secs } });
  assert.deepEqual([halfDone(old(60), NOW * 1000), halfDone(old(LONG_AGO), NOW * 1000), halfDone({}, NOW * 1000)], [false, true, false]);
  const closing = { pendingClose: { closeTxid: TX("a7") } };
  assert.equal(due(21 * HOUR, {}, old(LONG_AGO)), true, "without a try to renew");
  assert.equal(due(21 * HOUR, {}, { ...old(LONG_AGO), ...closing }), true);
  assert.equal(due(2 * HOUR, {}, { ...old(60), ...closing }), false, "a close that is under way");
  assert.equal(due(2 * HOUR, {}, closing), false);
  assert.equal(due(23 * HOUR, {}, old(LONG_AGO)), false, "not before the coin is near its end");
});

test("a renewal clears the exit of the coin before it", () => {
  const { wallet, mine } = harness();
  m.set("p2pfiat_user_positions", JSON.stringify({ "pos-1": { ...mine(), l1Exit: { stage: "unrolling" }, autoExit: { coin: TX("c1"), state: "funding" } } }));
  const r = wallet._applyRenewedCoin("pos-1", { vtxoTxid: TX("c9"), vtxoVout: 0 });
  assert.deepEqual([r.vtxoTxid, r.l1Exit, r.autoExit], [TX("c9"), undefined, undefined]);
});
