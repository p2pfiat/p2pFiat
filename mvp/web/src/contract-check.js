// What the wallet checks before it signs a new contract, at open and at roll: that the contract
// is the one built from its own key and the agreed oracles, that its change comes back, and that
// the dispute manifest and refund transaction say what was agreed. The counterparty builds all of
// these, and a signature on any of them can move the whole pool.
// No browser-only imports: shared by the web wallet and the Node tests.
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { computeDisputeManifestHash } from "./dispute-manifest.js";

/** A manifest or refund may be dated at most this far from the wallet's clock. */
export const MAX_CLOCK_SKEW_SECS = 600;
/** Default delay after `endsAt` before the pre-signed last-price refund unlocks (24 hours). */
export const REFUND_GRACE_SECS = 24 * 3600;
/** Default Bitcoin L1 miner fee (250 vB @ 2 sat/vB) reserved in pre-signed Leaf 1 refund txs. */
export const DEFAULT_REFUND_MINER_FEE_SATS = 500n;
/** Hard upper bound on refund miner fee so a malicious counterparty cannot fee-burn the pool. */
export const MAX_REFUND_MINER_FEE_SATS = 5_000n;
const DUST = 350n;

const low = (v) => String(v ?? "").trim().toLowerCase();

/** Unix timestamp at which the pre-signed last-price refund becomes valid (after term end). */
export function computeRefundLockTime({
  endsAt = 0,
  openedAt = 0,
  termSecs = 86_400,
  graceSecs = REFUND_GRACE_SECS,
} = {}) {
  const end = Number(endsAt) > 0 ? Number(endsAt) : Number(openedAt || 0) + Number(termSecs || 86_400);
  return Math.floor(end + Number(graceSecs || 0));
}

/**
 * Compute bounded Bitcoin L1 miner fee (in sats) for a ~250 vB pre-signed Leaf 1 refund tx so
 * standard nodes accept it via standalone `POST /tx` without relying on 0-fee CPFP.
 */
export function computeRefundMinerFeeSats({
  totalSats,
  bountySats = 0n,
  feeRateSatVb = 2,
  dust = DUST,
} = {}) {
  const total = BigInt(totalSats || 0n);
  const bounty = BigInt(bountySats || 0n);
  const dustBig = BigInt(dust);
  const room = total - bounty - dustBig * 2n;
  if (room <= 0n) return 0n;
  const rate = Math.max(1, Number(feeRateSatVb) || 2);
  const target = BigInt(Math.max(Number(DEFAULT_REFUND_MINER_FEE_SATS), Math.ceil(250 * rate)));
  const pctCap = BigInt(Math.max(Number(DEFAULT_REFUND_MINER_FEE_SATS), Math.floor(Number(total) * 0.05)));
  const cap = [MAX_REFUND_MINER_FEE_SATS, pctCap, room].reduce((a, b) => (a < b ? a : b));
  return target > cap ? cap : target;
}

/**
 * Compute deterministic last-price refund outputs `(userSats, lpSats)` from open/roll terms.
 * Allocates full fiat/BTC equity at `spotPrice` (with carried + term interest) and splits any
 * watchtower bounty + L1 miner fee 50/50, clamped so both parties stay above `dust`.
 */
export function computeRefundSplit({
  totalSats,
  bountySats = 0n,
  minerFeeSats = 0n,
  notional = 0,
  spotPrice = 0,
  side = "short",
  carriedInterest = 0,
  fundingBps = 0,
  termSecs = 0,
  dust = DUST,
}) {
  const total = BigInt(totalSats);
  const bounty = BigInt(bountySats || 0n);
  const minerFee = BigInt(minerFeeSats || 0n);
  const dustBig = BigInt(dust);
  const distributable = total - bounty - minerFee;
  if (distributable < dustBig * 2n) {
    throw new Error("Insufficient collateral after watchtower bounty and miner fee for refund split");
  }
  const n = Number(notional);
  const s = Number(spotPrice);
  if (!(n > 0) || !(s > 0)) {
    const half = distributable / 2n;
    return { userSats: half, lpSats: distributable - half };
  }
  const isLong = String(side || "short").toLowerCase() === "long";
  const secs = Math.max(0, Number(termSecs || 0));
  const termInterest = secs > 0 ? n * (Number(fundingBps || 0) / 10_000) * (secs / 86_400) : 0;
  const totalInterest = Number(carriedInterest || 0) + termInterest;
  const fiatTarget = Math.max(0.01, isLong ? n - totalInterest : n + totalInterest);
  const rawFiatSats = BigInt(Math.round((fiatTarget / s) * 1e8));
  const clamp = (val, lo, hi) => (val < lo ? lo : val > hi ? hi : val);
  const clampedFiat = clamp(rawFiatSats, dustBig, total - dustBig);
  const userFull = isLong ? total - clampedFiat : clampedFiat;
  const userSats = clamp(userFull - (bounty + minerFee) / 2n, dustBig, distributable - dustBig);
  return { userSats, lpSats: distributable - userSats };
}

