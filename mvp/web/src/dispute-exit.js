// The forced exit of a contract coin: the payout transaction and the oracles' signatures on it.
// Shared by the wallet and the LP, so both build exactly the same transaction. It is fixed by the
// manifest, the time and the price: a Nostracle that signed one for a coin refuses every other.
import { Transaction, buildOffchainTx, VtxoScript } from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex, base64 } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { buildDisputeWitnessSigs, parseDisputeLeaf } from "./dispute-witness.js";
import {
  DEFAULT_WIPEOUT_THRESHOLD_BPS,
  computeDisputeManifestHash,
  computeExitRequestHash,
  disputeLeafHashHex,
  manifestAccrued,
  manifestBountyFields,
  planDisputeRound1,
  planDisputeRound2,
} from "./dispute-manifest.js";

const DUST = 350n;
/** Default/floor L1 miner fee left by an onchain payout tx so it passes min-relay-fee by itself. */
export const DISPUTE_MINER_FEE_SATS = 350n;
/** Approximate virtual size of a 1-in 2-out Tapscript Leaf 2 L1 payout transaction. */
export const DISPUTE_TX_VBYTES = 250;
/** Hard cap matching `nostracle/src/dispute.rs::MAX_MINER_FEE_SATS` so fee spikes cannot burn the pool. */
export const MAX_DISPUTE_MINER_FEE_SATS = 5_000n;
/** Never spend more than 5% of contract collateral on the L1 payout miner fee (above the floor). */
export const MAX_DISPUTE_FEE_FRACTION = 0.05;
/**
 * How long to wait for a Nostracle's signature. They look for requests about every half minute
 * (22 to 82 s measured on 2026-11-30).
 */
export const DISPUTE_RPC_TIMEOUT_MS = 180_000;

/**
 * Compute a dynamic, bounded L1 miner fee (in sats) for a Leaf 2 dispute payout transaction
 * from the live fee rate (`sat/vB`), floored at `DISPUTE_MINER_FEE_SATS` and capped at both
 * `MAX_DISPUTE_MINER_FEE_SATS` (matching nostracle) and `MAX_DISPUTE_FEE_FRACTION` of collateral.
 */
export function computeDisputeMinerFeeSats(feeRateSatVb, totalCollateralSats) {
  const total = BigInt(totalCollateralSats || 0n);
  const maxByCollateral = total - DUST * 2n;
  if (maxByCollateral < DISPUTE_MINER_FEE_SATS) return 0n;
  const rate = Number(feeRateSatVb);
  const raw =
    Number.isFinite(rate) && rate > 0
      ? BigInt(Math.ceil(DISPUTE_TX_VBYTES * Math.max(1, rate)))
      : DISPUTE_MINER_FEE_SATS;
  const pctCap = BigInt(Math.floor(Number(total) * MAX_DISPUTE_FEE_FRACTION));
  const boundedPct = pctCap > DISPUTE_MINER_FEE_SATS ? pctCap : DISPUTE_MINER_FEE_SATS;
  const cap = [MAX_DISPUTE_MINER_FEE_SATS, maxByCollateral, boundedPct].reduce((a, b) =>
    a < b ? a : b
  );
  return raw < DISPUTE_MINER_FEE_SATS ? DISPUTE_MINER_FEE_SATS : raw > cap ? cap : raw;
}

/**
 * The miner fee of an L1 dispute payout, kept across attempts: an oracle that signed is locked to
 * that exact tx. `prev` is the stored attempt ({ disputeTimestamp, minerFeeSats }) or null.
 *  - a stored fee is reused;
 *  - an attempt stored without a fee (from before fees were kept) used DISPUTE_MINER_FEE_SATS;
 *  - a first attempt gets the live, bounded fee (`feeRateSatVb`).
 */
export function keptDisputeMinerFeeSats(prev, { feeRateSatVb, totalCollateralSats }) {
  if (prev?.minerFeeSats !== undefined && prev?.minerFeeSats !== null) return Number(prev.minerFeeSats);
  if (prev?.disputeTimestamp) return Number(DISPUTE_MINER_FEE_SATS);
  return Number(computeDisputeMinerFeeSats(feeRateSatVb, totalCollateralSats));
}

const low = (v) => String(v ?? "").trim().toLowerCase();

/**
 * Resolve sorted per-oracle fee outputs (`pubkeyHex`, `scriptHex`, `amount`) for v7 manifests
 * when `oracle_fee_sats > 0`. Returns `[]` for v1-v6 or when oracle fees are 0.
 */
export function resolveOracleFeeOutputs(manifest, oraclePubsHex, mode = "l1") {
  const version = Number(manifest?.manifest_version || 1);
  const feeSats = BigInt(manifest?.oracle_fee_sats || 0);
  if (version < 7 || feeSats <= 0n) return [];
  const byPub = new Map(
    (manifest.oracle_payout_scripts || []).map((e) => [
      low(e?.pubkey_hex),
      { l1: low(e?.l1_script_hex), ark: low(e?.ark_script_hex) },
    ])
  );
  const isArk = mode === "ark";
  return [...(oraclePubsHex || [])]
    .map((p) => low(p))
    .filter(Boolean)
    .sort()
    .map((pubkeyHex) => {
      const entry = byPub.get(pubkeyHex);
      const scriptHex = isArk ? entry?.ark : entry?.l1;
      if (!scriptHex) {
        throw new Error(`v7 manifest lacks ${isArk ? "ark" : "l1"} payout script for oracle ${pubkeyHex.slice(0, 8)}`);
      }
      return { pubkeyHex, scriptHex, amount: feeSats };
    });
}

function deductFeeWaterfall(feeSats, bearerRole, userRes, lpRes, userBase, lpBase) {
  let rem = BigInt(feeSats || 0n);
  let uRes = BigInt(userRes);
  let lRes = BigInt(lpRes);
  let uBase = BigInt(userBase);
  let lBase = BigInt(lpBase);

  const takeRes = (isUser) => {
    if (rem <= 0n) return;
    if (isUser) {
      const t = rem < uRes ? rem : uRes;
      uRes -= t;
      rem -= t;
    } else {
      const t = rem < lRes ? rem : lRes;
      lRes -= t;
      rem -= t;
    }
  };
  const takeBase = (isUser) => {
    if (rem <= 0n) return;
    if (isUser) {
      const room = uBase > DUST ? uBase - DUST : 0n;
      const t = rem < room ? rem : room;
      uBase -= t;
      rem -= t;
    } else {
      const room = lBase > DUST ? lBase - DUST : 0n;
      const t = rem < room ? rem : room;
      lBase -= t;
      rem -= t;
    }
  };

  const bearerIsUser = bearerRole === "user";
  takeRes(bearerIsUser);
  takeBase(bearerIsUser);
  takeRes(!bearerIsUser);
  takeBase(!bearerIsUser);
  if (rem > 0n) {
    throw new Error(`Insufficient collateral to cover ${feeSats} sats exit fees above dust`);
  }
  return { userRes: uRes, lpRes: lRes, userBase: uBase, lpBase: lBase };
}

