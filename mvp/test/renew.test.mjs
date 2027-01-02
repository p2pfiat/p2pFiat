// Renewing a contract coin: the real wallet code and the real LP against an Arkade operator that
// is simulated here, with real tree transactions, MuSig2 signatures and forfeit checks.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => mem.get(k) ?? null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

import * as sdk from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex, base64 } from "@scure/base";
import { keyFromHex, randomEvenKey } from "../src/crypto.mjs";
import { buildDlcContractScript, buildDisputeManifest, buildDefaultArkScript } from "../src/contract.mjs";
import { createLpServer } from "../src/lp.mjs";
import { askLp } from "../src/lp-admin-channel.mjs";
import { checkQuote, watchtowerBountyTerms, manifestSigValid, payoutScriptHex } from "../web/src/contract-check.js";
import { bountyScriptOf } from "../web/src/watchtower-bounty.js";
import {
  autoRenewal,
  MAX_BATCH_AT_OPEN_FEE_BPS,
  RENEW_RETRY_MS,
  estimateRenewIntentFeeSats,
  leafHasPubkey,
  mayRetryRenew,
  renewBlocked,
  renewDue,
  validateRenewFeePayer,
} from "../web/src/renew.js";
import { recordPositions } from "../web/src/activity.js";
import { contractKeyState, setServerKeys } from "../web/src/server-key.js";
import { longLockOf } from "../web/src/long-lock.js";
import { LocalOrderBook } from "../web/src/offerbook.js";
import * as W from "../web/src/wallet.js";
import { FakeArk, INFO, decode, low, oldServer, server, sweeper } from "./fixtures/fake-ark.mjs";

const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);

test("when a contract coin is renewed", () => {
  const at = (days) => new Date((NOW + days * DAY) * 1000);
  assert.equal(renewDue(at(4.9), 0, NOW), true);
  assert.equal(renewDue(at(5.1), 0, NOW), false);
  assert.equal(renewDue(at(-0.1), 99, NOW), false);
  assert.equal(renewDue(undefined, 99, NOW), false);
  // a long exit: as soon as it is free, not before
  assert.equal(renewDue(at(5.9), 5, NOW), true);
  assert.equal(renewDue(at(5.9), 4, NOW), true);
  assert.equal(renewDue(at(5.9), 3, NOW), false, "the watchtower can do three steps");
  assert.equal(renewDue(at(6.1), 99, NOW), false);
  assert.equal(renewDue(at(5.9), undefined, NOW), false);
  const coin = { value: 5000, expiresAt: at(2) };
  assert.equal(renewBlocked(coin, 5000, NOW), null);
  assert.match(renewBlocked(null, 5000, NOW), /not on Arkade/);
  assert.match(renewBlocked({ ...coin, isSpent: true }, 5000, NOW), /spent/);
  assert.match(renewBlocked({ ...coin, isUnrolled: true }, 5000, NOW), /onchain/);
  assert.equal(renewBlocked({ ...coin, isSwept: true }, 5000, NOW), null, "recovered");
  assert.equal(renewBlocked({ ...coin, isSwept: true, expiresAt: at(-3) }, 5000, NOW), null);
  assert.equal(renewBlocked({ ...coin, isSwept: true, expiresAt: at(6.5) }, 5000, NOW), null, "free, however fresh");
  assert.match(renewBlocked({ ...coin, isSwept: true, isUnrolled: true }, 5000, NOW), /onchain/);
  assert.match(renewBlocked({ ...coin, isSwept: true, isSpent: true }, 5000, NOW), /spent/);
  assert.match(renewBlocked({ ...coin, isSwept: true }, 5001, NOW), /value/);
  assert.match(renewBlocked({ ...coin, expiresAt: at(-1) }, 5000, NOW), /expired/);
  assert.match(renewBlocked({ ...coin, expiresAt: at(6.5) }, 5000, NOW), /free/);
  assert.match(renewBlocked(coin, 5001, NOW), /value/);
  assert.equal(mayRetryRenew({}, "p"), true);
  const tries = { a: { at: 1 }, b: { at: 1000 } };
  assert.equal(mayRetryRenew(tries, "p", 1000 + RENEW_RETRY_MS - 1), false);
  assert.equal(mayRetryRenew(tries, "p", 1000 + RENEW_RETRY_MS), true);
  // a failure Arkade never saw holds back only its own position
  const early = { a: { at: 1000, early: true } };
  assert.equal(mayRetryRenew(early, "p", 1001), true);
  assert.equal(mayRetryRenew(early, "a", 1001), false);
  assert.equal(mayRetryRenew(early, "a", 1000 + RENEW_RETRY_MS), true);
});

test("a renewal is not logged as a lock or a roll", () => {
  const log = {};
  const p = { positionId: "p", status: "open", vtxoTxid: "aa".repeat(32), openedAt: NOW, openSpotUsd: 90_000 };
  recordPositions(log, { p });
  const q = { ...p, prevVtxoTxid: p.vtxoTxid, vtxoTxid: "bb".repeat(32), renewedTxid: "bb".repeat(32), renewedAt: NOW + 5 };
  recordPositions(log, { p: q });
  assert.equal(log["aa".repeat(32)].kind, "open");
  assert.equal(log["bb".repeat(32)].kind, "renew");
  recordPositions(log, { p: { ...q, prevVtxoTxid: q.vtxoTxid, vtxoTxid: "cc".repeat(32), rollCount: 1, lastRolledAt: NOW + 9 } });
  assert.equal(log["bb".repeat(32)].kind, "renew");
  assert.equal(log["cc".repeat(32)].kind, "roll");
});

const ark = new FakeArk();
// the LP's providers (the SDK copy of mvp/) and the network both answer from the simulation
for (const m of ["getInfo", "getEventStream", "registerIntent", "deleteIntent", "confirmRegistration", "submitTreeNonces", "submitTreeSignatures", "submitSignedForfeitTxs"]) {
  sdk.RestArkProvider.prototype[m] = (...a) => ark[m](...a);
}
sdk.RestIndexerProvider.prototype.getVtxos = (...a) => ark.getVtxos(...a);
const realFetch = globalThis.fetch;
globalThis.fetch = async () => new Response("{}", { status: 503 });