/** True when `sigHex` is `pubHex`'s valid BIP-340 signature over the Leaf 1 refund transaction. */
export function refundSigValid({ txHex, contractPkScriptHex, totalSats, exitScriptHex, pubHex, sigHex }) {
  try {
    const tx = btc.Transaction.fromRaw(hex.decode(low(txHex)), {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      disableScriptCheck: true,
    });
    const sighash = tx.preimageWitnessV1(
      0,
      [hex.decode(low(contractPkScriptHex))],
      btc.SigHash.DEFAULT,
      [BigInt(totalSats)],
      -1,
      hex.decode(low(exitScriptHex)),
      0xc0
    );
    return schnorr.verify(hex.decode(low(sigHex)), sighash, hex.decode(low(pubHex)));
  } catch {
    return false;
  }
}

/** The onchain address script (key path) a party is paid to in a dispute or refund. */
export function payoutScriptHex(pubXOnly) {
  const pub = typeof pubXOnly === "string" ? hex.decode(low(pubXOnly)) : pubXOnly;
  return hex.encode(btc.p2tr(pub, undefined, btc.TEST_NETWORK).script);
}

/** Notional of a manifest: what the position is worth in fiat, carried interest included. */
export function manifestNotional(side, notional, carriedInterest = 0) {
  const v = side === "long" ? Number(notional) - Number(carriedInterest) : Number(notional) + Number(carriedInterest);
  return Math.max(0.01, Math.round(v * 100) / 100);
}

/** True when `sigHex` is `pubHex`'s signature on the manifest. */
export function manifestSigValid(manifest, sigHex, pubHex) {
  try {
    return schnorr.verify(hex.decode(low(sigHex)), computeDisputeManifestHash(manifest), hex.decode(low(pubHex)));
  } catch {
    return false;
  }
}

/**
 * Throws unless the manifest says exactly what was agreed and the LP signed it.
 * `expected`: { contractId, outpoint, currency, side, totalSats, notional, notionalTolerance,
 * fundingBps, userPubHex, lpPubHex, pkScriptHex, leafHashesHex, nowSecs, and the end of the term:
 * termSecs (from the manifest's own opening time) or endsAt, and version: 4 unless it is the
 * manifest of an older contract's renewed coin }. Without an end it must be v2.
 */
