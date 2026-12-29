// What the "LP" side of a contract makes and signs for each new contract coin: the dispute manifest,
// the refund, and the contract itself when that changes. The LP does this for its users, and the app
// for a P2P order it posted: whoever posted the order has the LP's place in the contract.
// Shared by the wallet and the LP; no browser-only imports.
import { DefaultVtxo, VtxoScript } from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import {
  computeRefundLockTime,
  computeRefundMinerFeeSats,
  computeRefundSplit,
  manifestNotional,
  manifestSigValid,
  payoutScriptHex,
  refundSequence,
  refundSigValid,
  watchtowerBountyTerms,
} from "./contract-check.js";
import { DEFAULT_BLIND_SLOT_SECS, DEFAULT_WIPEOUT_THRESHOLD_BPS, computeDisputeManifestHash } from "./dispute-manifest.js";
import { lastDisputeDelaySecs, longExitDelaySecs, longLockOf } from "./long-lock.js";
import { buildContractScript } from "./position-scan.js";
import { contractKeyState, onServerKey } from "./server-key.js";
import { bountyForCollateral, bountyScriptOf, bountySpecFor, watchtowerStartAt } from "./watchtower-bounty.js";

const DUST = 350n;
const sign = (key, hash) => hex.encode(schnorr.sign(hash, hex.decode(key.privHex)));
const arkScriptOf = (pubXOnly, serverXOnly, exitDelaySecs) =>
  new DefaultVtxo.Script({ pubKey: pubXOnly, serverPubKey: serverXOnly, csvTimelock: { type: "seconds", value: BigInt(exitDelaySecs) } });

/**
 * The LP-signed dispute manifest of a contract coin. Every coin needs its own: the manifest names
 * the coin, so after a roll the previous one is worthless.
 */