export function computeDisputeSplit(
  manifest,
  {
    disputeTimestamp,
    spot,
    minerFeeSats = 0n,
    forcingParty = null,
    oracleCount = 0,
    nearArkExpiry = false,
    bountySats = 0n,
  }
) {
  const price = Number(spot);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("Live BTC spot price unavailable for dispute calculation");
  }
  const version = Number(manifest.manifest_version || 1);
  const total = BigInt(manifest.total_collateral_sats);
  const notional = Number(manifest.notional_fiat);
  const accrued = manifestAccrued(manifest, disputeTimestamp);
  const isLong = low(manifest.side || "short") === "long";

  if (version < 7) {
    const distributable = total - BigInt(minerFeeSats || 0n);
    const clampSats = (fiat) => {
      const raw = BigInt(Math.round((Math.max(0.01, fiat) / price) * 1e8));
      const maxOut = distributable - DUST;
      return raw < DUST ? DUST : raw > maxOut ? maxOut : raw;
    };
    const earlyFeeBps = Number(manifest.early_exit_fee_bps || 0);
    const earlyFeeFiat =
      version >= 6 && earlyFeeBps > 0 && Number(disputeTimestamp) < Number(manifest.ends_at)
        ? notional * (earlyFeeBps / 10_000)
        : 0;
    const userSats = isLong
      ? distributable - clampSats(Math.max(0.01, notional - accrued - earlyFeeFiat))
      : clampSats(Math.max(0.01, notional + accrued - earlyFeeFiat));
    const lpSats = distributable - userSats;
    return {
      total,
      userSats,
      lpSats,
      totalOracleFees: 0n,
      vestingRefundSats: 0n,
      feeBearer: null,
      exempt: false,
    };
  }

  const exitReserve = BigInt(manifest.exit_reserve_sats || 0);
  const basePool = total - exitReserve * 2n;
  if (basePool < DUST * 2n) {
    throw new Error("v7 contract pool too small after exit reserves");
  }
  const oracleFeeEach = BigInt(manifest.oracle_fee_sats || 0);
  const k = oracleFeeEach > 0n ? BigInt(oracleCount || manifest.oracle_quorum_threshold || 2) : 0n;
  const totalOracleFees = oracleFeeEach * k;
  const totalExitFees = BigInt(minerFeeSats || 0n) + totalOracleFees;
  const bounty = version >= 8 ? BigInt(bountySats || 0n) : 0n;
  if (total < DUST * 2n + totalExitFees + bounty) {
    throw new Error("Insufficient collateral for exit miner + oracle fees and bounty above 2*dust");
  }

  const clampBase = (fiat) => {
    const raw = BigInt(Math.round((Math.max(0.01, fiat) / price) * 1e8));
    const maxOut = basePool - DUST;
    return raw < DUST ? DUST : raw > maxOut ? maxOut : raw;
  };
  const rawUserBase = isLong
    ? basePool - clampBase(Math.max(0.01, notional - accrued))
    : clampBase(Math.max(0.01, notional + accrued));
  const rawLpBase = basePool - rawUserBase;

  const fp = low(forcingParty);
  const forcingRole =
    fp && fp === low(manifest.lp_pubkey_hex)
      ? "lp"
      : fp && fp === low(manifest.user_pubkey_hex)
        ? "user"
        : fp === "lp" || fp === "user"
          ? fp
          : "user";
  const counterpartyRole = forcingRole === "user" ? "lp" : "user";

  const postTerm = Number(disputeTimestamp) >= Number(manifest.ends_at);
  const counterpartyBase = forcingRole === "user" ? rawLpBase : rawUserBase;
  const wipeoutBps = Number(manifest.wipeout_threshold_bps ?? DEFAULT_WIPEOUT_THRESHOLD_BPS);
  const counterpartyNearWipeout =
    wipeoutBps > 0 && counterpartyBase * 10_000n < basePool * BigInt(wipeoutBps);
  const exempt = postTerm || Boolean(nearArkExpiry) || counterpartyNearWipeout;

  // Measure #3: Maker-set vesting opening fee refunds unearned portion if the maker exits early
  let userBase = rawUserBase;
  let lpBase = rawLpBase;
  let vestingRefundSats = 0n;
  const openingFeeBps = Number(manifest.opening_fee_bps || 0);
  const feePayer = low(manifest.fee_payer_role || "user");
  const makerRole = feePayer === "user" ? "lp" : "user";
  const termSecs = Math.max(1, Number(manifest.ends_at) - Number(manifest.opened_at));
  const elapsed = Math.min(termSecs, Math.max(0, Number(disputeTimestamp) - Number(manifest.opened_at)));
  if (!exempt && openingFeeBps > 0 && forcingRole === makerRole && elapsed < termSecs) {
    const refundFiat = notional * (openingFeeBps / 10_000) * ((termSecs - elapsed) / termSecs);
    const rawRefund = BigInt(Math.round((Math.max(0, refundFiat) / price) * 1e8));
    if (makerRole === "lp") {
      const room = lpBase > DUST ? lpBase - DUST : 0n;
      vestingRefundSats = rawRefund < room ? rawRefund : room;
      userBase += vestingRefundSats;
      lpBase -= vestingRefundSats;
    } else {
      const room = userBase > DUST ? userBase - DUST : 0n;
      vestingRefundSats = rawRefund < room ? rawRefund : room;
      lpBase += vestingRefundSats;
      userBase -= vestingRefundSats;
    }
  }

  // Measure #8 + #2: Refuser pays exit fees on exempt exit; forcing party pays on voluntary early exit
  const feeBearer = exempt ? counterpartyRole : forcingRole;
  let after = deductFeeWaterfall(totalExitFees, feeBearer, exitReserve, exitReserve, userBase, lpBase);
  // v8: the watchtower kept the coin of both, so each pays half (the odd sat is the user's)
  const lpHalf = bounty / 2n;
  after = deductFeeWaterfall(bounty - lpHalf, "user", after.userRes, after.lpRes, after.userBase, after.lpBase);
  after = deductFeeWaterfall(lpHalf, "lp", after.userRes, after.lpRes, after.userBase, after.lpBase);
  return {
    total,
    userSats: after.userBase + after.userRes,
    lpSats: after.lpBase + after.lpRes,
    totalOracleFees,
    vestingRefundSats,
    feeBearer,
    exempt,
    userReserveReturned: after.userRes,
    lpReserveReturned: after.lpRes,
  };
}