const user = randomEvenKey();
const lpKey = randomEvenKey();
ark.parties = [user, lpKey];
let lp;
let restarts = 0;
test("start the LP", async () => {
  lp = await createLpServer({
    enableHttp: false,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "lp-renew-")),
    lpName: "test",
    lpKeyHex: lpKey.privHex,
    relays: [],
    manifestV8: true,
    manifestV9: true,
    batchAtOpen: true, // opt-in (LP_BATCH_AT_OPEN=1): the batch-at-open tests need it
    onServerKeyChange: () => (restarts += 1),
  });
});
test.after(async () => {
  globalThis.fetch = realFetch;
  await lp?.close?.();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

let n = 0;
/** An open position that both sides know, with its coin on the simulated Arkade. */
function openPosition(extra = {}, coin = {}) {
  const exitDelay = BigInt(INFO.unilateralExitDelay);
  const quorum = { threshold: 2, oracles: [1, 2, 3].map((i) => ({ pubkey: keyFromHex(String(i).repeat(64)).pubHex })) };
  const v7 = Number(extra.disputeManifest?.manifest_version) >= 7;
  const { vtxoScript, settleClosure, exitClosure, disputeClosure } = buildDlcContractScript(
    user.pubXOnly, lpKey.pubXOnly, server.pubXOnly, exitDelay, quorum,
    {
      partyLeaves: Number(extra.disputeManifest?.manifest_version) >= 4,
      ...(v7 ? { offchainDisputeV5: true, blindOracleV6: true, manifestV7: true } : {}),
    }
  );
  const vtxoTxid = String(++n).padStart(64, "0");
  const pos = {
    positionId: `pos-${n}`, status: "open", side: "short", currency: "USD", notional: 10, notionalUsd: 10, openedAt: NOW - 2 * DAY,
    vtxoTxid, vtxoVout: 0, openSpotUsd: 90_000, openSpotPrice: 90_000, termSecs: DAY, fundingRateBpsPerDay: 3, oracleQuorum: quorum,
    carriedInterestUsd: 0.02, totalCollateralSats: 22_222, userPubHex: user.pubHex, lpPubHex: lpKey.pubHex, lpPubkey: lpKey.pubHex,
    contractPkScriptHex: hex.encode(vtxoScript.pkScript), contractTapTreeHex: hex.encode(vtxoScript.encode()),
    settleScriptHex: hex.encode(settleClosure.script), exitScriptHex: hex.encode(exitClosure.script),
    disputeScriptHex: disputeClosure.scriptHex, disputeCsvSequence: disputeClosure.csvSequence, exitDelaySecs: Number(exitDelay),
    disputeControlBlockHex: "00", lpTransport: "nostr-nip17", lpUrl: "", exitSuite: { refund: { tx_hex: "00" } }, ...extra,
  };
  ark.coins.set(`${vtxoTxid}:0`, { txid: vtxoTxid, vout: 0, value: pos.totalCollateralSats, isSpent: false, expiresAt: new Date(Date.now() + 2 * DAY * 1000), ...coin });
  lp.store.update((d) => void (d.positions[pos.positionId] = structuredClone(pos)));
  const map = JSON.parse(mem.get("p2pfiat_user_positions") || "{}");
  map[pos.positionId] = pos;
  mem.set("p2pfiat_user_positions", JSON.stringify(map));
  return pos;
}
const mine = (id) => JSON.parse(mem.get("p2pfiat_user_positions"))[id];
const atLp = (id) => lp.store.read().positions[id];

let tamper = (_m, r) => r;
let sent = [];
const registered = [];
const wallet = Object.create(W.BrowserP2pFiatWallet.prototype);
// contracts from before every long was locked: they still have to close, renew and finish
wallet._refuseUnlocked = () => {};
/** As the app is: every long is locked. */
const asInApp = { _refuseUnlocked: W.BrowserP2pFiatWallet.prototype._refuseUnlocked };
Object.assign(wallet, {
  userKey: W.keyFromHex(user.privHex), serverXOnly: server.pubXOnly, exitDelaySecs: BigInt(INFO.unilateralExitDelay), info: INFO,
  userArkScript: buildDefaultArkScript(user.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay)),
  arkProvider: ark, indexerProvider: ark,
  callLp: async (_t, method, params) => {
    sent.push(method);
    const r = JSON.parse(JSON.stringify(await lp.handleRpc(method, JSON.parse(JSON.stringify(params)))));
    return tamper(method, r);
  },
  registerWithWatchtower: async (id) => void registered.push([id, mine(id).vtxoTxid]),
});
async function renew(pos, { fault = {}, change, allowPaid = false } = {}) {
  ark.fault = fault;
  ark.calls = [];
  sent = [];
  tamper = change || ((_m, r) => r);
  try {
    return await wallet.renewPosition(pos.positionId, { allowPaid });
  } finally {
    ark.fault = {};
    tamper = (_m, r) => r;
    await new Promise((r) => setTimeout(r, 30));
  }
}
const unchanged = (pos) => {
  assert.equal(mine(pos.positionId).vtxoTxid, pos.vtxoTxid);
  assert.equal(atLp(pos.positionId).vtxoTxid, pos.vtxoTxid);
  assert.equal(ark.coins.get(`${pos.vtxoTxid}:0`).isSpent, false);
};

test("a renewal gives both the same new coin, with the terms unchanged", async () => {
  const pos = openPosition();
  const r = await renew(pos);
  const rec = atLp(pos.positionId);
  assert.notEqual(r.vtxoTxid, pos.vtxoTxid);
  assert.equal(r.vtxoTxid, ark.leaf.id);
  assert.deepEqual(registered.at(-1), [pos.positionId, r.vtxoTxid]);
  assert.ok(ark.coins.get(`${r.vtxoTxid}:0`).expiresAt - Date.now() > 6.9 * DAY * 1000);
  for (const k of ["vtxoTxid", "prevVtxoTxid", "renewCount", "renewedTxid"]) assert.equal(rec[k], r[k], k);
  for (const k of ["notional", "openedAt", "totalCollateralSats", "fundingRateBpsPerDay", "carriedInterestUsd", "openSpotUsd", "termSecs"]) {
    assert.equal(r[k], pos[k], k);
    assert.equal(rec[k], pos[k], k);
  }
  for (const m of [r.disputeManifest, rec.disputeManifest]) {
    assert.equal(m.vtxo_outpoint, `${r.vtxoTxid}:0`);
    assert.equal(m.notional_fiat, 10.02);
    assert.equal(m.opened_at, pos.openedAt);
    assert.ok(manifestSigValid(m, m.user_manifest_sig_hex, user.pubHex));
    assert.ok(manifestSigValid(m, m.lp_manifest_sig_hex, lpKey.pubHex));
  }
  assert.ok(r.exitSuite.refund.user_sig && r.exitSuite.refund.tx_hex);
  assert.equal(rec.exitSuite.refund.user_sig, r.exitSuite.refund.user_sig);
  assert.equal(r.pendingRenew, undefined);
  assert.equal(Object.keys(lp.store.read().pendingFinalizes || {}).length, 0);
  assert.equal(ark.streams.size, 0, "event streams closed");
});

test("a renewed coin can be renewed again", async () => {
  const pos = openPosition();
  const first = await renew(pos);
  ark.coins.get(`${first.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 3 * DAY * 1000);
  const second = await renew(pos);
  assert.equal(second.renewCount, 2);
  assert.equal(second.prevVtxoTxid, first.vtxoTxid);
  assert.equal(atLp(pos.positionId).vtxoTxid, second.vtxoTxid);
});

test("a long renews too", async () => {
  const pos = openPosition({ side: "long", fundingRateBpsPerDay: -3, carriedInterestUsd: -0.01 });
  const r = await renew(pos);
  assert.equal(r.disputeManifest.side, "long");
});

test("a batch that steals or cheats gets no forfeit, and the old coin stays", async () => {
  for (const [fault, why] of [
    [{ stolenOutput: true }, /holds the contract 0 times/],
    [{ droppedCosigner: true }, /holds the contract 0 times/],
    [{ badTreeSignature: true }, /not fully signed/],
    [{ noTreeSignature: true }, /not fully signed/],
    [{ otherCommitment: true }, /changed after it was checked/],
  ]) {
    const pos = openPosition();
    await assert.rejects(renew(pos, { fault }), why);
    assert.ok(!ark.calls.includes("forfeit"), JSON.stringify(fault));
    assert.ok(ark.calls.includes("delete"), "the intent is withdrawn");
    unchanged(pos);
  }
});

test("a dishonest LP gets no forfeit signature", async () => {
  const attacks = {
    "user payout address": (m) => (m.user_payout_script_hex = m.lp_payout_script_hex),
    notional: (m) => (m.notional_fiat = 5),
    "opening time": (m) => (m.opened_at += 2 * DAY),
    coin: (m) => (m.vtxo_outpoint = `${"77".repeat(32)}:0`),
  };
  for (const [what, change] of Object.entries(attacks)) {
    const pos = openPosition();
    await assert.rejects(
      renew(pos, {
        change: (m, r) => {
          if (m !== "renew/coin") return r;
          const { lp_manifest_sig_hex, ...fields } = r.disputeManifest;
          change(fields);
          return { ...r, disputeManifest: { ...fields, lp_manifest_sig_hex } };
        },
      }),
      new RegExp(`wrong ${what}`)
    );
    assert.ok(!sent.includes("renew/forfeit"), what);
    unchanged(pos);
  }
  const pos = openPosition();
  await assert.rejects(renew(pos, { change: (m, r) => (m === "renew/coin" ? { ...r, exitSuite: null } : r) }), /no refund/);
  unchanged(pos);
  const pos2 = openPosition();
  await assert.rejects(renew(pos2, { change: (m, r) => (m === "renew/propose" ? { ...r, lpTreeKeyHex: "zz" } : r) }), /bad batch key/);
  unchanged(pos2);
});

test("the LP refuses forged or missing signatures", async () => {
  const pos = openPosition();
  const userTreeKeyHex = `02${randomEvenKey().pubHex}`;
  const propose = () => lp.handleRpc("renew/propose", { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex });
  const p = await propose();
  await assert.rejects(lp.handleRpc("renew/start", { renewId: p.renewId }), /signature of the user/);
  const forged = [[0, "11".repeat(64) + "01"], [1, "11".repeat(64) + "01"]];
  await assert.rejects(lp.handleRpc("renew/start", { renewId: p.renewId, userProofSigs: forged, userDeleteSigs: forged }), /signature of the user/);
  await assert.rejects(lp.handleRpc("renew/propose", { positionId: pos.positionId, vtxoTxid: "ff".repeat(32), userTreeKeyHex }), /another one/);
  await assert.rejects(lp.handleRpc("renew/propose", { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: "02" }), /compressed key/);
  // a proposal alone locks nothing
  await propose();
  unchanged(pos);
});

test("refused by Arkade, no batch, or a failed batch: the old coin stays and can be renewed later", async () => {
  const pos = openPosition();
  await assert.rejects(renew(pos, { fault: { register: true } }), (e) => /INVALID_INTENT_PROOF/.test(e.message) && e.beforeBatch === false);
  unchanged(pos);
  // the batch fails after the forfeit was handed over: only Arkade knows, so the record says so
  await assert.rejects(renew(pos, { fault: { failAfterForfeit: true } }), /round failed/);
  unchanged(pos);
  assert.ok(mine(pos.positionId).pendingRenew);
  await assert.rejects(wallet.renewPosition(pos.positionId), /still being checked/);
  // 15 minutes later it is clear that it did not happen
  const map = JSON.parse(mem.get("p2pfiat_user_positions"));
  map[pos.positionId].pendingRenew.at -= 1000;
  mem.set("p2pfiat_user_positions", JSON.stringify(map));
  const r = await renew(pos);
  assert.equal(atLp(pos.positionId).vtxoTxid, r.vtxoTxid);
});

test("a lost connection after the forfeit: both find the new coin", async () => {
  const pos = openPosition();
  const r = await renew(pos, { fault: { streamLost: true } });
  assert.equal(r.vtxoTxid, ark.leaf.id);
  assert.equal(mine(pos.positionId).pendingRenew, undefined);
  assert.equal(Object.values(lp.store.read().pendingFinalizes).length >= 1, true);
});

test("a tab closed after the forfeit: the next start finds the new coin, keeping later settings", async () => {
  const pos = openPosition();
  const r = await renew(pos);
  const { pendingRenew, ...now } = mine(pos.positionId);
  const map = JSON.parse(mem.get("p2pfiat_user_positions"));
  map[pos.positionId] = { ...pos, autoRoll: true, pendingRenew: { at: NOW, coin: { ...now, autoRoll: undefined } } };
  mem.set("p2pfiat_user_positions", JSON.stringify(map));
  assert.equal(await wallet.settleRenewals(), 1);
  assert.equal(mine(pos.positionId).vtxoTxid, r.vtxoTxid);
});

test("what the app does by itself with a contract coin", () => {
  const open = { status: "open" };
  const at = (days) => new Date((NOW + days * DAY) * 1000);
  const swept = { expiresAt: at(-3), swept: true, steps: 0 };
  // a swept coin is recovered without the user, unless only a payout can save it
  assert.equal(autoRenewal(open, swept, { nowSecs: NOW }), "recover");
  assert.equal(autoRenewal(open, swept, { payoutOnly: true, nowSecs: NOW }), null, "a payout closes the position: the user's choice");
  assert.equal(autoRenewal(open, swept, { legacy: true, nowSecs: NOW }), "recover", "payoutOnly decides for a swept coin");
  for (const pos of [{ status: "closed" }, { ...open, pendingDispute: {} }, { ...open, onchain: true }, null]) {
    assert.equal(autoRenewal(pos, swept, { nowSecs: NOW }), null);
  }
  assert.equal(autoRenewal(open, undefined, { nowSecs: NOW }), null, "a coin not known yet");
  // a live coin: renewed when due, never one of the old format
  assert.equal(autoRenewal(open, { expiresAt: at(4), steps: 1 }, { nowSecs: NOW }), "renew");
  assert.equal(autoRenewal(open, { expiresAt: at(4), steps: 1 }, { legacy: true, nowSecs: NOW }), null);
  assert.equal(autoRenewal(open, { expiresAt: at(6.5), steps: 1 }, { nowSecs: NOW }), null);
  assert.equal(autoRenewal(open, { expiresAt: at(6.5), steps: 1 }, { anchored: true, nowSecs: NOW }), "renew");
  assert.equal(autoRenewal(open, { expiresAt: at(-0.1), steps: 1 }, { nowSecs: NOW }), null, "expired, not swept yet");

  // the other side of a P2P position asks for it: any time in the free days, but nothing else changes
  const wanted = (pos, coin, o) => autoRenewal(pos, coin, { wanted: true, nowSecs: NOW, ...o });
  const free = { expiresAt: at(5.5), steps: 1 };
  assert.equal(autoRenewal(open, free, { nowSecs: NOW }), null);
  assert.equal(wanted(open, free), "renew");
  assert.equal(wanted(open, { expiresAt: at(6.5), steps: 1 }), null);
  assert.equal(wanted(open, { expiresAt: at(-0.1), steps: 1 }), null);
  assert.equal(wanted(open, undefined), null);
  assert.equal(wanted(open, free, { legacy: true }), null);
  assert.equal(wanted(open, free, { keyState: "closed" }), null);
  for (const exit of [{ vtxoTxid: "aa", autoExit: { coin: "aa", steps: 1 } }, { l1Exit: { stage: "unrolling" } }]) {
    assert.equal(wanted({ ...open, ...exit }, free), null, "its coin is on its way to Bitcoin");
    assert.equal(wanted({ ...open, ...exit }, swept), "recover");
  }
});

test("a swept contract is recovered: no forfeit, and both manifest signatures before the tree", async () => {
  const pos = openPosition({}, { isSwept: true, expiresAt: new Date(Date.now() - DAY * 1000) });
  const order = [];
  const push = ark.calls.push;
  const r = await renew(pos, { change: (m, x) => (order.push(m, [...ark.calls].filter((y) => y === "tree").length), x) });
  assert.equal(ark.calls.push, push);
  const rec = atLp(pos.positionId);
  assert.equal(r.vtxoTxid, ark.leaf.id);
  for (const k of ["vtxoTxid", "prevVtxoTxid", "renewCount"]) assert.equal(rec[k], r[k], k);
  for (const k of ["notional", "openedAt", "totalCollateralSats", "carriedInterestUsd"]) assert.equal(r[k], pos[k], k);
  for (const m of [r.disputeManifest, rec.disputeManifest]) {
    assert.equal(m.vtxo_outpoint, `${r.vtxoTxid}:0`);
    assert.ok(manifestSigValid(m, m.user_manifest_sig_hex, user.pubHex) && manifestSigValid(m, m.lp_manifest_sig_hex, lpKey.pubHex));
  }
  assert.ok(!ark.calls.includes("forfeit"));
  assert.equal(r.pendingRenew, undefined);
  // the LP had signed nothing of the tree when it got the user's signature
  assert.deepEqual(order.slice(order.indexOf("renew/forfeit")), ["renew/forfeit", 0]);
});

test("a recovery that cheats is not signed, by either side", async () => {
  for (const [fault, why] of [[{ stolenOutput: true }, /holds the contract 0 times/], [{ droppedCosigner: true }, /holds the contract 0 times/]]) {
    const pos = openPosition({}, { isSwept: true });
    await assert.rejects(renew(pos, { fault }), why);
    assert.ok(!ark.calls.includes("tree"), JSON.stringify(fault));
    unchanged(pos);
  }
  // a manifest with other terms: the user signs no tree, so there is no batch
  const pos = openPosition({}, { isSwept: true });
  await assert.rejects(
    renew(pos, { change: (m, x) => (m === "renew/coin" ? { ...x, disputeManifest: { ...x.disputeManifest, notional_fiat: 1 } } : x) }),
    /wrong notional/
  );
  assert.ok(!ark.calls.includes("tree"));
  unchanged(pos);
  // the LP signs no tree without the user's manifest signature
  const pos2 = openPosition({}, { isSwept: true });
  const call = wallet.callLp;
  wallet.callLp = (t, m, p) => call(t, m, m === "renew/forfeit" ? { ...p, userManifestSigHex: "11".repeat(64) } : p);
  try {
    await assert.rejects(renew(pos2), /manifest signature is invalid/);
  } finally {
    wallet.callLp = call;
  }
  assert.ok(!ark.calls.includes("tree"));
  assert.equal(atLp(pos2.positionId).vtxoTxid, pos2.vtxoTxid);
});

/** A contract of the old dispute format (OP_CHECKSIGADD), which Arkade cannot handle. */
function legacyPosition(extra = {}, coin = { isSwept: true }) {
  const pos = openPosition(extra, coin);
  const keys = pos.oracleQuorum.oracles.map((o) => o.pubkey);
  const leaf = hex.decode(`03040040b27520${keys[0]}ac20${keys[1]}ba20${keys[2]}ba52a2`);
  const script = new sdk.VtxoScript([hex.decode(pos.settleScriptHex), hex.decode(pos.exitScriptHex), leaf]);
  const legacy = { disputeScriptHex: hex.encode(leaf), contractPkScriptHex: hex.encode(script.pkScript), contractTapTreeHex: hex.encode(script.encode()) };
  lp.store.update((d) => void Object.assign(d.positions[pos.positionId], legacy));
  const map = JSON.parse(mem.get("p2pfiat_user_positions"));
  Object.assign(map[pos.positionId], legacy);
  mem.set("p2pfiat_user_positions", JSON.stringify(map));
  return { ...pos, ...legacy };
}
async function payOut(pos, { fault = {}, change, spot = 60_000 } = {}) {
  ark.fault = fault;
  ark.calls = [];
  sent = [];
  tamper = change || ((_m, r) => r);
  wallet._independentSpot = async () => spot;
  try {
    return await wallet.recoverPayout(pos.positionId);
  } finally {
    ark.fault = {};
    tamper = (_m, r) => r;
    await new Promise((r) => setTimeout(r, 80));
  }
}
const PRICE = 60_000;
const priceFeeds = async (u) => {
  const n = PRICE;
  const url = String(u);
  if (/coinbase/.test(url)) return new Response(JSON.stringify({ data: { amount: String(n) } }));
  if (/kraken/.test(url)) return new Response(JSON.stringify({ result: { XXBTZUSD: { c: [String(n)] } } }));
  return new Response(JSON.stringify({ last: String(n), price: String(n), Price: n, data: { amount: String(n) } }));
};

test("a swept contract of the old format is paid out to both", async () => {
  globalThis.fetch = priceFeeds;
  try {
    const pos = legacyPosition();
    assert.equal(wallet.needsPayout(mine(pos.positionId)), true);
    await assert.rejects(renew(pos), /old dispute-script format/);
    const r = await payOut(pos);
    const rec = atLp(pos.positionId);
    assert.equal(r.status, "closed");
    assert.equal(rec.status, "closed");
    const due = Math.round((10.026 / PRICE) * 1e8);
    assert.ok(Math.abs(r.userPayoutSats - due) <= 20, `${r.userPayoutSats} ${due}`);
    assert.equal(r.userPayoutSats + r.lpPayoutSats, pos.totalCollateralSats);
    for (const k of ["userPayoutSats", "lpPayoutSats", "closeSpotUsd", "closeTxid", "recovered"]) assert.equal(rec[k], r[k], k);
    assert.equal(r.closeTxid, ark.outRefs[0].leaf.id);
    assert.deepEqual([0, 1].map((i) => Number(ark.out(i).amount)), [r.userPayoutSats, r.lpPayoutSats]);
    assert.equal(hex.encode(ark.out(0).script), hex.encode(wallet.userArkScript.pkScript));
    assert.ok(!ark.calls.includes("forfeit"));
    assert.equal(r.pendingPayout, undefined);
    assert.equal(Object.keys(lp.store.read().pendingFinalizes || {}).filter((k) => ark.leaves.some((l) => l.id === k)).length, 0);
    await assert.rejects(lp.handleRpc("recover/propose", { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${user.pubHex}` }), /closed/);
  } finally {
    globalThis.fetch = async () => new Response("{}", { status: 503 });
  }
});

test("a payout that cheats is not signed", async () => {
  globalThis.fetch = priceFeeds;
  try {
    const edit = (f) => (m, x) => (m === "recover/propose" ? { ...x, ...f(x) } : x);
    for (const [opts, why] of [
      [{ change: edit((x) => ({ userPayoutSats: x.userPayoutSats - 500 })) }, /close pays/],
      [{ change: edit(() => ({ userPayoutSats: 22_222 })) }, /bad payout/],
      [{ change: edit(() => ({ closeSpotUsd: 63_000 })) }, /deviates/],
      [{ spot: 0 }, /No independent/],
      [{ change: edit(() => ({ lpScriptHex: "00" })) }, /bad address/],
      [{ change: edit(() => ({ lpTreeKeyHex: "02" })) }, /bad batch key/],
      // the LP's own intent then differs from what the user signed
      [{ change: edit((x) => ({ userPayoutSats: x.userPayoutSats + 1 })) }, /signature of the user/],
      [{ fault: { stolenOutput: true, stolenIndex: 0 } }, /holds a payout 0 times/],
      [{ fault: { stolenOutput: true, stolenIndex: 1 } }, /holds a payout 0 times/],
      [{ fault: { droppedCosigner: true } }, /holds a payout 0 times/],
    ]) {
      const pos = legacyPosition();
      await assert.rejects(payOut(pos, opts), why);
      assert.ok(!ark.calls.includes("tree"), String(why));
      assert.equal(mine(pos.positionId).status, "open");
      assert.equal(atLp(pos.positionId).status, "open");
    }
  } finally {
    globalThis.fetch = async () => new Response("{}", { status: 503 });
  }
});

test("only a swept contract is paid out this way; a lost connection is found back", async () => {
  globalThis.fetch = priceFeeds;
  try {
    const live = legacyPosition({}, {});
    await assert.rejects(payOut(live), /not swept/);
    await assert.rejects(lp.handleRpc("recover/propose", { positionId: live.positionId, vtxoTxid: live.vtxoTxid, userTreeKeyHex: `02${user.pubHex}` }), /not swept/);
    const pos = legacyPosition();
    const r = await payOut(pos, { fault: { streamLost: true } });
    assert.equal(r.status, "closed");
    assert.equal(Object.values(lp.store.read().pendingFinalizes).some((x) => x.positionId === pos.positionId), true, "the LP finds out on its own");
    // a tab closed after signing
    const pos2 = legacyPosition();
    await payOut(pos2);
    const map = JSON.parse(mem.get("p2pfiat_user_positions"));
    const { closeTxid } = map[pos2.positionId];
    map[pos2.positionId] = { ...pos2, pendingPayout: { at: NOW, txid: closeTxid, closed: { status: "closed", closeTxid } } };
    mem.set("p2pfiat_user_positions", JSON.stringify(map));
    await wallet.settleRenewals();
    assert.equal(mine(pos2.positionId).status, "closed");
  } finally {
    globalThis.fetch = async () => new Response("{}", { status: 503 });
  }
});

