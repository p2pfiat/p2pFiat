// Renewing the protection in one transaction: the long that is there fills its side of the contract
// up again. The real wallet code against the real LP, with Arkade simulated.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => mem.get(k) ?? null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

import * as sdk from "@arkade-os/sdk";
import { hex, base64 } from "@scure/base";
import { attachTapscriptSig, randomEvenKey, schnorrSign, tapLeafHash, tapscriptSighash } from "../src/crypto.mjs";
import { buildDefaultArkScript } from "../src/contract.mjs";
import { createLpServer } from "../src/lp.mjs";
import { positionResult } from "../src/lp-result.mjs";
import { coverFallPct } from "../web/src/renew-cover.js";
import { checkTopUpSplit, coverPrice, topUpSats, userEquitySats } from "../web/src/settle-check.js";
import { createCoinReservations } from "../web/src/tx-queue.js";
import { adaptorComplete, adaptorSecret, adaptorSign, adaptorVerify, newLink, secretOf } from "../web/src/adaptor.js";
import { checkpointSighash } from "../web/src/ark-tx-verify.js";
import { schnorr } from "@noble/curves/secp256k1.js";
const W = await import("../web/src/wallet.js");

const DAY = 86_400;
const [server, sweeper, user, lpKey] = Array.from({ length: 4 }, () => randomEvenKey());
const INFO = {
  signerPubkey: `02${server.pubHex}`,
  forfeitPubkey: `02${sweeper.pubHex}`,
  forfeitAddress: "tb1qz5zgustrxzztljhfr5pm8s4m0a4v0pzqzct90v",
  checkpointTapscript: hex.encode(sdk.CSVMultisigTapscript.encode({ timelock: { type: "seconds", value: 4_096n }, pubkeys: [sweeper.pubXOnly] }).script),
  network: "mutinynet", unilateralExitDelay: "2048", boardingExitDelay: "604672", dust: "330", fees: { intentFee: {}, txFeeRate: "0" },
};
const decode = (b64) => sdk.Transaction.fromPSBT(base64.decode(b64));
const scriptOf = (key) => buildDefaultArkScript(key.pubXOnly, server.pubXOnly, 2048n);
const pk = (script) => hex.encode(script.pkScript);
const coins = new Map();
const addCoin = (txid, vout, value, script, days = 6) =>
  coins.set(`${txid}:${vout}`, {
    txid, vout, value, script, isSpent: false, isSwept: false, isUnrolled: false, virtualStatus: { state: "settled" }, status: { confirmed: true },
    createdAt: new Date(), expiresAt: new Date(Date.now() + days * DAY * 1000),
  });
const live = (script) => [...coins.values()].filter((c) => !c.isSpent && c.script === script);