export function buildDisputeManifest({
  contractId,
  txid,
  currency,
  side,
  totalSats,
  notional,
  openedAt,
  fundingBps,
  userPubHex,
  lpKey,
  contractScript,
  disputeClosure,
  endsAt = null,
  userArkScriptHex = null,
  lpArkScriptHex = null,
  arkServerPubkeyHex = null,
  slotIntervalSecs = DEFAULT_BLIND_SLOT_SECS,
  oracleQuorumThreshold = null,
  oraclePubkeysHex = null,
  earlyExitFeeBps = 0,
  openingFeeBps = 0,
  feePayerRole = "user",
  exitReserveSats = 0,
  oracleFeeSats = 0,
  oraclePayoutScripts = null,
  wipeoutThresholdBps = DEFAULT_WIPEOUT_THRESHOLD_BPS,
  watchtowerBounty = null, // `watchtowerBountyTerms(...)` makes a v7 manifest v8; the leaves are the same
  longExitDelaySecs = null, // v9: the onchain delay the long side's leaves were built with
}) {
  const leafVersion = endsAt ? disputeClosure.version : 2;
  const version = leafVersion === 7 && watchtowerBounty ? 8 : leafVersion;
  if (version >= 9 && (!watchtowerBounty || !longExitDelaySecs)) throw new Error("a v9 manifest needs its bounty terms and long lock");
  const sortedOracles = [...(oraclePubkeysHex || disputeClosure.allOraclePubsHex || [])]
    .map((p) => String(p).trim().toLowerCase())
    .sort();
  const normalizedOracleFee = version >= 7 ? Number(oracleFeeSats || 0) : 0;
  const fields = {
    contract_id: contractId,
    vtxo_outpoint: `${txid}:0`,
    currency,
    side,
    total_collateral_sats: Number(totalSats),
    notional_fiat: Number(notional),
    opened_at: openedAt,
    funding_rate_bps_per_day: Number(fundingBps),
    user_pubkey_hex: userPubHex.toLowerCase(),
    lp_pubkey_hex: lpKey.pubHex.toLowerCase(),
    vtxo_pk_script_hex: hex.encode(contractScript.pkScript),
    // v2: commit to every k-of-n subset leaf so any k online oracles can sign a
    // dispute (p2pfiat/p2pFiat#20). dispute_script_hex stays as the primary leaf.
    // v3 adds the end of the term, v4 adds party keys, v5 adds Ark offchain dispute leaves,
    // v6 adds Blind Oracle slot parameters and quorum pubkeys, v7 adds vesting fee, exit reserve, and oracle fees,
    // v8 adds the watchtower bounty, v9 the lock of the long side.
    manifest_version: version,
    ...(endsAt ? { ends_at: Number(endsAt) } : {}),
    ...(version >= 5
      ? {
          user_ark_script_hex: String(userArkScriptHex || "").toLowerCase(),
          lp_ark_script_hex: String(lpArkScriptHex || "").toLowerCase(),
          ark_server_pubkey_hex: String(arkServerPubkeyHex || "").toLowerCase(),
        }
      : {}),
    ...(version >= 6
      ? {
          slot_interval_secs: Number(slotIntervalSecs || DEFAULT_BLIND_SLOT_SECS),
          oracle_quorum_threshold: Number(oracleQuorumThreshold || disputeClosure.threshold),
          oracle_pubkeys_hex: sortedOracles,
          early_exit_fee_bps: version >= 7 && Number(openingFeeBps || 0) > 0 ? 0 : Number(earlyExitFeeBps || 0),
        }
      : {}),
    ...(version >= 7
      ? {
          opening_fee_bps: Number(openingFeeBps || 0),
          fee_payer_role: String(feePayerRole || "user").trim().toLowerCase(),
          exit_reserve_sats: Number(exitReserveSats || 0),
          oracle_fee_sats: normalizedOracleFee,
          oracle_payout_scripts: normalizedOracleFee > 0 ? oraclePayoutScripts || [] : [],
          wipeout_threshold_bps: Number(wipeoutThresholdBps ?? DEFAULT_WIPEOUT_THRESHOLD_BPS),
        }
      : {}),
    ...(version >= 8 ? watchtowerBounty : {}),
    ...(version >= 9 ? { long_exit_delay_secs: Number(longExitDelaySecs) } : {}),
    dispute_script_hex: disputeClosure.scriptHex,
    dispute_leaf_hashes_hex: disputeClosure.leafHashesHex,
    user_payout_script_hex: payoutScriptHex(userPubHex),
    lp_payout_script_hex: payoutScriptHex(lpKey.pubXOnly),
  };
  return { ...fields, lp_manifest_sig_hex: sign(lpKey, computeDisputeManifestHash(fields)) };
}

/** The dispute leaves and their control blocks, for the watchtower package. */
export function buildDisputeSpec(contractScript, disputeClosure, oracleQuorum) {
  const control = (scriptHex) =>
    hex.encode(btc.TaprootControlBlock.encode(contractScript.findLeaf(scriptHex)[0]));
  return {
    script_hex: disputeClosure.scriptHex,
    control_block_hex: control(disputeClosure.scriptHex),
    csv_sequence: disputeClosure.csvSequence,
    oracle_quorum: oracleQuorum,
    leaves: disputeClosure.allLeaves.map((l) => ({
      script_hex: l.scriptHex,
      control_block_hex: control(l.scriptHex),
    })),
  };
}

/**
 * Build a pre-signed timelocked onchain exit/refund transaction with a tiered
 * Taproot bounty output, ready to export as a keyless `ark-watchtower` package.
 */