function baseDisputeParams(
  manifest,
  disputeTimestamp,
  minerFeeSats,
  { targetSlotEpoch = null, slotAttestations = null, nearArkExpiry = false, bountySats = 0n } = {}
) {
  const version = Number(manifest.manifest_version || 1);
  return {
    contract_id: manifest.contract_id,
    vtxo_outpoint: manifest.vtxo_outpoint,
    currency: manifest.currency,
    side: manifest.side,
    total_collateral_sats: manifest.total_collateral_sats,
    notional_fiat: manifest.notional_fiat,
    opened_at: manifest.opened_at,
    dispute_timestamp: disputeTimestamp,
    funding_rate_bps_per_day: manifest.funding_rate_bps_per_day,
    bounty_sats: Number(bountySats),
    miner_fee_sats: Number(minerFeeSats),
    fee_paid_sats: 0,
    user_pubkey_hex: manifest.user_pubkey_hex,
    lp_pubkey_hex: manifest.lp_pubkey_hex,
    user_manifest_sig_hex: manifest.user_manifest_sig_hex,
    lp_manifest_sig_hex: manifest.lp_manifest_sig_hex,
    vtxo_pk_script_hex: manifest.vtxo_pk_script_hex,
    user_payout_script_hex: manifest.user_payout_script_hex,
    lp_payout_script_hex: manifest.lp_payout_script_hex,
    ...(version >= 2
      ? { manifest_version: version, dispute_leaf_hashes_hex: manifest.dispute_leaf_hashes_hex }
      : {}),
    ...(version >= 3 ? { ends_at: Number(manifest.ends_at) } : {}),
    ...(version >= 5
      ? {
          user_ark_script_hex: manifest.user_ark_script_hex,
          lp_ark_script_hex: manifest.lp_ark_script_hex,
          ark_server_pubkey_hex: manifest.ark_server_pubkey_hex,
        }
      : {}),
    ...(version >= 6
      ? {
          slot_interval_secs: Number(manifest.slot_interval_secs),
          oracle_quorum_threshold: Number(manifest.oracle_quorum_threshold),
          oracle_pubkeys_hex: manifest.oracle_pubkeys_hex,
          early_exit_fee_bps: Number(manifest.early_exit_fee_bps || 0),
          ...(targetSlotEpoch !== null && targetSlotEpoch !== undefined
            ? { target_slot_epoch: Number(targetSlotEpoch) }
            : {}),
          ...(Array.isArray(slotAttestations) ? { slot_attestations: slotAttestations } : {}),
        }
      : {}),
    ...(version >= 7
      ? {
          opening_fee_bps: Number(manifest.opening_fee_bps || 0),
          fee_payer_role: low(manifest.fee_payer_role || "user"),
          exit_reserve_sats: Number(manifest.exit_reserve_sats || 0),
          oracle_fee_sats: Number(manifest.oracle_fee_sats || 0),
          oracle_payout_scripts: manifest.oracle_payout_scripts || [],
          wipeout_threshold_bps: Number(manifest.wipeout_threshold_bps ?? DEFAULT_WIPEOUT_THRESHOLD_BPS),
          ...(nearArkExpiry ? { near_ark_expiry: true } : {}),
        }
      : {}),
    ...manifestBountyFields(manifest),
  };
}

/**
 * The unsigned payout transaction of `manifest` at `spot`, and the `sign_dispute` parameters.
 * `payBounty`: the watchtower put the coin onchain (`watchtowerBountyDue`), so output 2 pays it.
 */
export function buildDisputeTx(
  manifest,
  {
    disputeTimestamp,
    spot,
    csvSequence,
    feeRateSatVb = null,
    minerFeeSats: explicitFeeSats = null,
    targetSlotEpoch = null,
    slotAttestations = null,
    leaf = null,
    oraclePubsHex = null,
    forcingParty = null,
    nearArkExpiry = false,
    payBounty = false,
  }
) {
  const total = BigInt(manifest.total_collateral_sats);
  const bountySats =
    payBounty && Number(manifest.manifest_version) >= 8 ? BigInt(manifest.watchtower_bounty_sats || 0) : 0n;
  const oraclePubs = oraclePubsHex || leaf?.pubkeysHex || null;
  const oracleOutputs = oraclePubs ? resolveOracleFeeOutputs(manifest, oraclePubs, "l1") : [];
  const totalOracleFees = oracleOutputs.reduce((s, o) => s + o.amount, 0n);

  let minerFeeSats;
  if (explicitFeeSats !== null && explicitFeeSats !== undefined) {
    const candidate = BigInt(explicitFeeSats);
    if (candidate < 0n || candidate > MAX_DISPUTE_MINER_FEE_SATS) {
      throw new Error(`Dispute miner fee (${candidate} sats) outside [0, ${MAX_DISPUTE_MINER_FEE_SATS}]`);
    }
    minerFeeSats = total > DUST * 2n + totalOracleFees + bountySats + candidate ? candidate : 0n;
  } else if (feeRateSatVb !== null && feeRateSatVb !== undefined) {
    minerFeeSats = computeDisputeMinerFeeSats(feeRateSatVb, total - totalOracleFees - bountySats);
  } else {
    minerFeeSats = total > DUST * 2n + totalOracleFees + bountySats + DISPUTE_MINER_FEE_SATS ? DISPUTE_MINER_FEE_SATS : 0n;
  }
  const split = computeDisputeSplit(manifest, {
    disputeTimestamp,
    spot,
    minerFeeSats,
    forcingParty: forcingParty || leaf?.partyPubHex || null,
    oracleCount: oracleOutputs.length,
    nearArkExpiry,
    bountySats,
  });
  const { userSats, lpSats } = split;

  const [txid, vout] = String(manifest.vtxo_outpoint).split(":");
  const tx = new btc.Transaction({ version: 2, lockTime: 0 });
  // v9: the leaves of the two sides wait for different times
  tx.addInput({ txid, index: Number(vout || 0), sequence: leaf?.csvSequence ?? csvSequence });
  tx.addOutput({ script: hex.decode(manifest.user_payout_script_hex), amount: userSats });
  tx.addOutput({ script: hex.decode(manifest.lp_payout_script_hex), amount: lpSats });
  if (bountySats > 0n) {
    tx.addOutput({ script: hex.decode(low(manifest.watchtower_bounty_script_hex)), amount: bountySats });
  }
  for (const out of oracleOutputs) {
    tx.addOutput({ script: hex.decode(out.scriptHex), amount: out.amount });
  }

  const params = {
    ...baseDisputeParams(manifest, disputeTimestamp, minerFeeSats, {
      targetSlotEpoch,
      slotAttestations,
      nearArkExpiry,
      bountySats,
    }),
    raw_tx_hex: hex.encode(tx.toBytes(true, false)),
  };
  const pkScript = hex.decode(manifest.vtxo_pk_script_hex);
  const leafSighash = (leafScript) =>
    tx.preimageWitnessV1(0, [pkScript], btc.SigHash.DEFAULT, [total], undefined, leafScript, 0xc0);
  return {
    tx,
    params,
    leafSighash,
    userSats,
    lpSats,
    minerFeeSats,
    bountySats,
    oracleOutputs,
    totalOracleFees,
    vestingRefundSats: split.vestingRefundSats,
    feeBearer: split.feeBearer,
  };
}

