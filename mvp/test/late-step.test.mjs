/**
 * A roll or close the LP left half done, and finished on Bitcoin after the user left with the old
 * contract: the app must follow the money, not call the position closed for 0 sats.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { Transaction } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { keyFromHex } from "../src/crypto.mjs";
import { autoExitBegun, autoUnrollDue } from "../web/src/auto-unroll.js";
import { lateExitText, latePayoutOf, settledOnBitcoinText } from "../web/src/late-step.js";
import { createOfflineUnrollStore } from "../web/src/l1-exit.js";

const mem = new Map();
globalThis.localStorage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, String(v)), removeItem: (k) => mem.delete(k) };
const { BrowserP2pFiatWallet, loadPositions, savePositions } = await import("../web/src/wallet.js");

const USER = keyFromHex("11".repeat(32));
const MINE = "5120" + "a1".repeat(32); // the user's own script on Arkade
const NEXT = "5120" + "b2".repeat(32); // the new contract
const OLD = "c1".repeat(32);
const AT = 1_798_650_000;

const txOf = (inputs, outputs) => {
  const tx = new Transaction({ version: 3, allowUnknownOutputs: true });
  for (const [txid, index] of inputs) tx.addInput({ txid, index });
  for (const [script, amount] of outputs) tx.addOutput({ script: hex.decode(script), amount: BigInt(amount) });
  return tx;
};
const b64 = (tx) => base64.encode(tx.toPSBT());

/** The two transactions of a step that takes the 3,000 sats of the old contract. */
function step(kind, { payout = 2_000, topUp = false } = {}) {
  const ck = txOf([[OLD, 0]], [["5120" + "d4".repeat(32), 3_000]]);
  const lpCk = topUp ? txOf([["ee".repeat(32), 1]], [["5120" + "d5".repeat(32), 900]]) : null;
  const outs = kind === "roll" ? [[NEXT, topUp ? 3_900 : 3_000]] : [[MINE, payout], ["5120" + "e5".repeat(32), 3_000 - payout]];
  const ark = txOf([[ck.id, 0], ...(lpCk ? [[lpCk.id, 0]] : [])], outs);
  const flight = {
    kind, method: `${kind}/finalize`, arkTxid: ark.id, signedArkTxB64: b64(ark), ckB64: b64(ck), agreedSpot: 48_000, startedAt: AT - 9_000, failed: true, finalArkTxB64: b64(ark),
    ...(lpCk ? { lpCkB64: b64(lpCk) } : {}),
  };
  const pos = {
    positionId: "p", status: "open", side: "short", onchain: true, onchainBlockTime: AT - 5_000, vtxoTxid: OLD, vtxoVout: 0, totalCollateralSats: 3_000,
    userPubHex: USER.pubHex, lpPubHex: "22".repeat(32), openedAt: AT - 90_000, termSecs: 86_400, l1Exit: { stage: "waiting_csv", stepsDone: 5 },
    autoExit: { coin: OLD, steps: 5, state: "onchain" }, disputeManifest: { ends_at: AT - 3_600 },
  };
  if (kind === "roll") flight.rolled = { ...pos, onchain: undefined, onchainBlockTime: undefined, l1Exit: undefined, autoExit: undefined, vtxoTxid: ark.id, prevVtxoTxid: OLD, contractPkScriptHex: NEXT, totalCollateralSats: topUp ? 3_900 : 3_000 };
  else pos.pendingClose = { closeTxid: ark.id, userPayoutSats: payout, closeSpotUsd: 48_000, accruedInterestUsd: 0.01, at: AT - 9_000 };
  return { ck, ark, pos: { ...pos, checkpointInFlight: flight } };
}