test("an LP that cannot recover, or sees the coin otherwise, is not used", async () => {
  const swept = openPosition({}, { isSwept: true });
  await assert.rejects(renew(swept, { change: (m, x) => (m === "renew/propose" ? { ...x, recover: undefined } : x) }), /cannot recover/);
  const live = openPosition();
  await assert.rejects(renew(live, { change: (m, x) => (m === "renew/propose" ? { ...x, recover: true } : x) }), /another state/);
  unchanged(swept);
  unchanged(live);
});

test("the contract coins: expiry, swept, and the exit steps of every live coin, asked once", async () => {
  mem.set("p2pfiat_user_positions", "{}");
  const deep = openPosition({}, { expiresAt: new Date(Date.now() + 5.5 * DAY * 1000) });
  const fresh = openPosition({}, { expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) });
  const swept = openPosition({}, { isSwept: true });
  const silent = openPosition();
  const asked = [];
  ark.getVtxoChain = async ({ txid }) => {
    asked.push(txid);
    if (txid === silent.vtxoTxid) throw new Error("no answer");
    return { chain: ["a", "b", "a", "c", "d", "e"].map((t) => ({ txid: t, type: "ARK" })) };
  };
  const first = await wallet.contractCoins();
  assert.equal(first[deep.vtxoTxid].steps, 5);
  assert.deepEqual([first[fresh.vtxoTxid].steps, first[swept.vtxoTxid].swept, first[silent.vtxoTxid].steps], [5, true, 0]);
  assert.deepEqual(asked.sort(), [deep.vtxoTxid, fresh.vtxoTxid, silent.vtxoTxid].sort());
  await wallet.contractCoins();
  assert.equal(asked.filter((t) => t === deep.vtxoTxid).length, 1);
  assert.equal(asked.filter((t) => t === silent.vtxoTxid).length, 2, "no answer is asked again");
  assert.equal(renewDue(first[deep.vtxoTxid].expiresAt, first[deep.vtxoTxid].steps), true);
});