/**
 * Collect the oracles' signatures on a built transaction.
 *  - `leaves`: the committed leaves of a v2/v3 manifest, with control blocks;
 *  - `request(oraclePubHex, params)`: one `sign_dispute` call;
 *  - `partyPubHex`, `signParty(sighash, leafScript)`: for v4, who forces the exit. Only leaves with
 *    that party's key are used, and the oracles see its signature first: it is part of the witness;
 *  - `oneByOne`: ask the oracles one after another, in the order of their keys, and give up as
 *    soon as one is bound to another transaction. Two parties asking at the same time could
 *    otherwise each get some oracles and neither enough.
 * Returns { leaf, sigsByOracle, errors, signedAny, usedFallbackLeaf }.
 */
export async function collectDisputeSigs({
  manifest,
  built = null,
  buildForLeaf = null,
  leaves = [],
  controlBlockHex,
  oracles,
  request,
  partyPubHex = "",
  signParty = null,
  oneByOne = false,
}) {
  const errors = [];
  const v4 = Number(manifest.manifest_version || 1) >= 4;
  const party = String(partyPubHex).toLowerCase();
  const builtCache = new Map();
  const getBuilt = (leafObj) => {
    if (buildForLeaf) {
      const key = leafObj?.leafHashHex || hex.encode(leafObj.script);
      if (!builtCache.has(key)) builtCache.set(key, buildForLeaf(leafObj));
      return builtCache.get(key);
    }
    return built;
  };
  const partySig = (leafScript, sighash) => {
    if (!v4) return null;
    const sig = signParty?.(sighash, leafScript);
    return sig && schnorr.verify(sig, sighash, hex.decode(party)) ? sig : null;
  };
  let locked = false;
  const ask = async (leafObj, pub, sighash, leafBuilt) => {
    const o = oracles.find((x) => x.pubkey.toLowerCase() === pub) || { pubkey: pub };
    try {
      const own = partySig(leafObj.script, sighash);
      if (v4 && !own) throw new Error("no signature of the party in the leaf");
      const res = await request(o.pubkey, {
        ...leafBuilt.params,
        dispute_script_hex: hex.encode(leafObj.script),
        sighash_hex: hex.encode(sighash),
        ...(own ? { party_sig_hex: hex.encode(own) } : {}),
      });
      if (!res?.signature_hex || res.signature_hex.length !== 128) throw new Error("missing signature_hex");
      const sig = hex.decode(res.signature_hex);
      if (!schnorr.verify(sig, sighash, hex.decode(pub))) throw new Error("invalid BIP-340 signature");
      return sig;
    } catch (err) {
      if (/already signed for dispute tx/i.test(err.message)) locked = true;
      errors.push(`${o.name || pub.slice(0, 8)}: ${err.message}`);
      return null;
    }
  };
  // Every request is for the same fixed transaction (or same leaf-specific oracle fee tx in v7)
  const signLeaf = async (leafObj, pubs) => {
    const leafBuilt = getBuilt(leafObj);
    const sighash = leafBuilt.leafSighash(leafObj.script);
    const sigs = new Map();
    if (oneByOne) {
      for (const pub of [...pubs].sort()) {
        if (locked) break;
        const sig = await ask(leafObj, pub, sighash, leafBuilt);
        if (sig) sigs.set(pub, sig);
      }
    } else {
      await Promise.all(
        pubs.map(async (pub) => {
          const sig = await ask(leafObj, pub, sighash, leafBuilt);
          if (sig) sigs.set(pub, sig);
        })
      );
    }
    return sigs;
  };

  const multi = Number(manifest.manifest_version || 1) >= 2;
  const committed = new Set((manifest.dispute_leaf_hashes_hex || []).map((h) => String(h).toLowerCase()));
  const l1Leaves = leaves.filter((l) => l.mode !== "ark");
  let primary;
  let usable;
  if (v4) {
    usable = l1Leaves.filter((l) => committed.has(l.leafHashHex) && l.partyPubHex === party);
    if (usable.length === 0) throw new Error("the contract has no dispute path for this party");
    primary = usable[0];
  } else {
    const primaryScript = hex.decode(manifest.dispute_script_hex);
    primary = {
      script: primaryScript,
      controlBlockHex,
      pubkeysHex: parseDisputeLeaf(primaryScript).pubkeysHex,
      leafHashHex: disputeLeafHashHex(primaryScript),
    };
    usable = multi ? l1Leaves.filter((l) => committed.has(l.leafHashHex)) : [primary];
  }

  // Round 1. v1: every oracle signs the primary leaf. v2/v3: each signs a committed leaf with its
  // own key (the primary if it is in it); a Nostracle refuses leaves without its key.
  const pubs = oracles.map((o) => o.pubkey.toLowerCase());
  const round1 = multi ? planDisputeRound1(primary, usable, pubs) : [{ leaf: primary, pubkeysHex: pubs }];
  const sigsByLeaf = new Map();
  if (oneByOne) {
    const order = round1.flatMap((r) => r.pubkeysHex.map((pub) => ({ pub, leaf: r.leaf }))).sort((a, b) => (a.pub < b.pub ? -1 : 1));
    for (const { pub, leaf } of order) {
      if (locked) break;
      const got = await signLeaf(leaf, [pub]);
      const have = sigsByLeaf.get(leaf.leafHashHex) || new Map();
      for (const [k, v] of got) have.set(k, v);
      sigsByLeaf.set(leaf.leafHashHex, have);
    }
  } else {
    await Promise.all(
      round1.map(async ({ leaf, pubkeysHex }) => {
        sigsByLeaf.set(leaf.leafHashHex, await signLeaf(leaf, pubkeysHex));
      })
    );
  }
  const signedAny = [...sigsByLeaf.values()].some((m) => m.size > 0);

  // Round 2: the primary leaf if all its oracles are live, else the first committed leaf whose
  // oracles all are; ask only those that have not signed that leaf yet.
  let leaf = primary;
  let sigsByOracle = sigsByLeaf.get(primary.leafHashHex) || new Map();
  if (multi) {
    const plan = planDisputeRound2(primary, usable, sigsByLeaf);
    if (plan) {
      leaf = plan.leaf;
      sigsByOracle = plan.have;
      if (plan.missing.length > 0) {
        locked = false; // these oracles already signed this transaction for another leaf
        for (const [pub, sig] of await signLeaf(leaf, plan.missing)) sigsByOracle.set(pub, sig);
      }
    }
  }
  const chosenBuilt = getBuilt(leaf);
  if (v4) {
    sigsByOracle = new Map(sigsByOracle);
    const own = partySig(leaf.script, chosenBuilt.leafSighash(leaf.script));
    if (own) sigsByOracle.set(party, own);
  }
  return {
    leaf,
    built: chosenBuilt,
    sigsByOracle,
    errors,
    signedAny,
    lockedElsewhere: locked && !signedAny,
    usedFallbackLeaf: leaf.leafHashHex !== primary.leafHashHex,
  };
}

