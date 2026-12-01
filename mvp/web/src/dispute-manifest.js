// Contract Manifest hashing and k-of-n dispute leaf discovery, shared by the web wallet,
// the Node LP daemon (via mvp/src/contract.mjs) and the Node tests. No browser-only imports.
//
// v1 (`p2pfiat/dispute-manifest/v1`) commits to ONE dispute leaf script, so only that leaf's
// k oracles can sign a dispute. v2 (`p2pfiat/dispute-manifest/v2`) commits to the BIP-341 leaf
// hashes of EVERY k-of-n subset leaf, so any k online oracles can. Spec: p2pfiat/p2pFiat#20;
// oracle side: p2pfiat/nostracle#7; watchtower side: watchtower/src/dispute.rs.
// v3 (`p2pfiat/dispute-manifest/v3`) adds `ends_at`, the end of the term: funding stops there, and
// before it the oracles force an exit only with the user's consent (`exitConsentHash`).
// v4 (`p2pfiat/dispute-manifest/v4`) is v3 for contracts whose dispute leaves hold a party's key next
// to the oracles': unlocking always takes two of three parties (user, LP, oracle majority). The
// party signs the payout transaction itself, so no separate consent is needed.
import { CSVMultisigTapscript, VtxoScript } from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { parseDisputeLeaf } from "./dispute-witness.js";

export const MANIFEST_TAG_V1 = "p2pfiat/dispute-manifest/v1";
export const MANIFEST_TAG_V2 = "p2pfiat/dispute-manifest/v2";
export const MANIFEST_TAG_V3 = "p2pfiat/dispute-manifest/v3";
export const MANIFEST_TAG_V4 = "p2pfiat/dispute-manifest/v4";
export const EXIT_CONSENT_TAG = "p2pfiat/exit-consent/v1";

const enc = new TextEncoder();

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

function taggedHash(tag, ...parts) {
  const t = sha256(enc.encode(tag));
  return sha256(concat(t, t, ...parts));
}

function compactSize(n) {
  if (n < 0xfd) return new Uint8Array([n]);
  if (n <= 0xffff) return new Uint8Array([0xfd, n & 0xff, n >> 8]);
  throw new Error("leaf script too long");
}

/** BIP-341 TapLeaf hash (leaf version 0xc0) of a script, as lowercase hex. */
export function disputeLeafHashHex(script) {
  return hex.encode(taggedHash("TapLeaf", new Uint8Array([0xc0]), compactSize(script.length), script));
}

/** Sorted lowercase leaf hashes, the v2 manifest's commitment. */
export function disputeLeafHashesHex(scripts) {
  return scripts.map((s) => disputeLeafHashHex(s)).sort();
}

/**
 * Deterministic BIP-340 tagged hash of a Contract Manifest. `manifest_version: 2` to `4` commit
 * to `dispute_leaf_hashes_hex` (sorted, comma-joined) in place of `dispute_script_hex`, `3` and `4`
 * also to `ends_at`; anything else is v1. Matches nostracle `compute_manifest_hash` and the watchtower's.
 */
export function computeDisputeManifestHash(m) {
  const version = Number(m.manifest_version);
  const multi = version >= 2 && version <= 4;
  const disputeField = multi
    ? [...(m.dispute_leaf_hashes_hex || [])].map((h) => String(h).trim().toLowerCase()).sort().join(",")
    : String(m.dispute_script_hex).trim().toLowerCase();
  const canonical = [
    String(m.contract_id).trim(),
    String(m.vtxo_outpoint).trim().toLowerCase(),
    String(m.currency).trim().toUpperCase(),
    String(m.side || "short").trim().toLowerCase(),
    String(Number(m.total_collateral_sats)),
    String(Math.round(Number(m.notional_fiat) * 100)),
    String(Number(m.opened_at)),
    String(Math.round(Number(m.funding_rate_bps_per_day) * 100)),
    String(m.user_pubkey_hex).trim().toLowerCase(),
    String(m.lp_pubkey_hex).trim().toLowerCase(),
    String(m.vtxo_pk_script_hex).trim().toLowerCase(),
    disputeField,
    String(m.user_payout_script_hex).trim().toLowerCase(),
    String(m.lp_payout_script_hex).trim().toLowerCase(),
    ...(version === 3 || version === 4 ? [String(Number(m.ends_at))] : []),
  ].join("|");
  const tag = { 2: MANIFEST_TAG_V2, 3: MANIFEST_TAG_V3, 4: MANIFEST_TAG_V4 }[version] || MANIFEST_TAG_V1;
  return taggedHash(tag, enc.encode(canonical));
}