/** The wallet, with an explorer that knows `chain[txid] = { confirmed }` and who spends the old contract. */
function wallet(pos, spentBy, { confirmed = true } = {}) {
  const w = Object.create(BrowserP2pFiatWallet.prototype);
  Object.assign(w, {
    esploraUrl: "http://x.test", arkOnline: false, userKey: USER, exitPayment: { script: hex.decode("5120" + USER.pubHex) },
    userArkScript: { pkScript: hex.decode(MINE) }, unrollStore: createOfflineUnrollStore(globalThis.localStorage, `u${Math.random()}`),
  });
  globalThis.fetch = async (url) => {
    const reply = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => String(body) });
    if (url.endsWith("/status")) return reply({ confirmed: true, block_time: AT - 5_000 });
    if (url.includes(`/tx/${OLD}/outspend/`)) return reply({ spent: true, txid: spentBy, status: { confirmed, block_time: AT } });
    return reply({ vout: [{ scriptpubkey: "5120" + "d4".repeat(32), value: 3_000 }] });
  };
  savePositions({ p: pos });
  return w;
}

test("a roll the LP finishes on Bitcoin: the app goes on with the new contract, and puts it there", async () => {
  const { ck, ark, pos } = step("roll");
  const w = wallet(pos, ck.id);
  assert.equal(await w.checkOnchainContracts(), true);
  const p = loadPositions().p;
  assert.deepEqual([p.status, p.vtxoTxid, p.prevVtxoTxid, p.totalCollateralSats, p.contractPkScriptHex], ["open", ark.id, OLD, 3_000, NEXT]);
  assert.deepEqual([p.onchain, p.checkpointInFlight, p.userPayoutSats], [undefined, undefined, undefined]);
  // the last transaction is the app's own to send: it has it, and its exit has begun
  assert.deepEqual([autoExitBegun(p), p.autoExit.late, p.l1Exit.stage], [true, "roll", "unrolling"]);
  assert.equal(autoUnrollDue(p, { nowSecs: AT + 60 }).due, true);
  const saved = w.unrollStore.getPosition(`${ark.id}:0`);
  assert.deepEqual(saved.chain.map((t) => t.txid), [ark.id, ck.id]);
  assert.equal(Transaction.fromPSBT(base64.decode(w.unrollStore.read().extraPsbts[ark.id])).id, ark.id);
});

test("nothing changes until the LP's transaction is in a block", async () => {
  const { ck, pos } = step("roll");
  const w = wallet(pos, ck.id, { confirmed: false });
  await w.checkOnchainContracts();
  assert.deepEqual([loadPositions().p.status, loadPositions().p.vtxoTxid], ["open", OLD]);
});