/** Signs what is signed by every owner, as Arkade does; `finalizeTx` wants every signature of every coin. */
const submitted = new Map();
let submitFault = null;
const arkade = {
  getInfo: async () => INFO,
  getPendingTxs: async () => [],
  submitTx: async (tx, cks) => {
    if (submitFault) throw submitFault;
    const parsed = decode(tx);
    const prev = Array.from({ length: parsed.inputsLength }, (_, i) => parsed.getInput(i).witnessUtxo);
    assert.equal(prev.reduce((s, w) => s + w.amount, 0n) >= Array.from({ length: parsed.outputsLength }, (_, i) => parsed.getOutput(i).amount).reduce((a, b) => a + b, 0n), true, "no sats from nowhere");
    for (let i = 0; i < parsed.inputsLength; i++) {
      const leaf = parsed.getInput(i).tapLeafScript[0][1].slice(0, -1);
      const owners = sdk.MultisigTapscript.decode(leaf).params.pubkeys.map(hex.encode).filter((k) => k !== server.pubHex.slice(-64));
      sdk.verifyTapscriptSignatures(parsed, i, owners);
      const sh = tapscriptSighash(parsed, i, prev.map((w) => w.script), prev.map((w) => w.amount), leaf);
      attachTapscriptSig(parsed, i, server.pubXOnly, tapLeafHash(leaf), schnorrSign(server, sh));
    }
    const signed = cks.map((b64) => {
      const ck = decode(b64);
      const input = ck.getInput(0);
      const spent = coins.get(`${hex.encode(input.txid)}:${input.index}`);
      if (spent?.isSpent) throw new Error("VTXO_ALREADY_SPENT");
      if (spent) spent.isSpent = true;
      const leaf = input.tapLeafScript[0][1].slice(0, -1);
      const sh = tapscriptSighash(ck, 0, [input.witnessUtxo.script], [input.witnessUtxo.amount], leaf);
      attachTapscriptSig(ck, 0, server.pubXOnly, tapLeafHash(leaf), schnorrSign(server, sh));
      return base64.encode(ck.toPSBT());
    });
    submitted.set(parsed.id, parsed);
    // in another order than they were sent: Arkade promises none
    return { arkTxid: parsed.id, finalArkTx: base64.encode(parsed.toPSBT()), signedCheckpointTxs: signed.reverse() };
  },
  finalizeTx: async (txid, cks) => {
    const tx = submitted.get(txid);
    assert.equal(cks.length, tx.inputsLength, "a checkpoint for every coin");
    for (const b64 of cks) {
      const ck = decode(b64);
      const leaf = ck.getInput(0).tapLeafScript[0][1].slice(0, -1);
      sdk.verifyTapscriptSignatures(ck, 0, sdk.MultisigTapscript.decode(leaf).params.pubkeys.map(hex.encode));
    }
    for (let i = 0; i < tx.outputsLength; i++) {
      const o = tx.getOutput(i);
      if (o.amount > 0n) addCoin(txid, i, Number(o.amount), hex.encode(o.script));
    }
  },
};
for (const m of Object.keys(arkade)) sdk.RestArkProvider.prototype[m] = (...a) => arkade[m](...a);
const indexer = {
  getVtxos: async ({ outpoints } = {}) => ({ vtxos: (outpoints || []).map((o) => coins.get(`${o.txid}:${o.vout}`)).filter(Boolean) }),
  // never empty: the LP would ask again for seconds, and look at nothing else meanwhile
  getVtxoChain: async ({ txid }) => ({ chain: [{ txid, type: "INDEXER_CHAINED_TX_TYPE_COMMITMENT" }] }),
};
for (const m of Object.keys(indexer)) sdk.RestIndexerProvider.prototype[m] = (...a) => indexer[m](...a);
const onBitcoin = new Set();
let price = 60_000;
let clockOffset = 0;
const realNow = Date.now;
Date.now = () => realNow() + clockOffset;
globalThis.fetch = async (u) => {
  const url = String(u?.url || u);
  if (/coinbase\.com/.test(url)) return Response.json({ data: { amount: String(price) } });
  if (/bitstamp/.test(url)) return Response.json({ last: String(price) });
  if (/\/tx\/[0-9a-f]{64}/.test(url)) return new Response("Transaction not found", { status: onBitcoin.has(url.split("/tx/")[1].slice(0, 64)) ? 200 : 404 });
  return new Response("{}", { status: 503 });
};

let lp;
let dataDir;
let change = null; // what an LP that is not honest does to its answers
const sent = [];
const startLp = (extra = {}) =>
  createLpServer({ enableHttp: false, dataDir, lpName: "t", lpKeyHex: lpKey.privHex, relays: [], manifestV7: true, manifestV8: true, ...extra });