/** What the user signs to force an exit before a v3 contract's term ends. */
export function exitConsentHash(m) {
  return taggedHash(EXIT_CONSENT_TAG, computeDisputeManifestHash(m));
}

/** When funding stops, in unix seconds: the end of the term of a v3 or v4 contract, else never. */
export function accrualEnd(manifest) {
  return Number(manifest?.manifest_version) >= 3 ? Number(manifest.ends_at) : Infinity;
}

/** Interest of a manifest at `atSecs`, in fiat (negative when the user pays funding). */
export function manifestAccrued(m, atSecs) {
  const elapsed = Math.max(0, Math.min(Number(atSecs), accrualEnd(m)) - Number(m.opened_at));
  return Number(m.notional_fiat) * (Number(m.funding_rate_bps_per_day) / 10_000) * (elapsed / 86_400);
}

function kCombinations(items, k, start = 0) {
  if (k === 0) return [[]];
  return items
    .slice(start, items.length - k + 1)
    .flatMap((x, i) => kCombinations(items, k - 1, start + i + 1).map((rest) => [x, ...rest]));
}

/**
 * The dispute leaves of a contract: one `CSVMultisigTapscript` per group of k oracles (arkd takes
 * no OP_CHECKSIGADD). With `parties` (the user's and the LP's x-only keys) each group gets one leaf
 * per party, with that key first: the oracles alone cannot spend the contract. Without, the older
 * leaves with oracle keys only.
 */
export function buildDisputeLeaves(oraclePubsHex, threshold, exitDelaySecs, parties = null) {
  const normalized = oraclePubsHex.map((p) => p.trim().toLowerCase());
  const partyKeys = parties ? parties.map((p) => hex.encode(p)) : [null];
  const allLeaves = partyKeys.flatMap((party) =>
    kCombinations(normalized, threshold).map((oracles) => {
      const { script } = CSVMultisigTapscript.encode({
        timelock: { type: "seconds", value: BigInt(exitDelaySecs) },
        pubkeys: [...(party ? [party] : []), ...oracles].map((p) => hex.decode(p)),
      });
      return { script, scriptHex: hex.encode(script), oraclePubsHex: oracles, partyPubHex: party };
    })
  );
  const primary = allLeaves[0];
  return {
    script: primary.script,
    scriptHex: primary.scriptHex,
    oraclePubsHex: primary.oraclePubsHex,
    allOraclePubsHex: normalized,
    allLeaves,
    /** Sorted BIP-341 leaf hashes of every leaf: the manifest's commitment. */
    leafHashesHex: disputeLeafHashesHex(allLeaves.map((l) => l.script)),
    threshold,
    csvSequence: (1 << 22) | Number(BigInt(exitDelaySecs) / 512n),
    version: parties ? 4 : 3,
  };
}

/**
 * Read the contract's real dispute leaves from its encoded taptree: every CSVMultisig leaf
 * with exactly `threshold` quorum oracles, and before them at most one other key: a party's (v4).
 * The tree must produce `pkScriptHex`, so a stored tree that does not match the contract is refused.
 * Returns `[{ scriptHex, script, pubkeysHex, partyPubHex, controlBlockHex, leafHashHex }]` in tree
 * order; `pubkeysHex` are the oracles.
 */