test("a renewal with a coin of the LP says that it also needs that coin on Bitcoin", async () => {
  const { ck, ark, pos } = step("roll", { topUp: true });
  const w = wallet(pos, ck.id);
  await w.checkOnchainContracts();
  const p = loadPositions().p;
  assert.deepEqual([p.status, p.vtxoTxid, p.totalCollateralSats, p.autoExit.late], ["open", ark.id, 3_900, "renewal"]);
  // until the LP's own coin is there, Bitcoin refuses the last transaction
  const known = globalThis.fetch;
  globalThis.fetch = async (url) => (url.includes(ark.id) || url.includes(ck.id) ? { ok: false, status: 404 } : known(url));
  Object.assign(w, {
    getVaultBalance: async () => ({ utxos: [{ value: 5_000, status: { confirmed: true } }] }),
    _mayLeave: () => true,
    planUnroll: async () => ({ alreadyConfirmed: false, estimatedFeeSats: 300, bumperBalanceSats: 5_000 }),
    executeUnrollStep: async () => {
      throw new Error(`Package rejected (transaction failed) — ${ark.id}: bad-txns-inputs-missingorspent`);
    },
  });
  const { state } = await w.autoUnrollStep("p");
  assert.equal(state, "retry");
  assert.match(lateExitText(state, loadPositions().p.autoExit), /needs the LP's own coin there/);
});

test("a close the LP finishes on Bitcoin: closed for the agreed payout, which the app brings within reach", async () => {
  const { ck, ark, pos } = step("close");
  const w = wallet(pos, ck.id);
  assert.equal(await w.checkOnchainContracts(), true);
  let p = loadPositions().p;
  assert.deepEqual([p.status, p.closeTxid, p.userPayoutSats, p.lpPayoutSats, p.closeSpotUsd, p.settledOnchain], ["closed", ark.id, 2_000, 1_000, 48_000, true]);
  const op = `${ark.id}:0`;
  assert.deepEqual([w.unrollStore.getSpendingExit(op).stage, w.unrollStore.listSpending().map((v) => [v.outpoint, v.value])], ["unrolling", [[op, 2_000]]]);

  // the last transaction still has to be sent; its fee may have to come from Spending first
  const asked = [];
  let vault = [];
  let sent = 0;
  const base = globalThis.fetch;
  globalThis.fetch = async (url) => (url.includes(ark.id) || url.includes(ck.id) ? { ok: false, status: 404 } : base(url));
  Object.assign(w, {
    arkOnline: true,
    vaultPayment: { address: "tb1pvault" },
    esploraProvider: { getFeeRate: async () => 2 },
    getVaultBalance: async () => ({ utxos: vault }),
    wallet: { getBalance: async () => ({ available: 50_000 }) },
    moveArkadeToVault: async (sats) => (asked.push(sats), "f0"),
    executeUnrollStep: async (a) => {
      assert.deepEqual(a, { outpoint: op, kind: "spending" });
      sent++;
      return { done: true };
    },
  });
  assert.deepEqual(w.latePayoutsDue().map((x) => x.positionId), ["p"]);
  assert.equal((await w.latePayoutStep("p")).state, "funding");
  // on their way: a fee paid with sats that are not confirmed is refused, so nothing is sent yet
  vault = [{ value: asked[0], status: { confirmed: false } }];
  assert.equal((await w.latePayoutStep("p")).state, "funding");
  assert.deepEqual([asked.length, sent], [1, 0], "moved once");
  vault = [{ value: asked[0], status: { confirmed: true } }];
  assert.equal((await w.latePayoutStep("p")).state, "onchain");
  assert.equal(w.latePayoutsDue().length, 0);
  p = loadPositions().p;
  assert.deepEqual([p.status, p.userPayoutSats, sent], ["closed", 2_000, 1]);
  assert.match(settledOnBitcoinText(p), /2.000 sats\. The payout is on Bitcoin\. When its waiting time is over/);
  assert.match(settledOnBitcoinText(p, { claimed: true }), /2.000 sats, paid to the Bitcoin Vault$/);
});

test("a payout too small to be a coin is not chased", async () => {
  const { ck, pos } = step("close", { payout: 100 });
  const w = wallet(pos, ck.id);
  await w.checkOnchainContracts();
  assert.deepEqual([loadPositions().p.status, loadPositions().p.userPayoutSats, w.latePayoutsDue().length], ["closed", 100, 0]);
  assert.match(settledOnBitcoinText(loadPositions().p), /100 sats, too small to be paid out on Bitcoin$/);
});

test("the last transaction is found in the wallet's own list when the record does not have it", async () => {
  const { ck, ark, pos } = step("roll");
  delete pos.checkpointInFlight.finalArkTxB64;
  mem.set("p2pfiat_final_ark_txs_v1", JSON.stringify([{ arkTxid: ark.id, finalArkTxB64: b64(ark) }]));
  const w = wallet(pos, ck.id);
  await w.checkOnchainContracts();
  mem.delete("p2pfiat_final_ark_txs_v1");
  assert.ok(w.unrollStore.read().extraPsbts[ark.id]);
});

test("when the operator took the coin first, the app says so and stops trying", async () => {
  for (const kind of ["roll", "close"]) {
    const { ck, ark, pos } = step(kind);
    const w = wallet(pos, ck.id);
    await w.checkOnchainContracts();
    const known = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const reply = (ok, body) => ({ ok, status: ok ? 200 : 404, json: async () => body, text: async () => "" });
      if (url.includes(`/tx/${ck.id}/outspend/0`)) return reply(true, { spent: true, txid: "77".repeat(32), status: { confirmed: true } });
      return url.includes(ark.id) ? reply(false, null) : known(url);
    };
    Object.assign(w, {
      _mayLeave: () => true,
      planUnroll: async () => ({ alreadyConfirmed: false, estimatedFeeSats: 300, bumperBalanceSats: 5_000 }),
      esploraProvider: { getFeeRate: async () => 2 },
      getVaultBalance: async () => assert.fail("no sats are asked for a coin that is gone"),
      executeUnrollStep: async () => assert.fail("nothing is sent"),
    });
    const res = kind === "roll" ? await w.autoUnrollStep("p") : await w.latePayoutStep("p");
    assert.equal(res.state, "lost");
    if (kind === "roll") assert.equal(autoUnrollDue(loadPositions().p, { nowSecs: AT + 60 }).due, false);
    else assert.equal(w.latePayoutsDue().length, 0);
  }
});

