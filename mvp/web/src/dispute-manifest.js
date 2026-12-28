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
// v5 (`p2pfiat/dispute-manifest/v5`) extends v4 with Ark offchain dispute leaves (`party + k oracles + server`,
// no CSV) and binds `user_ark_script_hex`, `lp_ark_script_hex`, and `ark_server_pubkey_hex`.
// v6 (`p2pfiat/dispute-manifest/v6`) enables Blind Oracles: two-phase future-slot commitment + NIP-88/89
// attestations, zero ±1% price drift band, short-side any-time exit with yield, and long-side post-term exit.
// v7 (`p2pfiat/dispute-manifest/v7`) adds: Measure #2 oracle fee outputs inside the settlement payout,
// Measure #3 maker-set vesting opening fee + symmetrical long/short early exit + dynamic minimum size,
// and Measure #8 symmetric exit reserve returned on cooperation and charged to the refuser otherwise.
// v8 (`p2pfiat/dispute-manifest/v8`) adds the watchtower bounty.
// v9 (`p2pfiat/dispute-manifest/v9`) locks the long side's dispute leaves until `ends_at` and adds
// `long_exit_delay_secs`, how long those leaves wait onchain (see long-lock.js).
import { csvSequenceOf } from "./long-lock.js";
import { CLTVMultisigTapscript, CSVMultisigTapscript, MultisigTapscript, VtxoScript } from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { sha256 } from "@noble/hashes/sha2.js";
import { parseDisputeLeaf, parseOffchainDisputeLeaf } from "./dispute-witness.js";

export const MANIFEST_TAG_V1 = "p2pfiat/dispute-manifest/v1";
export const MANIFEST_TAG_V2 = "p2pfiat/dispute-manifest/v2";
export const MANIFEST_TAG_V3 = "p2pfiat/dispute-manifest/v3";
export const MANIFEST_TAG_V4 = "p2pfiat/dispute-manifest/v4";
export const MANIFEST_TAG_V5 = "p2pfiat/dispute-manifest/v5";
export const MANIFEST_TAG_V6 = "p2pfiat/dispute-manifest/v6";
export const MANIFEST_TAG_V7 = "p2pfiat/dispute-manifest/v7";
export const MANIFEST_TAG_V8 = "p2pfiat/dispute-manifest/v8";
export const MANIFEST_TAG_V9 = "p2pfiat/dispute-manifest/v9";
/** The newest manifest this code knows; a newer one cannot be checked and must not be signed. */
export const MAX_MANIFEST_VERSION = 9;
export const EXIT_CONSENT_TAG = "p2pfiat/exit-consent/v1";
export const EXIT_REQUEST_TAG_V6 = "p2pfiat/exit-request/v6";
export const DEFAULT_BLIND_SLOT_SECS = 600;
export const MAX_EARLY_EXIT_FEE_BPS = 100;
export const MAX_OPENING_FEE_BPS = 200;
export const MAX_EXIT_RESERVE_BPS = 500;
export const MIN_ORACLE_FEE_SATS = 350;
export const MAX_ORACLE_FEE_SATS = 2_000;
export const DEFAULT_WIPEOUT_THRESHOLD_BPS = 1_000;
export const MAX_WIPEOUT_THRESHOLD_BPS = 2_500;
export const DEFAULT_EXIT_STEP_VBYTES = 353;
export const DEFAULT_EXIT_PAYOUT_VBYTES = 350;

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

/** Canonical comma-joined `pubkey_hex:l1_script_hex:ark_script_hex` list sorted by pubkey. */
export function canonicalOraclePayoutScripts(entries) {
  const low = (v) => String(v ?? "").trim().toLowerCase();
  return [...(entries || [])]
    .map((e) => ({
      pubkey_hex: low(e?.pubkey_hex),
      l1_script_hex: low(e?.l1_script_hex),
      ark_script_hex: low(e?.ark_script_hex),
    }))
    .filter((e) => e.pubkey_hex.length > 0)
    .sort((a, b) => (a.pubkey_hex < b.pubkey_hex ? -1 : a.pubkey_hex > b.pubkey_hex ? 1 : 0))
    .map((e) => `${e.pubkey_hex}:${e.l1_script_hex}:${e.ark_script_hex}`)
    .join(",");
}

