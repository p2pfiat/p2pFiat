// Manifest v7 tests: Measures #2 (oracle fee in payout), #3 (vesting opening fee, symmetric
// early exit for 2x long & short, dynamic min size), and #8 (symmetric exit reserve).
import test from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { CSVMultisigTapscript } from "@arkade-os/sdk";
import { randomEvenKey, schnorrSign } from "../src/crypto.mjs";
import {
  buildDefaultArkScript,
  buildDisputeManifest,
  buildDlcContractScript,
  buildLpExitSuite,
  defaultOraclePayoutScripts,
} from "../src/contract.mjs";
import { createSignedOfferEvent, verifyOfferEvent } from "../src/offerbook.mjs";
import {
  DEFAULT_WIPEOUT_THRESHOLD_BPS,
  computeDisputeManifestHash,
  computeMinNotionalFiat,
  computeOpenCollateralSplit,
  disputeLeavesFromTapTree,
} from "../web/src/dispute-manifest.js";
import {
  buildDisputeTx,
  buildOffchainDisputeTx,
  collectDisputeSigs,
  computeDisputeSplit,
  finalizeDisputeTx,
  resolveOracleFeeOutputs,
} from "../web/src/dispute-exit.js";
import {
  checkManifest,
  checkQuote,
  checkRefundTx,
  computeRefundLockTime,
  computeRefundSplit,
  payoutScriptHex,
} from "../web/src/contract-check.js";
import { checkClosePayout, checkRollSplit, marginSats, userEquitySats } from "../web/src/settle-check.js";

const DAY = 86_400;
const EXIT_DELAY = 2048n;
const NOW = 1_795_000_000;

function makeV7Fixture({
  side = "short",
  notional = 100,
  spot = 60_000,
  openingFeeBps = 10,
  feePayerRole = "user",
  exitReserveBps = 200,
  oracleFeeSats = 500,
  wipeoutThresholdBps = DEFAULT_WIPEOUT_THRESHOLD_BPS,
} = {}) {
  const userKey = randomEvenKey();
  const lpKey = randomEvenKey();
  const serverKey = randomEvenKey();
  const oracles = [randomEvenKey(), randomEvenKey(), randomEvenKey()];
  const quorum = { threshold: 2, oracles: oracles.map((o) => ({ pubkey: o.pubHex })) };

  const split = computeOpenCollateralSplit({
    notional,
    effectiveSpot: spot,
    openingFeeBps,
    feePayerRole,
    exitReserveBps,
  });

  const { vtxoScript: contractScript, exitClosure, disputeClosure } = buildDlcContractScript(
    userKey.pubXOnly,
    lpKey.pubXOnly,
    serverKey.pubXOnly,
    EXIT_DELAY,
    quorum,
    { offchainDisputeV5: true, blindOracleV6: true, manifestV7: true }
  );
  const userArk = buildDefaultArkScript(userKey.pubXOnly, serverKey.pubXOnly, EXIT_DELAY);
  const lpArk = buildDefaultArkScript(lpKey.pubXOnly, serverKey.pubXOnly, EXIT_DELAY);
  const oraclePayoutScripts = defaultOraclePayoutScripts(
    oracles.map((o) => o.pubHex),
    serverKey.pubXOnly,
    EXIT_DELAY
  );
  const txid = "77".repeat(32);
  const openedAt = NOW;
  const endsAt = NOW + 7 * DAY;
  const partialManifest = buildDisputeManifest({
    contractId: "pos-v7-test",
    txid,
    currency: "USD",
    side,
    totalSats: split.totalCollateralSats,
    notional,
    openedAt,
    fundingBps: side === "long" ? -3 : 3,
    userPubHex: userKey.pubHex,
    lpKey,
    contractScript,
    disputeClosure,
    endsAt,
    userArkScriptHex: hex.encode(userArk.pkScript),
    lpArkScriptHex: hex.encode(lpArk.pkScript),
    arkServerPubkeyHex: serverKey.pubHex,
    openingFeeBps,
    feePayerRole,
    exitReserveSats: split.exitReserveSats,
    oracleFeeSats,
    oraclePayoutScripts,
    wipeoutThresholdBps,
  });
  const manifest = {
    ...partialManifest,
    user_manifest_sig_hex: hex.encode(schnorrSign(userKey, computeDisputeManifestHash(partialManifest))),
  };
  return {
    userKey,
    lpKey,
    serverKey,
    oracles,
    quorum,
    split,
    contractScript,
    exitClosure,
    disputeClosure,
    userArk,
    lpArk,
    manifest,
    txid,
    openedAt,
    endsAt,
  };
}