/** How many oracles signed the chosen leaf (for v4 the map holds the party's signature too). */
export const oraclesSigned = ({ leaf, sigsByOracle }) => leaf.pubkeysHex.filter((pk) => sigsByOracle.has(pk)).length;

/** The signed transaction, ready to broadcast; throws when a signature of the leaf is missing. */
export function finalizeDisputeTx(built, leaf, sigsByOracle) {
  const { sigs } = buildDisputeWitnessSigs(leaf.script, sigsByOracle);
  built.tx.updateInput(0, { finalScriptWitness: [...sigs, leaf.script, hex.decode(leaf.controlBlockHex)] });
  return hex.encode(built.tx.toBytes(true, true));
}

/**
 * Build an unsigned v5 Ark offchain dispute pair `(arkTx, ck)` paying directly to both parties'
 * Ark Spending scripts with 0 miner fee, along with the BIP-342 sighashes for `leaf`.
 */
export function buildOffchainDisputeTx(
  manifest,
  {
    disputeTimestamp,
    spot,
    leaf,
    tapTreeHex,
    checkpointTapscript,
    targetSlotEpoch = null,
    slotAttestations = null,
    forcingParty = null,
    nearArkExpiry = false,
  }
) {
  if (Number(manifest?.manifest_version) < 5) {
    throw new Error("Offchain Ark dispute requires a v5 manifest (or v6/v7)");
  }
  if (!manifest.user_ark_script_hex || !manifest.lp_ark_script_hex || !manifest.ark_server_pubkey_hex) {
    throw new Error("v5+ manifest lacks Ark payout scripts or server key");
  }
  if (!checkpointTapscript) throw new Error("Missing Ark checkpoint tapscript");

  const minerFeeSats = 0n;
  const oracleOutputs = resolveOracleFeeOutputs(manifest, leaf?.pubkeysHex || [], "ark");
  const split = computeDisputeSplit(manifest, {
    disputeTimestamp,
    spot,
    minerFeeSats,
    forcingParty: forcingParty || leaf?.partyPubHex || null,
    oracleCount: oracleOutputs.length,
    nearArkExpiry,
  });
  const { total, userSats, lpSats } = split;
  const totalOracleFees = split.totalOracleFees;
  const [txid, vout] = String(manifest.vtxo_outpoint).split(":");
  const vtxoScript = VtxoScript.decode(hex.decode(tapTreeHex));
  const tapLeafScript = vtxoScript.findLeaf(leaf.scriptHex);

  const { arkTx, checkpoints } = buildOffchainTx(
    [
      {
        txid,
        vout: Number(vout || 0),
        value: Number(total),
        tapLeafScript,
        tapTree: vtxoScript.encode(),
      },
    ],
    [
      { script: hex.decode(manifest.user_ark_script_hex), amount: userSats },
      { script: hex.decode(manifest.lp_ark_script_hex), amount: lpSats },
      ...oracleOutputs.map((o) => ({ script: hex.decode(o.scriptHex), amount: o.amount })),
    ],
    checkpointTapscript
  );
  const ck = checkpoints[0];
  const pkScript = hex.decode(manifest.vtxo_pk_script_hex);
  const ckSighash = ck.preimageWitnessV1(0, [pkScript], btc.SigHash.DEFAULT, [total], -1, leaf.script, 0xc0);
  const arkSighash = arkTx.preimageWitnessV1(
    0,
    [ck.getOutput(0).script],
    btc.SigHash.DEFAULT,
    [ck.getOutput(0).amount],
    -1,
    leaf.script,
    0xc0
  );
  const ckUnsignedB64 = base64.encode(ck.toPSBT());
  const arkTxPsbtB64 = base64.encode(arkTx.toPSBT());

  const params = {
    ...baseDisputeParams(manifest, disputeTimestamp, minerFeeSats, {
      targetSlotEpoch,
      slotAttestations,
      nearArkExpiry,
    }),
    dispute_mode: "ark",
    dispute_script_hex: leaf.scriptHex,
    raw_tx_hex: hex.encode(arkTx.toBytes(true, false)),
    raw_ck_tx_hex: hex.encode(ck.toBytes(true, false)),
    ark_tx_psbt_b64: arkTxPsbtB64,
    ck_tx_psbt_b64: ckUnsignedB64,
    // the Nostracle rebuilds Arkade's checkpoint output from this leaf and the dispute leaf
    checkpoint_tapscript_hex: hex.encode(checkpointTapscript.script),
    ark_sighash_hex: hex.encode(arkSighash),
    ck_sighash_hex: hex.encode(ckSighash),
  };

  return {
    arkTx,
    ck,
    ckUnsignedB64,
    arkTxPsbtB64,
    arkSighash,
    ckSighash,
    userSats,
    lpSats,
    oracleOutputs,
    totalOracleFees,
    vestingRefundSats: split.vestingRefundSats,
    feeBearer: split.feeBearer,
    params,
  };
}

/**
 * Collect Nostracle BIP-340 Schnorr signatures on both `arkTx` and `ck` for a v5+ offchain dispute.
 * Automatically handles Round-2 subset fallback if an oracle in the primary Ark leaf is offline.
 */