const attach = async (extra) => {
  lp = await startLp(extra);
  lp.wallet.getVtxos = async () => live(pk(scriptOf(lpKey)));
  // its price is in before a test moves it
  for (let i = 0; i < 200; i++) {
    const q = await lp.handleRpc("quote", { notional: 10, currency: "USD", side: "short", termSecs: DAY }).catch(() => null);
    if (Number(q?.spotPrice ?? q?.spotUsd) === price) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail("the LP has no price");
};
const wallet = Object.create(W.BrowserP2pFiatWallet.prototype);
// contracts from before every long was locked: they still have to close, renew and finish
wallet._refuseUnlocked = () => {};
const target = { pubkey: lpKey.pubHex, preferNip17: true, termSecs: DAY };
const callLp = async (_t, method, params) => {
  sent.push(method);
  const reply = JSON.parse(JSON.stringify(await lp.handleRpc(method, JSON.parse(JSON.stringify(params)))));
  return change ? change(method, params, reply) : reply;
};
const lpStore = () => JSON.parse(fs.readFileSync(path.join(dataDir, "lp.json")));
/** A price that the LP's feeds have too: it keeps the last one for a while. */
const moveTo = (p) => ((price = p), (clockOffset += 200_000));
const position = (id) => W.loadPositions()[id];
let next = 0;
async function fallen({ from = 60_000, to = 44_000, notional = 10 } = {}) {
  moveTo(from);
  addCoin((0xa0 + next++).toString(16).repeat(32), 0, 60_000, pk(scriptOf(user)));
  const pos = await wallet.openPosition(notional, target, "t", "USD", "short", { nowSpot: price });
  moveTo(to);
  return position(pos.positionId);
}

test("start the LP", async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lp-top-up-"));
  for (const c of "123456789") addCoin(c.repeat(64), 0, 400_000, pk(scriptOf(lpKey)));
  await attach();
  const { oracleQuorum } = await lp.handleRpc("quote", { notional: 10, currency: "USD", side: "short", termSecs: DAY });
  W.setWatchtowerPubkey(randomEvenKey().pubHex);
  Object.assign(wallet, {
    userKey: W.keyFromHex(user.privHex), serverXOnly: server.pubXOnly, exitDelaySecs: 2048n, info: INFO, userArkScript: scriptOf(user),
    arkProvider: arkade, indexerProvider: indexer, _coins: createCoinReservations(), _spotGuard: async () => price,
    _approvedOracles: () => oracleQuorum.oracles.map((o) => ({ pubkey: o.pubkey })),
    checkpointStepRetryMs: [5], closeConfirmIntervalMs: 1, cachePositionUnroll: async () => {}, registerWithWatchtower: async () => {},
    wallet: { getVtxos: async () => live(pk(scriptOf(user))), makeGetPendingTxIntentSignature: async () => ({}) },
    callLp,
  });
});
test.after(() => {
  lp?.close?.().catch?.(() => {});
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

test("in one transaction the position keeps its value and is covered 50% down again", async () => {
  const old = await fallen();
  const worth = userEquitySats(old, price, Math.floor(Date.now() / 1000));
  assert.ok(coverFallPct(old, price) > 25);
  const lpBefore = live(pk(scriptOf(lpKey))).reduce((s, c) => s + c.value, 0);
  sent.length = 0;
  const pos = await wallet.topUpPosition(old.positionId, { minRateBps: Number(old.fundingRateBpsPerDay) });
  assert.deepEqual(sent, ["roll/propose", "roll/finalize", "roll/finalize"], "no close and no open");
  assert.equal(submitted.get(pos.vtxoTxid).inputsLength, 2, "the contract and a coin of the LP");
  assert.equal(pos.positionId, old.positionId);
  assert.equal(pos.status, "open");
  assert.equal(pos.notional, old.notional);
  assert.equal(pos.openSpotPrice, 44_000);
  assert.ok(Math.abs(userEquitySats(pos, price, Math.floor(Date.now() / 1000)) - worth) <= 40, "the user's value");
  assert.ok(Math.abs(coverFallPct(pos, price)) < 0.5);
  assert.ok(coverPrice(pos, price).dropPct > 48);
  assert.equal(coins.get(`${pos.vtxoTxid}:0`).value, pos.totalCollateralSats);
  assert.equal(pos.disputeManifest.total_collateral_sats, pos.totalCollateralSats);
  // the LP paid exactly what the contract grew by, and keeps the same record
  const added = pos.totalCollateralSats - old.totalCollateralSats;
  assert.ok(added > 0);
  assert.equal(lpBefore - live(pk(scriptOf(lpKey))).reduce((s, c) => s + c.value, 0), added);
  const there = lpStore().positions[pos.positionId];
  for (const k of ["vtxoTxid", "totalCollateralSats", "contractPkScriptHex", "openSpotPrice", "lpCollateralSats"]) assert.equal(there[k], pos[k], k);
  assert.equal(there.lpCollateralSats, old.lpCollateralSats + added);
  assert.equal(positionResult(there, 0).paidToLpSats, 0, "what it added is no profit of the LP");
  assert.deepEqual(lpStore().pendingCheckpoints, {});
  // and it can be closed as any other
  const closed = await wallet.closePosition(pos.positionId, { nowSpot: price });
  assert.equal(closed.status, "closed");
});

test("the LP adds nothing before a real fall, on a long, when it is paused, or when the cover is gone", async () => {
  const pos = await fallen({ to: 49_000 });
  const ask = (extra = {}) => lp.handleRpc("roll/propose", { positionId: pos.positionId, manifestVersion: 4, maxManifestVersion: 8, topUp: true, ...extra });
  await assert.rejects(ask(), /did not fall far enough/);
  moveTo(29_000);
  await assert.rejects(ask(), /no longer covers this position in full/);
  moveTo(44_000);
  const terms = { spot: 44_000, lpEquity: pos.lpCollateralSats, userEquity: pos.userCollateralSats };
  assert.throws(() => topUpSats({ ...pos, side: "long" }, terms), /cannot be topped up/);
  // interest that was too little to pay out makes the pool cover less than the reserve of a new term
  const small = { side: "short", notional: 1, totalCollateralSats: 3_000, carriedInterestUsd: 1.5, exitReserveSats: 0 };
  assert.throws(() => topUpSats(small, { spot: 130_000, lpEquity: 1_077, userEquity: 1_923 }), /still has its full reserve/);
  assert.ok((await ask()).topUpSats > 0);
  lp.store.update((d) => void (d.settings = { ...d.settings, paused: true }));
  await assert.rejects(ask(), /not taking new positions/);
  lp.store.update((d) => void (d.settings.paused = false));
  const plain = await ask({ topUp: false });
  assert.equal(plain.lpCkB64, undefined, "a plain roll adds nothing");
  assert.equal(plain.newTotalCollateralSats, pos.totalCollateralSats);
});

test("an LP that is old, late or refuses leaves the position untouched", async () => {
  const pos = await fallen();
  const same = () => assert.deepEqual(position(pos.positionId), pos);
  change = (m, p, r) => {
    if (m !== "roll/propose") return r;
    const { lpCkB64, topUpSats: _, ...old } = r;
    return old;
  };
  await assert.rejects(wallet.topUpPosition(pos.positionId), /cannot add its side/);
  same();
  change = () => new Promise(() => {});
  await assert.rejects(wallet.topUpPosition(pos.positionId, { prepareMs: 30 }), /did not answer in time/);
  same();
  change = null;
  await assert.rejects(wallet.topUpPosition(pos.positionId, { minRateBps: 99 }), /was agreed/);
  same();
  submitFault = new Error("Arkade refuses");
  await assert.rejects(wallet.topUpPosition(pos.positionId), /Arkade refuses/);
  submitFault = null;
  same();
  assert.equal(coins.get(`${pos.vtxoTxid}:0`).isSpent, false);
});

test("the wallet refuses an LP that adds too little or takes something", async () => {
  const pos = await fallen();
  const nowSecs = Math.floor(Date.now() / 1000);
  const good = await lp.handleRpc("roll/propose", { positionId: pos.positionId, manifestVersion: 4, maxManifestVersion: 8, topUp: true });
  const split = { spot: price, newTotalSats: good.newTotalCollateralSats, userPaidSats: good.userSurplusSats, nowSecs };
  assert.equal(checkTopUpSplit(pos, split), good.topUpSats);
  const less = (by) => () => checkTopUpSplit(pos, { ...split, newTotalSats: split.newTotalSats - by });
  assert.throws(less(good.topUpSats), /adds no collateral/);
  assert.throws(less(Math.round(good.topUpSats / 2)), /leaves the other side/);
  // more than a new term needs is no gift: half of the watchtower's 1% comes from the user
  assert.throws(less(-5_000_000), /leaves the other side/);
  assert.throws(less(-100), /leaves the other side/);
  assert.throws(() => checkTopUpSplit(pos, { ...split, userPaidSats: 5_000 }), /pays out 5000 sats of your own/);
  assert.throws(() => checkTopUpSplit({ ...pos, side: "long" }, split), /do not add up/);
  assert.throws(() => checkTopUpSplit(pos, { ...split, newExitReserveSats: 6_000 }), /leaves/);
  // a coin that expires too soon would make the new contract expire with it
  for (const c of live(pk(scriptOf(lpKey)))) c.expiresAt = new Date(Date.now() + 6 * DAY * 1000);
  change = (m, p, r) => {
    if (m === "roll/propose") {
      const i = decode(r.lpCkB64).getInput(0);
      coins.get(`${hex.encode(i.txid)}:${i.index}`).expiresAt = new Date(Date.now() + 3_600_000);
    }
    return r;
  };
  await assert.rejects(wallet.topUpPosition(pos.positionId), /expires on Arkade too soon/);
  change = null;
  for (const c of live(pk(scriptOf(lpKey)))) c.expiresAt = new Date(Date.now() + 6 * DAY * 1000);
  assert.deepEqual(position(pos.positionId), pos);
});

test("the new term is that of the offer, and only one that the LP offers", async () => {
  const pos = await fallen();
  assert.equal(pos.termSecs, DAY);
  await assert.rejects(wallet.topUpPosition(pos.positionId, { termSecs: 5_000 }), /does not offer this term/);
  assert.deepEqual(position(pos.positionId), pos);
  await lp.close();
  await attach({ offerTiers: [{ termSecs: DAY, fundingRateBpsPerDay: 3, spreadBps: 5 }, { termSecs: 2 * DAY, fundingRateBpsPerDay: 4, spreadBps: 5 }] });
  const done = await wallet.topUpPosition(pos.positionId, { termSecs: 2 * DAY, minRateBps: 4 });
  assert.equal(done.termSecs, 2 * DAY);
  assert.equal(done.fundingRateBpsPerDay, 4);
  assert.equal(done.disputeManifest.ends_at - done.disputeManifest.opened_at, 2 * DAY);
  await lp.close();
  await attach();
});

test("after a crash the user can agree to a rate far below the old one, and to a dear price", async () => {
  const pos = await fallen();
  assert.equal(pos.fundingRateBpsPerDay, 3);
  await lp.close();
  await attach({ offerTiers: [{ termSecs: DAY, fundingRateBpsPerDay: -15, spreadBps: 120 }] });
  // nobody agreed to that: not in a top-up, not in a roll
  await assert.rejects(wallet.topUpPosition(pos.positionId), /was agreed/);
  await assert.rejects(wallet.prepareRoll(pos.positionId), /changes the rate from 3 to -15/);
  const done = await wallet.topUpPosition(pos.positionId, { minRateBps: -15 });
  assert.equal(done.fundingRateBpsPerDay, -15);
  // in two steps: this LP's own quote, with more in its price than the app takes by itself
  const quote = (limits) => wallet.checkedQuote(20, { ...target, ...(limits ? { limits } : {}) }, "USD", "short");
  const q = await quote({ maxFeeBps: 130, minRateBps: -15 });
  assert.deepEqual([q.spreadBps, q.openingFeeBps, q.fundingRateBpsPerDay], [120, 10, -15]);
  await assert.rejects(quote({ maxFeeBps: 129, minRateBps: -15 }), /opening fee: more than the limit/);
  await assert.rejects(quote({ maxFeeBps: 130, minRateBps: -14 }), /yield: less than the limit/);
  await assert.rejects(quote(null), /wrong spread/);
  await lp.close();
  await attach();
});

test("the user's watchtower keeps its bounty, or nothing is signed", async () => {
  const pos = await fallen();
  assert.ok(pos.disputeManifest.watchtower_bounty_sats > 0);
  // the LP cannot see the contract coin for a moment
  const all = indexer.getVtxos;
  indexer.getVtxos = async (q = {}) => {
    if (q.outpoints?.some((o) => o.txid === pos.vtxoTxid)) throw new Error("indexer down");
    return all(q);
  };
  await assert.rejects(wallet.topUpPosition(pos.positionId), /does not show the contract coin/);
  indexer.getVtxos = all;
  // an LP that went back to contracts without one
  await lp.close();
  await attach({ manifestV8: false });
  await assert.rejects(wallet.topUpPosition(pos.positionId), /no longer pays your watchtower/);
  assert.deepEqual(position(pos.positionId), pos);
  assert.equal(coins.get(`${pos.vtxoTxid}:0`).isSpent, false);
  await lp.close();
  await attach();
  const done = await wallet.topUpPosition(pos.positionId);
  assert.ok(done.disputeManifest.watchtower_bounty_sats > 0);
});

test("half done, it is finished later, also after a restart of the LP", async () => {
  const pos = await fallen();
  change = (m, p, r) => {
    if (m === "roll/finalize") throw new Error("connection lost");
    return r;
  };
  await assert.rejects(wallet.topUpPosition(pos.positionId), (e) => e.code === "CHECKPOINT_IN_FLIGHT" && /renewal has not happened/.test(e.message));
  change = null;
  const half = position(pos.positionId);
  assert.equal(half.vtxoTxid, pos.vtxoTxid, "still the old contract");
  assert.ok(half.checkpointInFlight.lpCkB64);
  assert.ok(Object.values(lpStore().pendingCheckpoints)[0].lpCoinCkB64, "the LP kept its own signature");
  await lp.close();
  await attach();
  assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: price }), "finished");
  const done = position(pos.positionId);
  assert.equal(done.vtxoTxid, half.checkpointInFlight.arkTxid);
  assert.equal(done.checkpointInFlight, undefined);
  assert.ok(Math.abs(coverFallPct(done, price)) < 0.5);
  assert.equal(lpStore().positions[pos.positionId].vtxoTxid, done.vtxoTxid);
  assert.equal(coins.get(`${done.vtxoTxid}:0`).value, done.totalCollateralSats);
});