/**
 * Measure #3: Dynamic minimum position size (fiat), set to `multiplier` (10x) the L1 unroll +
 * payout cost so an unilateral exit stays <= 10% of position size at live fee rates.
 */
export function computeMinNotionalFiat({
  feeRateSatVb,
  spotPrice,
  steps = 3,
  stepVbytes = DEFAULT_EXIT_STEP_VBYTES,
  payoutVbytes = DEFAULT_EXIT_PAYOUT_VBYTES,
  multiplier = 10,
  minFloorFiat = 1,
  maxCapFiat = 500,
} = {}) {
  const floor = Math.max(1, Number(minFloorFiat || 1));
  const rate = Number(feeRateSatVb);
  const spot = Number(spotPrice);
  if (!(rate > 0) || !(spot > 0)) return floor;
  const exitCostSats = Math.ceil((Math.max(1, Number(steps || 3)) * stepVbytes + payoutVbytes) * Math.max(1, rate));
  const exitCostFiat = (exitCostSats / 1e8) * spot;
  return Math.max(floor, Math.min(Number(maxCapFiat || 500), Math.ceil(Number(multiplier || 10) * exitCostFiat)));
}

/**
 * Measures #3 & #8: Collateral split at opening including optional maker-set opening fee (which vests
 * over the term) and symmetric per-side exit reserve (returned on cooperation, pays fees on dispute).
 */
export function computeOpenCollateralSplit({
  notional,
  effectiveSpot,
  openingFeeBps = 0,
  feePayerRole = "user",
  exitReserveBps = 0,
}) {
  const n = Number(notional);
  const spot = Number(effectiveSpot);
  if (!(n > 0) || !(spot > 0)) throw new Error("Invalid notional or effectiveSpot");
  const feeBps = Number(openingFeeBps || 0);
  const resBps = Number(exitReserveBps || 0);
  const payer = String(feePayerRole || "user").trim().toLowerCase();
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > MAX_OPENING_FEE_BPS) {
    throw new Error(`openingFeeBps ${feeBps} out of bounds 0..=${MAX_OPENING_FEE_BPS}`);
  }
  if (!Number.isInteger(resBps) || resBps < 0 || resBps > MAX_EXIT_RESERVE_BPS) {
    throw new Error(`exitReserveBps ${resBps} out of bounds 0..=${MAX_EXIT_RESERVE_BPS}`);
  }
  if (payer !== "user" && payer !== "lp") {
    throw new Error(`feePayerRole must be 'user' or 'lp', got ${feePayerRole}`);
  }
  const baseSideSats = Math.max(1_000, Math.round((n / spot) * 1e8));
  const openingFeeSats = feeBps > 0 ? Math.round(((n * (feeBps / 10_000)) / spot) * 1e8) : 0;
  if (openingFeeSats >= baseSideSats - 350) {
    throw new Error("Opening fee leaves counterparty below dust");
  }
  const exitReserveSats = resBps > 0 ? Math.round((baseSideSats * resBps) / 10_000) : 0;
  const userCollateralSats = baseSideSats + (payer === "user" ? openingFeeSats : -openingFeeSats) + exitReserveSats;
  const lpCollateralSats = baseSideSats + (payer === "lp" ? openingFeeSats : -openingFeeSats) + exitReserveSats;
  return {
    baseSideSats,
    openingFeeSats,
    exitReserveSats,
    userCollateralSats,
    lpCollateralSats,
    totalCollateralSats: userCollateralSats + lpCollateralSats,
  };
}

/**
 * Deterministic BIP-340 tagged hash of a Contract Manifest. `manifest_version: 2` to `9` commit
 * to `dispute_leaf_hashes_hex` (sorted, comma-joined) in place of `dispute_script_hex`, `>= 3`
 * also to `ends_at`, `>= 5` to Ark scripts/server key, `>= 6` to Blind Oracle parameters,
 * `>= 7` to vesting opening fee, exit reserve, oracle fee & payout scripts, and wipe-out threshold,
 * `>= 8` to the watchtower bounty, its output script, the watchtower's fee wallet and from when it
 * may put the coin onchain, and `9` to the onchain delay of the long side's leaves.
 */