export async function collectOffchainDisputeSigs({
  manifest,
  disputeTimestamp,
  spot,
  tapTreeHex,
  checkpointTapscript,
  leaves = [],
  oracles,
  request,
  partyPubHex,
  signParty,
  oneByOne = false,
  targetSlotEpoch = null,
  slotAttestations = null,
  forcingParty = null,
  nearArkExpiry = false,
}) {
  const errors = [];
  const party = String(partyPubHex || "").toLowerCase();
  const committed = new Set((manifest.dispute_leaf_hashes_hex || []).map((h) => String(h).toLowerCase()));
  const usable = leaves.filter(
    (l) => l.mode === "ark" && committed.has(l.leafHashHex) && l.partyPubHex === party
  );
  if (usable.length === 0) throw new Error("Contract has no v5+ Ark offchain dispute path for this party");
  const primary = usable[0];

  const builtByLeaf = new Map();
  const buildForLeaf = (leaf) => {
    if (!builtByLeaf.has(leaf.leafHashHex)) {
      const built = buildOffchainDisputeTx(manifest, {
        disputeTimestamp,
        spot,
        leaf,
        tapTreeHex,
        checkpointTapscript,
        targetSlotEpoch,
        slotAttestations,
        forcingParty: forcingParty || party,
        nearArkExpiry,
      });
      const partyArkSig = signParty(built.arkSighash, leaf.script);
      const partyCkSig = signParty(built.ckSighash, leaf.script);
      const pubBytes = hex.decode(party);
      if (
        !partyArkSig ||
        !partyCkSig ||
        !schnorr.verify(partyArkSig, built.arkSighash, pubBytes) ||
        !schnorr.verify(partyCkSig, built.ckSighash, pubBytes)
      ) {
        throw new Error("Invalid party signature for v5 Ark offchain dispute leaf");
      }
      builtByLeaf.set(leaf.leafHashHex, { built, partyArkSig, partyCkSig });
    }
    return builtByLeaf.get(leaf.leafHashHex);
  };

  let locked = false;
  const ask = async (leaf, pub) => {
    const o = oracles.find((x) => x.pubkey.toLowerCase() === pub) || { pubkey: pub };
    try {
      const { built, partyArkSig, partyCkSig } = buildForLeaf(leaf);
      const res = await request(o.pubkey, {
        ...built.params,
        ark_stage: "ark",
        party_ark_sig_hex: hex.encode(partyArkSig),
        party_ck_sig_hex: hex.encode(partyCkSig),
      });
      const arkHex = String(res?.ark_signature_hex || "").trim().toLowerCase();
      const ckHex = String(res?.ck_signature_hex || "").trim().toLowerCase();
      if (arkHex.length !== 128) {
        throw new Error("missing ark_signature_hex");
      }
      const arkSig = hex.decode(arkHex);
      const oraclePub = hex.decode(pub);
      if (!schnorr.verify(arkSig, built.arkSighash, oraclePub)) {
        throw new Error("invalid BIP-340 ark_signature_hex");
      }
      let ckSig = null;
      if (ckHex.length > 0) {
        if (ckHex.length !== 128) {
          throw new Error("invalid ck_signature_hex length");
        }
        ckSig = hex.decode(ckHex);
        if (!schnorr.verify(ckSig, built.ckSighash, oraclePub)) {
          throw new Error("invalid BIP-340 ck_signature_hex");
        }
      }
      return { arkSig, ckSig };
    } catch (err) {
      if (/already signed for dispute tx/i.test(err.message)) locked = true;
      errors.push(`${o.name || pub.slice(0, 8)}: ${err.message}`);
      return null;
    }
  };

  const signLeaf = async (leaf, pubs) => {
    const sigs = new Map();
    if (oneByOne) {
      for (const pub of [...pubs].sort()) {
        if (locked) break;
        const pair = await ask(leaf, pub);
        if (pair) sigs.set(pub, pair);
      }
    } else {
      await Promise.all(
        pubs.map(async (pub) => {
          const pair = await ask(leaf, pub);
          if (pair) sigs.set(pub, pair);
        })
      );
    }
    return sigs;
  };

  const pubs = oracles.map((o) => o.pubkey.toLowerCase());
  const round1 = planDisputeRound1(primary, usable, pubs);
  const sigsByLeaf = new Map();
  if (oneByOne) {
    const order = round1
      .flatMap((r) => r.pubkeysHex.map((pub) => ({ pub, leaf: r.leaf })))
      .sort((a, b) => (a.pub < b.pub ? -1 : 1));
    for (const { pub, leaf } of order) {
      if (locked) break;
      const got = await signLeaf(leaf, [pub]);
      const have = sigsByLeaf.get(leaf.leafHashHex) || new Map();
      for (const [k, v] of got) have.set(k, v);
      sigsByLeaf.set(leaf.leafHashHex, have);
    }
  } else {
    await Promise.all(
      round1.map(async ({ leaf, pubkeysHex }) => {
        sigsByLeaf.set(leaf.leafHashHex, await signLeaf(leaf, pubkeysHex));
      })
    );
  }

  const signedAny = [...sigsByLeaf.values()].some((m) => m.size > 0);
  let chosenLeaf = primary;
  let oracleSigsByPub = sigsByLeaf.get(primary.leafHashHex) || new Map();
  const plan = planDisputeRound2(primary, usable, sigsByLeaf);
  if (plan) {
    chosenLeaf = plan.leaf;
    oracleSigsByPub = plan.have;
    if (plan.missing.length > 0) {
      locked = false;
      for (const [pub, pair] of await signLeaf(chosenLeaf, plan.missing)) {
        oracleSigsByPub.set(pub, pair);
      }
    }
  }
  const { built, partyArkSig, partyCkSig } = buildForLeaf(chosenLeaf);
  const needsCkPhase = chosenLeaf.pubkeysHex.some((pk) => !oracleSigsByPub.get(pk)?.ckSig);
  return {
    leaf: chosenLeaf,
    built,
    partyArkSig,
    partyCkSig,
    oracleSigsByPub,
    needsCkPhase,
    errors,
    signedAny,
    lockedElsewhere: locked && !signedAny,
    usedFallbackLeaf: chosenLeaf.leafHashHex !== primary.leafHashHex,
  };
}

/**
 * Phase 2b of v5/v6 Ark offchain dispute signing: after `submitTx` returns a verified
 * `finalArkTxB64` (carrying Arkade Server's `arkTx` signature), send it to the chosen leaf's
 * Nostracles (`ark_stage: "checkpoint"`) so they publish `finalArkTx` in `kind: 8881` and release
 * their `ck_signature_hex`.
 */