export function checkManifest(m, expected) {
  const refuse = (what, got, want) => {
    throw new Error(`LP dispute manifest has the wrong ${what} (${got}, expected ${want}) — refusing to sign`);
  };
  if (!m?.lp_manifest_sig_hex) throw new Error("LP sent no signed dispute manifest — refusing to sign");
  const same = (what, got, want) => {
    if (low(got) !== low(want)) refuse(what, got, want);
  };
  // the end of the term keeps the LP from forcing an exit before it: never accept less than agreed
  const hasEnd = expected.termSecs !== undefined || expected.endsAt !== undefined;
  const version = hasEnd ? Number(expected.version ?? 4) : 2;
  if (Number(m.manifest_version) !== version) refuse("version", m.manifest_version, version);
  if (hasEnd) {
    const end = expected.endsAt ?? Number(m.opened_at) + Number(expected.termSecs);
    if (!(Number(end) > 0) || Number(m.ends_at) !== Number(end)) refuse("end of term", m.ends_at, end);
  }
  same("contract id", m.contract_id, expected.contractId);
  same("coin", m.vtxo_outpoint, expected.outpoint);
  same("currency", m.currency, expected.currency);
  same("side", m.side, expected.side);
  same("collateral", Number(m.total_collateral_sats), Number(expected.totalSats));
  if (!(Math.abs(Number(m.notional_fiat) - Number(expected.notional)) <= Number(expected.notionalTolerance ?? 0.011))) {
    refuse("notional", m.notional_fiat, expected.notional);
  }
  if (!(Math.abs(Number(m.opened_at) - expected.nowSecs) <= MAX_CLOCK_SKEW_SECS)) {
    refuse("opening time", m.opened_at, expected.nowSecs);
  }
  if (!(Math.abs(Number(m.funding_rate_bps_per_day) - Number(expected.fundingBps)) < 1e-9)) {
    refuse("funding rate", m.funding_rate_bps_per_day, expected.fundingBps);
  }
  same("user key", m.user_pubkey_hex, expected.userPubHex);
  same("LP key", m.lp_pubkey_hex, expected.lpPubHex);
  same("contract script", m.vtxo_pk_script_hex, expected.pkScriptHex);
  const leaves = (l) => [...(l || [])].map(low).sort().join(",");
  same("dispute leaves", leaves(m.dispute_leaf_hashes_hex), leaves(expected.leafHashesHex));
  same("user payout address", m.user_payout_script_hex, payoutScriptHex(expected.userPubHex));
  same("LP payout address", m.lp_payout_script_hex, payoutScriptHex(expected.lpPubHex));
  if (version >= 5) {
    same("user Ark script", m.user_ark_script_hex, expected.userArkScriptHex);
    same("LP Ark script", m.lp_ark_script_hex, expected.lpArkScriptHex);
    same("Ark server key", m.ark_server_pubkey_hex, expected.arkServerPubkeyHex);
  }
  if (version >= 6) {
    if (!(Number(m.slot_interval_secs) > 0)) {
      refuse("slot interval", m.slot_interval_secs, "> 0");
    }
    if (expected.slotIntervalSecs !== undefined && Number(m.slot_interval_secs) !== Number(expected.slotIntervalSecs)) {
      refuse("slot interval", m.slot_interval_secs, expected.slotIntervalSecs);
    }
    const oraclesList = [...(m.oracle_pubkeys_hex || [])].map(low).filter(Boolean).sort();
    const k = Number(m.oracle_quorum_threshold);
    if (!Number.isInteger(k) || k < 2 || k > oraclesList.length) {
      refuse("oracle quorum threshold", m.oracle_quorum_threshold, `2..=${oraclesList.length}`);
    }
    if (
      expected.oracleQuorumThreshold !== undefined &&
      k !== Number(expected.oracleQuorumThreshold)
    ) {
      refuse("oracle quorum threshold", k, expected.oracleQuorumThreshold);
    }
    if (expected.oraclePubkeysHex !== undefined) {
      same("oracle pubkeys", oraclesList.join(","), [...expected.oraclePubkeysHex].map(low).sort().join(","));
    }
    const feeBps = Number(m.early_exit_fee_bps || 0);
    if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 100) {
      refuse("early exit fee bps", m.early_exit_fee_bps, "0..=100");
    }
    if (expected.earlyExitFeeBps !== undefined && feeBps !== Number(expected.earlyExitFeeBps)) {
      refuse("early exit fee bps", feeBps, expected.earlyExitFeeBps);
    }
  }
  if (!manifestSigValid(m, m.lp_manifest_sig_hex, expected.lpPubHex)) {
    throw new Error("LP dispute manifest signature is invalid — refusing to sign");
  }
}

/**
 * Throws unless the refund pays each party its agreed last-price (or legacy 50/50) share after the
 * bounty, is locked within the expected post-term window, and (when provided) carries a valid
 * counterparty Schnorr signature.
 */
