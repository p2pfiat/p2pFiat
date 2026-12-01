// The forced exit of a contract coin: the payout transaction and the oracles' signatures on it.
// Shared by the wallet and the LP, so both build exactly the same transaction. It is fixed by the
// manifest, the time and the price: a Nostracle that signed one for a coin refuses every other.
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { buildDisputeWitnessSigs, parseDisputeLeaf } from "./dispute-witness.js";
import { disputeLeafHashHex, manifestAccrued, planDisputeRound1, planDisputeRound2 } from "./dispute-manifest.js";

const DUST = 350n;
/** L1 fee left by the payout transaction, so it passes the mempool's minimum by itself. */
export const DISPUTE_MINER_FEE_SATS = 350n;
/**
 * How long to wait for a Nostracle's signature. They look for requests about every half minute
 * (22 to 82 s measured on 2026-11-30).
 */
export const DISPUTE_RPC_TIMEOUT_MS = 180_000;

/** The unsigned payout transaction of `manifest` at `spot`, and the `sign_dispute` parameters. */
export function buildDisputeTx(manifest, { disputeTimestamp, spot, csvSequence }) {
  const price = Number(spot);
  if (!Number.isFinite(price) || price <= 0) {
    throw new Error("Live BTC spot price unavailable for dispute calculation");
  }
  const total = BigInt(manifest.total_collateral_sats);
  const notional = Number(manifest.notional_fiat);
  const accrued = manifestAccrued(manifest, disputeTimestamp);
  const minerFeeSats = total > DUST * 2n + DISPUTE_MINER_FEE_SATS ? DISPUTE_MINER_FEE_SATS : 0n;
  const distributable = total - minerFeeSats;
  const clampSats = (fiat) => {
    const raw = BigInt(Math.round((Math.max(0.01, fiat) / price) * 1e8));
    const maxOut = distributable - DUST;
    return raw < DUST ? DUST : raw > maxOut ? maxOut : raw;
  };
  const isLong = String(manifest.side || "short").toLowerCase() === "long";
  const userSats = isLong
    ? distributable - clampSats(Math.max(0.01, notional - accrued))
    : clampSats(Math.max(0.01, notional + accrued));
  const lpSats = distributable - userSats;

  const [txid, vout] = String(manifest.vtxo_outpoint).split(":");
  const tx = new btc.Transaction({ version: 2, lockTime: 0 });
  tx.addInput({ txid, index: Number(vout || 0), sequence: csvSequence });
  tx.addOutput({ script: hex.decode(manifest.user_payout_script_hex), amount: userSats });
  tx.addOutput({ script: hex.decode(manifest.lp_payout_script_hex), amount: lpSats });

  const version = Number(manifest.manifest_version || 1);
  const params = {
    contract_id: manifest.contract_id,
    vtxo_outpoint: manifest.vtxo_outpoint,
    currency: manifest.currency,
    side: manifest.side,
    total_collateral_sats: manifest.total_collateral_sats,
    notional_fiat: manifest.notional_fiat,
    opened_at: manifest.opened_at,
    dispute_timestamp: disputeTimestamp,
    funding_rate_bps_per_day: manifest.funding_rate_bps_per_day,
    bounty_sats: 0,
    miner_fee_sats: Number(minerFeeSats),
    fee_paid_sats: 0,
    user_pubkey_hex: manifest.user_pubkey_hex,
    lp_pubkey_hex: manifest.lp_pubkey_hex,
    user_manifest_sig_hex: manifest.user_manifest_sig_hex,
    lp_manifest_sig_hex: manifest.lp_manifest_sig_hex,
    raw_tx_hex: hex.encode(tx.toBytes(true, false)),
    vtxo_pk_script_hex: manifest.vtxo_pk_script_hex,
    user_payout_script_hex: manifest.user_payout_script_hex,
    lp_payout_script_hex: manifest.lp_payout_script_hex,
    ...(version >= 2
      ? { manifest_version: version, dispute_leaf_hashes_hex: manifest.dispute_leaf_hashes_hex }
      : {}),
    ...(version >= 3 ? { ends_at: Number(manifest.ends_at) } : {}),
  };
  const pkScript = hex.decode(manifest.vtxo_pk_script_hex);
  const leafSighash = (leafScript) =>
    tx.preimageWitnessV1(0, [pkScript], btc.SigHash.DEFAULT, [total], undefined, leafScript, 0xc0);
  return { tx, params, leafSighash, userSats, lpSats, minerFeeSats };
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
export async function collectDisputeSigs({ manifest, built, leaves = [], controlBlockHex, oracles, request, partyPubHex = "", signParty = null, oneByOne = false }) {
  const errors = [];
  const v4 = Number(manifest.manifest_version || 1) >= 4;
  const party = String(partyPubHex).toLowerCase();
  const partySig = (leafScript, sighash) => {
    if (!v4) return null;
    const sig = signParty?.(sighash, leafScript);
    return sig && schnorr.verify(sig, sighash, hex.decode(party)) ? sig : null;
  };
  let locked = false;
  const ask = async (leafScript, pub, sighash) => {
    const o = oracles.find((x) => x.pubkey.toLowerCase() === pub) || { pubkey: pub };
    try {
      const own = partySig(leafScript, sighash);
      if (v4 && !own) throw new Error("no signature of the party in the leaf");
      const res = await request(o.pubkey, {
        ...built.params,
        dispute_script_hex: hex.encode(leafScript),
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
  // Every request is for the same fixed transaction, which a Nostracle signs for any leaf
  const signLeaf = async (leafScript, pubs) => {
    const sighash = built.leafSighash(leafScript);
    const sigs = new Map();
    if (oneByOne) {
      for (const pub of [...pubs].sort()) {
        if (locked) break;
        const sig = await ask(leafScript, pub, sighash);
        if (sig) sigs.set(pub, sig);
      }
    } else {
      await Promise.all(
        pubs.map(async (pub) => {
          const sig = await ask(leafScript, pub, sighash);
          if (sig) sigs.set(pub, sig);
        })
      );
    }
    return sigs;
  };

  const multi = Number(manifest.manifest_version || 1) >= 2;
  const committed = new Set((manifest.dispute_leaf_hashes_hex || []).map((h) => String(h).toLowerCase()));
  let primary;
  let usable;
  if (v4) {
    usable = leaves.filter((l) => committed.has(l.leafHashHex) && l.partyPubHex === party);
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
    usable = multi ? leaves.filter((l) => committed.has(l.leafHashHex)) : [primary];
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
      const got = await signLeaf(leaf.script, [pub]);
      const have = sigsByLeaf.get(leaf.leafHashHex) || new Map();
      for (const [k, v] of got) have.set(k, v);
      sigsByLeaf.set(leaf.leafHashHex, have);
    }
  } else {
    await Promise.all(
      round1.map(async ({ leaf, pubkeysHex }) => {
        sigsByLeaf.set(leaf.leafHashHex, await signLeaf(leaf.script, pubkeysHex));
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
        for (const [pub, sig] of await signLeaf(leaf.script, plan.missing)) sigsByOracle.set(pub, sig);
      }
    }
  }
  if (v4) {
    sigsByOracle = new Map(sigsByOracle);
    const own = partySig(leaf.script, built.leafSighash(leaf.script));
    if (own) sigsByOracle.set(party, own);
  }
  return {
    leaf,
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
