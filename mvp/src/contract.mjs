//! Arkade DLC contract Tapscript builder, VTXO unroll chain extractor, and
//! keyless `ark-watchtower` package exporter.

import {
  VtxoScript,
  MultisigTapscript,
  CSVMultisigTapscript,
  DefaultVtxo,
  Transaction,
} from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex, base64 } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  schnorrSign,
  adaptorSign,
  deriveOutcomeAdaptorPoint,
  computeUsdPayoutSats,
} from "./crypto.mjs";
import {
  computeKormirOutcomePoint,
  priceToBinaryPrefix,
} from "./nostracle-client.mjs";

/** Unspendable BIP-341 NUMS internal key (matches `ark-watchtower/src/bounty.rs`). */
export const NUMS_INTERNAL_KEY_HEX =
  "50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0";

const _enc = new TextEncoder();

// Contract Manifest hashing (v1 and v2) is shared with the web wallet and matches
// nostracle `compute_manifest_hash` and watchtower `compute_manifest_hash`.
export {
  computeDisputeManifestHash,
  computeExitRequestHash,
  nextBlindSlotEpoch,
  computeBlindSlotPrice,
  DEFAULT_BLIND_SLOT_SECS,
  disputeLeafHashHex,
  disputeLeafHashesHex,
  disputeLeavesFromTapTree,
  selectFallbackLeaf,
} from "../web/src/dispute-manifest.js";
import { buildDisputeLeaves, DEFAULT_BLIND_SLOT_SECS, DEFAULT_WIPEOUT_THRESHOLD_BPS } from "../web/src/dispute-manifest.js";
import { bountyForCollateral } from "../web/src/watchtower-bounty.js";
import { computeDisputeManifestHash as manifestHash } from "../web/src/dispute-manifest.js";
import {
  computeRefundMinerFeeSats,
  computeRefundSplit,
  payoutScriptHex,
  refundSequence,
} from "../web/src/contract-check.js";

/**
 * Compile a tiered Taproot watchtower bounty output script matching `ark-watchtower/src/bounty.rs`:
 * - Internal key: NUMS point `H` (key-path unspendable)
 * - Primary leaf: `<primary_pubkey> OP_CHECKSIG`
 * - Backup leaves (optional): `<backup_csv> OP_CSV OP_DROP <backup_pubkey> OP_CHECKSIG`
 */
export function buildWatchtowerBountyScript(bountySpec) {
  const numsXOnly = hex.decode(NUMS_INTERNAL_KEY_HEX);
  const primaryLeaf = btc.Script.encode([hex.decode(bountySpec.primary_pubkey), "CHECKSIG"]);
  const backupPubs = bountySpec.backup_pubkeys || [];
  const backupCsv = Number(bountySpec.backup_csv || 4);

  let tree;
  if (backupPubs.length === 0) {
    tree = { script: primaryLeaf };
  } else {
    const leaves = [
      { script: primaryLeaf },
      ...backupPubs.map((pk) => ({
        script: btc.Script.encode([backupCsv, "CHECKSEQUENCEVERIFY", "DROP", hex.decode(pk), "CHECKSIG"]),
      })),
    ];
    // Balanced binary tree matching rust-bitcoin TaprootBuilder insertion order
    tree = leaves.reduce((acc, leaf) => [acc, leaf]);
  }
  const p2tr = btc.p2tr(numsXOnly, tree, btc.TEST_NETWORK, true);
  return {
    pkScript: p2tr.script,
    pkScriptHex: hex.encode(p2tr.script),
    address: p2tr.address,
  };
}

/**
 * The dispute leaves of a contract, see buildDisputeLeaves. `parties` are the user's and the LP's
 * x-only keys, for contracts that the oracles alone cannot spend.
 */