test("manifest v7 hash matches cross-language vector in watchtower/src/dispute.rs", () => {
  const m = {
    contract_id: "pos-vector-1",
    vtxo_outpoint: `${"aa".repeat(32)}:0`,
    currency: "USD",
    side: "short",
    total_collateral_sats: 333_334,
    notional_fiat: 100.0,
    opened_at: 1_795_000_000,
    funding_rate_bps_per_day: 3.0,
    user_pubkey_hex: "11".repeat(32),
    lp_pubkey_hex: "22".repeat(32),
    vtxo_pk_script_hex: `5120${"33".repeat(32)}`,
    dispute_script_hex: "51",
    user_payout_script_hex: `5120${"44".repeat(32)}`,
    lp_payout_script_hex: `5120${"55".repeat(32)}`,
    manifest_version: 7,
    dispute_leaf_hashes_hex: ["bb".repeat(32), "aa".repeat(32), "CC".repeat(32)],
    ends_at: 1_795_086_400,
    user_ark_script_hex: `5120${"66".repeat(32)}`,
    lp_ark_script_hex: `5120${"77".repeat(32)}`,
    ark_server_pubkey_hex: "88".repeat(32),
    slot_interval_secs: 600,
    oracle_quorum_threshold: 2,
    oracle_pubkeys_hex: ["cc".repeat(32), "aa".repeat(32), "BB".repeat(32)],
    early_exit_fee_bps: 0,
    opening_fee_bps: 10,
    fee_payer_role: "user",
    exit_reserve_sats: 6_667,
    oracle_fee_sats: 500,
    oracle_payout_scripts: [
      { pubkey_hex: "cc".repeat(32), l1_script_hex: `5120${"c1".repeat(32)}`, ark_script_hex: `5120${"c2".repeat(32)}` },
      { pubkey_hex: "aa".repeat(32), l1_script_hex: `5120${"a1".repeat(32)}`, ark_script_hex: `5120${"a2".repeat(32)}` },
      { pubkey_hex: "BB".repeat(32), l1_script_hex: `5120${"b1".repeat(32)}`, ark_script_hex: `5120${"b2".repeat(32)}` },
    ],
    wipeout_threshold_bps: 1000,
  };
  assert.equal(
    hex.encode(computeDisputeManifestHash(m)),
    "f3eb88ee9c0a297acc22ae74c8783006b9fe693fecf6009a0b13b3a69aec2c41"
  );
  // Permutation invariance on oracle_payout_scripts order
  const reordered = { ...m, oracle_payout_scripts: [...m.oracle_payout_scripts].reverse() };
  assert.equal(hex.encode(computeDisputeManifestHash(reordered)), hex.encode(computeDisputeManifestHash(m)));
});