test("three at the same moment lock no more than two coins either", async () => {
  const all = [await fallen(), await fallen(), await fallen()];
  change = (m, p, r) => {
    if (m === "roll/finalize") throw new Error("connection lost");
    return r;
  };
  const prepared = [];
  for (const pos of all) prepared.push(await wallet.prepareRoll(pos.positionId, { topUp: true }));
  const errors = await Promise.all(prepared.map((p) => wallet.commitRoll(p).then(() => null, (e) => e)));
  change = null;
  assert.equal(Object.values(lpStore().pendingCheckpoints).filter((c) => c.lpCoinCkB64).length, 2, errors.map((e) => e?.message).join(" | "));
  for (const pos of all.filter((p) => position(p.positionId).checkpointInFlight)) {
    assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: price, maxLossBps: 10_000 }), "finished");
  }
  assert.deepEqual(lpStore().pendingCheckpoints, {});
});

test("users who leave it half done lock at most two coins of the LP", async () => {
  const held = [];
  for (let i = 0; i < 2; i++) {
    const pos = await fallen();
    change = (m, p, r) => {
      if (m === "roll/finalize") throw new Error("connection lost");
      return r;
    };
    await assert.rejects(wallet.topUpPosition(pos.positionId), (e) => e.code === "CHECKPOINT_IN_FLIGHT");
    change = null;
    held.push(pos);
  }
  const third = await fallen();
  await assert.rejects(wallet.topUpPosition(third.positionId), /not finished yet/);
  assert.deepEqual(position(third.positionId), third);
  assert.equal(await wallet.resumeCheckpointInFlight(held[0].positionId, { nowSpot: price, maxLossBps: 10_000 }), "finished");
  assert.equal((await wallet.topUpPosition(third.positionId)).status, "open");
  assert.equal(await wallet.resumeCheckpointInFlight(held[1].positionId, { nowSpot: price, maxLossBps: 10_000 }), "finished");
});

