/** What the wallet refuses to sign when a contract is opened or rolled (`web/src/contract-check.js`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { keyFromHex, schnorrSign } from "../src/crypto.mjs";
import {
  buildDlcContractScript,
  buildDisputeManifest,
  buildDisputeSpec,
  buildLpExitSuite,
} from "../src/contract.mjs";
import { computeDisputeManifestHash, computeOpenCollateralSplit } from "../web/src/dispute-manifest.js";
import {
  checkManifest,
  checkOpenOutputs,
  checkSpends,
  checkQuote,
  checkRefundTx,
  checkRollRate,
  manifestNotional,
  manifestSigValid,
  payoutScriptHex,
} from "../web/src/contract-check.js";
import { bountyForCollateral } from "../web/src/watchtower-bounty.js";
import { carriedAfterRoll, accruedFiat } from "../web/src/settle-check.js";

const key = (d) => keyFromHex(String(d).padStart(64, "0"));
const [user, lp, server, thief] = [key(11), key(22), key(33), key(44)];
const quorum = { threshold: 2, oracles: [51, 52, 53].map((d) => ({ name: `o${d}`, pubkey: key(d).pubHex })) };
const { vtxoScript, exitClosure, disputeClosure } = buildDlcContractScript(
  user.pubXOnly,
  lp.pubXOnly,
  server.pubXOnly,
  2048n,
  quorum,
  { partyLeaves: false } // contracts from before manifest v4
);
const NOW = 1_795_000_000;
const TXID = "ab".repeat(32);
const manifest = (extra = {}) =>
  buildDisputeManifest({
    contractId: "pos-1",
    txid: TXID,
    currency: "USD",
    side: "short",
    totalSats: 333_334,
    notional: 100,
    openedAt: NOW,
    fundingBps: 3,
    userPubHex: user.pubHex,
    lpKey: lp,
    contractScript: vtxoScript,
    disputeClosure,
    ...extra,
  });
const expected = (extra = {}) => ({
  contractId: "pos-1",
  outpoint: `${TXID}:0`,
  currency: "USD",
  side: "short",
  totalSats: 333_334,
  notional: 100,
  fundingBps: 3,
  userPubHex: user.pubHex,
  lpPubHex: lp.pubHex,
  pkScriptHex: hex.encode(vtxoScript.pkScript),
  leafHashesHex: disputeClosure.leafHashesHex,
  nowSecs: NOW + 20,
  ...extra,
});
const resign = (m) => ({ ...m, lp_manifest_sig_hex: hex.encode(schnorrSign(lp, computeDisputeManifestHash(m))) });

test("an honest manifest passes, and both signatures verify", () => {
  const m = manifest();
  checkManifest(m, expected());
  const sig = hex.encode(schnorrSign(user, computeDisputeManifestHash(m)));
  assert.ok(manifestSigValid(m, sig, user.pubHex));
  assert.ok(!manifestSigValid(m, sig, lp.pubHex));
  assert.ok(!manifestSigValid({ ...m, notional_fiat: 1 }, sig, user.pubHex));
  assert.ok(!manifestSigValid(m, "00", user.pubHex));
});

test("the manifest of the previous coin is refused: that is what a roll left behind", () => {
  const old = manifest({ txid: "cd".repeat(32) });
  assert.throws(() => checkManifest(old, expected()), /wrong coin/);
  assert.throws(() => checkManifest(undefined, expected()), /no signed dispute manifest/);
});

test("any changed term is refused, even when the LP signs it", () => {
  const bad = {
    contract_id: "pos-2",
    vtxo_outpoint: `${TXID}:1`,
    currency: "EUR",
    side: "long",
    total_collateral_sats: 333_333,
    notional_fiat: 99.9,
    opened_at: NOW - 5_000,
    funding_rate_bps_per_day: 2,
    user_pubkey_hex: thief.pubHex,
    lp_pubkey_hex: thief.pubHex,
    vtxo_pk_script_hex: "51",
    dispute_leaf_hashes_hex: disputeClosure.leafHashesHex.slice(1),
    manifest_version: 1,
    user_payout_script_hex: payoutScriptHex(lp.pubXOnly),
    lp_payout_script_hex: payoutScriptHex(thief.pubXOnly),
  };
  for (const [k, v] of Object.entries(bad)) {
    assert.throws(() => checkManifest(resign({ ...manifest(), [k]: v }), expected()), /refusing to sign/, k);
  }
  assert.throws(
    () => checkManifest({ ...manifest(), lp_manifest_sig_hex: "00".repeat(64) }, expected()),
    /signature is invalid/
  );
  assert.throws(() => checkManifest(resign({ ...manifest(), opened_at: NaN }), expected()), /opening time/);
  assert.throws(() => checkManifest(resign({ ...manifest(), notional_fiat: "x" }), expected()), /notional/);
});

test("carried interest is part of a rolled manifest's notional", () => {
  assert.equal(manifestNotional("short", 100, 0.37), 100.37);
  assert.equal(manifestNotional("long", 100, -0.37), 100.37, "a long owes it to the LP");
  assert.equal(manifestNotional("short", 100, 0), 100);
  const pos = { side: "short", notional: 100, fundingRateBpsPerDay: 3, openedAt: NOW, totalCollateralSats: 333_334 };
  const now = NOW + 10 * 86_400;
  assert.equal(carriedAfterRoll(pos, { newTotalSats: 332_834, userPaidSats: 500, nowSecs: now }), 0);
  const kept = carriedAfterRoll(pos, { newTotalSats: 333_334, userPaidSats: 0, nowSecs: now });
  assert.equal(kept, accruedFiat(pos, now));
});

const suite = (extra = {}) =>
  buildLpExitSuite({
    vtxoTxid: TXID,
    vtxoVout: 0,
    totalCollateralSats: 333_334,
    notionalUsd: 100,
    openSpotUsd: 60_000,
    side: "short",
    contractScript: vtxoScript,
    exitClosure,
    exitDelaySecs: 2048n,
    userPubXOnly: user.pubXOnly,
    lpKey: lp,
    oraclePubHex: quorum.oracles[0].pubkey,
    oracleEventId: "x",
    refundLockTime: NOW + 7 * 86_400,
    includeAdaptorPayouts: false,
    disputeSpec: buildDisputeSpec(vtxoScript, disputeClosure, quorum),
    ...extra,
  });
const refundExpected = {
  outpoint: `${TXID}:0`,
  totalSats: 333_334,
  maxBountySats: bountyForCollateral(333_334),
  userPubHex: user.pubHex,
  lpPubHex: lp.pubHex,
  minLockTime: NOW + 7 * 86_400 - 600,
};

test("the LP's own exit suite passes: no payouts, a time-locked half-half refund, every leaf", () => {
  const s = suite();
  assert.equal(s.payouts.length, 0);
  assert.equal(s.dispute.leaves.length, 3);
  checkRefundTx(s.refund.tx_hex, refundExpected);
});

test("a refund that takes the pool is refused", () => {
  const refuses = (txHex, why) => assert.throws(() => checkRefundTx(txHex, refundExpected), why);
  refuses(suite({ refundLockTime: NOW }).refund.tx_hex, /too early/);
  refuses(suite({ vtxoTxid: "cd".repeat(32) }).refund.tx_hex, /another coin/);
  refuses(suite({ userPubXOnly: thief.pubXOnly }).refund.tx_hex, /does not pay the user/);
  refuses("zz", /cannot be read/);
  const raw = (outs, { sequence = 1, lockTime = NOW + 7 * 86_400 } = {}) => {
    const tx = new btc.Transaction({ version: 2, lockTime, allowUnknownOutputs: true });
    tx.addInput({ txid: TXID, index: 0, sequence });
    for (const [script, amount] of outs) tx.addOutput({ script: hex.decode(script), amount: BigInt(amount) });
    return hex.encode(tx.toBytes(true, false));
  };
  const [u, l, t] = [user, lp, thief].map((k) => payoutScriptHex(k.pubXOnly));
  checkRefundTx(raw([[u, 166_167], [l, 166_167], [t, 1_000]]), refundExpected);
  refuses(raw([[u, 1_000], [l, 331_334], [t, 1_000]]), /too little/);
  refuses(raw([[u, 1_000], [l, 1_000], [t, 331_334]]), /too large a bounty/);
  refuses(raw([[u, 166_167], [t, 166_167], [t, 1_000]]), /does not pay the LP/);
  refuses(raw([[u, 166_167], [l, 166_167]], { sequence: 0xffffffff }), /not time-locked/);
  refuses(raw([[u, 1]]), /unexpected outputs/);
});

test("the opening transaction must lock the agreed contract and return the change", () => {
  const mine = payoutScriptHex(user.pubXOnly);
  const other = payoutScriptHex(thief.pubXOnly);
  const pk = hex.encode(vtxoScript.pkScript);
  const tx = (outs) => {
    const t = new btc.Transaction({ allowUnknownOutputs: true });
    for (const [script, amount] of outs) t.addOutput({ script: hex.decode(script), amount: BigInt(amount) });
    return t;
  };
  const want = { pkScriptHex: pk, totalSats: 333_334, changeSats: 5_000, userScriptHex: mine };
  checkOpenOutputs(tx([[pk, 333_334], [mine, 5_000], [other, 400]]), want);
  checkOpenOutputs(tx([[pk, 333_334], [other, 400], [mine, 5_000]]), want);
  checkOpenOutputs(tx([[pk, 333_334]]), { ...want, changeSats: 349 });
  const refuses = (outs, why) => assert.throws(() => checkOpenOutputs(tx(outs), want), why);
  refuses([[other, 333_334], [mine, 5_000]], /agreed contract/);
  refuses([[pk, 333_333], [mine, 5_000]], /agreed contract/);
  refuses([[pk, 333_334], [other, 5_000]], /change/);
  refuses([[pk, 333_334], [mine, 4_999]], /change/);
  refuses([[pk, 333_334]], /change/);
});

test("the LP cannot add a coin to the contract unseen", () => {
  const tx = (ins) => {
    const t = new btc.Transaction({ allowUnknownOutputs: true });
    for (const [txid, index] of ins) t.addInput({ txid, index });
    t.addOutput({ script: vtxoScript.pkScript, amount: 1_000n });
    return t;
  };
  const [mine, lps, old] = ["aa", "bb", "cc"].map((b) => b.repeat(32));
  const userCk = tx([[mine, 1]]);
  const lpCk = tx([[lps, 2]]);
  const coins = [{ ck: userCk, txid: mine, vout: 1 }, { ck: lpCk }];
  assert.deepEqual(checkSpends(tx([[userCk.id, 0], [lpCk.id, 0]]), coins), [{ txid: mine, vout: 1 }, { txid: lps, vout: 2 }]);
  const refuses = (ins, list, why) => assert.throws(() => checkSpends(tx(ins), list), why);
  refuses([[userCk.id, 0], [lpCk.id, 0], [old, 0]], coins, /3 coins instead of 2/);
  refuses([[userCk.id, 0]], coins, /1 coins instead of 2/);
  refuses([[userCk.id, 0], [old, 0]], coins, /checkpoint it sent/);
  refuses([[userCk.id, 0], [lpCk.id, 1]], coins, /checkpoint it sent/);
  const two = tx([[lps, 2], [old, 0]]);
  refuses([[userCk.id, 0], [two.id, 0]], [coins[0], { ck: two }], /more than one coin/);
  refuses([[userCk.id, 0], [lpCk.id, 0]], [{ ...coins[0], vout: 0 }, coins[1]], /another coin of yours/);
});

test("quotes and roll rates", () => {
  const q = {
    notional: 100,
    side: "short",
    currency: "USD",
    spotPrice: 60_000,
    userCollateralSats: 166_683,
    lpCollateralSats: 166_683,
    totalCollateralSats: 333_366,
    termSecs: 86_400,
  };
  const ask = { notional: 100, side: "short", currency: "USD", termSecs: 86_400 };
  checkQuote(q, ask);
  const small = { notional: 0.1, userCollateralSats: 1_000, lpCollateralSats: 1_000, totalCollateralSats: 2_000 };
  checkQuote({ ...q, ...small }, { ...ask, notional: 0.1 });
  const bad = [
    { notional: 90 },
    { side: "long" },
    { currency: "EUR" },
    { userCollateralSats: 200_000 },
    { lpCollateralSats: 1_000 },
    { totalCollateralSats: 1 },
    { termSecs: 3_600 },
    { spotPrice: NaN },
  ];
  for (const b of bad) assert.throws(() => checkQuote({ ...q, ...b }, ask), /refusing/, JSON.stringify(b));
  // what the app accepts by itself has limits, that a user who sees the quote has not
  const limits = { maxFeeBps: 50, minRateBps: 0 };
  // as src/lp.mjs prices it
  const priced = (spreadBps, { openingFeeBps = 0, feePayerRole = "user", exitReserveBps = 200, side = "short", ...x } = {}) => ({
    ...q, side, spreadBps, openingFeeBps, feePayerRole, exitReserveBps,
    ...computeOpenCollateralSplit({ notional: 100, effectiveSpot: Math.round(60_000 * (1 + ((side === "long" ? 1 : -1) * spreadBps) / 10_000)), openingFeeBps, feePayerRole, exitReserveBps }),
    ...x,
  });
  checkQuote(priced(0, { fundingRateBpsPerDay: 0 }), { ...ask, limits });
  checkQuote(priced(40, { openingFeeBps: 20, feePayerRole: "lp" }), { ...ask, limits });
  checkQuote(priced(30, { openingFeeBps: 20 }), { ...ask, limits });
  for (const b of [priced(40, { openingFeeBps: 20 }), priced(0, { fundingRateBpsPerDay: -0.1 }), priced(0, { fundingRateBpsPerDay: "x" })]) {
    checkQuote(b, ask);
    assert.throws(() => checkQuote(b, { ...ask, limits }), /limit/);
  }
  // what the user agreed to can be more, for both sides, and is then priced exactly
  for (const side of ["short", "long"]) {
    for (const [spread, fee] of [[51, 0], [70, 10], [300, 200], [500, 0]]) {
      const dear = priced(spread, { openingFeeBps: fee, side });
      const agreed = { maxFeeBps: spread + fee, minRateBps: -30 };
      checkQuote(dear, { ...ask, side, limits: agreed });
      assert.throws(() => checkQuote(dear, { ...ask, side, limits: { ...agreed, maxFeeBps: spread + fee - 1 } }), /limit/);
      assert.throws(() => checkQuote(dear, { ...ask, side }), /wrong spread: more than 0.5%/, "nobody agreed to it");
      const more = { userCollateralSats: dear.userCollateralSats + 5, totalCollateralSats: dear.totalCollateralSats + 5 };
      assert.throws(() => checkQuote({ ...dear, ...more }, { ...ask, side, limits: agreed }), /wrong collateral/);
    }
  }
  // a spread below zero cannot hide the opening fee, and a price that is not declared cannot pass a limit
  assert.throws(() => checkQuote({ ...priced(0, { openingFeeBps: 200 }), spreadBps: -150 }, { ...ask, limits }), /wrong spread/);
  for (const spreadBps of [-1, NaN, "x", 10_000]) assert.throws(() => checkQuote({ ...priced(0), spreadBps }, ask), /wrong spread/);
  assert.throws(() => checkQuote(priced(40, { spreadBps: 1 }), ask), /wrong (collateral|exit reserve sats)/, "it says less than what is in the price");
  checkQuote(priced(40, { spreadBps: undefined }), ask);
  assert.throws(() => checkQuote(priced(40, { spreadBps: undefined }), { ...ask, limits }), /wrong (collateral|exit reserve sats)/);
  checkRollRate(3, 3);
  checkRollRate(-3, -12);
  checkRollRate(3, 8);
  assert.throws(() => checkRollRate(-3, -1_000), /refusing to sign/);
  assert.throws(() => checkRollRate(3, NaN), /refusing to sign/);
});