export function buildNostracleDisputeLeaf(
  oraclePubsHex,
  threshold,
  exitDelaySecs,
  parties = null,
  serverXOnly = null,
  blindOracleV6 = false,
  manifestV7 = false
) {
  if (!Array.isArray(oraclePubsHex) || oraclePubsHex.length < 2) {
    throw new Error("Dispute quorum requires at least 2 oracles");
  }
  const k = Number(threshold);
  if (!Number.isInteger(k) || k < 2 || k > oraclePubsHex.length) {
    throw new Error(`Invalid quorum threshold ${k} for ${oraclePubsHex.length} oracles`);
  }
  return buildDisputeLeaves(oraclePubsHex, k, exitDelaySecs, parties, serverXOnly, blindOracleV6, manifestV7);
}

/**
 * Deterministic default L1 (P2TR key) + Arkade payout scriptPubKeys derived from each oracle's
 * x-only public key (`pubkey_hex`) when no custom payout scripts are supplied.
 */
export function defaultOraclePayoutScripts(oraclePubsHex, serverXOnly, exitDelaySecs) {
  return [...(oraclePubsHex || [])]
    .map((p) => String(p).trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .map((pubkey_hex) => {
      const pubXOnly = hex.decode(pubkey_hex);
      const arkScript = serverXOnly ? buildDefaultArkScript(pubXOnly, serverXOnly, exitDelaySecs) : null;
      return {
        pubkey_hex,
        l1_script_hex: payoutScriptHex(pubXOnly),
        ark_script_hex: arkScript ? hex.encode(arkScript.pkScript) : "",
      };
    });
}

/**
 * Build a Design 1 Arkade DLC VtxoScript compatible with live `mutinynet.arkade.sh`
 * (time-based `CSV(unilateralExitDelay)` on the exit leaf, plus the dispute leaves). Unlocking it
 * onchain takes user + LP, user + k oracles or LP + k oracles. `partyLeaves: false` rebuilds
 * contracts from before that, whose dispute leaves hold oracle keys only. When `offchainDisputeV5`,
 * `blindOracleV6`, or `manifestV7` is true, also adds offchain Ark dispute leaves (`party + k oracles + serverXOnly`).
 */
export function buildDlcContractScript(
  userPubXOnly,
  lpPubXOnly,
  serverXOnly,
  exitDelaySecs,
  oracleQuorum = null,
  { partyLeaves = true, offchainDisputeV5 = false, blindOracleV6 = false, manifestV7 = false } = {}
) {
  const settleClosure = MultisigTapscript.encode({
    pubkeys: [userPubXOnly, lpPubXOnly, serverXOnly],
  });
  const exitClosure = CSVMultisigTapscript.encode({
    timelock: { type: "seconds", value: BigInt(exitDelaySecs) },
    pubkeys: [userPubXOnly, lpPubXOnly],
  });
  let disputeClosure = null;
  const leaves = [settleClosure.script, exitClosure.script];
  if (oracleQuorum?.oracles?.length >= 2 && Number(oracleQuorum.threshold) >= 2) {
    disputeClosure = buildNostracleDisputeLeaf(
      oracleQuorum.oracles.map((o) => o.pubkey),
      oracleQuorum.threshold,
      exitDelaySecs,
      partyLeaves ? [userPubXOnly, lpPubXOnly] : null,
      offchainDisputeV5 || blindOracleV6 || manifestV7 ? serverXOnly : null,
      blindOracleV6 || manifestV7,
      manifestV7
    );
    for (const leaf of disputeClosure.allLeaves) {
      leaves.push(leaf.script);
    }
  }
  const vtxoScript = new VtxoScript(leaves);
  return { vtxoScript, settleClosure, exitClosure, disputeClosure };
}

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
}) {
  const leafVersion = endsAt ? disputeClosure.version : 2;
  const version = leafVersion === 7 && watchtowerBounty ? 8 : leafVersion;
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
    // v8 adds the watchtower bounty.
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
    dispute_script_hex: disputeClosure.scriptHex,
    dispute_leaf_hashes_hex: disputeClosure.leafHashesHex,
    user_payout_script_hex: payoutScriptHex(userPubHex),
    lp_payout_script_hex: payoutScriptHex(lpKey.pubXOnly),
  };
  return { ...fields, lp_manifest_sig_hex: hex.encode(schnorrSign(lpKey, manifestHash(fields))) };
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