test("Measure #2: L1 & Ark offchain disputes embed sorted oracle fee outputs and support Round-2 fallback", async () => {
  const f = makeV7Fixture({ oracleFeeSats: 500 });
  const leaves = disputeLeavesFromTapTree({
    tapTreeHex: hex.encode(f.contractScript.encode()),
    pkScriptHex: hex.encode(f.contractScript.pkScript),
    oracleQuorum: f.quorum,
    serverPubHex: f.serverKey.pubHex,
  });
  const userArkLeaf = leaves.find((l) => l.mode === "ark" && l.partyPubHex === f.userKey.pubHex);
  const ckTapscript = CSVMultisigTapscript.encode({ timelock: { type: "seconds", value: EXIT_DELAY }, pubkeys: [f.serverKey.pubXOnly] });
  const offchain = buildOffchainDisputeTx(f.manifest, {
    disputeTimestamp: f.endsAt + 100,
    spot: 60_000,
    leaf: userArkLeaf,
    tapTreeHex: hex.encode(f.contractScript.encode()),
    checkpointTapscript: ckTapscript,
    forcingParty: f.userKey.pubHex,
  });
  // Ark tx has user, lp, 2 oracle outputs, and P2A anchor
  assert.equal(offchain.oracleOutputs.length, 2);
  assert.equal(offchain.totalOracleFees, 1_000n);
  assert.equal(offchain.arkTx.outputsLength, 5);
  assert.equal(hex.encode(offchain.arkTx.getOutput(2).script), offchain.oracleOutputs[0].scriptHex);
  assert.equal(offchain.arkTx.getOutput(2).amount, 500n);
  assert.equal(offchain.arkTx.getOutput(3).amount, 500n);
  assert.equal(offchain.userSats + offchain.lpSats + 1_000n, BigInt(f.split.totalCollateralSats));

  // Round-2 L1 dispute fallback when an oracle of the first leaf tried is offline: builds & signs
  // the fallback leaf with the other two. The first leaf tried is the user's first committed L1
  // leaf; take one of its oracles offline (the lowest key overall is not always in it).
  const committedLeaves = new Set((f.manifest.dispute_leaf_hashes_hex || []).map((h) => String(h).toLowerCase()));
  const firstLeaf = leaves.find((l) => l.mode === "l1" && l.partyPubHex === f.userKey.pubHex && committedLeaves.has(l.leafHashHex));
  const oracleByPub = new Map(f.oracles.map((o) => [o.pubHex, o]));
  const offlinePub = firstLeaf.pubkeysHex.find((pk) => oracleByPub.has(pk));
  assert.ok(offlinePub, "the first leaf tried holds an oracle");
  const buildForLeaf = (leafObj) =>
    buildDisputeTx(f.manifest, {
      disputeTimestamp: f.endsAt + 100,
      spot: 60_000,
      csvSequence: f.disputeClosure.csvSequence,
      minerFeeSats: 500n,
      leaf: leafObj,
      forcingParty: f.userKey.pubHex,
    });
  const res = await collectDisputeSigs({
    manifest: f.manifest,
    built: buildForLeaf(leaves.find((l) => l.mode === "l1" && l.partyPubHex === f.userKey.pubHex)),
    buildForLeaf,
    leaves,
    oracles: f.quorum.oracles,
    partyPubHex: f.userKey.pubHex,
    signParty: (h) => schnorrSign(f.userKey, h),
    request: async (pub, params) => {
      if (pub.toLowerCase() === offlinePub) throw new Error("offline");
      const o = oracleByPub.get(pub.toLowerCase());
      return { signature_hex: hex.encode(schnorrSign(o, hex.decode(params.sighash_hex))) };
    },
  });
  assert.equal(res.usedFallbackLeaf, true);
  assert.ok(!res.leaf.pubkeysHex.includes(offlinePub));
  assert.equal(res.built.tx.outputsLength, 4); // user + lp + 2 fallback oracle outputs
  assert.equal(res.built.userSats + res.built.lpSats + 1_000n + 500n, BigInt(f.split.totalCollateralSats));
  const expectedFallbackOuts = resolveOracleFeeOutputs(f.manifest, res.leaf.pubkeysHex, "l1");
  assert.equal(hex.encode(res.built.tx.getOutput(2).script), expectedFallbackOuts[0].scriptHex);
  assert.equal(hex.encode(res.built.tx.getOutput(3).script), expectedFallbackOuts[1].scriptHex);
  assert.ok(finalizeDisputeTx(res.built, res.leaf, res.sigsByOracle).length > 100);
});