export function computeDisputeManifestHash(m) {
  const version = Number(m.manifest_version);
  const multi = version >= 2 && version <= MAX_MANIFEST_VERSION;
  const disputeField = multi
    ? [...(m.dispute_leaf_hashes_hex || [])].map((h) => String(h).trim().toLowerCase()).sort().join(",")
    : String(m.dispute_script_hex).trim().toLowerCase();
  const low = (v) => String(v ?? "").trim().toLowerCase();
  const sortedOracles = [...(m.oracle_pubkeys_hex || [])].map((p) => low(p)).filter(Boolean).sort().join(",");
  const oracleFeeSats = Number(m.oracle_fee_sats || 0);
  const canonical = [
    String(m.contract_id).trim(),
    low(m.vtxo_outpoint),
    String(m.currency).trim().toUpperCase(),
    low(m.side || "short"),
    String(Number(m.total_collateral_sats)),
    String(Math.round(Number(m.notional_fiat) * 100)),
    String(Number(m.opened_at)),
    String(Math.round(Number(m.funding_rate_bps_per_day) * 100)),
    low(m.user_pubkey_hex),
    low(m.lp_pubkey_hex),
    low(m.vtxo_pk_script_hex),
    disputeField,
    low(m.user_payout_script_hex),
    low(m.lp_payout_script_hex),
    ...(version >= 3 ? [String(Number(m.ends_at))] : []),
    ...(version >= 5 ? [low(m.user_ark_script_hex), low(m.lp_ark_script_hex), low(m.ark_server_pubkey_hex)] : []),
    ...(version >= 6
      ? [
          String(Number(m.slot_interval_secs)),
          String(Number(m.oracle_quorum_threshold)),
          sortedOracles,
          String(Number(m.early_exit_fee_bps || 0)),
        ]
      : []),
    ...(version >= 7
      ? [
          String(Number(m.opening_fee_bps || 0)),
          low(m.fee_payer_role || "user"),
          String(Number(m.exit_reserve_sats || 0)),
          String(oracleFeeSats),
          oracleFeeSats > 0 ? canonicalOraclePayoutScripts(m.oracle_payout_scripts) : "",
          String(Number(m.wipeout_threshold_bps ?? DEFAULT_WIPEOUT_THRESHOLD_BPS)),
        ]
      : []),
    ...(version >= 8
      ? [
          String(Number(m.watchtower_bounty_sats || 0)),
          low(m.watchtower_bounty_script_hex),
          low(m.watchtower_fee_script_hex),
          String(Number(m.watchtower_start_at || 0)),
        ]
      : []),
    ...(version >= 9 ? [String(Number(m.long_exit_delay_secs || 0))] : []),
  ].join("|");
  const tag =
    {
      2: MANIFEST_TAG_V2,
      3: MANIFEST_TAG_V3,
      4: MANIFEST_TAG_V4,
      5: MANIFEST_TAG_V5,
      6: MANIFEST_TAG_V6,
      7: MANIFEST_TAG_V7,
      8: MANIFEST_TAG_V8,
      9: MANIFEST_TAG_V9,
    }[version] || MANIFEST_TAG_V1;
  return taggedHash(tag, enc.encode(canonical));
}

/** The v8 and v9 fields of a manifest, for the requests to the oracles; nothing for an older one. */
export function manifestBountyFields(m) {
  if (!(Number(m?.manifest_version) >= 8)) return {};
  return {
    watchtower_bounty_sats: Number(m.watchtower_bounty_sats || 0),
    watchtower_bounty_script_hex: String(m.watchtower_bounty_script_hex || ""),
    watchtower_fee_script_hex: String(m.watchtower_fee_script_hex || ""),
    watchtower_start_at: Number(m.watchtower_start_at || 0),
    ...(Number(m.manifest_version) >= 9 ? { long_exit_delay_secs: Number(m.long_exit_delay_secs || 0) } : {}),
  };
}

/** What a requester signs in Blind Oracles v6 Phase 1 (`request_exit`) to lock a future price slot. */
export function computeExitRequestHash(manifestHashHex, requesterPubHex, targetSlotEpoch) {
  const low = (v) => String(v ?? "").trim().toLowerCase();
  const msg = `${low(manifestHashHex)}|${low(requesterPubHex)}|${Number(targetSlotEpoch)}`;
  return taggedHash(EXIT_REQUEST_TAG_V6, enc.encode(msg));
}