test("the user signs last: the LP never gets the last signature, and finishes nothing itself", async () => {
  const pos = await fallen();
  const calls = [];
  const inStore = [];
  change = (m, p, r) => {
    if (m === "roll/finalize") {
      calls.push(p);
      inStore.push(lpStore().pendingCheckpoints[`roll:${pos.positionId}`]);
    }
    return r;
  };
  const done = await wallet.topUpPosition(pos.positionId);
  change = null;
  const [first, second] = calls;
  assert.deepEqual(second, { positionId: pos.positionId, arkTxid: done.vtxoTxid, finished: true }, "only told, after Arkade had it");
  assert.equal(first.signedCkB64, undefined);
  // the signature it did get is worth nothing without the secret
  const { hash } = checkpointSighash(decode(inStore[0].ckUnsignedB64));
  const promised = hex.decode(inStore[0].link.sigHex);
  assert.equal(schnorr.verify(promised, hash, user.pubXOnly), false);
  assert.equal(adaptorVerify(promised, user.pubXOnly, hash, first.link.pointHex), true);
  assert.equal(JSON.stringify(calls).includes("linkSecretHex"), false);
});

test("the LP is gone after its signatures: the app finishes it alone, and the LP finds out itself", async () => {
  const pos = await fallen();
  const finalize = arkade.finalizeTx;
  arkade.finalizeTx = async () => {
    throw new Error("Arkade is busy");
  };
  await assert.rejects(wallet.topUpPosition(pos.positionId), (e) => e.code === "CHECKPOINT_IN_FLIGHT" && /Arkade did not finish it/.test(e.message));
  arkade.finalizeTx = finalize;
  assert.equal(position(pos.positionId).checkpointInFlight.signedCks.length, 2);
  const call = wallet.callLp;
  wallet.callLp = async () => {
    throw new Error("the LP is gone");
  };
  assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: price }), "finished");
  wallet.callLp = call;
  const done = position(pos.positionId);
  assert.equal(done.checkpointInFlight, undefined);
  assert.equal(lpStore().positions[pos.positionId].vtxoTxid, pos.vtxoTxid, "the LP does not know yet");
  // the LP looks every 30 s; a round that is under way may have been before this
  for (let i = 0; i < 100 && lpStore().positions[pos.positionId].vtxoTxid === pos.vtxoTxid; i++) {
    await lp.retryPendingFinalizes();
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(lpStore().positions[pos.positionId].vtxoTxid, done.vtxoTxid);
  assert.equal(lpStore().pendingCheckpoints[`roll:${pos.positionId}`], undefined);
  assert.equal((await wallet.closePosition(pos.positionId, { nowSpot: price })).status, "closed");
});