export function disputeLeavesFromTapTree({ tapTreeHex, pkScriptHex, oracleQuorum }) {
  const vtxoScript = VtxoScript.decode(hex.decode(tapTreeHex));
  if (hex.encode(vtxoScript.pkScript) !== String(pkScriptHex).toLowerCase()) {
    throw new Error("Stored contract taptree does not match the contract's pkScript");
  }
  const quorum = new Set((oracleQuorum?.oracles || []).map((o) => String(o.pubkey).toLowerCase()));
  const k = Number(oracleQuorum?.threshold);
  const leaves = [];
  // `.scripts` holds the raw leaf scripts (`.leaves` are [controlBlock, script||version] pairs)
  for (const script of vtxoScript.scripts) {
    let parsed;
    try {
      parsed = parseDisputeLeaf(script);
    } catch {
      continue; // settle / exit / other leaves
    }
    const keys = [...parsed.pubkeysHex];
    const partyPubHex = keys.length === k + 1 && !quorum.has(keys[0]) ? keys.shift() : null;
    if (keys.length !== k || !keys.every((pk) => quorum.has(pk))) continue;
    const [ctrl] = vtxoScript.findLeaf(hex.encode(script));
    leaves.push({
      script,
      scriptHex: hex.encode(script),
      pubkeysHex: keys,
      partyPubHex,
      controlBlockHex: hex.encode(btc.TaprootControlBlock.encode(ctrl)),
      leafHashHex: disputeLeafHashHex(script),
    });
  }
  return leaves;
}

/**
 * Round-2 leaf choice: the first leaf whose k oracles all signed in round 1.
 * Any k signers always form a leaf when every k-subset is committed.
 */
export function selectFallbackLeaf(leaves, signedPubkeysHex) {
  const signed = new Set([...signedPubkeysHex].map((p) => String(p).toLowerCase()));
  return leaves.find((l) => l.pubkeysHex.every((pk) => signed.has(pk))) || null;
}

/**
 * Round 1 of a v2 dispute: which leaf each oracle is asked to sign. A Nostracle only signs a
 * leaf that contains its own key, so asking every oracle for the primary leaf would make the
 * oracles outside it look offline. Each oracle gets the primary leaf if it holds the oracle's
 * key, else the first committed leaf that does. All requests are for the same fixed tx, which
 * the Nostracle txid lock allows across leaves.
 * Returns `[{ leaf, pubkeysHex }]`, primary first; oracles in no leaf are left out.
 */
export function planDisputeRound1(primaryLeaf, leaves, oraclePubkeysHex) {
  const byLeaf = new Map([[primaryLeaf.leafHashHex, { leaf: primaryLeaf, pubkeysHex: [] }]]);
  for (const raw of oraclePubkeysHex) {
    const pk = String(raw).toLowerCase();
    const leaf = primaryLeaf.pubkeysHex.includes(pk)
      ? primaryLeaf
      : leaves.find((l) => l.pubkeysHex.includes(pk));
    if (!leaf) continue;
    if (!byLeaf.has(leaf.leafHashHex)) byLeaf.set(leaf.leafHashHex, { leaf, pubkeysHex: [] });
    byLeaf.get(leaf.leafHashHex).pubkeysHex.push(pk);
  }
  return [...byLeaf.values()].filter((r) => r.pubkeysHex.length > 0);
}

/**
 * After round 1: every oracle that returned a valid signature for any leaf is live. Pick the
 * primary leaf if all its oracles are live, else the first committed leaf whose oracles all
 * are. `sigsByLeaf` maps leafHashHex -> Map(pubkeyHex -> sig). Returns
 * `{ leaf, have: Map(pubkeyHex -> sig) for that leaf, missing: [pubkeyHex] still to ask }`,
 * or null when no leaf has all its oracles live.
 */
export function planDisputeRound2(primaryLeaf, leaves, sigsByLeaf) {
  const live = new Set();
  for (const sigs of sigsByLeaf.values()) for (const pk of sigs.keys()) live.add(pk);
  const allLive = (l) => l.pubkeysHex.every((pk) => live.has(pk));
  const leaf = allLive(primaryLeaf) ? primaryLeaf : leaves.find(allLive);
  if (!leaf) return null;
  const have = new Map(sigsByLeaf.get(leaf.leafHashHex) || []);
  return { leaf, have, missing: leaf.pubkeysHex.filter((pk) => !have.has(pk)) };
}