test("the last transaction of a roll waits for a fee that is confirmed, unless it is on the network", async () => {
  const { ck, ark, pos } = step("roll");
  const w = wallet(pos, ck.id);
  await w.checkOnchainContracts();
  const base = globalThis.fetch;
  let there = false;
  globalThis.fetch = async (url) => (url.includes(ck.id) || (url.includes(ark.id) && !there) ? { ok: false, status: 404 } : base(url));
  let vault = [{ value: 400, status: { confirmed: false } }]; // change of the old contract's exit
  const moved = [];
  let sent = 0;
  Object.assign(w, {
    arkOnline: true,
    indexerProvider: { getVtxos: async () => ({ vtxos: [] }) },
    _mayLeave: () => true,
    planUnroll: async () => ({ alreadyConfirmed: false, estimatedFeeSats: 700, bumperBalanceSats: 400 }),
    vaultPayment: { address: "tb1pvault" },
    getVaultBalance: async () => ({ utxos: vault }),
    wallet: { getBalance: async () => ({ available: 50_000 }) },
    moveArkadeToVault: async (sats) => (moved.push(sats), "f0"),
    executeUnrollStep: async () => (sent++, { txid: ark.id, waitingConfirm: there }),
  });
  assert.equal((await w.autoUnrollStep("p")).state, "funding");
  assert.deepEqual([moved.length, sent], [1, 0], "the sats come from Spending at once");
  vault = [{ value: 2_000, status: { confirmed: true } }];
  assert.equal((await w.autoUnrollStep("p")).state, "retry");
  assert.equal(sent, 1);
  there = true; // sent by the LP, or by this app before
  vault = [];
  assert.equal((await w.autoUnrollStep("p")).state, "unrolling");
  assert.deepEqual([moved.length, sent], [1, 2]);
});

test("a half-done step is looked up on Bitcoin also while Arkade does not say that the coin left", async () => {
  const { ck, ark, pos } = step("roll");
  const { onchain, onchainBlockTime, l1Exit, autoExit, ...onArkade } = pos;
  const w = wallet(onArkade, ck.id);
  Object.assign(w, { arkOnline: true, indexerProvider: { getVtxos: async () => ({ vtxos: [] }) } });
  await w.checkOnchainContracts();
  assert.equal(loadPositions().p.vtxoTxid, ark.id);
});

test("a close from before a change of Arkade's key pays to the script with the former key", () => {
  const late = { arkTxid: "a", ckTxid: "c", payoutSats: 2_000, payoutScriptHex: MINE };
  assert.equal(latePayoutOf(late, [NEXT]), null);
  assert.equal(latePayoutOf(late, [NEXT, MINE]).sats, 2_000);
});

test("any other transaction that spends the contract closes it as before", async () => {
  const { pos } = step("roll");
  const w = wallet(pos, "99".repeat(32));
  await w.checkOnchainContracts();
  const p = loadPositions().p;
  assert.deepEqual([p.status, p.closeTxid, p.settledOnchain, p.latePayout], ["closed", "99".repeat(32), true, undefined]);
});