test("a position is not rolled or closed while it is renewed", async () => {
  const pos = openPosition();
  let seen = [];
  await renew(pos, {
    change: (m, r) => {
      if (m === "renew/start") {
        for (const x of ["roll/propose", "roll/finalize", "close/propose", "close/finalize"]) {
          seen.push(lp.handleRpc(x, { positionId: pos.positionId, signedArkTxB64: "", manifestVersion: 4 }).catch((e) => e.status));
        }
        seen.push(
          lp
            .handleRpc("renew/propose", { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${user.pubHex}` })
            .catch((e) => e.status)
        );
      }
      return r;
    },
  });
  assert.deepEqual(await Promise.all(seen), [409, 409, 409, 409, 409]);
});

test("coins that are too fresh or gone are not renewed", async () => {
  const fresh = openPosition({}, { expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) });
  await assert.rejects(renew(fresh), /less than 6 days/);
  const gone = openPosition({}, { expiresAt: new Date(Date.now() - 1000) });
  await assert.rejects(renew(gone), (e) => /expired/.test(e.message) && e.beforeBatch === true);
  const exiting = openPosition({ disputeBroadcastTxid: "aa".repeat(32) });
  await assert.rejects(renew(exiting), /forced exit/);
});

const partiesPerPath = (treeHex, oracles) =>
  sdk.VtxoScript.decode(hex.decode(treeHex)).scripts.map((x) => {
    const keys = btc.Script.decode(x).filter((k) => k instanceof Uint8Array && k.length === 32).map(low);
    return [keys.includes(user.pubHex), keys.includes(lpKey.pubHex), keys.some((k) => oracles.includes(k))].filter(Boolean).length;
  });

test("a contract of two out of three parties renews into itself", async () => {
  const ends_at = NOW - DAY;
  const pos = openPosition({ disputeManifest: { manifest_version: 4, ends_at } });
  const r = await renew(pos);
  assert.equal(r.contractPkScriptHex, pos.contractPkScriptHex);
  assert.equal(r.disputeManifest.manifest_version, 4);
  assert.equal(r.disputeManifest.ends_at, ends_at);
  assert.equal(r.disputeManifest.dispute_leaf_hashes_hex.length, 6);
  assert.ok(manifestSigValid(atLp(pos.positionId).disputeManifest, r.disputeManifest.user_manifest_sig_hex, user.pubHex));
});

test("an LP that offers the manifest of the old contracts for it is refused", async () => {
  const pos = openPosition({ disputeManifest: { manifest_version: 4, ends_at: NOW - DAY } });
  const down = (m, r) => (r.disputeManifest ? { ...r, disputeManifest: { ...r.disputeManifest, manifest_version: 3 } } : r);
  await assert.rejects(renew(pos, { change: down }), /wrong version/);
  unchanged(pos);
});

sdk.RestArkProvider.prototype.submitTx = (tx, cks) => ark.submitTx(tx, cks);
sdk.RestArkProvider.prototype.finalizeTx = (id, cks) => ark.finalizeTx(id, cks);
async function roll(pos, change) {
  const { fetch } = globalThis;
  globalThis.fetch = priceFeeds;
  sent = [];
  tamper = change || ((_m, r) => r);
  try {
    return await wallet.rollPosition(pos.positionId, { expectedSpot: PRICE });
  } finally {
    globalThis.fetch = fetch;
    tamper = (_m, r) => r;
  }
}
const FAR = { expiresAt: new Date(Date.now() + 6 * DAY * 1000) };
const priced = { openSpotUsd: PRICE, openSpotPrice: PRICE, totalCollateralSats: 33_400, carriedInterestUsd: 0 };

test("a roll moves an older contract to two out of three parties, the same on both sides", async () => {
  const pos = openPosition({ ...priced, disputeManifest: { manifest_version: 3, ends_at: NOW - DAY } }, FAR);
  const oracles = pos.oracleQuorum.oracles.map((o) => o.pubkey);
  assert.ok(partiesPerPath(pos.contractTapTreeHex, oracles).includes(1), "the old one: oracles alone");
  const r = await roll(pos);
  const rec = atLp(pos.positionId);
  assert.notEqual(r.contractPkScriptHex, pos.contractPkScriptHex);
  assert.ok(partiesPerPath(r.contractTapTreeHex, oracles).every((n) => n >= 2));
  for (const k of ["vtxoTxid", "contractPkScriptHex", "contractTapTreeHex", "settleScriptHex", "exitScriptHex", "disputeScriptHex", "disputeControlBlockHex", "disputeCsvSequence", "totalCollateralSats"]) {
    assert.deepEqual(rec[k], r[k], k);
  }
  assert.equal(r.disputeManifest.manifest_version, 4);
  assert.equal(r.disputeManifest.vtxo_pk_script_hex, r.contractPkScriptHex);
  assert.ok(manifestSigValid(rec.disputeManifest, rec.disputeManifest.user_manifest_sig_hex, user.pubHex));
  // the refund of the new coin is signed for the new contract
  const leaf = hex.decode(r.exitScriptHex);
  const tx = btc.Transaction.fromRaw(hex.decode(r.exitSuite.refund.tx_hex), { allowUnknownOutputs: true });
  const hash = tx.preimageWitnessV1(0, [hex.decode(r.contractPkScriptHex)], 0, [BigInt(r.totalCollateralSats)], undefined, leaf, 0xc0);
  assert.ok(schnorr.verify(hex.decode(r.exitSuite.refund.user_sig), hash, user.pubXOnly));
  assert.ok(schnorr.verify(hex.decode(r.exitSuite.refund.lp_sig), hash, lpKey.pubXOnly));
  assert.equal(rec.exitSuite.refund.user_sig, r.exitSuite.refund.user_sig);
  assert.equal(rec.exitSuite.refund.lp_sig, r.exitSuite.refund.lp_sig);
  // and rolls, renews and closes on from there
  const again = await roll(mine(pos.positionId));
  assert.equal(again.contractPkScriptHex, r.contractPkScriptHex);
  assert.equal(again.rollCount, 2);
  const renewed = await renew(mine(pos.positionId));
  assert.equal(renewed.disputeManifest.manifest_version, 4);
  assert.equal(atLp(pos.positionId).exitSuite.refund.user_sig, renewed.exitSuite.refund.user_sig);
});

// The reply to step 1 of a two-step roll is lost after the LP submitted it (Dec 2026 bug reports:
// the contract coin then stayed locked in a pending tx, and every later roll, renew, close and
// exit failed). The wallet asks again with the same signed tx and the LP answers from its store.
const lostReply = (times) => {
  let left = times;
  return (m, r) => {
    if (m === "roll/finalize" && r?.step === "checkpoint" && left > 0) {
      left--;
      throw new Error("NIP-17 RPC timeout for roll/finalize");
    }
    return r;
  };
};

test("a roll whose step-1 reply is lost is asked again and finished", async () => {
  const pos = openPosition({ ...priced, disputeManifest: { manifest_version: 3, ends_at: NOW - DAY } }, FAR);
  ark.fault = { holdUntilFinalize: true };
  wallet.checkpointStepRetryMs = [10, 10];
  try {
    const r = await roll(pos, lostReply(1));
    assert.deepEqual(sent, ["roll/propose", "roll/finalize", "roll/finalize", "roll/finalize"]);
    assert.equal(r.vtxoTxid, atLp(pos.positionId).vtxoTxid);
    assert.notEqual(r.vtxoTxid, pos.vtxoTxid);
    assert.ok(ark.finalized.includes(r.vtxoTxid), "finalized on Arkade");
    assert.equal(mine(pos.positionId).checkpointInFlight, undefined);
    assert.equal(mine(pos.positionId).rollCount, 1);
  } finally {
    ark.fault = {};
    delete wallet.checkpointStepRetryMs;
  }
});

test("a roll left half done is finished later from what the wallet saved", async () => {
  const pos = openPosition({ ...priced, disputeManifest: { manifest_version: 3, ends_at: NOW - DAY } }, FAR);
  ark.fault = { holdUntilFinalize: true };
  wallet.checkpointStepRetryMs = [10, 10];
  try {
    // every step-1 reply is lost: the roll reached Arkade, its last step did not
    await assert.rejects(roll(pos, lostReply(99)), /has not happened: the LP did not finish it/);
    const half = mine(pos.positionId);
    assert.equal(half.vtxoTxid, pos.vtxoTxid, "the old record stays until it is final");
    assert.equal(half.checkpointInFlight.kind, "roll");
    assert.ok(ark.coins.get(`${pos.vtxoTxid}:0`).isSpent, "the contract coin is locked");
    assert.equal(atLp(pos.positionId).vtxoTxid, pos.vtxoTxid);

    // a new roll or close meanwhile is refused and leaves the saved record as it was
    await assert.rejects(roll(half), (e) => e.code === "CHECKPOINT_IN_FLIGHT");
    assert.deepEqual(sent, [], "the LP is not asked for a new roll");
    await assert.rejects(wallet.closePosition(pos.positionId), (e) => e.code === "CHECKPOINT_IN_FLIGHT");
    assert.deepEqual(sent, [], "nor for a close");
    assert.deepEqual(mine(pos.positionId).checkpointInFlight, half.checkpointInFlight);

    // later, with the LP reachable again. Past the normal step 2 the wallet checks the price:
    // this short user loses when it fell, by more than its limit here, so it does not sign
    sent = [];
    const late = Date.now() + 20 * 60_000;
    await assert.rejects(
      wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: 59_000, nowMs: late }),
      (e) => e.code === "STALE_FINISH_REFUSED" && /1\.67% against you/.test(e.message)
    );
    await assert.rejects(wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: null, nowMs: late }), /no usable price/);
    assert.deepEqual(sent, [], "nothing is sent when it refuses");
    assert.ok(mine(pos.positionId).checkpointInFlight, "the record stays for a later try");
    // a rise costs this user nothing: it finishes
    assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: 61_000, nowMs: late }), "finished");
    assert.deepEqual(sent, ["roll/finalize", "roll/finalize"]);
    const done = mine(pos.positionId);
    assert.equal(done.vtxoTxid, half.checkpointInFlight.arkTxid);
    assert.equal(done.vtxoTxid, atLp(pos.positionId).vtxoTxid);
    assert.equal(done.rollCount, 1);
    assert.equal(done.checkpointInFlight, undefined);
    assert.ok(ark.finalized.includes(done.vtxoTxid));
    assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId), null, "nothing left to do");
  } finally {
    ark.fault = {};
    delete wallet.checkpointStepRetryMs;
  }
});

test("a saved two-step whose coin is still free never reached Arkade and is dropped", async () => {
  const pos = openPosition({ ...priced }, FAR);
  const m = JSON.parse(mem.get("p2pfiat_user_positions"));
  m[pos.positionId].checkpointInFlight = { kind: "roll", arkTxid: "ee".repeat(32), startedAt: NOW - 600 };
  mem.set("p2pfiat_user_positions", JSON.stringify(m));
  sent = [];
  assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId), "cleared");
  assert.deepEqual(sent, [], "the LP is not asked");
  assert.equal(mine(pos.positionId).checkpointInFlight, undefined);
  assert.equal(mine(pos.positionId).vtxoTxid, pos.vtxoTxid);
  // of a close, the signed record goes with it: nothing is left that says it is being closed
  const c = JSON.parse(mem.get("p2pfiat_user_positions"));
  c[pos.positionId].checkpointInFlight = { kind: "close", arkTxid: "ee".repeat(32), startedAt: NOW - 600 };
  c[pos.positionId].pendingClose = { closeTxid: "ee".repeat(32) };
  mem.set("p2pfiat_user_positions", JSON.stringify(c));
  assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId), "cleared");
  assert.deepEqual([mine(pos.positionId).checkpointInFlight, mine(pos.positionId).pendingClose], [undefined, undefined]);
});

test("a roll into the old contract, or another, is refused", async () => {
  const pos = openPosition({ ...priced, disputeManifest: { manifest_version: 3, ends_at: NOW - DAY } }, FAR);
  const before = pos.vtxoTxid;
  const outputTo = (scriptHex) => (m, r) => {
    if (m !== "roll/propose") return r;
    const tx = decode(r.arkTxB64);
    tx.updateOutput(0, { script: hex.decode(scriptHex) }, true);
    return { ...r, arkTxB64: base64.encode(tx.toPSBT()) };
  };
  await assert.rejects(roll(pos, outputTo(pos.contractPkScriptHex)), /output 0 mismatch/);
  await assert.rejects(roll(pos, outputTo(`5120${lpKey.pubHex}`)), /output 0 mismatch/);
  await assert.rejects(roll(pos, (m, r) => (r.disputeManifest ? { ...r, disputeManifest: { ...r.disputeManifest, manifest_version: 3 } } : r)), /wrong version/);
  assert.equal(mine(pos.positionId).vtxoTxid, before);
});

test("the LP opens and rolls nothing that the oracles alone could spend", async () => {
  const pos = openPosition({}, FAR);
  for (const manifestVersion of [undefined, 2, 3]) {
    for (const m of ["open/propose", "roll/propose"]) {
      await assert.rejects(lp.handleRpc(m, { positionId: pos.positionId, quoteId: "q", manifestVersion }), /refresh the app/);
    }
  }
});

test("batch-at-open: preconfirmed renewDue and intent fee estimation", () => {
  const at = (days) => new Date((NOW + days * DAY) * 1000);
  // Preconfirmed coins are due immediately even with 6.9 days remaining
  assert.equal(renewDue(at(6.9), 0, NOW), false);
  assert.equal(renewDue(at(6.9), 0, NOW, { isPreconfirmed: true }), true);
  assert.equal(renewDue(at(-0.1), 0, NOW, { isPreconfirmed: true }), false);
  // Preconfirmed coin with 0 server fee is unblocked even without allowPaid
  const fresh = { value: 22_222, expiresAt: at(6.9), isPreconfirmed: true };
  assert.equal(renewBlocked(fresh, 22_222, NOW, { feeSats: 0 }), null);
  assert.match(renewBlocked(fresh, 22_222, NOW, { feeSats: 45 }), /free only/);
  assert.equal(renewBlocked(fresh, 22_222, NOW, { allowPaid: true, feeSats: 45 }), null);

  const feeInfo = {
    fees: {
      intentFee: {
        offchainInput: "expiry - now() > 518400.0 ? 0.002 * amount : 0.0",
        offchainOutput: "",
      },
    },
  };
  assert.equal(estimateRenewIntentFeeSats(INFO, fresh), 0);
  assert.equal(estimateRenewIntentFeeSats(feeInfo, { ...fresh, expiresAt: at(5.5) }), 0);
  assert.equal(estimateRenewIntentFeeSats(feeInfo, fresh), Math.ceil(0.002 * 22_222)); // 45 sats
});

test("batch-at-open: anchors fresh preconfirmed contract with 0 fee", async () => {
  const pos = openPosition(
    { disputeManifest: { manifest_version: 4, ends_at: NOW - DAY } },
    { isPreconfirmed: true, expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) }
  );
  const res = await renew(pos, { allowPaid: true });
  assert.notEqual(res.vtxoTxid, pos.vtxoTxid);
  assert.equal(res.totalCollateralSats, pos.totalCollateralSats);
  assert.equal(ark.coins.get(`${pos.vtxoTxid}:0`).isSpent, true);
  const newCoin = ark.coins.get(`${res.vtxoTxid}:0`);
  assert.equal(newCoin.isSpent, false);
  assert.equal(newCoin.isPreconfirmed, false);
  assert.equal(newCoin.value, pos.totalCollateralSats);
});

test("batch-at-open: LP sponsors 0.2% Arkade fresh-coin fee without deducting contract collateral", async () => {
  const lpArkScript = buildDefaultArkScript(lpKey.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay));
  const lpScriptHex = low(lpArkScript.pkScript);
  const lpCoinTxid = "bb".repeat(32);
  ark.coins.set(`${lpCoinTxid}:0`, {
    txid: lpCoinTxid,
    vout: 0,
    value: 10_000,
    script: lpScriptHex,
    isSpent: false,
    isPreconfirmed: false,
    isSwept: false,
    isUnrolled: false,
    virtualStatus: { state: "settled", expiry: Math.floor(Date.now() / 1000) + 2 * DAY },
    status: { confirmed: true },
    createdAt: new Date(Date.now() - 5 * DAY * 1000),
    expiresAt: new Date(Date.now() + 2 * DAY * 1000),
  });
  ark.info = {
    ...INFO,
    fees: {
      ...INFO.fees,
      intentFee: {
        offchainInput: "expiry - now() > 518400.0 ? 0.002 * amount : 0.0",
        offchainOutput: "",
      },
    },
  };
  try {
    const pos = openPosition(
      { disputeManifest: { manifest_version: 4, ends_at: NOW - DAY } },
      { isPreconfirmed: true, expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) }
    );
    const res = await renew(pos, { allowPaid: true });
    assert.notEqual(res.vtxoTxid, pos.vtxoTxid);
    // User contract collateral stays 100% intact
    assert.equal(res.totalCollateralSats, pos.totalCollateralSats);
    const newContract = ark.coins.get(`${res.vtxoTxid}:0`);
    assert.equal(newContract.value, pos.totalCollateralSats);
    assert.equal(newContract.isPreconfirmed, false);
    // Both contract coin and LP fee coin are spent; LP receives change output
    assert.equal(ark.coins.get(`${pos.vtxoTxid}:0`).isSpent, true);
    assert.equal(ark.coins.get(`${lpCoinTxid}:0`).isSpent, true);
    const lpChange = ark.out(1);
    assert.ok(lpChange, "expected LP change in batch");
    assert.equal(Number(lpChange.amount), 10_000 - Math.ceil(0.002 * pos.totalCollateralSats));
    assert.equal(low(lpChange.script), lpScriptHex);
  } finally {
    ark.info = INFO;
  }
});

test("batch-at-open: validateRenewFeePayer rejects tampered LP fee proposals before signing", () => {
  const pos = openPosition({}, { isPreconfirmed: true, expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) });
  const oldCoin = ark.coins.get(`${pos.vtxoTxid}:0`);
  const lpScript = buildDefaultArkScript(lpKey.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay));
  const userTrapScript = buildDefaultArkScript(user.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay));
  const feeInfo = {
    ...INFO,
    fees: {
      intentFee: {
        offchainInput: "expiry - now() > 518400.0 ? 0.002 * amount : 0.0",
        offchainOutput: "",
      },
    },
  };
  const validFeePayer = {
    feeSats: 45,
    feeInput: {
      txid: "cc".repeat(32),
      vout: 0,
      value: 10_000,
      tapTreeHex: low(lpScript.encode()),
      leafScriptHex: low(lpScript.forfeit()[1].subarray(0, -1)),
    },
    lpChangeScriptHex: low(lpScript.pkScript),
    lpChangeSats: 9_955,
  };
  const verified = validateRenewFeePayer(pos, feeInfo, oldCoin, validFeePayer, user.pubXOnly, { allowPaid: true });
  assert.equal(verified.feeSats, 45);
  assert.equal(verified.outputs[0].amount, pos.totalCollateralSats);

  // Missing feePayer when server charges > 0 fee
  assert.throws(
    () => validateRenewFeePayer(pos, feeInfo, oldCoin, null, user.pubXOnly, { allowPaid: true }),
    /did not sponsor/
  );
  // Malicious feeInput containing user's pubkey (tries to trick user into signing away their own coin!)
  assert.throws(
    () =>
      validateRenewFeePayer(
        pos,
        feeInfo,
        oldCoin,
        {
          ...validFeePayer,
          feeInput: {
            ...validFeePayer.feeInput,
            tapTreeHex: low(userTrapScript.encode()),
            leafScriptHex: low(userTrapScript.forfeit()[1].subarray(0, -1)),
          },
        },
        user.pubXOnly,
        { allowPaid: true }
      ),
    /references user key/
  );
  // Tampered feeSats != feeInput.value - lpChangeSats
  assert.throws(
    () => validateRenewFeePayer(pos, feeInfo, oldCoin, { ...validFeePayer, lpChangeSats: 9_900 }, user.pubXOnly, { allowPaid: true }),
    /do not match feeSats/
  );
  // Fee above safety cap (> 0.30%)
  const excessiveFee = Math.max(5_000, Math.ceil(((pos.totalCollateralSats + 10_000) * MAX_BATCH_AT_OPEN_FEE_BPS) / 10_000) + 1_000) + 1;
  assert.throws(
    () =>
      validateRenewFeePayer(
        pos,
        feeInfo,
        oldCoin,
        {
          ...validFeePayer,
          feeSats: excessiveFee,
          feeInput: { ...validFeePayer.feeInput, value: 10_000 + excessiveFee },
          lpChangeSats: 10_000,
        },
        user.pubXOnly,
        { allowPaid: true }
      ),
    /outside allowed bounds/
  );
  // Re-using contract's own vtxoTxid as feeInput
  assert.throws(
    () =>
      validateRenewFeePayer(
        pos,
        feeInfo,
        oldCoin,
        { ...validFeePayer, feeInput: { ...validFeePayer.feeInput, txid: pos.vtxoTxid } },
        user.pubXOnly,
        { allowPaid: true }
      ),
    /invalid fee input txid/
  );
});

// ---------------------------------------------------------------- open modes (strict, next batch)
const FEE_INFO = {
  ...INFO,
  fees: { ...INFO.fees, intentFee: { offchainInput: "expiry - now() > 518400.0 ? 0.002 * amount : 0.0", offchainOutput: "" } },
};
let coinN = 0;
/** A plain Arkade coin of `who` on the simulated operator. */
function plainCoin(who, value, { days = 6.9, preconfirmed = false } = {}) {
  const script = buildDefaultArkScript(who.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay));
  const txid = `c${String(++coinN).padStart(63, "0")}`;
  const coin = {
    txid, vout: 0, value, script: low(script.pkScript), isSpent: false, isPreconfirmed: preconfirmed, isSwept: false, isUnrolled: false,
    virtualStatus: { state: preconfirmed ? "preconfirmed" : "settled" }, status: { confirmed: true },
    createdAt: new Date(Date.now() - DAY * 1000), expiresAt: new Date(Date.now() + days * DAY * 1000),
  };
  ark.coins.set(`${txid}:0`, coin);
  return coin;
}
const QUORUM = { threshold: 2, oracles: [1, 2, 3].map((i) => ({ pubkey: keyFromHex(String(i).repeat(64)).pubHex })) };
function strictQuote(extra = {}) {
  const quoteId = `q-strict-${++coinN}`;
  const q = {
    quoteId, side: "short", currency: "USD", pair: "BTC-USD", notional: 10, notionalUsd: 10, spotPrice: 90_000, spotUsd: 90_000,
    termSecs: DAY, fundingRateBpsPerDay: 3, oracleQuorum: QUORUM, userCollateralSats: 11_111, lpCollateralSats: 11_111,
    totalCollateralSats: 22_222, expiresAt: NOW + 600, lpPubkey: lpKey.pubHex, ...extra,
  };
  lp.store.update((d) => void (d.quotes[quoteId] = structuredClone(q)));
  return q;
}
/** The wallet's strict open against the LP and the simulated operator. */
async function openStrict(q, userCoin, { change } = {}) {
  sent = [];
  ark.calls = [];
  tamper = change || ((_m, r) => r);
  const w = Object.create(wallet);
  w.wallet = { getVtxos: async () => [userCoin] };
  w._coins = { isReserved: () => false, reserve: () => {}, release: () => {} };
  w._pickOpenCoin = async () => userCoin;
  try {
    return await w._openStrict([], {
      getQ: () => q, getQuote: async () => {}, t: { pubkey: lpKey.pubHex, preferNip17: true }, lpName: "test",
      cur: "USD", posSide: "short", opts: {}, status: () => {},
    });
  } finally {
    tamper = (_m, r) => r;
    await new Promise((r) => setTimeout(r, 30));
  }
}

test("a strict open puts both coins in one batch and both sides keep the same position", async () => {
  ark.info = FEE_INFO;
  try {
    const userCoin = plainCoin(user, 30_000); // fresh: the user pays 0.2% of it
    const lpCoin = plainCoin(lpKey, 50_000, { days: 3 }); // free for the LP
    const q = strictQuote();
    const pos = await openStrict(q, userCoin);
    assert.equal(pos.status, "open");
    assert.equal(pos.openMode, "strict");
    assert.equal(pos.vtxoTxid, ark.leaf.id);
    assert.ok(ark.calls.includes("forfeit"));
    assert.equal(ark.coins.get(`${userCoin.txid}:0`).isSpent, true);
    assert.equal(ark.coins.get(`${lpCoin.txid}:0`).isSpent, true);
    const contract = ark.coins.get(`${pos.vtxoTxid}:0`);
    assert.equal(contract.value, 22_222);
    assert.equal(contract.isPreconfirmed, false);
    // the user's change: its coin less its collateral and the fee on its coin and on the LP's part
    const userFee = Math.ceil(0.002 * 30_000) + 0; // the LP coin is free, so its part costs nothing
    assert.equal(Number(ark.out(1).amount), 30_000 - 11_111 - userFee);
    assert.equal(Number(ark.out(2).amount), 50_000 - 11_111);
    const rec = atLp(pos.positionId);
    assert.equal(rec.vtxoTxid, pos.vtxoTxid);
    for (const m of [pos.disputeManifest, rec.disputeManifest]) {
      assert.equal(m.vtxo_outpoint, `${pos.vtxoTxid}:0`);
      assert.ok(manifestSigValid(m, m.user_manifest_sig_hex, user.pubHex));
      assert.ok(manifestSigValid(m, m.lp_manifest_sig_hex, lpKey.pubHex));
    }
    assert.ok(pos.exitSuite.refund.user_sig);
    assert.equal(rec.exitSuite.refund.user_sig, pos.exitSuite.refund.user_sig);
    assert.equal(ark.streams.size, 0, "event streams closed");
  } finally {
    ark.info = INFO;
  }
});

test("a strict open works with a leaf per intent (arkd) and a leaf per output", async () => {
  ark.info = FEE_INFO;
  try {
    for (const fault of [{}, { leafPerOutput: true }]) {
      const userCoin = plainCoin(user, 30_000);
      plainCoin(lpKey, 50_000, { days: 3 });
      ark.fault = fault;
      const pos = await openStrict(strictQuote(), userCoin);
      assert.equal(pos.vtxoTxid, ark.leaf.id, JSON.stringify(fault));
      assert.equal(ark.coins.get(`${pos.vtxoTxid}:0`).value, 22_222);
      assert.equal(ark.leaves.length, fault.leafPerOutput ? 3 : 1);
    }
  } finally {
    ark.fault = {};
    ark.info = INFO;
  }
});

test("a batch that puts the contract at another output than the first gets no forfeit", async () => {
  ark.info = FEE_INFO;
  try {
    const userCoin = plainCoin(user, 30_000);
    plainCoin(lpKey, 50_000, { days: 3 });
    ark.fault = { reversedLeaf: true };
    await assert.rejects(openStrict(strictQuote(), userCoin), /another output than the first/);
    assert.ok(!ark.calls.includes("forfeit"));
    assert.equal(ark.coins.get(`${userCoin.txid}:0`).isSpent, false);
  } finally {
    ark.fault = {};
    ark.info = INFO;
  }
});

test("a strict open is refused before signing when the LP cheats", async () => {
  ark.info = FEE_INFO;
  try {
    const cases = [
      ["outputs", (m, r) => (m === "open/strict/propose" ? { ...r, outputs: r.outputs.map((o, i) => (i === 1 ? { ...o, amount: o.amount - 50 } : o)) } : r), /other batch outputs/],
      ["fee", (m, r) => (m === "open/strict/propose" ? { ...r, feeSats: r.feeSats + 50 } : r), /other batch outputs/],
      ["coin", (m, r) => (m === "open/strict/propose" ? { ...r, lpInput: { ...r.lpInput, value: r.lpInput.value + 1 } } : r), /not a live coin/],
      ["contract", (m, r) => (m === "open/strict/propose" ? { ...r, contractPkScriptHex: r.contractPkScriptHex.slice(0, -2) + (r.contractPkScriptHex.endsWith("00") ? "01" : "00") } : r), /wrong contract/],
      ["notional", (m, r) => {
        if (m !== "open/strict/coin") return r;
        const { lp_manifest_sig_hex, ...f } = r.disputeManifest;
        return { ...r, disputeManifest: { ...f, notional_fiat: 5, lp_manifest_sig_hex } };
      }, /notional/],
      ["manifest version", (m, r) => {
        if (m !== "open/strict/coin") return r;
        const { lp_manifest_sig_hex, ...f } = r.disputeManifest;
        return { ...r, disputeManifest: { ...f, manifest_version: 5, lp_manifest_sig_hex } };
      }, /another version/],
      ["LP change script", (m, r) => {
        if (m !== "open/strict/propose") return r;
        return { ...r, lpChangeScriptHex: "", outputs: r.outputs.map((o, i) => (i === 2 ? { ...o, scriptHex: "" } : o)) };
      }, /not a taproot/],
    ];
    for (const [what, change, why] of cases) {
      const userCoin = plainCoin(user, 30_000);
      plainCoin(lpKey, 50_000, { days: 3 });
      await assert.rejects(openStrict(strictQuote(), userCoin, { change }), why, what);
      assert.ok(!sent.includes("open/strict/forfeit"), what);
      assert.equal(ark.coins.get(`${userCoin.txid}:0`).isSpent, false, what);
    }
    // the LP names the user's own coin as its input
    const userCoin = plainCoin(user, 30_000);
    plainCoin(lpKey, 50_000, { days: 3 });
    await assert.rejects(
      openStrict(strictQuote(), userCoin, {
        change: (m, r) => (m === "open/strict/propose" ? { ...r, lpInput: { ...r.lpInput, txid: userCoin.txid, vout: 0 } } : r),
      }),
      /your own coin/
    );
  } finally {
    ark.info = INFO;
  }
});

test("the LP refuses a strict open with a user coin that is swept, or not the one it says", async () => {
  const userScript = buildDefaultArkScript(user.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay));
  plainCoin(lpKey, 50_000, { days: 3 });
  const rec = (c, value = c.value) => ({ txid: c.txid, vout: 0, value, tapTreeHex: low(userScript.encode()), leafScriptHex: low(userScript.forfeit()[1].subarray(0, -1)) });
  const propose = (userInput) =>
    lp.handleRpc("open/strict/propose", {
      quoteId: strictQuote().quoteId, userPubHex: user.pubHex, manifestVersion: 4, userTreeKeyHex: `02${randomEvenKey().pubHex}`,
      userInput, userChangeScriptHex: low(userScript.pkScript),
    });
  const swept = plainCoin(user, 30_000);
  swept.isSwept = true;
  await assert.rejects(propose(rec(swept)), /not a live coin/);
  const c = plainCoin(user, 30_000);
  await assert.rejects(propose(rec(c, 29_000)), /not a live coin/);
  await assert.rejects(propose({ ...rec(c), vout: -1 }), /bad userInput/);
  c.script = "5120" + "11".repeat(32);
  await assert.rejects(propose(rec(c)), /not a live coin/);
});

test("the LP refuses a strict open with a user coin that names the LP's key", async () => {
  const lpScript = buildDefaultArkScript(lpKey.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay));
  const c = plainCoin(lpKey, 30_000);
  const q = strictQuote();
  await assert.rejects(
    lp.handleRpc("open/strict/propose", {
      quoteId: q.quoteId, userPubHex: user.pubHex, manifestVersion: 4, userTreeKeyHex: `02${randomEvenKey().pubHex}`,
      userInput: { txid: c.txid, vout: 0, value: 30_000, tapTreeHex: low(lpScript.encode()), leafScriptHex: low(lpScript.forfeit()[1].subarray(0, -1)) },
      userChangeScriptHex: c.script,
    }),
    /LP's key/
  );
});

test("a paid batch only anchors a coin that is not in a batch yet", async () => {
  ark.info = FEE_INFO;
  try {
    // a fresh coin that is already in a batch (a strict open's): neither side pays to batch it again
    const pos = openPosition({}, { isPreconfirmed: false, expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) });
    await assert.rejects(
      lp.handleRpc("renew/propose", { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${randomEvenKey().pubHex}`, allowPaid: true }),
      /free/
    );
    unchanged(pos);
  } finally {
    ark.info = INFO;
  }
});

test("next batch: the user pays the anchoring fee with a coin of its own", async () => {
  ark.info = FEE_INFO;
  try {
    const pos = openPosition({}, { isPreconfirmed: true, expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) });
    const feeCoin = plainCoin(user, 2_000, { days: 3 }); // free itself
    const w = Object.create(wallet);
    w._coins = { isReserved: () => false, reserve: () => {}, release: () => {} };
    w.wallet = { getVtxos: async () => [feeCoin] };
    ark.fault = {};
    const r = await w.renewPosition(pos.positionId, { allowPaid: true, userPays: true });
    await new Promise((res) => setTimeout(res, 30));
    assert.equal(r.totalCollateralSats, pos.totalCollateralSats);
    assert.equal(ark.coins.get(`${r.vtxoTxid}:0`).value, pos.totalCollateralSats);
    assert.equal(ark.coins.get(`${feeCoin.txid}:0`).isSpent, true);
    assert.equal(Number(ark.out(1).amount), 2_000 - Math.ceil(0.002 * pos.totalCollateralSats));
    assert.equal(low(ark.out(1).script), feeCoin.script);
  } finally {
    ark.info = INFO;
  }
});

test("a v8 contract renews into v8; its watchtower may start near the end of the new batch", async () => {
  const before = W.getWatchtowerPubkey();
  try {
    for (const pub of [randomEvenKey().pubHex, ""]) {
      W.setWatchtowerPubkey(pub);
      const oracles = [1, 2, 3].map((i) => keyFromHex(String(i).repeat(64)).pubHex);
      const pos = openPosition({
        totalCollateralSats: 33_400,
        disputeManifest: {
          manifest_version: 8, ends_at: NOW - DAY, slot_interval_secs: 600, oracle_quorum_threshold: 2, oracle_pubkeys_hex: oracles,
          early_exit_fee_bps: 0, opening_fee_bps: 10, fee_payer_role: "user", exit_reserve_sats: 660, oracle_fee_sats: 0, wipeout_threshold_bps: 1_000,
        },
      });
      const renewed = await renew(pos);
      const m = renewed.disputeManifest;
      const refund = btc.Transaction.fromRaw(hex.decode(renewed.exitSuite.refund.tx_hex), { allowUnknownOutputs: true });
      assert.equal(refund.lockTime, pub ? m.watchtower_start_at : m.ends_at + DAY);
      assert.equal(m.manifest_version, 8);
      const want = watchtowerBountyTerms(pub || null, 33_400, pub ? m.watchtower_start_at : 0);
      assert.equal(want.watchtower_bounty_sats > 0, Boolean(pub));
      if (pub) assert.ok(Math.abs(m.watchtower_start_at - (Date.now() / 1000 + 604_672 - 1.5 * DAY)) < 60, `${m.watchtower_start_at}`);
      for (const k of Object.keys(want)) assert.equal(m[k], want[k], k);
      assert.ok(manifestSigValid(atLp(pos.positionId).disputeManifest, m.user_manifest_sig_hex, user.pubHex));
    }
  } finally {
    W.setWatchtowerPubkey(before);
  }
});

test("the wallet opens a v8 contract, offchain and in a batch, only with the right start for its watchtower", async () => {
  const before = W.getWatchtowerPubkey();
  const realCoins = lp.wallet.getVtxos;
  const tower = randomEvenKey().pubHex;
  W.setWatchtowerPubkey(tower);
  const quoted = () => strictQuote({ manifestV7: true, openingFeeBps: 10, feePayerRole: "user", exitReserveSats: 400, oracleFeeSats: 0, wipeoutThresholdBps: 1_000 });
  const openFast = async (userCoin, change) => {
    const q = quoted();
    sent = [];
    tamper = change || ((_m, r) => r);
    const w = Object.create(wallet);
    Object.assign(w, {
      wallet: { getVtxos: async () => [userCoin] },
      _coins: { isReserved: () => false, reserve: () => {}, release: () => {}, pick: ([c]) => c },
      _pickOpenCoin: async () => userCoin,
      checkedQuote: async () => q,
    });
    try {
      return await w.openPosition(10, { pubkey: lpKey.pubHex, preferNip17: true }, "test", "USD", "short", { openMode: "fast" });
    } finally {
      tamper = (_m, r) => r;
    }
  };
  // the refund, which always pays the watchtower, is not valid before its start either
  const refundAt = (p) => btc.Transaction.fromRaw(hex.decode(p.exitSuite.refund.tx_hex), { allowUnknownOutputs: true }).lockTime;
  const refundWaits = (p) => assert.equal(refundAt(p), p.disputeManifest.watchtower_start_at);
  const early = (method) => (m, r) => {
    if (m !== method) return r;
    const tx = hex.decode(r.exitSuite.refund.tx_hex);
    new DataView(tx.buffer, tx.byteOffset).setUint32(tx.length - 4, Math.floor(Date.now() / 1000) + 2 * DAY, true);
    return { ...r, exitSuite: { ...r.exitSuite, refund: { ...r.exitSuite.refund, tx_hex: hex.encode(tx) } } };
  };
  const near = (m, at) => assert.ok(Math.abs(m.watchtower_start_at - at) < 60, `${m.watchtower_start_at} is not about ${at}`);
  const later = (method) => (m, r) =>
    m === method ? { ...r, disputeManifest: { ...r.disputeManifest, watchtower_start_at: r.disputeManifest.watchtower_start_at - 3 * DAY } } : r;
  try {
    const now = Date.now() / 1000;
    let lpCoin = plainCoin(lpKey, 50_000, { days: 5 });
    lp.wallet.getVtxos = async () => [lpCoin];
    // the LP's coin is the first to expire
    const fast = await openFast(plainCoin(user, 30_000, { days: 6 }));
    assert.equal(fast.disputeManifest.manifest_version, 8);
    assert.deepEqual(fast.disputeManifest, atLp(fast.positionId).disputeManifest);
    near(fast.disputeManifest, now + 3.5 * DAY);
    refundWaits(fast);

    lpCoin.isSpent = false;
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), later("open/propose")), /watchtower start/);
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), early("open/propose")), /refund.*(lock|early|time)/i);
    const hidden = (m, r) => (m === "open/propose" ? { ...r, lpCkB64: undefined } : r);
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), hidden), /which coin it uses/);
    const swapped = (m, r) => (m === "open/propose" ? { ...r, lpCkB64: r.userCkB64 } : r);
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), swapped), /checkpoint it sent/);
    // another coin of the LP next to the ones it shows, which may expire sooner
    const extra = (field) => (m, r) => {
      if (m !== "open/propose") return r;
      const tx = btc.Transaction.fromPSBT(base64.decode(r[field]), { allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true });
      tx.addInput({ txid: "cc".repeat(32), index: 0, witnessUtxo: { script: tx.getOutput(0).script, amount: 1_000n } });
      return { ...r, [field]: base64.encode(tx.toPSBT()) };
    };
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), extra("arkTxB64")), /3 coins instead of 2/);
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), extra("lpCkB64")), /checkpoint/);
    assert.ok(!sent.includes("open/finalize"));

    lpCoin = plainCoin(lpKey, 50_000, { days: 5 }); // the other one is still promised
    // a fresh batch gives the whole 7 days, whatever the coins had left
    const strict = await openStrict(quoted(), plainCoin(user, 30_000, { days: 3 }));
    assert.equal(strict.disputeManifest.manifest_version, 8);
    near(strict.disputeManifest, now + 604_672 - 1.5 * DAY);
    refundWaits(strict);
    // a roll keeps the batch, and so the start, whatever the LP says
    await assert.rejects(roll(mine(strict.positionId), later("roll/propose")), /watchtower start/);
    const rolled = await roll(mine(strict.positionId));
    assert.equal(rolled.disputeManifest.manifest_version, 8);
    refundWaits(rolled);
    near(rolled.disputeManifest, ark.coins.get(`${strict.vtxoTxid}:0`).expiresAt / 1000 - 1.5 * DAY);
    lpCoin = plainCoin(lpKey, 50_000, { days: 5 });
    await assert.rejects(openStrict(quoted(), plainCoin(user, 30_000, { days: 3 }), { change: later("open/strict/coin") }), /watchtower start/);
  } finally {
    lp.wallet.getVtxos = realCoins;
    W.setWatchtowerPubkey(before);
  }
});