export function buildOnchainExitTx({
  vtxoTxid,
  vtxoVout,
  vtxoAmountSats,
  contractScript,
  exitClosure,
  exitDelaySecs,
  userPubXOnly,
  lpPubXOnly,
  userAmtSats,
  lpAmtSats,
  bountyPkScript,
  bountyAmtSats,
  lockTime = 0,
  sequence = (1 << 22) | Number(BigInt(exitDelaySecs) / 512n),
}) {
  const uDest = btc.p2tr(userPubXOnly, undefined, btc.TEST_NETWORK).script;
  const lDest = btc.p2tr(lpPubXOnly, undefined, btc.TEST_NETWORK).script;

  const exitTx = new btc.Transaction({ version: 2, lockTime });
  exitTx.addInput({ txid: vtxoTxid, index: vtxoVout, sequence });
  exitTx.addOutput({ script: uDest, amount: BigInt(userAmtSats) });
  exitTx.addOutput({ script: lDest, amount: BigInt(lpAmtSats) });
  exitTx.addOutput({ script: bountyPkScript, amount: BigInt(bountyAmtSats) });

  const sighash = exitTx.preimageWitnessV1(
    0,
    [contractScript.pkScript],
    btc.SigHash.DEFAULT,
    [BigInt(vtxoAmountSats)],
    -1,
    exitClosure.script,
    0xc0
  );
  const [exitCtrlObj] = contractScript.findLeaf(hex.encode(exitClosure.script));
  const exitCtrlBytes = btc.TaprootControlBlock.encode(exitCtrlObj);

  return {
    txHex: hex.encode(exitTx.toBytes(true, false)),
    sighash,
    exitCtrlHex: hex.encode(exitCtrlBytes),
    signWith: (key) => sign(key, sighash),
  };
}

/**
 * The `ark-watchtower` exit suite of a contract coin without outcome payouts: the bounty and the
 * refund at the last price, signed by `lpKey`. The other party checks it and adds its signature.
 */
export function buildRefundSuite({
  vtxoTxid,
  vtxoVout = 0,
  totalCollateralSats,
  notionalUsd,
  openSpotUsd,
  side = "short",
  contractScript,
  exitClosure,
  exitDelaySecs,
  userPubXOnly,
  lpKey,
  oraclePubHex,
  oracleEventId,
  watchtowerPubHex,
  watchtowerBackupPubs = [],
  refundLockTime,
  disputeDelaySecs = null, // v9: how long the slowest dispute leaf waits (`lastDisputeDelaySecs`)
  carriedInterestUsd = 0,
  fundingRateBpsPerDay = 0,
  termSecs = 0,
  disputeSpec = null,
  refundMinerFeeSats = null,
  exitReserveSats = 0,
}) {
  const total = BigInt(totalCollateralSats);
  const dust = DUST;
  // Reserve the watchtower bounty: 1% of the pool, at least the floor of D9, or none for a small pool
  const bountyAmt = bountyForCollateral(total);
  // the user's watchtower and its backups; without one, the LP's own key and no backups
  const bountySpec = bountySpecFor(
    watchtowerPubHex || lpKey.pubHex,
    watchtowerPubHex ? watchtowerBackupPubs : [],
    bountyAmt > 0n ? bountyAmt : 1_000n
  );
  const { pkScript: bountyPkScript } = bountyScriptOf(bountySpec);
  let exitCtrlHex = "";

  // Timelocked refund tx (pays exact split at open/last-roll price + term funding minus bounty & miner fee)
  let refund = null;
  if (bountyAmt > 0n) {
    const refundFeeAmt =
      refundMinerFeeSats !== null && refundMinerFeeSats !== undefined
        ? BigInt(refundMinerFeeSats)
        : computeRefundMinerFeeSats({ totalSats: total, bountySats: bountyAmt, dust });
    const { userSats: refundUserAmt, lpSats: refundLpAmt } = computeRefundSplit({
      totalSats: total,
      bountySats: bountyAmt,
      minerFeeSats: refundFeeAmt,
      exitReserveSats: BigInt(exitReserveSats || 0),
      notional: notionalUsd,
      spotPrice: openSpotUsd,
      side,
      carriedInterest: carriedInterestUsd,
      fundingBps: fundingRateBpsPerDay,
      termSecs,
      dust,
    });
    const refBuilt = buildOnchainExitTx({
      vtxoTxid,
      vtxoVout,
      vtxoAmountSats: total,
      contractScript,
      exitClosure,
      exitDelaySecs,
      userPubXOnly,
      lpPubXOnly: lpKey.pubXOnly,
      userAmtSats: refundUserAmt,
      lpAmtSats: refundLpAmt,
      bountyPkScript,
      bountyAmtSats: bountyAmt,
      lockTime: refundLockTime,
      sequence: refundSequence(disputeDelaySecs ?? exitDelaySecs),
    });
    exitCtrlHex = refBuilt.exitCtrlHex;
    refund = {
      tx_hex: refBuilt.txHex,
      refund_height: refundLockTime,
      user_amt_sats: Number(refundUserAmt),
      lp_amt_sats: Number(refundLpAmt),
      miner_fee_sats: Number(refundFeeAmt),
      user_sig: "",
      lp_sig: refBuilt.signWith(lpKey),
    };
  }

  return {
    oracle_pubkey: oraclePubHex,
    oracle_event_id: oracleEventId,
    exit_control_block: exitCtrlHex,
    exit_csv: 0,
    exit_csv_seconds: Number(exitDelaySecs),
    bounty: bountySpec,
    payouts: [],
    refund,
    dispute: disputeSpec,
  };
}