export function checkRefundTx(txHex, expected) {
  const refuse = (why) => {
    throw new Error(`LP refund transaction ${why} — refusing to sign`);
  };
  let tx;
  try {
    tx = btc.Transaction.fromRaw(hex.decode(low(txHex)), {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      disableScriptCheck: true,
    });
  } catch {
    refuse("cannot be read");
  }
  if (tx.inputsLength !== 1) refuse("has more than one input");
  const input = tx.getInput(0);
  if (`${hex.encode(input.txid)}:${input.index}` !== low(expected.outpoint)) refuse("spends another coin");
  // a final sequence would switch the lock time off
  if (Number(input.sequence) >= 0xfffffffe) refuse("is not time-locked");
  if (Number(tx.lockTime) < Number(expected.minLockTime)) refuse("can be used too early");
  if (expected.maxLockTime != null && Number(tx.lockTime) > Number(expected.maxLockTime)) {
    refuse("is locked too far in the future");
  }
  if (tx.outputsLength < 2 || tx.outputsLength > 3) refuse("has unexpected outputs");
  const total = BigInt(expected.totalSats);
  const [user, lp] = [tx.getOutput(0), tx.getOutput(1)];
  const bounty = tx.outputsLength === 3 ? BigInt(tx.getOutput(2).amount) : 0n;
  if (hex.encode(user.script) !== payoutScriptHex(expected.userPubHex)) refuse("does not pay the user");
  if (hex.encode(lp.script) !== payoutScriptHex(expected.lpPubHex)) refuse("does not pay the LP");
  if (bounty > BigInt(expected.maxBountySats)) refuse("pays too large a bounty");
  const minerFee = total - BigInt(user.amount) - BigInt(lp.amount) - bounty;
  const minMinerFee = BigInt(expected.minMinerFeeSats ?? 0n);
  const maxMinerFee = BigInt(
    expected.maxMinerFeeSats ??
      Math.min(
        Number(MAX_REFUND_MINER_FEE_SATS),
        Math.max(Number(DEFAULT_REFUND_MINER_FEE_SATS), Math.floor(Number(total) * 0.05))
      )
  );
  if (minerFee < minMinerFee) refuse("pays too small a miner fee");
  if (minerFee > maxMinerFee) refuse("pays too large a miner fee");
  if (expected.notional && expected.spotPrice) {
    const { userSats, lpSats } = computeRefundSplit({
      totalSats: total,
      bountySats: bounty,
      minerFeeSats: minerFee,
      notional: expected.notional,
      spotPrice: expected.spotPrice,
      side: expected.side || "short",
      carriedInterest: expected.carriedInterest || 0,
      fundingBps: expected.fundingBps || 0,
      termSecs: expected.termSecs || 0,
    });
    if (BigInt(user.amount) < userSats - 2n) refuse("pays the user too little");
    if (BigInt(lp.amount) < lpSats - 2n) refuse("pays the LP too little");
  } else {
    if (BigInt(user.amount) < (total - bounty - minerFee) / 2n - 1n) refuse("pays the user too little");
  }
  if (expected.lpSigHex && expected.contractPkScriptHex && expected.exitScriptHex) {
    const ok = refundSigValid({
      txHex,
      contractPkScriptHex: expected.contractPkScriptHex,
      totalSats: total,
      exitScriptHex: expected.exitScriptHex,
      pubHex: expected.lpPubHex,
      sigHex: expected.lpSigHex,
    });
    if (!ok) refuse("LP signature is invalid");
  }
}

/**
 * Throws unless the opening transaction locks the agreed contract and returns the user's change.
 * `expected`: { pkScriptHex, totalSats, changeSats, userScriptHex }.
 */
export function checkOpenOutputs(tx, expected) {
  const out0 = tx.getOutput(0);
  if (hex.encode(out0.script) !== low(expected.pkScriptHex) || BigInt(out0.amount) !== BigInt(expected.totalSats)) {
    throw new Error("LP proposal does not lock the agreed contract — refusing to sign");
  }
  const change = BigInt(expected.changeSats);
  if (change < 0n) throw new Error("Coin is smaller than the collateral");
  if (change < DUST) return;
  for (let i = 1; i < tx.outputsLength; i++) {
    const o = tx.getOutput(i);
    if (hex.encode(o.script) === low(expected.userScriptHex) && BigInt(o.amount) === change) return;
  }
  throw new Error(`LP proposal does not return your ${change} sats of change — refusing to sign`);
}

/** Throws unless a quote's collateral matches its notional and price. */
export function checkQuote(q, { notional, side, currency, termSecs }) {
  const refuse = (what) => {
    throw new Error(`LP quote has the wrong ${what} — refusing`);
  };
  const user = Number(q.userCollateralSats);
  const lp = Number(q.lpCollateralSats);
  if (Number(q.notional ?? q.notionalUsd) !== Number(notional)) refuse("amount");
  if (String(q.side || "short") !== side) refuse("side");
  if (String(q.currency || "USD").toUpperCase() !== currency) refuse("currency");
  if (termSecs && q.termSecs && Number(q.termSecs) !== Number(termSecs)) refuse("term");
  const fair = Math.max(1_000, (Number(notional) / Number(q.spotPrice ?? q.spotUsd)) * 1e8);
  if (!(user > 0 && user <= fair * 1.005 + 1 && user >= fair * 0.995 - 1)) refuse("collateral");
  if (!(lp >= user) || Number(q.totalCollateralSats) !== user + lp) refuse("LP collateral");
}

/**
 * The rate a roll is compared with. A click accepts up to 10 bps/day worse than now; automatic rolls
 * together accept no more than that below what the user last agreed to, or they could step it down
 * without end.
 */
export function rollRateBase(pos, auto = false) {
  const now = Number(pos.fundingRateBpsPerDay ?? (pos.side === "long" ? -3 : 3));
  return auto ? Number(pos.agreedRateBps ?? now) : now;
}

/** Throws when a roll would worsen the user's rate by more than 10 bps per day. */
export function checkRollRate(oldBps, newBps) {
  if (!Number.isFinite(Number(newBps)) || Number(newBps) < Number(oldBps) - 10) {
    throw new Error(`LP roll changes the rate from ${oldBps} to ${newBps} bps/day — refusing to sign`);
  }
}