/** Build a standard DefaultVtxo script for receiving Arkade payouts. */
export function buildDefaultArkScript(pubXOnly, serverXOnly, exitDelaySecs) {
  return new DefaultVtxo.Script({
    pubKey: pubXOnly,
    serverPubKey: serverXOnly,
    csvTimelock: { type: "seconds", value: BigInt(exitDelaySecs) },
  });
}

/**
 * Extract ordered raw signed Bitcoin transaction hexes (`root -> leaf`) from
 * `RestIndexerProvider.getVtxoChain` + `getVirtualTxs`, handling both
 * `tapKeySig`-only TREE PSBTs and tapscript CHECKPOINT/ARK PSBTs.
 */
export async function extractUnrollTxs(indexerProvider, txid, vout) {
  let chain = [];
  for (let i = 0; i < 15; i++) {
    const resp = await indexerProvider.getVtxoChain({ txid, vout });
    if (resp.txs?.length) {
      chain = resp.txs;
      break;
    }
    if (resp.chain?.length) {
      chain = resp.chain;
      break;
    }
    await new Promise((r) => setTimeout(r, 1_500));
  }
  if (!chain.length) throw new Error(`Empty VTXO chain for ${txid}:${vout}`);

  const nonCommit = chain.filter((c) => !String(c.type).toLowerCase().includes("commitment") && c.type !== 1);
  const vtxResp = await indexerProvider.getVirtualTxs(nonCommit.map((c) => c.txid));

  const rawByTxid = new Map();
  const txObjByTxid = new Map();
  for (const psbtB64 of vtxResp.txs) {
    const t = Transaction.fromPSBT(base64.decode(psbtB64), { allowUnknownInputs: true, allowUnknownOutputs: true });
    let hasTapKeyOnly = false;
    for (let i = 0; i < t.inputsLength; i++) {
      const inp = t.getInput(i);
      if (!inp.finalScriptWitness && inp.tapKeySig && !inp.witnessUtxo) {
        t.updateInput(i, { finalScriptWitness: [inp.tapKeySig] });
        hasTapKeyOnly = true;
      }
    }
    const rawHex = hasTapKeyOnly
      ? hex.encode(t.toBytes(true, true))
      : (t.isFinal || t.finalize(), hex.encode(t.extract()));
    rawByTxid.set(t.id, rawHex);
    txObjByTxid.set(t.id, t);
  }

  const ordered = [];
  const visited = new Set();
  function visit(id) {
    if (visited.has(id) || !txObjByTxid.has(id)) return;
    visited.add(id);
    const t = txObjByTxid.get(id);
    for (let i = 0; i < t.inputsLength; i++) {
      const prev = hex.encode(t.getInput(i).txid);
      if (txObjByTxid.has(prev)) visit(prev);
    }
    ordered.push(id);
  }
  for (const c of nonCommit) visit(c.txid);
  return ordered.map((id) => rawByTxid.get(id));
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
    signWith: (key) => hex.encode(schnorrSign(key, sighash)),
    adaptorSignWith: (key, pointT) => hex.encode(adaptorSign(key, sighash, pointT)),
  };
}

/**
 * Build a complete `ark-watchtower`-compatible pre-signed exit suite (5 discrete
 * DLC outcome buckets + 1 timelocked refund tx), signed by `lpKey`.
 * The User independently verifies every output and attaches their matching adaptor/refund sigs.
 */