test("the bounty names the backup watchtowers, in the refund and the v8 manifest, and the LP cannot change them", async () => {
  const before = W.getWatchtowerPubkey();
  const realCoins = lp.wallet.getVtxos;
  const [tower, b1, b2, b3] = [0, 1, 2, 3].map(() => randomEvenKey().pubHex);
  W.setWatchtowerPubkey(tower);
  W.setDiscoveredWatchtowers([tower, b1, b2, b3].map((pubkey) => ({ pubkey })));
  const openFast = async (userCoin, change) => {
    const q = strictQuote({ manifestV7: true, openingFeeBps: 10, feePayerRole: "user", exitReserveSats: 400, oracleFeeSats: 0, wipeoutThresholdBps: 1_000 });
    sent = [];
    tamper = change || ((_m, r) => r);
    const w = Object.create(wallet);
    Object.assign(w, {
      wallet: { getVtxos: async () => [userCoin] },
      _coins: { isReserved: () => false, reserve: () => {}, release: () => {}, pick: ([c]) => c },
      _pickOpenCoin: async () => userCoin,
      checkedQuote: async () => q,
    });
    try {
      return await w.openPosition(10, { pubkey: lpKey.pubHex, preferNip17: true }, "test", "USD", "short", { openMode: "fast" });
    } finally {
      tamper = (_m, r) => r;
    }
  };
  try {
    assert.deepEqual(W.getWatchtowerBackups(), [b1, b2], "the first two others of the list");
    lp.wallet.getVtxos = async () => [plainCoin(lpKey, 50_000, { days: 5 })];
    const pos = await openFast(plainCoin(user, 30_000, { days: 6 }));
    const spec = pos.exitSuite.bounty;
    assert.deepEqual([spec.primary_pubkey, ...spec.backup_pubkeys], [tower, b1, b2]);
    const script = bountyScriptOf(spec).pkScriptHex;
    const refund = btc.Transaction.fromRaw(hex.decode(pos.exitSuite.refund.tx_hex), { allowUnknownOutputs: true });
    assert.equal(hex.encode(refund.getOutput(2).script), script);
    assert.equal(pos.disputeManifest.manifest_version, 8);
    assert.equal(pos.disputeManifest.watchtower_bounty_script_hex, script);
    assert.equal(pos.disputeManifest.watchtower_fee_script_hex, payoutScriptHex(tower), "only the primary's fee wallet");
    assert.deepEqual(pos.disputeManifest, atLp(pos.positionId).disputeManifest);

    // a spec that does not describe the refund, which the watchtowers would refuse
    const otherSpec = (m, r) =>
      m === "open/propose" ? { ...r, exitSuite: { ...r.exitSuite, bounty: { ...r.exitSuite.bounty, backup_pubkeys: [b3] } } } : r;
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), otherSpec), /does not match its refund/);
    // a refund whose bounty a watchtower of the LP's choice may also sweep
    const lpBackup = (m, r) => {
      if (m !== "open/propose") return r;
      const tx = btc.Transaction.fromRaw(hex.decode(r.exitSuite.refund.tx_hex), { allowUnknownOutputs: true });
      const theirs = { primary_pubkey: tower, backup_pubkeys: [lpKey.pubHex], backup_csv: 4 };
      tx.updateOutput(2, { script: bountyScriptOf(theirs).pkScript });
      return { ...r, exitSuite: { ...r.exitSuite, refund: { ...r.exitSuite.refund, tx_hex: hex.encode(tx.unsignedTx) } } };
    };
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), lpBackup), /did not choose/);
  } finally {
    lp.wallet.getVtxos = realCoins;
    W.setDiscoveredWatchtowers([]);
    W.setWatchtowerPubkey(before);
  }
});