test("an LP that keeps back or falsifies one of its signatures gets no last signature", async () => {
  const cases = [
    [(r) => (r.lpCkSigHex = "11".repeat(64)), /did not sign the checkpoint of the contract/],
    [(r) => delete r.lpCkSigHex, /did not sign the checkpoint of the contract/],
    [(r) => (r.lpCoinSigHex = "11".repeat(64)), /did not sign the checkpoint of its own coin/],
    [(r) => delete r.lpCoinCkB64, /missing server checkpoint/],
  ];
  for (const [tamper, why] of cases) {
    const pos = await fallen();
    change = (m, p, r) => {
      if (m === "roll/finalize" && r.step) tamper(r);
      return r;
    };
    await assert.rejects(wallet.topUpPosition(pos.positionId), (e) => e.code === "CHECKPOINT_IN_FLIGHT" && why.test(e.message));
    change = null;
    assert.equal(position(pos.positionId).checkpointInFlight.signedCks, undefined, "nothing was signed");
    assert.equal(coins.has(`${position(pos.positionId).checkpointInFlight.arkTxid}:0`), false);
    // an honest answer to the same question finishes it
    assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: price, maxLossBps: 10_000 }), "finished");
  }
  const pos = await fallen();
  change = (m, p, r) => (delete r.userSignsLast, r);
  await assert.rejects(wallet.topUpPosition(pos.positionId), /wants the last signature/);
  change = null;
  assert.deepEqual(position(pos.positionId), pos);
});