export function buildLpExitSuite({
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
  announcement = null,
  watchtowerPubHex,
  refundLockTime,
  carriedInterestUsd = 0,
  fundingRateBpsPerDay = 0,
  termSecs = 0,
  includeAdaptorPayouts = true,
  disputeSpec = null,
  refundMinerFeeSats = null,
  exitReserveSats = 0,
}) {
  const total = BigInt(totalCollateralSats);
  const dust = 350n;
  // Reserve a Taproot bounty >= 1000 sats (matches default Watchtower min_bounty_sats) when collateral allows
  const bountyAmt = bountyForCollateral(total);
  const distributable = total - bountyAmt;
  const bountySpec = {
    amount_sats: Number(bountyAmt > 0n ? bountyAmt : 1_000n),
    vout: 2,
    primary_pubkey: watchtowerPubHex || lpKey.pubHex,
    backup_pubkeys: [],
    backup_csv: 4,
  };
  const { pkScript: bountyPkScript } = buildWatchtowerBountyScript(bountySpec);
  const effectiveOracleHex = announcement?.oraclePubkeyHex || oraclePubHex;
  const effectiveEventId = announcement?.eventId || oracleEventId;
  const oraclePubXOnly = hex.decode(effectiveOracleHex);
  const usesRealKind88 = Boolean(includeAdaptorPayouts && announcement?.noncesHex?.length >= 10);
  const prefixLen = 10;
  const numDigits = announcement?.numDigits || 20;

  const multipliers = includeAdaptorPayouts
    ? [
        { label: "spot-20pct", mult: 0.8 },
        { label: "spot-10pct", mult: 0.9 },
        { label: "spot-0pct", mult: 1.0 },
        { label: "spot+10pct", mult: 1.1 },
        { label: "spot+20pct", mult: 1.2 },
      ]
    : [];

  let exitCtrlHex = "";
  const payouts = [];
  const seenPrefixes = new Set();
  for (const { label, mult } of multipliers) {
    const settleSpot = Math.max(1, Math.round(openSpotUsd * mult));
    const fiatAmt = computeUsdPayoutSats(notionalUsd, settleSpot, distributable, dust);
    // "short" = USD/EUR backed by BTC (user gets fixed fiat value); "long" = 2x Long BTC (user gets residual)
    const userAmt = side === "long" ? distributable - fiatAmt : fiatAmt;
    const lpAmt = distributable - userAmt;
    if (bountyAmt === 0n) continue;
    const outcome = usesRealKind88
      ? priceToBinaryPrefix(settleSpot, numDigits, prefixLen)
      : label;
    if (usesRealKind88 && seenPrefixes.has(outcome)) continue;
    seenPrefixes.add(outcome);

    const built = buildOnchainExitTx({
      vtxoTxid,
      vtxoVout,
      vtxoAmountSats: total,
      contractScript,
      exitClosure,
      exitDelaySecs,
      userPubXOnly,
      lpPubXOnly: lpKey.pubXOnly,
      userAmtSats: userAmt,
      lpAmtSats: lpAmt,
      bountyPkScript,
      bountyAmtSats: bountyAmt,
      lockTime: 0,
    });
    exitCtrlHex = built.exitCtrlHex;
    const pointT = usesRealKind88
      ? computeKormirOutcomePoint(oraclePubXOnly, announcement.noncesHex, outcome)
      : deriveOutcomeAdaptorPoint(oraclePubXOnly, effectiveEventId, outcome).point;
    payouts.push({
      outcome,
      settleSpotUsd: settleSpot,
      userAmtSats: Number(userAmt),
      lpAmtSats: Number(lpAmt),
      tx_hex: built.txHex,
      lp_adaptor_sig: built.adaptorSignWith(lpKey, pointT),
      user_adaptor_sig: "",
      precompleted: false,
    });
  }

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
      sequence: refundSequence(exitDelaySecs),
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
    oracle_pubkey: effectiveOracleHex,
    oracle_event_id: effectiveEventId,
    usesRealKind88Nonces: usesRealKind88,
    announcementNoncesHex: usesRealKind88 ? announcement.noncesHex.slice(0, prefixLen) : null,
    announcementNumDigits: usesRealKind88 ? numDigits : null,
    exit_control_block: exitCtrlHex,
    exit_csv: 0,
    exit_csv_seconds: Number(exitDelaySecs),
    bounty: bountySpec,
    payouts,
    refund,
    dispute: disputeSpec,
  };
}