// ---- v9: the long side is locked for the term

const LOCK_TERM = 28 * DAY;
/** Open a v9 contract through the real wallet and LP, offchain. */
async function openLocked(side, { change, quote = {}, shown = {}, days = 6.5, lpDays = days } = {}) {
  const long = side === "long";
  const q = strictQuote({
    side, termSecs: LOCK_TERM, longLock: true, manifestV7: true, openingFeeBps: 10, feePayerRole: "user", exitReserveSats: 400, oracleFeeSats: 0,
    wipeoutThresholdBps: 1_000, fundingRateBpsPerDay: long ? -3 : 3, ...quote,
  });
  const userCoin = plainCoin(user, 30_000, { days });
  sent = [];
  tamper = change || ((_m, r) => r);
  const w = Object.create(wallet);
  Object.assign(w, {
    wallet: { getVtxos: async () => [userCoin] },
    _coins: { isReserved: () => false, reserve: () => {}, release: () => {}, pick: ([c]) => c },
    _pickOpenCoin: async () => userCoin,
    checkedQuote: async () => ({ ...q, ...shown }),
    ...asInApp,
  });
  const realCoins = lp.wallet.getVtxos;
  lp.wallet.getVtxos = async () => [plainCoin(lpKey, 50_000, { days: lpDays })];
  try {
    return await w.openPosition(10, { pubkey: lpKey.pubHex, preferNip17: true, longLock: true }, "test", "USD", side, { openMode: "fast" });
  } finally {
    lp.wallet.getVtxos = realCoins;
    tamper = (_m, r) => r;
  }
}
const sameScripts = (id) => {
  for (const k of ["vtxoTxid", "contractPkScriptHex", "contractTapTreeHex", "settleScriptHex", "exitScriptHex", "disputeScriptHex", "disputeControlBlockHex", "disputeCsvSequence"]) {
    assert.deepEqual(atLp(id)[k], mine(id)[k], k);
  }
  assert.equal(hex.encode(sdk.VtxoScript.decode(hex.decode(mine(id).contractTapTreeHex)).pkScript), mine(id).contractPkScriptHex);
  assert.equal(mine(id).disputeManifest.vtxo_pk_script_hex, mine(id).contractPkScriptHex);
  assert.deepEqual(atLp(id).disputeManifest, mine(id).disputeManifest);
};
const at = async (secs, f) => {
  const real = Date.now;
  Date.now = () => real() + secs * 1000;
  try {
    return await f();
  } finally {
    Date.now = real;
  }
};