export async function collectOffchainDisputeCkSigs({
  built,
  leaf,
  finalArkTxB64,
  partyArkSig,
  partyCkSig,
  oracleSigsByPub,
  oracles = [],
  request,
}) {
  if (typeof finalArkTxB64 !== "string" || !finalArkTxB64.trim()) {
    throw new Error("finalArkTxB64 is required for checkpoint signature phase");
  }
  const updated = new Map(oracleSigsByPub || []);
  const errors = [];
  const missingPubs = leaf.pubkeysHex.filter((pk) => !updated.get(pk)?.ckSig);
  await Promise.all(
    missingPubs.map(async (pub) => {
      const o = oracles.find((x) => String(x.pubkey).toLowerCase() === pub) || { pubkey: pub };
      try {
        const prev = updated.get(pub);
        if (!prev?.arkSig) throw new Error("missing prior ark_signature_hex");
        const res = await request(o.pubkey, {
          ...built.params,
          ark_stage: "checkpoint",
          final_ark_tx_b64: finalArkTxB64.trim(),
          party_ark_sig_hex: hex.encode(partyArkSig),
          party_ck_sig_hex: hex.encode(partyCkSig),
        });
        const ckHex = String(res?.ck_signature_hex || "").trim().toLowerCase();
        if (ckHex.length !== 128) throw new Error("missing ck_signature_hex");
        const ckSig = hex.decode(ckHex);
        if (!schnorr.verify(ckSig, built.ckSighash, hex.decode(pub))) {
          throw new Error("invalid BIP-340 ck_signature_hex");
        }
        updated.set(pub, { arkSig: prev.arkSig, ckSig });
      } catch (err) {
        errors.push(`${o.name || pub.slice(0, 8)}: ${err.message}`);
      }
    })
  );
  const stillMissing = leaf.pubkeysHex.filter((pk) => !updated.get(pk)?.ckSig);
  if (stillMissing.length > 0) {
    throw new Error(
      `Missing checkpoint signatures from ${stillMissing.map((p) => p.slice(0, 8)).join(", ")} (${errors.join("; ")})`
    );
  }
  return { oracleSigsByPub: updated, errors };
}

function attachOffchainInputSigs(psbtB64, { leaf, partyPubHex, partySig, oracleSigsByPub, pickOracleSig }) {
  const leafHash = hex.decode(disputeLeafHashHex(leaf.script));
  const party = String(partyPubHex || "").toLowerCase();
  const partyXOnly = hex.decode(party);
  const psbtTx = Transaction.fromPSBT(base64.decode(psbtB64));
  const existing = psbtTx.getInput(0).tapScriptSig ? [...psbtTx.getInput(0).tapScriptSig] : [];
  const pushSig = (pubXOnly, sig) => {
    if (!(sig instanceof Uint8Array) || sig.length !== 64) {
      throw new Error(`Missing 64-byte signature for key ${hex.encode(pubXOnly).slice(0, 8)}`);
    }
    existing.push([{ pubKey: pubXOnly, leafHash }, sig]);
  };
  pushSig(partyXOnly, partySig);
  for (const oPubHex of leaf.pubkeysHex) {
    const oSig = oracleSigsByPub.get(oPubHex);
    pushSig(hex.decode(oPubHex), oSig ? pickOracleSig(oSig) : null);
  }
  psbtTx.updateInput(0, { tapScriptSig: existing });
  return psbtTx;
}

/** Attach party + oracle `tapScriptSig`s to `arkTx` ONLY (leaving `ck` unsigned before `submitTx`). */
export function attachOffchainDisputeArkSigs({ built, leaf, partyPubHex, partyArkSig, oracleSigsByPub }) {
  const signedArkTx = attachOffchainInputSigs(built.arkTxPsbtB64, {
    leaf,
    partyPubHex,
    partySig: partyArkSig,
    oracleSigsByPub,
    pickOracleSig: (o) => o?.arkSig,
  });
  return { signedArkTx, ckUnsignedB64: built.ckUnsignedB64 };
}

/** Attach party + oracle `tapScriptSig`s to `ck` (only after verifying `finalArkTx` from `submitTx`). */
export function attachOffchainDisputeCkSigs({ built, leaf, partyPubHex, partyCkSig, oracleSigsByPub }) {
  const signedCk = attachOffchainInputSigs(built.ckUnsignedB64, {
    leaf,
    partyPubHex,
    partySig: partyCkSig,
    oracleSigsByPub,
    pickOracleSig: (o) => o?.ckSig,
  });
  return { signedCk, ckUnsignedB64: built.ckUnsignedB64 };
}

/**
 * Attach verified party + k oracle `tapScriptSig`s to both `arkTx` and `ck` PSBTs.
 */
export function attachOffchainDisputeSigs({
  built,
  leaf,
  partyPubHex,
  partyArkSig,
  partyCkSig,
  oracleSigsByPub,
}) {
  const { signedArkTx } = attachOffchainDisputeArkSigs({
    built,
    leaf,
    partyPubHex,
    partyArkSig,
    oracleSigsByPub,
  });
  const { signedCk, ckUnsignedB64 } = attachOffchainDisputeCkSigs({
    built,
    leaf,
    partyPubHex,
    partyCkSig,
    oracleSigsByPub,
  });
  return {
    signedArkTx,
    signedCk,
    ckUnsignedB64,
  };
}

export function isTransientBlindExitError(err) {
  const msg = String(err?.message || err || "");
  return /(timed out|timeout|cannot check the coin|502|503|504|temporarily unavailable|network|fetch failed|econn|socket|closed)/i.test(
    msg
  );
}

/**
 * Blind Oracles v6 Phase 1 (`request_exit`): commit the contract's `vtxo_outpoint` to a future
 * `targetSlotEpoch` across the oracle quorum before the slot matures.
 */