/**
 * Pick the `CSVMultisigTapscript` dispute leaf whose k oracle pubkeys are all in
 * `signerPubsHex`. With no signer set, returns the primary leaf (the first k oracles).
 * Throws when fewer than k of the given signers belong to the quorum.
 */
export function selectDisputeLeaf(disputeClosure, signerPubsHex = null) {
  const leaves = disputeClosure.allLeaves || [
    {
      script: disputeClosure.script,
      scriptHex: disputeClosure.scriptHex,
      oraclePubsHex: disputeClosure.oraclePubsHex,
    },
  ];
  if (!signerPubsHex) return leaves[0];
  const signers = new Set(signerPubsHex.map((p) => p.trim().toLowerCase()));
  const leaf = leaves.find((l) => l.oraclePubsHex.every((p) => signers.has(p)));
  if (!leaf) {
    const total = (disputeClosure.allOraclePubsHex || disputeClosure.oraclePubsHex).length;
    throw new Error(
      `No dispute leaf for the given signers: need ${disputeClosure.threshold}-of-${total} quorum members`
    );
  }
  return leaf;
}

/**
 * Build an On-Demand Dispute payout transaction spent via one `k-of-n` Nostracle
 * `CSVMultisigTapscript` subset leaf. Computes pro-rata yield/funding up to `disputeTimestamp`
 * and handles both mid-term anytime exits and early liquidation (>= 50% BTC drop).
 *
 * The BIP-341 sighash commits to the spent leaf, so the signing subset must be fixed
 * before the oracles sign: pass `signerPubsHex` (the oracles that will sign) to choose
 * the matching leaf, or omit it to use the primary leaf.
 */
export function buildOnDemandDisputeTx({
  vtxoTxid,
  vtxoVout = 0,
  totalCollateralSats,
  notionalUsd,
  openedAt,
  disputeTimestamp,
  fundingRateBpsPerDay = 3,
  spotPriceAtDispute,
  side = "short",
  contractScript,
  disputeClosure,
  userPubXOnly,
  lpPubXOnly,
  bountyPkScript = null,
  bountyAmtSats = 0n,
  signerPubsHex = null,
}) {
  const leaf = selectDisputeLeaf(disputeClosure, signerPubsHex);
  const total = BigInt(totalCollateralSats);
  const bounty = BigInt(bountyAmtSats || 0n);
  const dust = 350n;
  const distributable = total - bounty;
  if (distributable < dust * 2n) {
    throw new Error("Insufficient collateral after watchtower bounty");
  }

  const elapsedSecs = Math.max(0, Number(disputeTimestamp) - Number(openedAt));
  const accruedFiat =
    Number(notionalUsd) * (Number(fundingRateBpsPerDay) / 10_000) * (elapsedSecs / 86_400);

  let userAmt;
  let lpAmt;
  if (side === "long") {
    const lpTargetFiat = Math.max(0.01, Number(notionalUsd) - accruedFiat);
    lpAmt = computeUsdPayoutSats(lpTargetFiat, spotPriceAtDispute, distributable, dust);
    userAmt = distributable - lpAmt;
  } else {
    const userTargetFiat = Math.max(0.01, Number(notionalUsd) + accruedFiat);
    userAmt = computeUsdPayoutSats(userTargetFiat, spotPriceAtDispute, distributable, dust);
    lpAmt = distributable - userAmt;
  }

  const uDest = btc.p2tr(userPubXOnly, undefined, btc.TEST_NETWORK).script;
  const lDest = btc.p2tr(lpPubXOnly, undefined, btc.TEST_NETWORK).script;

  const tx = new btc.Transaction({ version: 2, lockTime: 0 });
  tx.addInput({ txid: vtxoTxid, index: vtxoVout, sequence: disputeClosure.csvSequence });
  tx.addOutput({ script: uDest, amount: userAmt });
  tx.addOutput({ script: lDest, amount: lpAmt });
  if (bounty > 0n && bountyPkScript) {
    tx.addOutput({ script: bountyPkScript, amount: bounty });
  }

  const sighash = tx.preimageWitnessV1(
    0,
    [contractScript.pkScript],
    btc.SigHash.DEFAULT,
    [total],
    -1,
    leaf.script,
    0xc0
  );
  const [ctrlObj] = contractScript.findLeaf(leaf.scriptHex);
  const ctrlBytes = btc.TaprootControlBlock.encode(ctrlObj);

  return {
    tx,
    txHex: hex.encode(tx.toBytes(true, false)),
    sighash,
    sighashHex: hex.encode(sighash),
    controlBlock: ctrlBytes,
    controlBlockHex: hex.encode(ctrlBytes),
    leafScript: leaf.script,
    leafScriptHex: leaf.scriptHex,
    leafOraclePubsHex: leaf.oraclePubsHex,
    userAmtSats: Number(userAmt),
    lpAmtSats: Number(lpAmt),
    bountyAmtSats: Number(bounty),
    accruedFiat,
  };
}