test("v9: a locked position opens, renews with a shorter wait, and stays locked", async () => {
  for (const side of ["long", "short"]) {
    const pos = await openLocked(side);
    const m = pos.disputeManifest;
    assert.equal(m.manifest_version, 9);
    assert.equal(m.ends_at - m.opened_at, LOCK_TERM);
    assert.ok(m.long_exit_delay_secs >= LOCK_TERM && m.long_exit_delay_secs < LOCK_TERM + 512);
    sameScripts(pos.positionId);

    // ten days later the coin is renewed: the new one waits for the 18 days that are left
    const renewed = await at(10 * DAY, () => {
      ark.coins.get(`${pos.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 2 * DAY * 1000);
      return renew(pos);
    });
    assert.notEqual(renewed.contractPkScriptHex, pos.contractPkScriptHex);
    assert.equal(renewed.disputeManifest.ends_at, m.ends_at);
    const left = renewed.disputeManifest.long_exit_delay_secs;
    assert.ok(Math.abs(left - 18 * DAY) <= 1_024, `${left}`);
    sameScripts(pos.positionId);

    // and after the term it is an ordinary contract
    const over = await at(LOCK_TERM + DAY, () => {
      ark.coins.get(`${renewed.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 2 * DAY * 1000);
      return renew(renewed);
    });
    assert.equal(over.disputeManifest.long_exit_delay_secs, Number(INFO.unilateralExitDelay));
    sameScripts(pos.positionId);
  }
});

test("v9: a term of weeks lives on coins of a week, with a watchtower for the day the LP does not renew", async () => {
  for (const side of ["long", "short"]) {
    // a coin too short to renew in time is refused: by the LP...
    await assert.rejects(openLocked(side, { lpDays: 2.5 }), /renewing its coins/);
    assert.ok(!sent.includes("open/finalize"));
    // ...and by the app, whatever the LP says
    const real = wallet._expiryOf;
    wallet._expiryOf = async () => Math.floor(Date.now() / 1000) + 2.5 * DAY;
    try {
      await assert.rejects(openLocked(side), /expires on Arkade too soon for this term/);
    } finally {
      delete wallet._expiryOf;
      assert.equal(wallet._expiryOf, real);
    }
    assert.ok(!sent.includes("open/finalize"));

    let pos = await openLocked(side);
    const { ends_at, opened_at } = pos.disputeManifest;
    for (let week = 0; ; week++) {
      const expires = Math.floor(new Date(ark.coins.get(`${pos.vtxoTxid}:0`).expiresAt).getTime() / 1000);
      const m = pos.disputeManifest;
      // each coin on its own can be put onchain, paid, before it expires and long before the term ends
      assert.ok(m.watchtower_bounty_sats > 0);
      assert.ok(Math.abs(expires - m.watchtower_start_at - 22 * 3_600) < 300, `${side} ${expires - m.watchtower_start_at}`);
      assert.deepEqual([m.ends_at, m.opened_at, m.funding_rate_bps_per_day], [ends_at, opened_at, pos.fundingRateBpsPerDay]);
      sameScripts(pos.positionId);
      if (expires > ends_at) {
        assert.ok(week >= 4, `${week}`);
        break;
      }
      assert.ok(m.watchtower_start_at < ends_at);
      // the app renews by itself with five days left
      const before = { expiresAt: expires * 1_000, swept: false, steps: 0 };
      assert.equal(autoRenewal(pos, before, { nowSecs: expires - 5 * DAY - 60 }), null);
      assert.equal(autoRenewal(pos, before, { nowSecs: expires - 5 * DAY + 60 }), "renew");
      const prev = pos;
      pos = await at(expires - 1.5 * DAY - Date.now() / 1_000, () => renew(prev));
    }
  }
});

test("v9: no term of weeks without the user's own watchtower", async () => {
  const before = W.getWatchtowerPubkey();
  W.setWatchtowerPubkey("");
  try {
    for (const side of ["long", "short"]) {
      await assert.rejects(openLocked(side), /needs a watchtower: set one/);
      assert.ok(!sent.includes("open/finalize"));
    }
  } finally {
    W.setWatchtowerPubkey(before);
  }
  await assert.rejects(
    openLocked("short", { change: (m, r) => (m === "open/propose" ? { ...r, disputeManifest: { ...r.disputeManifest, watchtower_bounty_sats: 0 } } : r) }),
    /does not pay a watchtower enough/
  );
  assert.ok(!sent.includes("open/finalize"));
  // a bounty that no watchtower accepts is no protection either
  await assert.rejects(
    openLocked("short", { change: (m, r) => (m === "open/propose" ? { ...r, disputeManifest: { ...r.disputeManifest, watchtower_bounty_sats: 600 } } : r) }),
    /does not pay a watchtower enough/
  );
});

test("v9: an LP that changes the lock gets no signature, at the opening and at a renewal", async () => {
  const lockOf = (method, f) => (m, r) => (m === method ? f(structuredClone(r)) : r);
  const manifest = (edit) => lockOf("open/propose", (r) => (edit(r.disputeManifest), r));
  for (const side of ["long", "short"]) {
    await assert.rejects(openLocked(side, { change: manifest((m) => (m.long_exit_delay_secs += 512)) }), /wrong|refus/i);
    await assert.rejects(openLocked(side, { change: manifest((m) => (m.long_exit_delay_secs = 2_048)) }), /wrong|refus/i);
    await assert.rejects(openLocked(side, { change: manifest((m) => (m.ends_at += DAY)) }), /wrong|refus/i);
    await assert.rejects(openLocked(side, { change: manifest((m) => (m.manifest_version = 8)) }), /does not lock/);
    assert.ok(!sent.includes("open/finalize"));

    const pos = await openLocked(side);
    ark.coins.get(`${pos.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 2 * DAY * 1000);
    for (const longExitDelaySecs of [2_048, LOCK_TERM - 10 * DAY, LOCK_TERM + 10 * DAY, undefined]) {
      const change = lockOf("renew/propose", (r) => ({ ...r, longExitDelaySecs }));
      await assert.rejects(renew(pos, { change }), /refusing to sign/, `${side} ${longExitDelaySecs}`);
      unchanged(pos);
    }
  }
});

test("v9: an LP that shows a lock and makes a sound contract without it, or with a shorter one, gets no signature", async () => {
  for (const side of ["long", "short"]) {
    // `quote` is what the LP goes by, `shown` what the user was told
    for (const [quote, shown, why] of [
      [{ termSecs: LOCK_TERM - 7 * DAY }, { termSecs: LOCK_TERM }, /end of term/],
      [{ longLock: undefined, termSecs: DAY }, { longLock: true }, /does not lock the long side/],
    ]) {
      await assert.rejects(openLocked(side, { quote, shown }), why, side);
      assert.ok(sent.includes("open/propose") && !sent.includes("open/finalize"));
    }
  }
  // the same for an open straight into a batch
  const fees = { manifestV7: true, openingFeeBps: 10, feePayerRole: "user", exitReserveSats: 400, oracleFeeSats: 0, wipeoutThresholdBps: 1_000 };
  for (const [quote, shown, why] of [
    [{ termSecs: LOCK_TERM - 7 * DAY, longLock: true }, { termSecs: LOCK_TERM }, /end of term/],
    [{}, { longLock: true }, /does not lock the long side/],
  ]) {
    const q = { ...strictQuote({ ...fees, ...quote }), ...shown };
    const coin = plainCoin(user, 30_000, { days: 3 });
    plainCoin(lpKey, 50_000, { days: 3 });
    await assert.rejects(openStrict(q, coin), why);
    assert.ok(sent.includes("open/strict/propose") && !sent.includes("open/strict/forfeit"), String(sent));
    assert.equal(ark.coins.get(`${coin.txid}:0`).isSpent, false);
  }
});

test("v9: the LP quotes a lock only for a term it offers and can lock, and only when it is switched on", async () => {
  const start = (manifestV9) =>
    createLpServer({
      enableHttp: false, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "lp-v9-quote-")), lpName: "v9-quote", lpKeyHex: lpKey.privHex,
      relays: [], manifestV7: true, manifestV8: true, manifestV9, offerTiers: [1, 28].map((d) => ({ termSecs: d * DAY, fundingRateBpsPerDay: 1, spreadBps: 5 })),
      lockedOffers: { current: () => locks, refresh: () => refresh() },
    });
  let refresh = async () => locks;
  const locks = [28, 300, 340].map((d) => ({ termSecs: d * DAY, fundingRateBpsPerDay: 2, lockFeeBps: 120 }));
  const ask = (server, days, extra = {}) =>
    server.handleRpc("quote", { notional: 10, currency: "USD", side: "short", termSecs: days * DAY, longLock: true, maxManifestVersion: 9, ...extra });
  const mocked = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    const url = String(u?.url || u);
    if (/coinbase\.com/.test(url)) return Response.json({ data: { amount: "60000" } });
    if (/bitstamp/.test(url)) return Response.json({ last: "60000" });
    return mocked(u, o);
  };
  const on = await start(true);
  const off = await start(false);
  try {
    assert.equal((await ask(on, 300)).longLock, true);
    // the app takes the quote as it does one of another user: exactly the price, fee and rate of the offer
    const event = await on.handleRpc("offer", { pair: "BTC-USD:locked" });
    const book = new LocalOrderBook();
    book.ingest(event);
    const offerTo = (side) => book.getOffers().find((o) => o.termSecs === 28 * DAY && o.takerSide === side);
    assert.equal(offerTo("short").lockFeeBps, 120);
    for (const side of ["short", "long"]) {
      const s = side === "long" ? -1 : 1;
      const offer = offerTo(side);
      const q = await ask(on, 28, { side, orderId: offer.orderId });
      assert.equal(q.orderId, undefined, "a term is always on offer: nothing of it is used up");
      await assert.rejects(ask(on, 28, { side: side === "long" ? "short" : "long", orderId: offer.orderId }), /order is gone/);
      assert.deepEqual([q.longLock, q.spreadBps, q.fundingRateBpsPerDay, q.openingFeeBps, q.effectiveSpotUsd], [true, s * 120, s * 2, 0, 59_280]);
      checkQuote(q, { notional: 10, side, currency: "USD", termSecs: 28 * DAY, longLock: true, p2pFeeBps: s * 120, rateBps: s * 2 });
      const w = Object.assign(Object.create(wallet), { callLp: async () => q, _independentSpot: async () => 60_000, _approvedOracles: () => offer.oracleQuorum.oracles });
      const target = { pubkey: on.lpKey.pubHex, offer, termSecs: offer.termSecs, longLock: true };
      assert.equal(await w.checkedQuote(10, target, "USD", side), q);
      assert.equal(await w.checkedQuote(10, w._normalizeTarget(target), "USD", side), q, "also with a target that was read before");
      await assert.rejects(w.checkedQuote(10, { ...target, offer: { ...offer, lockFeeBps: 110 } }, "USD", side), /open fee/);
      await assert.rejects(w.checkedQuote(10, { ...target, offer: { ...offer, fundingRateBpsPerDay: 2 + s * 0.5 } }, "USD", side), /wrong rate/);
    }
    const offer = offerTo("short");
    // a contract that pays no watchtower is not offered, nor quoted when asked for
    assert.ok(offer.minNotionalUsd > 1 && offer.minNotionalUsd < 1.5, `${offer.minNotionalUsd}`);
    for (const side of ["short", "long"]) {
      const least = await ask(on, 28, { side, notional: offer.minNotionalUsd });
      assert.ok(least.totalCollateralSats >= 4_000);
      await assert.rejects(ask(on, 28, { side, notional: offer.minNotionalUsd - 0.01 }), /at least 1\.\d+ USD/);
    }
    await ask(on, 28, { longLock: undefined, notional: 1 });
    // without relays nothing is published, so the quote is the first to ask for the market rate
    const all = locks.splice(0);
    let asked = 0;
    refresh = async () => (asked++, all);
    assert.equal((await ask(on, 28)).longLock, true);
    assert.equal(asked, 1);
    locks.push(...all);
    const free = await ask(on, 28, { longLock: undefined });
    assert.deepEqual([free.longLock, free.fundingRateBpsPerDay, free.spreadBps], [undefined, 1, 5], "never unasked");
    assert.ok(!(await off.handleRpc("offer", { pair: "BTC-USD:locked" })).content.includes("longLock"));
    await assert.rejects(ask(on, 27), /does not offer this term/);
    await assert.rejects(ask(on, 340), /too long to lock/);
    await ask(on, 340, { longLock: undefined });
    await assert.rejects(ask(on, 28, { maxManifestVersion: 8 }), /no terms that lock/);
    await assert.rejects(ask(off, 28), /no terms that lock/);
  } finally {
    globalThis.fetch = mocked;
    await on.close?.();
    await off.close?.();
  }
});

test("an order of the operator: shown, quoted in parts, and cancelled like the other offers", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lp-orders-"));
  const locks = [{ termSecs: 30 * DAY, fundingRateBpsPerDay: 2, lockFeeBps: 120 }];
  const start = () =>
    createLpServer({
      enableHttp: false, dataDir, lpName: "orders", lpKeyHex: lpKey.privHex, relays: [], manifestV7: true, manifestV8: true, manifestV9: true,
      offerTiers: [1, 30].map((d) => ({ termSecs: d * DAY, fundingRateBpsPerDay: 1, spreadBps: 5 })), lockedOffers: { current: () => locks, refresh: async () => locks },
    });
  const mocked = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    const url = String(u?.url || u);
    if (/coinbase\.com/.test(url)) return Response.json({ data: { amount: "60000" } });
    if (/bitstamp/.test(url)) return Response.json({ last: "60000" });
    return mocked(u, o);
  };
  let server = await start();
  const ask = (c, p) => askLp(path.join(dataDir, "admin"), c, p, { timeoutMs: 20_000 });
  const quote = (extra) => server.handleRpc("quote", { notional: 10, currency: "USD", side: "short", termSecs: 7 * DAY, longLock: true, maxManifestVersion: 9, ...extra });
  const book = new LocalOrderBook();
  const publish = async () => {
    const { events } = await server.publishOffer();
    for (const e of events) book.ingest(e);
    return book.getOffers({ pair: "BTC-USD" });
  };
  try {
    const wanted = { side: "long", currency: "USD", notional: 60, minNotional: 5, termSecs: 7 * DAY, fundingRateBpsPerDay: -3, spreadBps: 40, expirySecs: null };
    await assert.rejects(ask("makeOrder", { ...wanted, termSecs: DAY }), /locks the long side/);
    const order = await ask("makeOrder", wanted);
    await ask("makeOrder", { ...wanted, currency: "EUR" });
    const offer = (await publish()).find((o) => o.orderId === order.id);
    assert.deepEqual([offer.takerSide, offer.fundingRateBpsPerDay, offer.lockFeeBps, offer.minNotionalUsd, offer.maxNotionalUsd], ["short", 3, 40, 5, 60]);

    // the app takes a part of it, and checks it as any other locked offer
    const q = await quote({ orderId: order.id });
    assert.deepEqual([q.orderId, q.longLock, q.fundingRateBpsPerDay, q.spreadBps], [order.id, true, 3, 40]);
    const w = Object.assign(Object.create(wallet), { callLp: (_t, m, body) => server.handleRpc(m, body), _independentSpot: async () => 60_000, _approvedOracles: () => offer.oracleQuorum.oracles });
    const target = { pubkey: server.lpKey.pubHex, offer, termSecs: offer.termSecs, longLock: true };
    for (const t of [target, w._normalizeTarget(target)]) assert.equal((await w.checkedQuote(10, t, "USD", "short")).orderId, order.id);
    for (const [extra, why] of [
      [{ side: "long" }, /not what the order offers/],
      [{ termSecs: 30 * DAY }, /not what the order offers/],
      [{ currency: "EUR" }, /not what the order offers/],
      [{ notional: 4 }, /for 5 to 60/],
      [{ notional: 61 }, /for 5 to 60/],
      [{ orderId: "order-none" }, /order is gone/],
      [{ longLock: undefined }, /locks the long side/],
    ]) await assert.rejects(quote({ orderId: order.id, ...extra }), why, JSON.stringify(extra));
    await assert.rejects(quote(), /does not offer this term/, "only as the order");
    await assert.rejects(quote({ orderId: null }), /does not offer this term/, "null is no order");

    // what was taken counts, also of a position that is closed
    server.store.update((d) => void (d.positions = { p1: { positionId: "p1", status: "closed", orderId: order.id, notional: 52 } }));
    const mine = async () => (await ask("overview")).offers.orders.find((o) => o.id === order.id);
    assert.deepEqual([(await mine()).left, (await mine()).state], [8, "open"]);
    assert.equal((await publish()).find((o) => o.orderId === order.id).maxNotionalUsd, 8);
    await assert.rejects(quote({ orderId: order.id }), /for 5 to 8/);
    server.store.update((d) => void (d.positions.p1.notional = 58));
    assert.equal((await mine()).state, "filled");
    assert.equal((await publish()).some((o) => o.orderId === order.id), false);
    await assert.rejects(quote({ orderId: order.id, notional: 2 }), /order is gone/);
    server.store.update((d) => void (d.positions = {}));

    // everything can be cancelled; the apps drop it, and it stays cancelled after a restart
    assert.equal((await publish()).length, 5, "the locked term once for each side");
    for (const id of [order.id, `locked-${30 * DAY}`, `term-${DAY}`]) await ask("cancelOffer", { id });
    await assert.rejects(ask("cancelOffer", { id: order.id }), /no such offer/);
    await assert.rejects(ask("cancelOffer", { id: "term-5" }), /no such offer/);
    assert.deepEqual((await publish()).map((o) => [o.termSecs, o.longLock]), [[30 * DAY, undefined]]);
    await assert.rejects(quote({ orderId: order.id }), /order is gone/);
    await server.close();
    server = await start();
    await assert.rejects(quote({ termSecs: 30 * DAY }), /does not offer this term/);
    await assert.rejects(quote({ termSecs: DAY, longLock: undefined }), /does not offer this term/, "and not at the rate of another term");
    assert.equal((await quote({ termSecs: 30 * DAY, longLock: undefined })).termSecs, 30 * DAY);
    const { offers } = await ask("overview");
    assert.deepEqual([offers.orders.map((o) => o.currency), offers.locked.filter((t) => !t.on).map((t) => t.termSecs), offers.unlocked.map((t) => t.on)], [["EUR"], [30 * DAY], [false, true]]);

    // without any offer the LP goes on, for the positions that it has
    await ask("cancelOffer", { id: `term-${30 * DAY}` });
    await ask("cancelOffer", { id: offers.orders[0].id });
    assert.ok((await server.publishOffer()).events.every((e) => JSON.parse(e.content).cancelled));
    await at(3_600, async () => assert.equal((await server.publishOffer()).nothingOffered, true));
    await assert.rejects(server.handleRpc("offer", { pair: "BTC-USD" }), /offers nothing/);
    assert.deepEqual((await server.handleRpc("health", {})).offerTiers, []);
    // with every locked term cancelled nobody asks for the rate after a restart; they can still be offered again
    for (const t of offers.locked.filter((x) => x.on)) await ask("cancelOffer", { id: t.id });
    locks.splice(0, 1);
    const none = (await ask("overview")).offers.locked;
    assert.ok(none.length === 12 && none.every((t) => !t.on && t.lockFeeBps === null));
    locks.push({ termSecs: 30 * DAY, fundingRateBpsPerDay: 2, lockFeeBps: 120 });
    await ask("offerAgain", { id: `locked-${30 * DAY}` });
    assert.equal((await quote({ termSecs: 30 * DAY })).longLock, true);
  } finally {
    globalThis.fetch = mocked;
    await server.close?.();
  }
});

test("two users cannot take the same part of an order", async () => {
  const order = { id: "order-race", side: "long", currency: "USD", notional: 15, minNotional: 5, termSecs: LOCK_TERM, fundingRateBpsPerDay: 3, lockFeeBps: 0, createdAt: NOW, expiresAt: null };
  lp.store.update((d) => void (d.orders = [order]));
  try {
    const quote = { orderId: order.id };
    // the other one is faster: taken between the proposal and the signature of this one
    let late = null;
    const other = { positionId: "pos-faster", status: "open", orderId: order.id, notional: 10 };
    const taken = (on) => lp.store.update((d) => void (on ? (d.positions[other.positionId] = other) : delete d.positions[other.positionId]));
    await assert.rejects(openLocked("short", { quote, change: (m, r) => (m === "open/propose" && ((late = r), taken(true)), r) }), /order is gone/);
    assert.ok(late, "the LP had agreed to it before");
    assert.equal(lp.store.read().pendingOpens?.[late.positionId], undefined);
    // and when it is gone already, the LP does not start
    await assert.rejects(openLocked("short", { quote }), /order is gone/);
    taken(false);
    // it ends while the user decides
    const end = (secs) => lp.store.update((d) => void (d.orders[0].expiresAt = secs));
    late = null;
    await assert.rejects(openLocked("short", { quote, change: (m, r) => (m === "open/propose" && ((late = r), end(NOW - 1)), r) }), /order is gone/);
    assert.ok(late, "the LP had agreed to it before");
    await assert.rejects(openLocked("short", { quote }), /order is gone/);
    end(null);

    const pos = await openLocked("short", { quote });
    assert.equal(atLp(pos.positionId).orderId, order.id);
    await assert.rejects(openLocked("short", { quote }), /order is gone/, "5 of 15 are left");

    // the same with both coins in one batch
    lp.store.update((d) => void (d.orders[0].notional = 25));
    const strict = { manifestV7: true, openingFeeBps: 10, feePayerRole: "user", exitReserveSats: 400, oracleFeeSats: 0, wipeoutThresholdBps: 1_000, longLock: true, termSecs: LOCK_TERM, orderId: order.id };
    const both = () => (plainCoin(lpKey, 50_000, { days: 3 }), openStrict(strictQuote(strict), plainCoin(user, 30_000, { days: 3 })));
    await assert.rejects(openStrict(strictQuote(strict), plainCoin(user, 30_000, { days: 3 }), { change: (m, r) => (m === "open/strict/propose" && taken(true), r) }), /order is gone/);
    taken(false);
    assert.equal(atLp((await both()).positionId).orderId, order.id);
    await assert.rejects(both(), /order is gone/);
  } finally {
    lp.store.update((d) => void delete d.orders);
  }
});

test("v9: the LP lets a locked long not out, and a short at any time", async () => {
  const long = await openLocked("long");
  const id = long.positionId;
  const ask = (method, positionId) => lp.handleRpc(method, { positionId, vtxoTxid: atLp(positionId).vtxoTxid, userPubHex: user.pubHex, manifestVersion: 4, maxManifestVersion: 9 });
  for (const method of ["close/propose", "close_l1/propose"]) await assert.rejects(ask(method, id), /this long is locked until/, method);
  await assert.rejects(wallet.forceOffchainDisputeExit(id, 90_000), /locked until/);
  await assert.rejects(wallet.forceDisputeExit(id, 90_000), /locked until/);
  // the end of the term: nothing about the lock is left
  // (whether the LP has a price at that moment depends on the tests before this one)
  const free = (method, positionId) => ask(method, positionId).catch((e) => assert.doesNotMatch(e.message, /locked/, method));
  await at(LOCK_TERM + 60, () => free("close/propose", id));

  const short = await openLocked("short");
  for (const method of ["close/propose", "close_l1/propose"]) {
    await free(method, short.positionId);
  }
});

test("a position from before every long was locked is not rolled, whatever its version", async () => {
  const app = Object.assign(Object.create(wallet), asInApp);
  for (const extra of [{}, { disputeManifest: { manifest_version: 4, ends_at: NOW - DAY } }, { side: "long" }]) {
    const pos = openPosition(extra, FAR);
    sent = [];
    for (const opts of [{}, { auto: true }, { topUp: true }]) {
      await assert.rejects(app.prepareRoll(pos.positionId, { expectedSpot: PRICE, ...opts }), /is not rolled. Close it and open again/);
    }
    assert.deepEqual(sent, [], "the LP is not even asked");
    unchanged(pos);
  }
});

test("v9: a locked position is not rolled, by the app or by the LP", async () => {
  for (const side of ["long", "short"]) {
    const pos = await openLocked(side, { quote: { openingFeeBps: 0 } });
    assert.equal(pos.disputeManifest.early_exit_fee_bps, 0, "the short paid for the lock at the start");
    for (const secs of [3_600, LOCK_TERM + 60]) {
      await at(secs, async () => {
        for (const opts of [{}, { auto: true }, { topUp: true }]) {
          await assert.rejects(wallet.prepareRoll(pos.positionId, { expectedSpot: PRICE, ...opts }), /is not rolled/);
        }
        // whatever another app asks, also at the rate of a term without a lock
        for (const extra of [{}, { termSecs: DAY }, { topUp: true }]) {
          const body = { positionId: pos.positionId, manifestVersion: 4, maxManifestVersion: 9, ...extra };
          await assert.rejects(lp.handleRpc("roll/propose", body), /is not rolled/);
        }
      });
    }
    assert.equal(atLp(pos.positionId).vtxoTxid, pos.vtxoTxid);
    assert.ok(!sent.includes("roll/propose"), "the LP is not even asked");
  }
});

test("v9: the wallet opens no lock that it did not ask for", async () => {
  const q = strictQuote({ manifestV7: true, openingFeeBps: 10, feePayerRole: "user", exitReserveSats: 400, oracleFeeSats: 0, wipeoutThresholdBps: 1_000, longLock: true });
  assert.throws(() => wallet._checkLockAgreed({ ...q, longLock: undefined }, { manifest_version: 9 }), /locks the long side/);
  assert.throws(() => wallet._checkLockAgreed(q, { manifest_version: 8 }), /does not lock/);
  // and none without a lock, also when quote and contract agree on that
  const app = Object.assign(Object.create(wallet), asInApp);
  assert.throws(() => app._checkLockAgreed({ ...q, longLock: undefined }, { manifest_version: 8 }), /does not lock the long side until the end/);
  const locked = await openStrict(q, plainCoin(user, 30_000, { days: 3 }), {}).catch((e) => e);
  // a strict open makes the same contract as an instant one
  assert.equal(locked.disputeManifest?.manifest_version, 9, locked.message);
  sameScripts(locked.positionId);
});

// ---- A coin renewed where this browser did not see it (another device, a lost reply)

/** Renew `pos`, then make this browser forget it: its record holds the old, spent coin again. */
async function renewedElsewhere(pos) {
  const r = await renew(pos);
  const map = JSON.parse(mem.get("p2pfiat_user_positions"));
  map[pos.positionId] = structuredClone(pos);
  mem.set("p2pfiat_user_positions", JSON.stringify(map));
  assert.equal(ark.coins.get(`${pos.vtxoTxid}:0`).isSpent, true);
  return r;
}

test("a coin renewed elsewhere: the app takes the LP's coin over and renews it again", async () => {
  const pos = openPosition();
  const r = await renewedElsewhere(pos);
  // what the user saw: every renewal failed on the spent coin
  await assert.rejects(renew(pos), /already spent/);
  const adopted = await wallet.adoptLpCoin(pos.positionId);
  assert.equal(adopted.vtxoTxid, r.vtxoTxid);
  assert.equal(mine(pos.positionId).prevVtxoTxid, pos.vtxoTxid);
  assert.deepEqual(mine(pos.positionId).disputeManifest, atLp(pos.positionId).disputeManifest);
  assert.deepEqual(registered.at(-1), [pos.positionId, r.vtxoTxid], "the watchtower gets the live coin");
  for (const k of ["notional", "openedAt", "totalCollateralSats", "fundingRateBpsPerDay"]) assert.equal(mine(pos.positionId)[k], pos[k], k);
  ark.coins.get(`${r.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 3 * DAY * 1000);
  const again = await renew(mine(pos.positionId));
  assert.notEqual(again.vtxoTxid, r.vtxoTxid);
  assert.equal(atLp(pos.positionId).vtxoTxid, again.vtxoTxid);
});

test("the app's sync with the LP finds a coin renewed elsewhere before a renewal fails", async () => {
  const pos = openPosition();
  const r = await renewedElsewhere(pos);
  const res = await wallet.syncPositionsFromLp({ pubkey: lpKey.pubHex, preferNip17: true });
  assert.deepEqual(res.adoptedIds, [pos.positionId]);
  assert.equal(mine(pos.positionId).vtxoTxid, r.vtxoTxid);
});

test("the LP's coin is not taken over on the LP's word alone", async () => {
  const pos = openPosition();
  await renewedElsewhere(pos);
  const lpSays = (edit) => (m, res) =>
    m === "positions" ? { ...res, positions: res.positions.map((p) => (p.positionId === pos.positionId ? edit(structuredClone(p)) : p)) } : res;
  const cases = {
    "a manifest this wallet did not sign": (p) => ((p.disputeManifest.user_manifest_sig_hex = "00".repeat(64)), p),
    "a manifest for another coin": (p) => ((p.vtxoTxid = "ef".repeat(32)), p),
    "another amount than the manifest": (p) => ((p.totalCollateralSats += 1), p),
    "a coin Arkade does not have": (p) => {
      p.vtxoTxid = "ef".repeat(32);
      p.disputeManifest.vtxo_outpoint = `${p.vtxoTxid}:0`;
      return p;
    },
  };
  for (const [name, edit] of Object.entries(cases)) {
    tamper = lpSays(edit);
    try {
      assert.equal(await wallet.adoptLpCoin(pos.positionId), null, name);
    } finally {
      tamper = (_m, x) => x;
    }
    assert.equal(mine(pos.positionId).vtxoTxid, pos.vtxoTxid, name);
  }
  // the local coin is not spent: nothing to take over, whatever the LP says
  const fresh = openPosition();
  tamper = lpSays(() => ({ ...atLp(pos.positionId), positionId: fresh.positionId }));
  try {
    assert.equal(await wallet.adoptLpCoin(fresh.positionId), null);
  } finally {
    tamper = (_m, x) => x;
  }
  assert.equal(mine(fresh.positionId).vtxoTxid, fresh.vtxoTxid);
});

// ---- Arkade has a new key: contracts move from the old one

/** The same position with the contract as it was made under Arkade's former key, on both sides. */
function madeUnderOldKey(pos) {
  const m = pos.disputeManifest;
  const quorum = pos.oracleQuorum;
  const { vtxoScript, settleClosure, exitClosure, disputeClosure } = buildDlcContractScript(
    user.pubXOnly, lpKey.pubXOnly, oldServer.pubXOnly, BigInt(INFO.unilateralExitDelay), quorum,
    {
      partyLeaves: true, offchainDisputeV5: true, blindOracleV6: true, manifestV7: true,
      ...(m.manifest_version >= 9 ? { longLock: longLockOf(m) } : {}),
    }
  );
  const delay = BigInt(INFO.unilateralExitDelay);
  const arkOf = (pub) => hex.encode(buildDefaultArkScript(pub, oldServer.pubXOnly, delay).pkScript);
  const vtxoTxid = String(++n).padStart(64, "0");
  const old = {
    ...pos,
    vtxoTxid,
    contractPkScriptHex: hex.encode(vtxoScript.pkScript),
    contractTapTreeHex: hex.encode(vtxoScript.encode()),
    settleScriptHex: hex.encode(settleClosure.script),
    exitScriptHex: hex.encode(exitClosure.script),
    disputeScriptHex: disputeClosure.scriptHex,
    disputeManifest: {
      ...m,
      vtxo_outpoint: `${vtxoTxid}:0`,
      vtxo_pk_script_hex: hex.encode(vtxoScript.pkScript),
      ark_server_pubkey_hex: oldServer.pubHex,
      user_ark_script_hex: arkOf(user.pubXOnly),
      lp_ark_script_hex: arkOf(lpKey.pubXOnly),
      dispute_leaf_hashes_hex: disputeClosure.leafHashesHex,
      oracle_payout_scripts: (m.oracle_payout_scripts || []).map((s) => ({ ...s, ark_script_hex: arkOf(hex.decode(s.pubkey_hex)) })),
    },
  };
  const coin = ark.coins.get(`${pos.vtxoTxid}:0`);
  ark.coins.set(`${vtxoTxid}:0`, { ...coin, txid: vtxoTxid });
  lp.store.update((d) => void (d.positions[pos.positionId] = structuredClone(old)));
  const map = JSON.parse(mem.get("p2pfiat_user_positions"));
  map[pos.positionId] = old;
  mem.set("p2pfiat_user_positions", JSON.stringify(map));
  return old;
}
/** Arkade announces a last day for the old key (seconds from now; 0 for none), or forgets it. */
async function withCutoff(secs, f) {
  const deprecatedSigners = secs === null ? [] : [{ ...INFO.deprecatedSigners[0], cutoffDate: String(secs ? Math.floor(Date.now() / 1000) + secs : 0) }];
  ark.info = { ...INFO, deprecatedSigners: secs === null ? [{ pubkey: `02${sweeper.pubHex}`, cutoffDate: "0" }] : deprecatedSigners };
  setServerKeys(ark.info);
  try {
    return await f();
  } finally {
    ark.info = INFO;
    wallet._useServerInfo(INFO);
  }
}
const onNewKey = (id) => {
  const p = mine(id);
  sameScripts(id);
  const m = p.disputeManifest;
  assert.equal(m.ark_server_pubkey_hex, server.pubHex);
  assert.equal(contractKeyState(p), "current");
  const arkOf = (pub) => hex.encode(buildDefaultArkScript(pub, server.pubXOnly, BigInt(INFO.unilateralExitDelay)).pkScript);
  assert.equal(m.user_ark_script_hex, arkOf(user.pubXOnly));
  assert.equal(m.lp_ark_script_hex, arkOf(lpKey.pubXOnly));
  for (const s of m.oracle_payout_scripts || []) assert.equal(s.ark_script_hex, arkOf(hex.decode(s.pubkey_hex)));
  const tree = sdk.VtxoScript.decode(hex.decode(p.contractTapTreeHex)).scripts;
  assert.ok(tree.some((x) => leafHasPubkey(x, server.pubXOnly)));
  assert.ok(!tree.some((x) => leafHasPubkey(x, oldServer.pubXOnly)), "nothing left of the old key");
  assert.ok(manifestSigValid(m, atLp(id).disputeManifest.user_manifest_sig_hex, user.pubHex));
  // every forced exit is still there, in the app too
  assert.equal(wallet._disputeLeavesOf(p).length, m.dispute_leaf_hashes_hex.length);
};
const KEPT = ["contract_id", "currency", "side", "total_collateral_sats", "notional_fiat", "opened_at", "funding_rate_bps_per_day", "ends_at", "oracle_pubkeys_hex", "oracle_quorum_threshold", "oracle_fee_sats", "opening_fee_bps", "exit_reserve_sats"];

test("new Arkade key: a renewal moves the contract to it, with the same terms", async () => {
  for (const side of ["long", "short"]) {
    for (const quote of [{}, { oracleFeeSats: 400 }]) {
      const pos = madeUnderOldKey(await openLocked(side, { quote }));
      assert.equal(contractKeyState(pos), "old");
      // the forced exit of the old contract still works: the app finds all its leaves
      assert.equal(wallet._disputeLeavesOf(pos).length, pos.disputeManifest.dispute_leaf_hashes_hex.length);
      // long before its last days: the coin has more than six left
      const r = await renew(pos);
      assert.notEqual(r.contractPkScriptHex, pos.contractPkScriptHex);
      for (const k of KEPT) assert.deepEqual(r.disputeManifest[k], pos.disputeManifest[k], `${side} ${k}`);
      onNewKey(pos.positionId);
      // from there it is a contract like any other
      ark.coins.get(`${r.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 2 * DAY * 1000);
      await renew(mine(pos.positionId));
      onNewKey(pos.positionId);
    }
  }
});

/** A v8 contract, without a lock, under the old key. */
const oldV8 = (extra = {}, coin = {}) =>
  madeUnderOldKey(
    openPosition(
      {
        ...priced,
        disputeManifest: {
          manifest_version: 8, ends_at: NOW + DAY, slot_interval_secs: 600, oracle_quorum_threshold: 2, oracle_pubkeys_hex: [1, 2, 3].map((i) => keyFromHex(String(i).repeat(64)).pubHex),
          early_exit_fee_bps: 0, opening_fee_bps: 10, fee_payer_role: "user", exit_reserve_sats: 660, oracle_fee_sats: 0, wipeout_threshold_bps: 1_000,
        },
        ...extra,
      },
      coin
    )
  );

test("new Arkade key: a contract without a lock moves too, at a renewal and at a roll", async () => {
  const pos = oldV8({}, FAR);
  const r = await renew(pos);
  assert.equal(r.disputeManifest.manifest_version, 8);
  onNewKey(pos.positionId);

  const rolled = oldV8({}, FAR);
  await roll(rolled);
  onNewKey(rolled.positionId);
});

test("new Arkade key: a renewal of a locked contract with oracle fees moves it", async () => {
  for (const side of ["long", "short"]) {
    const pos = madeUnderOldKey(await openLocked(side, { quote: { oracleFeeSats: 400 } }));
    await renew(pos);
    onNewKey(pos.positionId);
    assert.equal(mine(pos.positionId).disputeManifest.oracle_fee_sats, 400);
  }
});

test("new Arkade key: the app takes the key from its own Arkade server, not from the LP", async () => {
  const papers = (edit, pos) => (m, r) => {
    if (!r.disputeManifest) return r;
    const c = structuredClone(r);
    edit(c.disputeManifest, pos);
    return c;
  };
  const cases = {
    "the old key": (m) => (m.ark_server_pubkey_hex = oldServer.pubHex),
    "a key of the LP": (m) => (m.ark_server_pubkey_hex = lpKey.pubHex),
    "the old contract": (m, pos) => (m.vtxo_pk_script_hex = pos.contractPkScriptHex),
    "the user's old address": (m, pos) => (m.user_ark_script_hex = pos.disputeManifest.user_ark_script_hex),
    "an oracle paid elsewhere": (m) => (m.oracle_payout_scripts[0].ark_script_hex = m.lp_ark_script_hex),
    "another rate": (m) => (m.funding_rate_bps_per_day -= 1),
    "a longer term": (m) => (m.ends_at += DAY),
  };
  for (const [name, edit] of Object.entries(cases)) {
    const pos = madeUnderOldKey(await openLocked("long", { quote: { oracleFeeSats: 400 } }));
    await assert.rejects(renew(pos, { change: papers(edit, pos) }), /refusing to sign/, name);
    unchanged(pos);
    assert.ok(!ark.calls.includes("forfeit"), name);
  }
});

test("new Arkade key: both sides must know it, or nothing is signed", async () => {
  const pos = oldV8({}, FAR);
  const ask = (extra) =>
    lp.handleRpc("renew/propose", { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${user.pubHex}`, ...extra });
  await assert.rejects(ask({}), /refresh the app/);
  await assert.rejects(ask({ serverKeyHex: oldServer.pubHex }), /try again in a few minutes/);
  unchanged(pos);
  // a contract from before the server's key was in its manifest renews as it did
  const older = openPosition({ disputeManifest: { manifest_version: 4, ends_at: NOW - DAY } });
  assert.equal(contractKeyState(older), "current");
  await renew(older);
});

test("new Arkade key: after the last day of the old one nothing is asked of Arkade, except a recovery", async () => {
  const pos = oldV8();
  await withCutoff(-60, async () => {
    assert.equal(contractKeyState(pos), "closed");
    for (const f of [renew, roll]) {
      await assert.rejects(f(pos), /only be closed through Bitcoin/);
      assert.deepEqual(sent, [], "the LP is not asked");
    }
    // the LP refuses it by itself too
    const body = { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${user.pubHex}`, serverKeyHex: server.pubHex, manifestVersion: 4, maxManifestVersion: 8 };
    for (const method of ["renew/propose", "roll/propose", "close/propose"]) {
      await assert.rejects(lp.handleRpc(method, body), /only be closed through Bitcoin/, method);
    }
    unchanged(pos);
    // Arkade takes a swept coin with any old key
    ark.coins.get(`${pos.vtxoTxid}:0`).isSwept = true;
    await renew(pos);
    onNewKey(pos.positionId);
  });
  // with a last day still ahead it moves
  const other = oldV8({}, FAR);
  await withCutoff(3 * DAY, () => renew(other));
  onNewKey(other.positionId);
});

test("new Arkade key: the LP moves its own coins, and asks for a restart once nothing is half done", async () => {
  const under = (key, value) => ({ ...plainCoin(lpKey, value), script: hex.encode(buildDefaultArkScript(lpKey.pubXOnly, key.pubXOnly, BigInt(INFO.unilateralExitDelay)).pkScript) });
  const later = (f) => at(60 * DAY, f); // what the tests above left behind counts as under way for some minutes, also from their moved clocks
  const { getVtxos, getVtxoManager } = lp.wallet;
  let coins = [under(oldServer, 50_000), under(server, 40_000)];
  let moved = 0;
  lp.wallet.getVtxos = async () => coins;
  lp.wallet.getVtxoManager = async () => ({
    migrateDeprecatedSignerVtxos: async () => ((moved += 1), (coins = [under(server, 50_000), under(server, 40_000)]), { vtxos: { migrated: [{ value: 50_000 }] } }),
    renewVtxos: async () => "batch",
  });
  try {
    await later(() => lp.compactLpVtxos());
    await later(() => lp.compactLpVtxos());
    assert.equal(moved, 1);
  } finally {
    Object.assign(lp.wallet, { getVtxos, getVtxoManager });
  }

  assert.equal(await later(() => lp.checkServerKey()), false);
  assert.equal(restarts, 0);
  const pos = openPosition();
  const checks = [];
  try {
    const real = ark.registerIntent;
    ark.registerIntent = async (x) => {
      ark.info = { ...INFO, signerPubkey: `02${oldServer.pubHex}` };
      checks.push(await later(() => lp.checkServerKey()));
      ark.info = INFO;
      return real(x);
    };
    try {
      await renew(pos);
    } finally {
      ark.registerIntent = real;
    }
    assert.equal(checks[0], false, "a renewal is under way");
    assert.equal(restarts, 0);
    ark.info = { ...INFO, signerPubkey: `02${oldServer.pubHex}` };
    assert.equal(await later(() => lp.checkServerKey()), true);
    assert.equal(restarts, 1);
  } finally {
    ark.info = INFO;
  }
});