test("Measure #3: opening split, vesting refund on maker early exit, symmetric 2x Long/Short, and E7/E8 exemptions", () => {
  const fShort = makeV7Fixture({ side: "short", openingFeeBps: 20, exitReserveBps: 200, oracleFeeSats: 500 });
  const base = fShort.split.baseSideSats;
  assert.equal(fShort.split.userCollateralSats, base + fShort.split.openingFeeSats + fShort.split.exitReserveSats);
  assert.equal(fShort.split.lpCollateralSats, base - fShort.split.openingFeeSats + fShort.split.exitReserveSats);

  // Maker (LP) forces early exit halfway through 7-day term -> refunds ~50% of opening fee + pays exit fees
  const halfTerm = fShort.openedAt + Math.floor(3.5 * DAY);
  const makerHalf = computeDisputeSplit(fShort.manifest, {
    disputeTimestamp: halfTerm,
    spot: 60_000,
    minerFeeSats: 500n,
    forcingParty: fShort.lpKey.pubHex,
    oracleCount: 2,
  });
  assert.ok(makerHalf.vestingRefundSats > 0n);
  const expectedHalfRefund = BigInt(Math.round(fShort.split.openingFeeSats * 0.5));
  assert.ok(makerHalf.vestingRefundSats >= expectedHalfRefund - 2n && makerHalf.vestingRefundSats <= expectedHalfRefund + 2n);
  assert.equal(makerHalf.feeBearer, "lp");
  assert.equal(makerHalf.userReserveReturned, BigInt(fShort.split.exitReserveSats));
  assert.equal(makerHalf.lpReserveReturned, BigInt(fShort.split.exitReserveSats) - 1_500n);

  // Taker (User) forces early exit mid-term -> 0 vesting refund, user reserve pays exit fees
  const takerEarly = computeDisputeSplit(fShort.manifest, {
    disputeTimestamp: halfTerm,
    spot: 60_000,
    minerFeeSats: 500n,
    forcingParty: fShort.userKey.pubHex,
    oracleCount: 2,
  });
  assert.equal(takerEarly.vestingRefundSats, 0n);
  assert.equal(takerEarly.feeBearer, "user");
  assert.equal(takerEarly.lpReserveReturned, BigInt(fShort.split.exitReserveSats));

  // Symmetrical 2x Long: maker early exit refunds unearned fee, post-term does not
  const fLong = makeV7Fixture({ side: "long", openingFeeBps: 20, exitReserveBps: 200, oracleFeeSats: 500 });
  const longMakerEarly = computeDisputeSplit(fLong.manifest, {
    disputeTimestamp: fLong.openedAt + DAY,
    spot: 60_000,
    minerFeeSats: 500n,
    forcingParty: fLong.lpKey.pubHex,
    oracleCount: 2,
  });
  assert.ok(longMakerEarly.vestingRefundSats > 0n);
  assert.equal(longMakerEarly.feeBearer, "lp");

  // E7 wipe-out exemption: when spot rises so high that short/LP base equity < 10% of basePool,
  // LP forcing early exit is exempt from vesting refund and taker's reserve pays exit fees
  const fWipe = makeV7Fixture({ side: "short", openingFeeBps: 20, exitReserveBps: 200, oracleFeeSats: 500 });
  const wipe = computeDisputeSplit(fWipe.manifest, {
    disputeTimestamp: fWipe.openedAt + DAY,
    spot: 1_500_000, // short taker consumes >95% of basePool; LP base equity < 10%
    minerFeeSats: 500n,
    forcingParty: fWipe.lpKey.pubHex,
    oracleCount: 2,
  });
  assert.equal(wipe.exempt, true);
  assert.equal(wipe.vestingRefundSats, 0n);
  assert.equal(wipe.feeBearer, "user");

  // E8 near-Ark-expiry exemption
  const exp = computeDisputeSplit(fShort.manifest, {
    disputeTimestamp: halfTerm,
    spot: 60_000,
    minerFeeSats: 500n,
    forcingParty: fShort.lpKey.pubHex,
    oracleCount: 2,
    nearArkExpiry: true,
  });
  assert.equal(exp.exempt, true);
  assert.equal(exp.vestingRefundSats, 0n);
  assert.equal(exp.feeBearer, "user");
});

test("Measure #3: dynamic minimum position size scales with L1 fee rate", () => {
  assert.equal(computeMinNotionalFiat({ feeRateSatVb: 0, spotPrice: 60_000 }), 1);
  assert.equal(computeMinNotionalFiat({ feeRateSatVb: 2, spotPrice: 60_000 }), 17);
  assert.equal(computeMinNotionalFiat({ feeRateSatVb: 10, spotPrice: 60_000 }), 85);
  assert.equal(computeMinNotionalFiat({ feeRateSatVb: 50, spotPrice: 60_000 }), 423);
  assert.equal(computeMinNotionalFiat({ feeRateSatVb: 100, spotPrice: 60_000 }), 500);
});