test("the LP hands over nothing without the link, and with it the user cannot burn its coin", async () => {
  const pos = await fallen();
  const call = wallet.callLp;
  for (const link of [undefined, { pointHex: "02" + "11".repeat(32), sigHex: "11".repeat(64) }]) {
    wallet.callLp = (t, m, p) => call(t, m, m === "roll/finalize" ? { ...p, link } : p);
    await assert.rejects(wallet.topUpPosition(pos.positionId), /needs the user's linked signature/);
    assert.deepEqual(position(pos.positionId), pos);
    assert.equal(coins.get(`${pos.vtxoTxid}:0`).isSpent, false, "refused before Arkade");
  }
  wallet.callLp = call;
  // the user puts the checkpoint of the LP's coin on Bitcoin: from what everybody sees there, the LP
  // makes the user's signature on the other one
  const finalize = arkade.finalizeTx;
  arkade.finalizeTx = async () => {
    throw new Error("Arkade is busy");
  };
  await assert.rejects(wallet.topUpPosition(pos.positionId));
  arkade.finalizeTx = finalize;
  const cp = lpStore().pendingCheckpoints[`roll:${pos.positionId}`];
  const shown = decode(position(pos.positionId).checkpointInFlight.signedCks[1]).getInput(0).tapScriptSig.find(([k]) => hex.encode(k.pubKey) === lpKey.pubHex)[1];
  const secret = adaptorSecret(hex.decode(cp.lpCoinSigHex), shown, cp.link.pointHex);
  const { hash } = checkpointSighash(decode(cp.ckUnsignedB64));
  assert.equal(schnorr.verify(adaptorComplete(hex.decode(cp.link.sigHex), secret), hash, user.pubXOnly), true);
  assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: price }), "finished");
});

/** The proposal `r` with the same amounts, but a coin of the LP that needs the signatures of `keys`. */
function withOtherCoin(r, keys) {
  const arkTx = decode(r.arkTxB64);
  const [ck, lpCk] = [r.ckB64, r.lpCkB64].map(decode);
  const tree = (script, find) => ({ tapLeafScript: script.findLeaf(find), tapTree: script.encode() });
  const contract = lp.store.read().positions[r.positionId];
  const other = new sdk.VtxoScript([sdk.MultisigTapscript.encode({ pubkeys: keys }).script]);
  const coin = (c, t) => ({ txid: hex.encode(c.getInput(0).txid), vout: c.getInput(0).index, value: Number(c.getInput(0).witnessUtxo.amount), ...t });
  const outputs = [];
  for (let i = 0; i < arkTx.outputsLength; i++) if (arkTx.getOutput(i).amount > 0n) outputs.push(arkTx.getOutput(i));
  const built = sdk.buildOffchainTx(
    [
      coin(ck, tree(sdk.VtxoScript.decode(hex.decode(contract.contractTapTreeHex)), contract.settleScriptHex)),
      coin(lpCk, tree(other, hex.encode(sdk.MultisigTapscript.encode({ pubkeys: keys }).script))),
    ],
    outputs.map(({ script, amount }) => ({ script, amount })),
    sdk.CSVMultisigTapscript.decode(hex.decode(INFO.checkpointTapscript))
  );
  const b64 = (tx) => base64.encode(tx.toPSBT());
  return { ...r, arkTxB64: b64(built.arkTx), ckB64: b64(built.checkpoints[0]), lpCkB64: b64(built.checkpoints[1]) };
}

test("a coin of the LP that needs yet another signature is refused before anything is signed", async () => {
  const pos = await fallen();
  const extra = randomEvenKey();
  for (const keys of [
    [lpKey.pubXOnly, extra.pubXOnly, server.pubXOnly],
    [extra.pubXOnly, server.pubXOnly],
    [lpKey.pubXOnly, extra.pubXOnly],
  ]) {
    change = (m, p, r) => (m === "roll/propose" ? withOtherCoin(r, keys) : r);
    sent.length = 0;
    await assert.rejects(wallet.topUpPosition(pos.positionId), /needs other signatures than those of the LP and Arkade/);
    change = null;
    assert.equal(sent.includes("roll/finalize"), false);
    assert.deepEqual(position(pos.positionId), pos);
  }
});