/**
 * Assemble the final Tapscript witness for the chosen `k-of-n` Nostracle dispute leaf
 * (`CSVMultisigTapscript`: `<pk_1> CHECKSIGVERIFY ... <pk_k> CHECKSIG`).
 * `sigsByPubkeyHex` maps each signing oracle's x-only pubkey (64-hex) to its 64-byte Schnorr sig (128-hex).
 * Every one of the leaf's k oracles must supply a BIP-340 signature valid for `disputeTx.sighash`;
 * signatures are pushed in reverse key order, with no empty slots (an empty sig fails CHECKSIGVERIFY).
 */
export function assembleDisputeWitness(disputeTx, disputeClosure, sigsByPubkeyHex) {
  const leafScript = disputeTx.leafScript || disputeClosure.script;
  const pubs = disputeTx.leafOraclePubsHex || disputeClosure.oraclePubsHex;
  const totalOracles = (disputeClosure.allOraclePubsHex || pubs).length;
  const sigs = Object.fromEntries(
    Object.entries(sigsByPubkeyHex).map(([pk, sig]) => [pk.trim().toLowerCase(), sig])
  );

  const validSigs = new Map();
  for (const pk of pubs) {
    const sigHex = sigs[pk];
    if (!sigHex) continue;
    const sigBytes = hex.decode(sigHex);
    if (sigBytes.length !== 64) {
      throw new Error(`Invalid Schnorr signature length for oracle ${pk.slice(0, 8)}`);
    }
    if (!schnorr.verify(sigBytes, disputeTx.sighash, hex.decode(pk))) {
      throw new Error(`Invalid Schnorr signature for oracle ${pk.slice(0, 8)}`);
    }
    validSigs.set(pk, sigBytes);
  }

  if (validSigs.size < disputeClosure.threshold) {
    throw new Error(
      `Insufficient Nostracle signatures: got ${validSigs.size}, need at least ${disputeClosure.threshold}-of-${totalOracles}; ` +
        `the tx spends the leaf of oracles ${pubs.map((p) => p.slice(0, 8)).join(", ")}, missing ` +
        pubs.filter((p) => !validSigs.has(p)).map((p) => p.slice(0, 8)).join(", ")
    );
  }

  // The script checks pubkeys left to right, so the first pubkey's sig must be on top of the stack.
  const witnessSigs = [];
  for (let i = pubs.length - 1; i >= 0; i--) witnessSigs.push(validSigs.get(pubs[i]));

  const finalWitness = [...witnessSigs, leafScript, disputeTx.controlBlock];
  const finalized = btc.Transaction.fromRaw(hex.decode(disputeTx.txHex), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
  });
  finalized.updateInput(0, { finalScriptWitness: finalWitness });
  const rawSignedHex = hex.encode(finalized.toBytes(true, true));
  return {
    rawSignedHex,
    witnessStack: finalWitness,
    signedCount: validSigs.size,
    threshold: disputeClosure.threshold,
    totalOracles,
  };
}