/** The key of a watchtower that a bounty can be paid to, or null. */
export function watchtowerKeyOf(value) {
  const key = String(value ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(key)) return null;
  try {
    return payoutScriptHex(key) && key;
  } catch {
    return null; // not a point on the curve
  }
}

/** The bounty terms of a v8 or v9 manifest. `expiresAt`: when the batch of its coin expires. */
export function bountyTermsOf(watchtowerPubHex, totalSats, { expiresAt, endsAt, openedAt }, backups = []) {
  return watchtowerBountyTerms(
    watchtowerKeyOf(watchtowerPubHex),
    totalSats,
    watchtowerStartAt({ expiresAt, endsAt, openedAt }),
    backups
  );
}

/** How a contract of manifest `version` is built, for `buildContractScript`. */
const contractOptions = (version) => ({
  partyLeaves: version >= 4,
  offchainDisputeV5: version >= 5,
  blindOracleV6: version >= 6,
  manifestV7: version >= 7,
});

/**
 * `pos` with the contract its next coin gets. The same one, except in v9: there the onchain wait of
 * the long side counts from the coin's making, so a new coin gets what is left of the term. And
 * except when Arkade has a new key: the contract moves to that one (see server-key.js).
 */
export function renewedContract(pos, { serverXOnly, exitDelaySecs, quorum = null }, nowSecs = Math.floor(Date.now() / 1000)) {
  const m = pos.disputeManifest;
  const moving = contractKeyState(pos) !== "current";
  if (!longLockOf(m) && !moving) return pos;
  if (Number(m?.manifest_version) < 7) throw new Error("Arkade has a new key and this older contract cannot move to it; close it and lock again");
  const disputeManifest = {
    ...onServerKey(pos, hex.encode(serverXOnly), exitDelaySecs).disputeManifest,
    ...(longLockOf(m) ? { long_exit_delay_secs: longExitDelaySecs({ endsAt: m.ends_at, madeAt: nowSecs, exitDelaySecs: Number(exitDelaySecs) }) } : {}),
  };
  const oracles = pos.oracleQuorum || quorum;
  const { contractScript, settleClosure, exitClosure, disputeClosure } = buildContractScript({
    userPubXOnly: hex.decode(pos.userPubHex),
    lpPubXOnly: hex.decode(pos.lpPubHex),
    serverXOnly,
    exitDelaySecs,
    quorum: oracles,
    ...contractOptions(7),
    longLock: longLockOf(disputeManifest),
  });
  return { ...pos, disputeManifest, ...contractFields({ contractScript, settleClosure, exitClosure, disputeClosure }, exitDelaySecs) };
}

