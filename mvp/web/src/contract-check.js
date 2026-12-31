// What the wallet checks before it signs a new contract, at open and at roll: that the contract
// is the one built from its own key and the agreed oracles, that its change comes back, and that
// the dispute manifest and refund transaction say what was agreed. The counterparty builds all of
// these, and a signature on any of them can move the whole pool.
// No browser-only imports: shared by the web wallet and the Node tests.
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  DEFAULT_WIPEOUT_THRESHOLD_BPS,
  MAX_EXIT_RESERVE_BPS,
  MAX_OPENING_FEE_BPS,
  MAX_ORACLE_FEE_SATS,
  MAX_WIPEOUT_THRESHOLD_BPS,
  MIN_ORACLE_FEE_SATS,
  computeDisputeManifestHash,
  MAX_MANIFEST_VERSION,
} from "./dispute-manifest.js";
import { longExitDelaySecs } from "./long-lock.js";
import { P2P_EXIT_RESERVE_BPS, isP2pFeeBps } from "./p2p-close.js";
import { bountyForCollateral, bountyScriptOf, bountySpecFor, watchtowerStartAt } from "./watchtower-bounty.js";

/** A manifest or refund may be dated at most this far from the wallet's clock. */
export const MAX_CLOCK_SKEW_SECS = 600;
/** Default delay after `endsAt` before the pre-signed last-price refund unlocks (24 hours). */
export const REFUND_GRACE_SECS = 24 * 3600;
/**
 * The refund pays the price of the last roll, so whoever that price suits would like to send it. It
 * is only meant for when fewer oracles are left than the contract needs, which Bitcoin cannot check.
 * So it waits this much longer onchain than the dispute leaves, and either party can settle at a
 * fresh oracle price first. A coin that is onchain no longer expires, so waiting is safe.
 *
 * A live test can shorten it, with the same value for the LP (REFUND_EXTRA_DELAY_SECS) and the app's
 * build (VITE_REFUND_EXTRA_DELAY_SECS): the app signs no refund with another delay than its own.
 */
export const REFUND_EXTRA_DELAY_SECS = (() => {
  const set = Number(import.meta.env?.VITE_REFUND_EXTRA_DELAY_SECS || globalThis.process?.env?.REFUND_EXTRA_DELAY_SECS || 0);
  return set >= 512 && set <= 90 * 86_400 ? Math.floor(set) : 60 * 86_400;
})();
/** Default Bitcoin L1 miner fee (250 vB @ 2 sat/vB) reserved in pre-signed Leaf 1 refund txs. */
export const DEFAULT_REFUND_MINER_FEE_SATS = 500n;
/** Hard upper bound on refund miner fee so a malicious counterparty cannot fee-burn the pool. */
export const MAX_REFUND_MINER_FEE_SATS = 5_000n;
const DUST = 350n;

const low = (v) => String(v ?? "").trim().toLowerCase();

/**
 * Input sequence of the refund: how long the dispute leaves wait (`lastDisputeDelaySecs`) plus the
 * extra wait, in BIP68 units of 512 s.
 */
export function refundSequence(exitDelaySecs) {
  const steps = Math.floor(Number(exitDelaySecs) / 512) + Math.ceil(REFUND_EXTRA_DELAY_SECS / 512);
  if (steps > 0xffff) throw new Error("the term is too long: the refund after it cannot be locked");
  return (1 << 22) | steps;
}

/** Seconds a refund waits after its coin confirmed, read from the signed transaction; 0 without a time lock. */
export function refundDelaySecs(txHex) {
  const tx = btc.Transaction.fromRaw(hex.decode(low(txHex)), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
    disableScriptCheck: true,
  });
  const sequence = Number(tx.getInput(0).sequence) >>> 0;
  const timeLocked = sequence < 2 ** 31 && Boolean(sequence & (1 << 22));
  return timeLocked ? (sequence & 0xffff) * 512 : 0;
}

/**
 * Unix timestamp at which the pre-signed last-price refund becomes valid: after the term, and for a
 * v8 contract not before `watchtowerStartAt` of its manifest. The refund always pays the
 * watchtower, so otherwise one that put the coin onchain too early would be paid by waiting.
 */