test("Measure #8: cooperative close, roll, refund preserve reserves; post-term charges refuser reserve", () => {
  const f = makeV7Fixture({ openingFeeBps: 10, exitReserveBps: 200, oracleFeeSats: 500 });
  const pos = {
    positionId: "pos-v7-test",
    side: "short",
    notional: 100,
    openSpotUsd: 60_000,
    openedAt: f.openedAt,
    termSecs: 7 * DAY,
    fundingRateBpsPerDay: 3,
    userCollateralSats: f.split.userCollateralSats,
    lpCollateralSats: f.split.lpCollateralSats,
    totalCollateralSats: f.split.totalCollateralSats,
    exitReserveSats: f.split.exitReserveSats,
    disputeManifest: f.manifest,
    rollCount: 1,
    carriedInterestUsd: 0,
  };

  // Cooperative close at opening spot returns full user base + full exitReserveSats
  const eq = userEquitySats(pos, 60_000, f.openedAt);
  const expectedBase = Math.round((100 / 60_000) * 1e8);
  assert.equal(eq, expectedBase + f.split.exitReserveSats);
  checkClosePayout(pos, { spot: 60_000, payoutSats: eq, nowSecs: f.openedAt });
  assert.equal(marginSats(pos), expectedBase + f.split.exitReserveSats);

  // Cooperative roll preserves reserves
  checkRollSplit(pos, {
    spot: 60_000,
    newTotalSats: f.split.baseSideSats * 2 + f.split.exitReserveSats * 2,
    userPaidSats: 0,
    nowSecs: f.openedAt,
    newExitReserveSats: f.split.exitReserveSats,
  });

  // Fallback timelocked refund includes returned exit reserves minus 50/50 bounty + miner fee
  const refundLock = computeRefundLockTime({ endsAt: f.endsAt });
  const suite = buildLpExitSuite({
    vtxoTxid: f.txid,
    vtxoVout: 0,
    totalCollateralSats: f.split.totalCollateralSats,
    notionalUsd: 100,
    openSpotUsd: 60_000,
    side: "short",
    contractScript: f.contractScript,
    exitClosure: f.exitClosure,
    exitDelaySecs: EXIT_DELAY,
    userPubXOnly: f.userKey.pubXOnly,
    lpKey: f.lpKey,
    oraclePubHex: f.quorum.oracles[0].pubkey,
    watchtowerPubHex: f.lpKey.pubHex,
    refundLockTime: refundLock,
    fundingRateBpsPerDay: 3,
    termSecs: 7 * DAY,
    exitReserveSats: f.split.exitReserveSats,
    includeAdaptorPayouts: false,
  });
  checkRefundTx(suite.refund.tx_hex, {
    outpoint: `${f.txid}:0`,
    totalSats: f.split.totalCollateralSats,
    maxBountySats: 10_000n,
    userPubHex: f.userKey.pubHex,
    lpPubHex: f.lpKey.pubHex,
    minLockTime: refundLock - 60,
    exitReserveSats: f.split.exitReserveSats,
    notional: 100,
    spotPrice: 60_000,
    side: "short",
    fundingBps: 3,
    termSecs: 7 * DAY,
    lpSigHex: suite.refund.lp_sig,
    contractPkScriptHex: hex.encode(f.contractScript.pkScript),
    exitScriptHex: hex.encode(f.exitClosure.script),
  });

  // Post-term dispute forced by user: refuser (LP) pays miner + oracle fees out of LP reserve;
  // user gets full equity + 100% of user reserve intact
  const postTerm = computeDisputeSplit(f.manifest, {
    disputeTimestamp: f.endsAt + 10,
    spot: 60_000,
    minerFeeSats: 500n,
    forcingParty: f.userKey.pubHex,
    oracleCount: 2,
  });
  assert.equal(postTerm.exempt, true);
  assert.equal(postTerm.feeBearer, "lp");
  assert.equal(postTerm.userReserveReturned, BigInt(f.split.exitReserveSats));
  assert.equal(postTerm.lpReserveReturned, BigInt(f.split.exitReserveSats) - 1_500n);
});