test("signatures that the LP adds to its answer do not get into the finished checkpoints", async () => {
  const pos = await fallen();
  const poison = (b64, pubHex) => {
    const ck = decode(b64);
    ck.updateInput(0, { tapScriptSig: [...ck.getInput(0).tapScriptSig, [{ pubKey: hex.decode(pubHex), leafHash: checkpointSighash(ck).leafHash }, new Uint8Array(64).fill(7)]] });
    return base64.encode(ck.toPSBT());
  };
  change = (m, p, r) => {
    if (m !== "roll/finalize" || !r.step) return r;
    return { ...r, serverCkB64: poison(poison(r.serverCkB64, user.pubHex), lpKey.pubHex), lpCoinCkB64: poison(r.lpCoinCkB64, lpKey.pubHex) };
  };
  const finalize = arkade.finalizeTx;
  let got;
  arkade.finalizeTx = (txid, cks) => ((got = cks), finalize(txid, cks));
  assert.equal((await wallet.topUpPosition(pos.positionId)).status, "open");
  arkade.finalizeTx = finalize;
  change = null;
  assert.deepEqual(got.map((b64) => decode(b64).getInput(0).tapScriptSig.length), [3, 2]);
});

test("the LP takes over a finished renewal once, and only from the contract it renews", async () => {
  const pos = await fallen();
  const key = `roll:${pos.positionId}`;
  const call = wallet.callLp;
  let kept;
  const tellLater = async (t, m, p) => {
    if (p.finished) throw new Error("the LP is gone");
    const r = await call(t, m, p);
    if (m === "roll/finalize") kept = lpStore().pendingCheckpoints[key];
    return r;
  };
  wallet.callLp = tellLater;
  const done = await wallet.topUpPosition(pos.positionId);
  wallet.callLp = call;
  const tell = () => lp.handleRpc("roll/finalize", { positionId: pos.positionId, arkTxid: done.vtxoTxid.toUpperCase(), finished: true });
  // the old contract is on Bitcoin: the LP's exit of it goes on
  lp.store.update((d) => void (d.positions[pos.positionId].forcedExit = { stage: "waiting" }));
  await assert.rejects(tell(), /cannot be taken over now/);
  assert.equal(lpStore().positions[pos.positionId].vtxoTxid, pos.vtxoTxid);
  // an exit that is not there yet ends with the old contract
  lp.store.update((d) => void (d.positions[pos.positionId].forcedExit = { stage: "unrolling" }));
  // with its coin on Bitcoin the renewal must get there too, which linked-renewals.mjs does
  onBitcoin.add(pos.vtxoTxid);
  await assert.rejects(tell(), /cannot be taken over now/);
  onBitcoin.clear();
  const answers = await Promise.allSettled([tell(), tell(), lp.retryPendingFinalizes()]);
  assert.ok(answers.slice(0, 2).filter((a) => a.status === "fulfilled").length <= 1);
  const after = lpStore().positions[pos.positionId];
  assert.equal(after.vtxoTxid, done.vtxoTxid);
  assert.equal(after.rollCount, 1);
  assert.equal(after.forcedExit.stage, "dropped");
  // an old record cannot bring the old terms back
  lp.store.update((d) => void Object.assign(d.positions[pos.positionId], { status: "closed" }));
  lp.store.update((d) => void (d.pendingCheckpoints[key] = kept));
  await assert.rejects(tell(), /cannot be taken over now/);
  assert.equal(lpStore().positions[pos.positionId].status, "closed");
  lp.store.update((d) => void delete d.pendingCheckpoints[key]);
});

test("linked signatures", () => {
  const [a, b] = [user, lpKey];
  assert.equal(adaptorSecret(new Uint8Array(64), new Uint8Array(65), "02".padEnd(66, "1")), null, "any item of a witness");
  const m = (n) => new Uint8Array(32).fill(n);
  const { secretHex, link } = newLink(a, m(1));
  const mine = hex.decode(link.sigHex);
  const theirs = adaptorSign(b, m(2), link.pointHex);
  assert.equal(adaptorVerify(mine, a.pubXOnly, m(1), link.pointHex), true);
  assert.equal(adaptorVerify(mine, a.pubXOnly, m(2), link.pointHex), false, "another message");
  assert.equal(adaptorVerify(theirs, b.pubXOnly, m(2), newLink(a, m(1)).link.pointHex), false, "another secret");
  const used = adaptorComplete(theirs, secretOf(secretHex));
  assert.equal(schnorr.verify(used, m(2), b.pubXOnly), true);
  const found = adaptorSecret(theirs, used, link.pointHex);
  assert.equal(schnorr.verify(adaptorComplete(mine, found), m(1), a.pubXOnly), true);
  assert.equal(adaptorSecret(mine, used, link.pointHex), null, "these two do not belong together");
});