export async function requestBlindExit({
  manifest,
  requesterPubHex,
  signExitRequest,
  targetSlotEpoch,
  disputeMode = "ark",
  oracles,
  request,
  threshold = null,
  maxRetries = 2,
  retryDelayMs = 1_500,
  nowSecsFn = () => Math.floor(Date.now() / 1000),
}) {
  if (Number(manifest?.manifest_version) < 6) {
    throw new Error("Blind exit request requires a v6 manifest");
  }
  const requester = String(requesterPubHex || "").trim().toLowerCase();
  const slot = Number(targetSlotEpoch);
  if (!Number.isInteger(slot) || slot <= 0) {
    throw new Error(`Invalid targetSlotEpoch ${targetSlotEpoch}`);
  }
  const manifestHashHex = hex.encode(computeDisputeManifestHash(manifest));
  const exitHash = computeExitRequestHash(manifestHashHex, requester, slot);
  const sig = signExitRequest(exitHash);
  if (!(sig instanceof Uint8Array) || sig.length !== 64 || !schnorr.verify(sig, exitHash, hex.decode(requester))) {
    throw new Error("Invalid exit_request_sig signature");
  }

  const params = {
    contract_id: manifest.contract_id,
    vtxo_outpoint: manifest.vtxo_outpoint,
    currency: manifest.currency,
    side: manifest.side,
    total_collateral_sats: Number(manifest.total_collateral_sats),
    notional_fiat: Number(manifest.notional_fiat),
    opened_at: Number(manifest.opened_at),
    funding_rate_bps_per_day: Number(manifest.funding_rate_bps_per_day),
    user_pubkey_hex: manifest.user_pubkey_hex,
    lp_pubkey_hex: manifest.lp_pubkey_hex,
    user_manifest_sig_hex: manifest.user_manifest_sig_hex,
    lp_manifest_sig_hex: manifest.lp_manifest_sig_hex,
    vtxo_pk_script_hex: manifest.vtxo_pk_script_hex,
    dispute_script_hex: manifest.dispute_script_hex || "",
    user_payout_script_hex: manifest.user_payout_script_hex,
    lp_payout_script_hex: manifest.lp_payout_script_hex,
    manifest_version: Number(manifest.manifest_version),
    dispute_leaf_hashes_hex: manifest.dispute_leaf_hashes_hex,
    ends_at: Number(manifest.ends_at),
    user_ark_script_hex: manifest.user_ark_script_hex || "",
    lp_ark_script_hex: manifest.lp_ark_script_hex || "",
    ark_server_pubkey_hex: manifest.ark_server_pubkey_hex || "",
    slot_interval_secs: Number(manifest.slot_interval_secs),
    oracle_quorum_threshold: Number(manifest.oracle_quorum_threshold),
    oracle_pubkeys_hex: manifest.oracle_pubkeys_hex,
    early_exit_fee_bps: Number(manifest.early_exit_fee_bps || 0),
    ...(Number(manifest.manifest_version) >= 7
      ? {
          opening_fee_bps: Number(manifest.opening_fee_bps || 0),
          fee_payer_role: low(manifest.fee_payer_role || "user"),
          exit_reserve_sats: Number(manifest.exit_reserve_sats || 0),
          oracle_fee_sats: Number(manifest.oracle_fee_sats || 0),
          oracle_payout_scripts: manifest.oracle_payout_scripts || [],
          wipeout_threshold_bps: Number(manifest.wipeout_threshold_bps ?? DEFAULT_WIPEOUT_THRESHOLD_BPS),
        }
      : {}),
    ...manifestBountyFields(manifest),
    requester_pubkey_hex: requester,
    target_slot_epoch: slot,
    exit_request_sig_hex: hex.encode(sig),
    dispute_mode: disputeMode,
  };

  const needed = Math.max(1, Number(threshold || manifest.oracle_quorum_threshold || 2));
  const locksByPub = new Map();
  const errorsByPub = new Map();
  const transientByPub = new Set();

  const askOracle = async (o) => {
    const pub = String(o.pubkey || "").trim().toLowerCase();
    try {
      const res = await request(pub, params);
      if (!res || Number(res.target_slot_epoch) !== slot) {
        throw new Error(`Oracle returned mismatched lock slot ${res?.target_slot_epoch}`);
      }
      locksByPub.set(pub, { pubkey: pub, lock: res });
      errorsByPub.delete(pub);
      transientByPub.delete(pub);
    } catch (err) {
      errorsByPub.set(pub, `${o.name || pub.slice(0, 8)}: ${err.message}`);
      if (isTransientBlindExitError(err)) transientByPub.add(pub);
      else transientByPub.delete(pub);
    }
  };

  await Promise.all(oracles.map(askOracle));

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (locksByPub.size >= needed) break;
    const retryOracles = oracles.filter((o) => {
      const pub = String(o.pubkey || "").trim().toLowerCase();
      return transientByPub.has(pub) && !locksByPub.has(pub);
    });
    if (retryOracles.length === 0 || slot - nowSecsFn() <= 35) break;
    if (retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
    await Promise.all(retryOracles.map(askOracle));
  }

  return {
    targetSlotEpoch: slot,
    manifestHashHex,
    locks: [...locksByPub.values()],
    errors: [...errorsByPub.values()],
    exitRequestSigHex: hex.encode(sig),
  };
}

/**
 * The message for a v6 Blind Oracle exit that is still waiting for its price slot: Phase 1 locked
 * the slot, and Phase 2 can only run once `targetSlotEpoch` has passed. `null` for any other result.
 */
export function blindExitWaitMessage(res, nowSecs = Math.floor(Date.now() / 1000)) {
  if (res?.status !== "waiting_slot") return null;
  const slot = Number(res.targetSlotEpoch);
  const waitSecs = Number.isFinite(slot)
    ? Math.max(0, slot + BLIND_SETTLE_DELAY_SECS - nowSecs)
    : Math.max(0, Number(res.waitSecs) || 0) + BLIND_SETTLE_DELAY_SECS;
  const mins = Math.max(1, Math.ceil(waitSecs / 60));
  const locked = Number(res.lockedCount) || 0;
  const at = Number.isFinite(slot) ? new Date(slot * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  return `⏳ Exit requested: ${locked} Nostracle${locked === 1 ? "" : "s"} locked the price slot${at ? ` of ${at}` : ""}. Keep this app open: it settles by itself in about ${mins} min.`;
}

/**
 * How long after its slot a v6 exit is settled by itself. For the first 60 s after the slot the
 * Nostracles want the slot prices of all of them; after that two are enough.
 */
export const BLIND_SETTLE_DELAY_SECS = 75;

/**
 * Countdown for a v6 exit whose price slot is locked (`pos.pendingBlindExit`): seconds until the
 * app settles it by itself, as `m:ss`, and whether the slot has passed (Settle now may be tried).
 */
export function blindExitCountdown(pending, nowSecs = Math.floor(Date.now() / 1000)) {
  const slot = Number(pending?.targetSlotEpoch);
  if (!Number.isFinite(slot) || slot <= 0) return null;
  const settleAt = slot + BLIND_SETTLE_DELAY_SECS;
  const secsLeft = Math.max(0, Math.ceil(settleAt - nowSecs));
  const label = `${Math.floor(secsLeft / 60)}:${String(secsLeft % 60).padStart(2, "0")}`;
  return { slot, settleAt, secsLeft, label, due: secsLeft === 0, slotPassed: nowSecs >= slot };
}