/** What a position's record keeps of its contract's scripts (`CONTRACT_FIELDS`). */
export function contractFields({ contractScript, settleClosure, exitClosure, disputeClosure }, exitDelaySecs) {
  return {
    contractPkScriptHex: hex.encode(contractScript.pkScript),
    contractTapTreeHex: hex.encode(contractScript.encode()),
    settleScriptHex: hex.encode(settleClosure.script),
    exitScriptHex: hex.encode(exitClosure.script),
    disputeScriptHex: disputeClosure?.scriptHex || null,
    disputeControlBlockHex: disputeClosure
      ? hex.encode(btc.TaprootControlBlock.encode(contractScript.findLeaf(disputeClosure.scriptHex)[0]))
      : null,
    disputeCsvSequence: disputeClosure?.csvSequence || null,
    exitDelaySecs: Number(exitDelaySecs),
  };
}

/** The fields of a position that `renewedContract` may change, for its record. */
export const CONTRACT_FIELDS = ["contractPkScriptHex", "contractTapTreeHex", "settleScriptHex", "exitScriptHex", "disputeScriptHex", "disputeControlBlockHex", "disputeCsvSequence", "exitDelaySecs"];

/**
 * The dispute manifest and exit suite of a position's renewed coin `txid`, signed by `lpKey`: the
 * terms do not change. `pos` is the position as the user has it (its `side` and funding rate are the
 * user's). `defaults` fill in what old records lack.
 */
export function renewedPapers(
  pos,
  txid,
  { watchtowerPubHex = null, watchtowerBackupPubs = [], coinExpiresAt = null } = {},
  { lpKey, serverXOnly, exitDelaySecs, quorum: ownQuorum = null, defaults = {} }
) {
  const side = pos.side === "long" ? "long" : "short";
  const notional = Number(pos.notional ?? pos.notionalUsd);
  const old = pos.disputeManifest;
  const version = Number(old?.manifest_version) || 0;
  const userPubXOnly = hex.decode(pos.userPubHex);
  const quorum = pos.oracleQuorum || ownQuorum;
  const watchtower = watchtowerKeyOf(watchtowerPubHex); // the manifest and the refund name the same one, or none
  const { contractScript, exitClosure, disputeClosure } = buildContractScript({
    userPubXOnly,
    lpPubXOnly: lpKey.pubXOnly,
    serverXOnly,
    exitDelaySecs,
    quorum,
    ...contractOptions(version),
    longLock: longLockOf(old),
  });
  if (!disputeClosure || hex.encode(contractScript.pkScript) !== hex.encode(VtxoScript.decode(hex.decode(pos.contractTapTreeHex)).pkScript)) {
    throw new Error("this contract cannot be renewed; close it and lock again");
  }
  const openedAt = Number(pos.lastRolledAt || pos.openedAt);
  const fundingBps = Number(pos.fundingRateBpsPerDay ?? defaults.fundingBps?.(side) ?? 0);
  const disputeManifest = buildDisputeManifest({
    contractId: pos.positionId,
    txid,
    currency: (pos.currency || "USD").toUpperCase(),
    side,
    totalSats: pos.totalCollateralSats,
    notional: manifestNotional(side, notional, Number(pos.carriedInterestUsd || 0)),
    openedAt,
    fundingBps,
    userPubHex: pos.userPubHex,
    lpKey,
    contractScript,
    disputeClosure,
    endsAt: version >= 3 ? old.ends_at : null,
    ...(version >= 5
      ? {
          userArkScriptHex: hex.encode(arkScriptOf(userPubXOnly, serverXOnly, exitDelaySecs).pkScript),
          lpArkScriptHex: hex.encode(arkScriptOf(lpKey.pubXOnly, serverXOnly, exitDelaySecs).pkScript),
          arkServerPubkeyHex: hex.encode(serverXOnly),
        }
      : {}),
    ...(version >= 6
      ? {
          slotIntervalSecs: old.slot_interval_secs,
          oracleQuorumThreshold: old.oracle_quorum_threshold,
          oraclePubkeysHex: old.oracle_pubkeys_hex,
          earlyExitFeeBps: old.early_exit_fee_bps ?? defaults.earlyExitFeeBps ?? 0,
        }
      : {}),
    ...(version >= 7
      ? {
          openingFeeBps: Number(old.opening_fee_bps ?? pos.openingFeeBps ?? 0),
          feePayerRole: old.fee_payer_role || pos.feePayerRole || "user",
          exitReserveSats: Number(old.exit_reserve_sats ?? pos.exitReserveSats ?? 0),
          oracleFeeSats: Number(old.oracle_fee_sats ?? pos.oracleFeeSats ?? 0),
          oraclePayoutScripts: old.oracle_payout_scripts || [],
          wipeoutThresholdBps: Number(old.wipeout_threshold_bps ?? pos.wipeoutThresholdBps ?? defaults.wipeoutThresholdBps ?? DEFAULT_WIPEOUT_THRESHOLD_BPS),
          longExitDelaySecs: old.long_exit_delay_secs,
          // the version does not change; the bounty follows the watchtower and the new coin
          watchtowerBounty:
            version >= 8
              ? bountyTermsOf(
                  watchtower,
                  pos.totalCollateralSats,
                  { expiresAt: coinExpiresAt, endsAt: old.ends_at, openedAt },
                  watchtowerBackupPubs
                )
              : null,
        }
      : {}),
  });
  const endsAt = version >= 3 && old.ends_at ? Number(old.ends_at) : openedAt + Number(pos.termSecs || defaults.termSecs || 86_400);
  const exitSuite = buildRefundSuite({
    vtxoTxid: txid,
    vtxoVout: 0,
    totalCollateralSats: Number(pos.totalCollateralSats),
    notionalUsd: notional,
    openSpotUsd: Number(pos.openSpotUsd ?? pos.openSpotPrice),
    side,
    contractScript,
    exitClosure,
    exitDelaySecs,
    userPubXOnly,
    lpKey,
    oraclePubHex: quorum.oracles[0].pubkey,
    oracleEventId: `btc${(pos.currency || "USD").toLowerCase()}-${endsAt}`,
    watchtowerPubHex: watchtower || lpKey.pubHex,
    watchtowerBackupPubs: watchtower ? watchtowerBackupPubs : [],
    refundLockTime: computeRefundLockTime({ endsAt, watchtowerStartAt: disputeManifest.watchtower_start_at }),
    disputeDelaySecs: lastDisputeDelaySecs(disputeManifest, exitDelaySecs),
    carriedInterestUsd: Number(pos.carriedInterestUsd || 0),
    fundingRateBpsPerDay: fundingBps,
    termSecs: Math.max(0, endsAt - openedAt),
    exitReserveSats: Number(old?.exit_reserve_sats ?? pos.exitReserveSats ?? 0),
    disputeSpec: buildDisputeSpec(contractScript, disputeClosure, quorum),
  });
  return { disputeManifest, exitSuite };
}