/** Next future `slotIntervalSecs`-aligned epoch strictly >= `nowSecs + minLeadSecs`. */
export function nextBlindSlotEpoch(nowSecs, slotIntervalSecs = DEFAULT_BLIND_SLOT_SECS, minLeadSecs = 30) {
  const step = Math.max(1, Math.floor(Number(slotIntervalSecs || DEFAULT_BLIND_SLOT_SECS)));
  const floor = Math.floor(Number(nowSecs)) + Math.max(0, Math.floor(Number(minLeadSecs || 0)));
  return Math.ceil(floor / step) * step;
}

/**
 * Deterministic quorum price aggregation for Blind Oracles v6 (matches Rust `nostracle::blind`):
 * - 2 attestations: arithmetic mean `(a + b) / 2`, rejecting if `|b - a| / mean > 0.01`
 * - >= 3 attestations: median (middle value for odd length, average of two middle values for even)
 */
export function computeBlindSlotPrice(prices) {
  const sorted = [...(prices || [])]
    .map((p) => Number(p))
    .filter((p) => Number.isFinite(p) && p > 0)
    .sort((a, b) => a - b);
  if (sorted.length < 2) {
    throw new Error(`Blind oracle quorum needs >= 2 valid slot attestations (got ${sorted.length})`);
  }
  if (sorted.length === 2) {
    const [a, b] = sorted;
    const mean = (a + b) / 2;
    if (Math.abs(b - a) / mean > 0.01) {
      throw new Error(`2 blind oracle slot prices diverge by > 1%: ${a} vs ${b}`);
    }
    return mean;
  }
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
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
 * leaves with oracle keys only. `longLock` ({ longPubHex, endsAt, delaySecs }, see long-lock.js) makes
 * it a v9 contract: the leaves of that party open at `endsAt` offchain and after `delaySecs` onchain.
 */
export function buildDisputeLeaves(
  oraclePubsHex,
  threshold,
  exitDelaySecs,
  parties = null,
  serverXOnly = null,
  blindOracleV6 = false,
  manifestV7 = false,
  longLock = null
) {
  const normalized = oraclePubsHex.map((p) => p.trim().toLowerCase());
  const partyKeys = parties ? parties.map((p) => hex.encode(p)) : [null];
  const lockedParty = longLock ? String(longLock.longPubHex).trim().toLowerCase() : null;
  if (longLock) {
    if (!manifestV7 || !serverXOnly || partyKeys.filter((p) => p === lockedParty).length !== 1) {
      throw new Error("a contract that locks the long side needs v7 leaves and the long side's key");
    }
    // below 500,000,000 a lock time counts blocks
    if (!Number.isInteger(longLock.endsAt) || longLock.endsAt < 500_000_000) throw new Error("bad end of the long lock");
    if (!(Number(longLock.delaySecs) >= Number(exitDelaySecs))) throw new Error("the long lock is shorter than the exit delay");
  }
  const l1Leaves = partyKeys.flatMap((party) =>
    kCombinations(normalized, threshold).map((oracles) => {
      const delay = BigInt(lockedParty && party === lockedParty ? longLock.delaySecs : exitDelaySecs);
      const { script } = CSVMultisigTapscript.encode({
        timelock: { type: "seconds", value: delay },
        pubkeys: [...(party ? [party] : []), ...oracles].map((p) => hex.decode(p)),
      });
      return {
        mode: "l1",
        script,
        scriptHex: hex.encode(script),
        oraclePubsHex: oracles,
        partyPubHex: party,
        csvSequence: csvSequenceOf(delay),
      };
    })
  );
  const serverPubHex = parties && serverXOnly ? hex.encode(serverXOnly) : null;
  const arkLeaves = serverPubHex
    ? partyKeys.flatMap((party) =>
        kCombinations(normalized, threshold).map((oracles) => {
          const pubkeys = [party, ...oracles, serverPubHex].map((p) => hex.decode(p));
          const { script } =
            lockedParty && party === lockedParty
              ? CLTVMultisigTapscript.encode({ absoluteTimelock: BigInt(longLock.endsAt), pubkeys })
              : MultisigTapscript.encode({ pubkeys });
          return {
            mode: "ark",
            script,
            scriptHex: hex.encode(script),
            oraclePubsHex: oracles,
            partyPubHex: party,
            serverPubHex,
          };
        })
      )
    : [];
  const allLeaves = [...l1Leaves, ...arkLeaves];
  const primary = l1Leaves[0];
  return {
    script: primary.script,
    scriptHex: primary.scriptHex,
    oraclePubsHex: primary.oraclePubsHex,
    allOraclePubsHex: normalized,
    allLeaves,
    arkLeaves,
    /** Sorted BIP-341 leaf hashes of every leaf: the manifest's commitment. */
    leafHashesHex: disputeLeafHashesHex(allLeaves.map((l) => l.script)),
    threshold,
    /** The sequence of the primary leaf; each onchain leaf has its own. */
    csvSequence: primary.csvSequence,
    version: longLock ? 9 : parties ? (serverPubHex ? (manifestV7 ? 7 : blindOracleV6 ? 6 : 5) : 4) : 3,
  };
}

/**
 * Read the contract's real dispute leaves from its encoded taptree:
 *  - L1 CSVMultisig leaves (`mode: "l1"`): `k` oracles, preceded by at most 1 party key (v4/v5);
 *  - Ark offchain Multisig leaves (`mode: "ark"`): `[party, ...k oracles, server]` (v5), in v9
 *    behind a lock time (`opensAt`) for the long side.
 * The tree must produce `pkScriptHex`, so a stored tree that does not match the contract is refused.
 */
export function disputeLeavesFromTapTree({ tapTreeHex, pkScriptHex, oracleQuorum, serverPubHex = null }) {
  const vtxoScript = VtxoScript.decode(hex.decode(tapTreeHex));
  if (hex.encode(vtxoScript.pkScript) !== String(pkScriptHex).toLowerCase()) {
    throw new Error("Stored contract taptree does not match the contract's pkScript");
  }
  const quorum = new Set((oracleQuorum?.oracles || []).map((o) => String(o.pubkey).toLowerCase()));
  const k = Number(oracleQuorum?.threshold);
  const expectedSrv = serverPubHex ? String(serverPubHex).trim().toLowerCase() : null;
  const leaves = [];
  for (const script of vtxoScript.scripts) {
    let parsedL1 = null;
    try {
      parsedL1 = parseDisputeLeaf(script);
    } catch {}
    if (parsedL1) {
      const keys = [...parsedL1.pubkeysHex];
      const partyPubHex = keys.length === k + 1 && !quorum.has(keys[0]) ? keys.shift() : null;
      if (keys.length === k && keys.every((pk) => quorum.has(pk))) {
        const [ctrl] = vtxoScript.findLeaf(hex.encode(script));
        leaves.push({
          mode: "l1",
          script,
          scriptHex: hex.encode(script),
          pubkeysHex: keys,
          partyPubHex,
          csvSequence: parsedL1.csvSequence,
          controlBlockHex: hex.encode(btc.TaprootControlBlock.encode(ctrl)),
          leafHashHex: disputeLeafHashHex(script),
        });
      }
      continue;
    }

    if (!expectedSrv) continue;
    let parsedArk = null;
    try {
      parsedArk = parseOffchainDisputeLeaf(script, expectedSrv);
    } catch {
      continue;
    }
    const keys = parsedArk.pubkeysHex.slice(0, -1); // drop trailing server key
    const partyPubHex = keys.length === k + 1 && !quorum.has(keys[0]) ? keys.shift() : null;
    if (!partyPubHex || keys.length !== k || !keys.every((pk) => quorum.has(pk))) continue;
    const [ctrl] = vtxoScript.findLeaf(hex.encode(script));
    leaves.push({
      mode: "ark",
      script,
      scriptHex: hex.encode(script),
      pubkeysHex: keys,
      partyPubHex,
      serverPubHex: parsedArk.serverPubHex,
      ...(parsedArk.opensAt ? { opensAt: parsedArk.opensAt } : {}),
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