test("Security: checkManifest, checkQuote, and offerbook enforce v7 invariants and reject tampering", () => {
  const f = makeV7Fixture({ openingFeeBps: 10, exitReserveBps: 200, oracleFeeSats: 500 });
  const leafHashes = [...f.manifest.dispute_leaf_hashes_hex];
  const baseExpected = {
    contractId: "pos-v7-test",
    outpoint: `${f.txid}:0`,
    currency: "USD",
    side: "short",
    totalSats: f.split.totalCollateralSats,
    notional: 100,
    fundingBps: 3,
    userPubHex: f.userKey.pubHex,
    lpPubHex: f.lpKey.pubHex,
    pkScriptHex: f.manifest.vtxo_pk_script_hex,
    leafHashesHex: leafHashes,
    nowSecs: f.openedAt,
    endsAt: f.endsAt,
    version: 7,
    userArkScriptHex: f.manifest.user_ark_script_hex,
    lpArkScriptHex: f.manifest.lp_ark_script_hex,
    arkServerPubkeyHex: f.serverKey.pubHex,
    oracleQuorumThreshold: 2,
    oraclePubkeysHex: f.quorum.oracles.map((o) => o.pubkey),
  };
  checkManifest(f.manifest, baseExpected);

  const signModified = (patch) => {
    const m = { ...f.manifest, ...patch };
    return { ...m, lp_manifest_sig_hex: hex.encode(schnorrSign(f.lpKey, computeDisputeManifestHash(m))) };
  };

  // Double-charging opening fee + early exit fee is rejected
  assert.throws(
    () => checkManifest(signModified({ early_exit_fee_bps: 10 }), baseExpected),
    /0 when opening_fee_bps > 0/
  );
  // Excess opening fee > 200 bps rejected
  assert.throws(() => checkManifest(signModified({ opening_fee_bps: 201 }), baseExpected), /opening fee bps/);
  // Excess exit reserve (> 5% per side) rejected
  assert.throws(
    () => checkManifest(signModified({ exit_reserve_sats: Math.floor(f.split.totalCollateralSats * 0.06) }), baseExpected),
    /exit reserve sats/
  );
  // Sub-dust or over-cap oracle fee rejected
  assert.throws(() => checkManifest(signModified({ oracle_fee_sats: 200 }), baseExpected), /oracle fee sats/);
  assert.throws(() => checkManifest(signModified({ oracle_fee_sats: 2500 }), baseExpected), /oracle fee sats/);
  // Missing oracle payout script rejected
  assert.throws(
    () => checkManifest(signModified({ oracle_payout_scripts: f.manifest.oracle_payout_scripts.slice(0, 1) }), baseExpected),
    /oracle payout scripts/
  );
  // Excessive wipeout threshold rejected
  assert.throws(() => checkManifest(signModified({ wipeout_threshold_bps: 3000 }), baseExpected), /wipeout threshold bps/);

  // Quote validation
  const goodQuote = {
    notional: 100,
    side: "short",
    currency: "USD",
    spotPrice: 60_000,
    userCollateralSats: f.split.userCollateralSats,
    lpCollateralSats: f.split.lpCollateralSats,
    totalCollateralSats: f.split.totalCollateralSats,
    openingFeeBps: 10,
    feePayerRole: "user",
    exitReserveBps: 200,
    exitReserveSats: f.split.exitReserveSats,
    oracleFeeSats: 500,
    wipeoutThresholdBps: 1000,
  };
  checkQuote(goodQuote, { notional: 100, side: "short", currency: "USD" });
  assert.throws(
    () => checkQuote({ ...goodQuote, exitReserveSats: f.split.exitReserveSats + 5000 }, { notional: 100, side: "short", currency: "USD" }),
    /wrong exit reserve sats/
  );
  assert.throws(
    () => checkQuote({ ...goodQuote, oracleFeeSats: 200 }, { notional: 100, side: "short", currency: "USD" }),
    /wrong oracle fee sats/
  );

  // Offerbook round-trip of v7 offer terms
  const evt = createSignedOfferEvent(f.lpKey, {
    spotPrice: 60_000,
    minNotionalUsd: 17,
    maxNotionalUsd: 100,
    manifestV7: true,
    openingFeeBps: 10,
    exitReserveBps: 200,
    oracleFeeSats: 500,
    wipeoutThresholdBps: 1000,
  });
  const parsed = verifyOfferEvent(evt);
  assert.ok(parsed);
  assert.equal(parsed.manifestV7, true);
  assert.equal(parsed.openingFeeBps, 10);
  assert.equal(parsed.exitReserveBps, 200);
  assert.equal(parsed.oracleFeeSats, 500);
  assert.equal(parsed.wipeoutThresholdBps, 1000);
  assert.equal(parsed.minNotionalUsd, 17);
});