/**
 * The manifest with the user's signature: the LP needs both signatures to force an exit itself.
 * Wallets from before this was kept send none; a wrong one is refused.
 */
export function withUserSig(manifest, sigHex) {
  if (!manifest || !sigHex) return manifest;
  if (!manifestSigValid(manifest, sigHex, manifest.user_pubkey_hex)) throw new Error("user manifest signature is invalid");
  return { ...manifest, user_manifest_sig_hex: String(sigHex).toLowerCase() };
}

/**
 * The exit suite with the user's refund signature attached: both parties (and any watchtower)
 * need both signatures on the post-term last-price refund tx if the oracles later vanish.
 */
export function withUserRefundSig(exitSuite, sigHex, { contractPkScriptHex, totalCollateralSats, exitScriptHex, userPubHex }) {
  if (!exitSuite?.refund || !sigHex) return exitSuite;
  const valid = refundSigValid({
    txHex: exitSuite.refund.tx_hex,
    contractPkScriptHex,
    totalSats: totalCollateralSats,
    exitScriptHex,
    pubHex: userPubHex,
    sigHex,
  });
  if (!valid) throw new Error("user refund signature is invalid");
  return { ...exitSuite, refund: { ...exitSuite.refund, user_sig: String(sigHex).toLowerCase() } };
}