export function computeRefundLockTime({
  endsAt = 0,
  openedAt = 0,
  termSecs = 86_400,
  graceSecs = REFUND_GRACE_SECS,
  watchtowerStartAt: startAt = 0,
} = {}) {
  const end = Number(endsAt) > 0 ? Number(endsAt) : Number(openedAt || 0) + Number(termSecs || 86_400);
  return Math.max(Math.floor(end + Number(graceSecs || 0)), Number(startAt || 0));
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
  exitReserveSats = 0n,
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
  const reserve = BigInt(exitReserveSats || 0n);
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
  if (reserve > 0n) {
    const basePool = total - reserve * 2n;
    if (basePool < dustBig * 2n) {
      throw new Error("Insufficient collateral after exit reserves for refund split");
    }
    const clampedBase = clamp(rawFiatSats, dustBig, basePool - dustBig);
    const baseUser = isLong ? basePool - clampedBase : clampedBase;
    const feeHalf = (bounty + minerFee) / 2n;
    const userSats = clamp(baseUser + reserve - feeHalf, dustBig, distributable - dustBig);
    return { userSats, lpSats: distributable - userSats };
  }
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

/**
 * The v8 manifest fields that pay the watchtower `watchtowerPubHex` when it puts the coin of a
 * contract of `totalSats` onchain at or after `startAt` (`watchtowerStartAt`): the bounty of the
 * refund, to the same output script (with the `backups` that may sweep it after the primary), and
 * the wallet the primary pays its fees from. Without a watchtower or a start, or for a pool too
 * small for a bounty, the fields say that there is none.
 */
export function watchtowerBountyTerms(watchtowerPubHex, totalSats, startAt, backups = []) {
  const sats = watchtowerPubHex && startAt > 0 ? Number(bountyForCollateral(totalSats)) : 0;
  if (!sats) {
    return { watchtower_bounty_sats: 0, watchtower_bounty_script_hex: "", watchtower_fee_script_hex: "", watchtower_start_at: 0 };
  }
  const bounty = bountyScriptOf(bountySpecFor(low(watchtowerPubHex), backups, sats));
  return {
    watchtower_bounty_sats: sats,
    watchtower_bounty_script_hex: bounty.pkScriptHex,
    watchtower_fee_script_hex: payoutScriptHex(watchtowerPubHex),
    watchtower_start_at: Number(startAt),
  };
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
 * manifest of an older contract's renewed coin }. Without an end it must be v2. For v9 also
 * exitDelaySecs, and longExitDelaySecs for a renewed coin: without it, the whole term must be locked.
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
  if (version > MAX_MANIFEST_VERSION) refuse("version", version, `at most ${MAX_MANIFEST_VERSION}; refresh the app`);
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
  if (version >= 7) {
    const openingFeeBps = Number(m.opening_fee_bps || 0);
    if (!Number.isInteger(openingFeeBps) || openingFeeBps < 0 || openingFeeBps > MAX_OPENING_FEE_BPS) {
      refuse("opening fee bps", m.opening_fee_bps, `0..=${MAX_OPENING_FEE_BPS}`);
    }
    if (openingFeeBps > 0 && Number(m.early_exit_fee_bps || 0) > 0) {
      refuse("early exit fee bps", m.early_exit_fee_bps, "0 when opening_fee_bps > 0");
    }
    if (expected.openingFeeBps !== undefined && openingFeeBps !== Number(expected.openingFeeBps)) {
      refuse("opening fee bps", openingFeeBps, expected.openingFeeBps);
    }
    const role = low(m.fee_payer_role || "user");
    if (role !== "user" && role !== "lp") {
      refuse("fee payer role", m.fee_payer_role, "user or lp");
    }
    if (expected.feePayerRole !== undefined && role !== low(expected.feePayerRole)) {
      refuse("fee payer role", role, expected.feePayerRole);
    }
    const reserveSats = Number(m.exit_reserve_sats || 0);
    const maxReserve = Math.floor(Number(m.total_collateral_sats) * (MAX_EXIT_RESERVE_BPS / 10_000)) + 2;
    if (!Number.isInteger(reserveSats) || reserveSats < 0 || reserveSats > maxReserve) {
      refuse("exit reserve sats", m.exit_reserve_sats, `0..=${maxReserve}`);
    }
    if (expected.exitReserveSats !== undefined && reserveSats !== Number(expected.exitReserveSats)) {
      refuse("exit reserve sats", reserveSats, expected.exitReserveSats);
    }
    const oracleFee = Number(m.oracle_fee_sats || 0);
    if (
      !Number.isInteger(oracleFee) ||
      (oracleFee !== 0 && (oracleFee < MIN_ORACLE_FEE_SATS || oracleFee > MAX_ORACLE_FEE_SATS))
    ) {
      refuse("oracle fee sats", m.oracle_fee_sats, `0 or ${MIN_ORACLE_FEE_SATS}..=${MAX_ORACLE_FEE_SATS}`);
    }
    if (expected.oracleFeeSats !== undefined && oracleFee !== Number(expected.oracleFeeSats)) {
      refuse("oracle fee sats", oracleFee, expected.oracleFeeSats);
    }
    if (oracleFee > 0) {
      const oraclesList = [...(m.oracle_pubkeys_hex || [])].map(low).filter(Boolean);
      const scriptsByPub = new Map(
        (m.oracle_payout_scripts || []).map((s) => [low(s?.pubkey_hex), s])
      );
      for (const pk of oraclesList) {
        const entry = scriptsByPub.get(pk);
        if (
          !entry ||
          !/^[0-9a-f]{4,}$/.test(low(entry.l1_script_hex)) ||
          !/^[0-9a-f]{4,}$/.test(low(entry.ark_script_hex))
        ) {
          refuse("oracle payout scripts", entry ? "incomplete" : `missing ${pk.slice(0, 8)}`, "valid L1 + Ark scripts");
        }
      }
    }
    const wipeoutBps = Number(m.wipeout_threshold_bps ?? DEFAULT_WIPEOUT_THRESHOLD_BPS);
    if (!Number.isInteger(wipeoutBps) || wipeoutBps < 0 || wipeoutBps > MAX_WIPEOUT_THRESHOLD_BPS) {
      refuse("wipeout threshold bps", m.wipeout_threshold_bps, `0..=${MAX_WIPEOUT_THRESHOLD_BPS}`);
    }
    if (expected.wipeoutThresholdBps !== undefined && wipeoutBps !== Number(expected.wipeoutThresholdBps)) {
      refuse("wipeout threshold bps", wipeoutBps, expected.wipeoutThresholdBps);
    }
  }
  if (version >= 8) {
    // exactly the bounty of the watchtower this wallet chose, from the time that follows from the
    // expiry of the coin (`coinExpiresAt`, which the caller looked up). None only when none is due:
    // the refund pays that watchtower in any case, so it must not be left out of the disputes
    const line = (t) => [Number(t.watchtower_bounty_sats || 0), low(t.watchtower_bounty_script_hex), low(t.watchtower_fee_script_hex)].join("/");
    const startAt = watchtowerStartAt({ expiresAt: expected.coinExpiresAt, endsAt: m.ends_at, openedAt: m.opened_at });
    // with the backups this wallet chose, or none from an LP that does not know backups yet
    const terms = (b) => watchtowerBountyTerms(expected.watchtowerPubHex, m.total_collateral_sats, startAt, b);
    const want = line(terms(expected.watchtowerBackupPubs || []));
    if (line(m) !== want && line(m) !== line(terms([]))) refuse("watchtower bounty", line(m), want);
    if (want !== line({})) {
      // the batch of a new coin has no exact expiry yet: both computed it from their own clock
      const got = Number(m.watchtower_start_at);
      if (!(Math.abs(got - startAt) <= MAX_CLOCK_SKEW_SECS)) refuse("watchtower start", got, startAt);
    } else if (Number(m.watchtower_start_at || 0) !== 0) {
      refuse("watchtower start", m.watchtower_start_at, 0);
    }
  }
  if (version >= 9) {
    // the leaves above were rebuilt with this delay; here that it is the agreed one
    const want =
      expected.longExitDelaySecs ??
      longExitDelaySecs({ endsAt: m.ends_at, madeAt: m.opened_at, exitDelaySecs: expected.exitDelaySecs });
    if (Number(m.long_exit_delay_secs) !== Number(want)) refuse("lock of the long side", m.long_exit_delay_secs, want);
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
  if (expected.exitDelaySecs != null && (tx.version !== 2 || Number(input.sequence) !== refundSequence(expected.exitDelaySecs))) {
    refuse("does not wait the agreed time onchain");
  }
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
      exitReserveSats: BigInt(expected.exitReserveSats || 0n),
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
 * Throws unless `arkTx` spends exactly the given checkpoints, in this order, and each of those only
 * one coin: `coins` is [{ ck, txid, vout }], without txid where the coin is the LP's to choose. An
 * extra input would let a coin into the contract whose batch expires before the ones checked.
 * Returns the coins.
 */
export function checkSpends(arkTx, coins) {
  const refuse = (why) => {
    throw new Error(`LP proposal ${why} — refusing to sign`);
  };
  if (arkTx.inputsLength !== coins.length) refuse(`spends ${arkTx.inputsLength} coins instead of ${coins.length}`);
  return coins.map(({ ck, txid, vout }, i) => {
    const spent = arkTx.getInput(i);
    if (hex.encode(spent.txid) !== ck.id || Number(spent.index) !== 0) refuse("does not spend the checkpoint it sent");
    if (ck.inputsLength !== 1) refuse("has a checkpoint of more than one coin");
    const input = ck.getInput(0);
    const coin = { txid: hex.encode(input.txid), vout: Number(input.index) };
    if (txid !== undefined && (coin.txid !== low(txid) || coin.vout !== Number(vout))) refuse("spends another coin of yours");
    return coin;
  });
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

/** The most an LP may put in its price when nobody agreed to more: 0.5%. */
const MAX_UNASKED_SPREAD_BPS = 50;

/**
 * Throws unless a quote's collateral matches its notional, price, and any v7 fee/reserve bounds.
 * `p2pFeeBps`: for an order of another user or an LP's locked term, the open fee that order shows (0 for none, below 0 when the user gets it). It is part
 * of the entry price, as in `priceP2pQuote`, so the collateral must then be exactly that: the only
 * other part is the exit reserve of a locked contract, which its manifest gives back.
 * `rateBps`: what the user gets per day in the offer they saw; the quote may not be worse.
 * `limits`: the most that opening may cost (spread and opening fee together) and the lowest rate, as the
 * app accepts by itself or as the user agreed to. Without them a spread over 0.5% is refused.
 */
export function checkQuote(q, { notional, side, currency, termSecs, longLock = false, p2pFeeBps = null, rateBps = null, limits = null }) {
  const refuse = (what) => {
    throw new Error(`LP quote has the wrong ${what} — refusing`);
  };
  const user = Number(q.userCollateralSats);
  const lp = Number(q.lpCollateralSats);
  if (Number(q.notional ?? q.notionalUsd) !== Number(notional)) refuse("amount");
  if (String(q.side || "short") !== side) refuse("side");
  if (String(q.currency || "USD").toUpperCase() !== currency) refuse("currency");
  if (termSecs && q.termSecs && Number(q.termSecs) !== Number(termSecs)) refuse("term");
  // the long side cannot leave during a locked term: only when that was asked for, and always then
  if (Boolean(q.longLock) !== Boolean(longLock)) refuse(longLock ? "term: it does not lock the long side" : "term: it locks the long side");
  if (rateBps !== null && !(Number(q.fundingRateBpsPerDay) >= rateBps - 1e-6)) refuse("rate: worse than in the offer, which may just have changed. Look at the offer again");
  const spot = Number(q.spotPrice ?? q.spotUsd);
  const p2p = p2pFeeBps !== null;
  if (p2p && !isP2pFeeBps(p2pFeeBps, { takerSide: side, longLock })) refuse("open fee");
  const openFeeBps = Number(q.openingFeeBps || 0);
  if (p2p && (Number(q.spreadBps || 0) !== p2pFeeBps || openFeeBps !== 0)) refuse(`open fee: the order shows ${p2pFeeBps / 100}%`);
  // An LP says what is in its price, and then the collateral has to be exactly that. Without it there
  // is some room, but not where a limit counts.
  const declared = q.spreadBps !== undefined && q.spreadBps !== null;
  const spreadBps = p2p ? p2pFeeBps : declared ? Number(q.spreadBps) : 0;
  if (!p2p && !(spreadBps >= 0 && spreadBps < 10_000)) refuse("spread");
  if (!p2p && !limits && spreadBps > MAX_UNASKED_SPREAD_BPS) refuse(`spread: more than ${MAX_UNASKED_SPREAD_BPS / 100}%`);
  const exact = p2p || declared || Boolean(limits);
  const entry = spreadBps ? Math.round(spot * (1 + ((side === "long" ? 1 : -1) * spreadBps) / 10_000)) : spot;
  const fair = Math.max(1_000, (Number(notional) / entry) * 1e8);
  const resBps = Number(q.exitReserveBps || 0);
  const resSats = Number(q.exitReserveSats || 0);
  const role = low(q.feePayerRole || "user");
  if (!Number.isInteger(openFeeBps) || openFeeBps < 0 || openFeeBps > MAX_OPENING_FEE_BPS) {
    refuse("opening fee");
  }
  // what the app may accept by itself, or what the user agreed to in the offer
  if (limits && !(spreadBps + (role === "user" ? openFeeBps : 0) <= limits.maxFeeBps)) refuse("opening fee: more than the limit");
  if (limits && !(Number(q.fundingRateBpsPerDay ?? 3) >= limits.minRateBps)) refuse("yield: less than the limit");
  if (!Number.isInteger(resBps) || resBps < 0 || resBps > MAX_EXIT_RESERVE_BPS) {
    refuse("exit reserve");
  }
  if (p2p && (resBps !== (longLock ? P2P_EXIT_RESERVE_BPS : 0) || Number(q.oracleFeeSats || 0) !== 0)) refuse("exit reserve");
  if (role !== "user" && role !== "lp") refuse("fee payer role");
  const oracleFee = Number(q.oracleFeeSats || 0);
  if (
    !Number.isInteger(oracleFee) ||
    (oracleFee !== 0 && (oracleFee < MIN_ORACLE_FEE_SATS || oracleFee > MAX_ORACLE_FEE_SATS))
  ) {
    refuse("oracle fee sats");
  }
  const wipeoutBps = q.wipeoutThresholdBps !== undefined ? Number(q.wipeoutThresholdBps) : DEFAULT_WIPEOUT_THRESHOLD_BPS;
  if (!Number.isInteger(wipeoutBps) || wipeoutBps < 0 || wipeoutBps > MAX_WIPEOUT_THRESHOLD_BPS) {
    refuse("wipeout threshold");
  }
  const feeSats = openFeeBps > 0 ? ((Number(notional) * (openFeeBps / 10_000)) / entry) * 1e8 : 0;
  const maxHardResSats = Math.round((fair * MAX_EXIT_RESERVE_BPS) / 10_000) + 5;
  if (resBps > 0) {
    const expectedResSats = Math.round((fair * resBps) / 10_000);
    const resTol = exact ? 2 : Math.max(5, Math.ceil(fair * 0.005));
    if (resSats < 0 || Math.abs(resSats - expectedResSats) > resTol || resSats > maxHardResSats) {
      refuse("exit reserve sats");
    }
  } else if (p2p || q.exitReserveBps !== undefined ? resSats !== 0 : resSats < 0 || resSats > maxHardResSats) {
    refuse("exit reserve sats");
  }
  const expectedUser = fair + (role === "user" ? feeSats : -feeSats) + resSats;
  const expectedLp = fair + (role === "lp" ? feeSats : -feeSats) + resSats;
  const off = exact ? 0 : 0.005;
  if (!(user > 0 && user <= expectedUser * (1 + off) + 2 && user >= expectedUser * (1 - off) - 2)) refuse("collateral");
  if (!(lp >= expectedLp * (1 - off) - 2) || Number(q.totalCollateralSats) !== user + lp) refuse("LP collateral");
}

/**
 * What the manifest must say about the fees and the reserve in the quote `q`, for `checkManifest`.
 * Contracts before v7 have no place for them: what a quote then asks on top would simply go to the
 * other side at the close. And from v7 on, the manifest may not name a fee that the quote did not.
 */
export function quoteFeesExpected(q, manifest) {
  if (!(Number(manifest?.manifest_version) >= 7)) {
    if (Number(q.openingFeeBps || 0) !== 0 || Number(q.exitReserveSats || 0) !== 0 || Number(q.oracleFeeSats || 0) !== 0) {
      throw new Error("The quote asks for a fee or reserve that its contract does not record — refusing to sign");
    }
    return {};
  }
  return {
    openingFeeBps: Number(q.openingFeeBps || 0),
    feePayerRole: q.feePayerRole || "user",
    exitReserveSats: Number(q.exitReserveSats || 0),
    oracleFeeSats: Number(q.oracleFeeSats || 0),
    wipeoutThresholdBps: Number(q.wipeoutThresholdBps ?? manifest.wipeout_threshold_bps ?? DEFAULT_WIPEOUT_THRESHOLD_BPS),
  };
}

/**
 * Throws unless the manifest of a rolled or renewed coin keeps the terms the user agreed to for
 * this position. The LP builds the new manifest, so checking it against itself says nothing.
 * `pos` is the position as it is now; a term its contract did not have yet (an older manifest
 * version) is left to the bounds of `checkManifest`. `roll`: a new term, so no opening fee is due.
 */
export function checkKeptTerms(m, pos, { roll = false } = {}) {
  const refuse = (what, got, want) => {
    throw new Error(`LP changes the ${what} of this position (${got}, agreed ${want}) — refusing to sign`);
  };
  const prev = pos?.disputeManifest || {};
  const prevVer = Number(prev.manifest_version || 0);
  const ver = Number(m?.manifest_version || 0);
  // v8 adds only the watchtower bounty (see dropsBounty); older versions drop more protection
  if (ver < Math.min(prevVer, 7)) refuse("contract version", ver, `at least ${Math.min(prevVer, 7)}`);
  // v9 locks the long side: neither dropped nor added without a new agreement
  if (ver >= 9 !== prevVer >= 9) refuse("contract version", ver, prevVer);
  if (roll && ver >= 9 && low(m.side) !== "long" && Number(m.ends_at) < Number(prev.ends_at)) {
    refuse("lock of the long side", m.ends_at, `until ${prev.ends_at}`);
  }
  if (ver >= 6) {
    const early = Number(m.early_exit_fee_bps || 0);
    const agreed = Number(prev.early_exit_fee_bps || 0);
    if (early > agreed) refuse("early exit fee bps", early, agreed);
  }
  if (ver < 7) return;
  const same = (what, got, want) => {
    if (got !== want) refuse(what, got, want);
  };
  same("exit reserve sats", Number(m.exit_reserve_sats || 0), Number(prev.exit_reserve_sats ?? pos?.exitReserveSats ?? 0));
  const openFee = Number(m.opening_fee_bps || 0);
  same("opening fee bps", openFee, roll ? 0 : Number(prev.opening_fee_bps ?? pos?.openingFeeBps ?? 0));
  const wipeout = prevVer >= 7 ? prev.wipeout_threshold_bps : pos?.wipeoutThresholdBps;
  if (wipeout !== undefined && wipeout !== null) {
    same("wipeout threshold bps", Number(m.wipeout_threshold_bps ?? DEFAULT_WIPEOUT_THRESHOLD_BPS), Number(wipeout));
  }
  if (prevVer < 7) return;
  same("fee payer role", low(m.fee_payer_role || "user"), low(prev.fee_payer_role || "user"));
  same("oracle fee sats", Number(m.oracle_fee_sats || 0), Number(prev.oracle_fee_sats || 0));
  const scripts = (list) =>
    (list || [])
      .map((s) => `${low(s?.pubkey_hex)}:${low(s?.l1_script_hex)}:${low(s?.ark_script_hex)}`)
      .sort()
      .join(",");
  if (Number(m.oracle_fee_sats || 0) > 0 && prev.oracle_payout_scripts?.length) {
    same("oracle payout scripts", scripts(m.oracle_payout_scripts), scripts(prev.oracle_payout_scripts));
  }
}

/**
 * Whether a roll stops paying the watchtower in disputes: the position's contract did, the user
 * still has a watchtower, a pool of this size carries a bounty, and the new manifest has none.
 * An LP may do that (one that turned v8 off), but not without the user knowing.
 */
export function dropsBounty(m, pos, { watchtowerPubHex = "" } = {}) {
  return (
    Boolean(watchtowerPubHex) &&
    Number(pos?.disputeManifest?.watchtower_bounty_sats || 0) > 0 &&
    !(Number(m?.watchtower_bounty_sats || 0) > 0) &&
    bountyForCollateral(Number(m?.total_collateral_sats || 0)) > 0n
  );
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
