// The watchtower bounty a position pays, and whether the watchtower will protect it.
//
// The contract reserves a bounty output for the watchtower that broadcasts its exit. Exit design
// draft 6, decision D9: the bounty is 1% of the pool (no upper cap), but at least what bringing the
// coin onchain costs at a high fee rate, so that a watchtower is paid for the work also when fees
// are high: three unroll steps and the refund package (`exitCostSats`). Where that floor would take
// more than 5% of the pool (a tenth of a position at 100% collateral), the contract keeps the bounty
// of before D9 (1%, at least 1,000 sats) and gets no offline promise: a watchtower takes it on only
// while fees are low. A contract without a bounty would have no refund at all (`buildContract`).
// Nostracle dispute protection is the same for all. The bounty comes out of both reserves, half
// each, and is paid only when a watchtower did put the coin onchain. The oracles and the watchtower
// allow up to the same maximum (`max_bounty_sats` in nostracle).
// Pure and DOM-free so it can be unit-tested in Node.

import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { secsLeft } from "./vtxo-refresh.js";

export const WATCHTOWER_MIN_BOUNTY_SATS = 1_000;

/**
 * The most transactions an exit of a contract coin may take for the watchtower to do it. At 1 sat/vB
 * a step costs about 400 sats, so the usual bounty and the loss our watchtower accepts
 * (`max_loss_sats = 600`) cover three. A coin from a batch takes one to three.
 */
export const WATCHTOWER_MAX_STEPS = 3;

/** True when an exit of this coin (see `contractCoins`) takes too many steps for the watchtower. */
export function tooDeepForWatchtower(coin) {
  return Number(coin?.steps || 0) > WATCHTOWER_MAX_STEPS;
}

/** Unspendable BIP-341 internal key of the bounty output (`nums_internal_key` in the watchtower). */
const NUMS_INTERNAL_KEY_HEX = "50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0";

/**
 * At most this many backup watchtowers per coin, next to the primary (draft 6: at least two
 * watchtowers). Each makes the bounty script a leaf larger.
 */
export const MAX_BACKUP_WATCHTOWERS = 2;
/** A backup may sweep the bounty this many blocks after the exit confirms: the primary first. */
export const BACKUP_CSV_BLOCKS = 4;

const isKey = (k) => /^[0-9a-f]{64}$/.test(k);

/**
 * The backup watchtowers of a contract whose primary is `primary`: valid, distinct x-only keys
 * other than the primary, the first `MAX_BACKUP_WATCHTOWERS`. None without a primary. The LP
 * applies the same rule to what the app sends, so both build the same bounty script.
 */
export function backupWatchtowers(primary, candidates) {
  const p = String(primary || "").trim().toLowerCase();
  if (!isKey(p) || !Array.isArray(candidates)) return [];
  const out = [];
  for (const c of candidates) {
    const k = String(c || "").trim().toLowerCase();
    if (isKey(k) && k !== p && !out.includes(k)) out.push(k);
    if (out.length === MAX_BACKUP_WATCHTOWERS) break;
  }
  return out;
}

/** The bounty spec of a watchtower package: the primary, its backups, and the CSV they wait. */
export function bountySpecFor(primary, backups, amountSats) {
  return {
    amount_sats: Number(amountSats),
    vout: 2,
    primary_pubkey: String(primary).toLowerCase(),
    backup_pubkeys: backupWatchtowers(primary, backups),
    backup_csv: BACKUP_CSV_BLOCKS,
  };
}

/**
 * The bounty output script of `spec`, the same as `BountyScript::compile` in the watchtower: a NUMS
 * internal key; the primary's leaf `<W1> CHECKSIG`; each backup's `<csv> CSV DROP <Wi> CHECKSIG`, in
 * a left-nested tree `[[[W1, W2], W3], ...]`. The watchtower test `bounty_scripts_match_the_app`
 * holds the same vectors as this file's test.
 */
export function bountyScriptOf(spec, network = btc.TEST_NETWORK) {
  const primaryLeaf = { script: btc.Script.encode([hex.decode(String(spec.primary_pubkey).toLowerCase()), "CHECKSIG"]) };
  const csv = Number(spec.backup_csv || BACKUP_CSV_BLOCKS);
  const leaves = [
    primaryLeaf,
    ...(spec.backup_pubkeys || []).map((pk) => ({
      script: btc.Script.encode([csv, "CHECKSEQUENCEVERIFY", "DROP", hex.decode(String(pk).toLowerCase()), "CHECKSIG"]),
    })),
  ];
  const tree = leaves.length === 1 ? primaryLeaf : leaves.reduce((acc, leaf) => [acc, leaf]);
  const p2tr = btc.p2tr(hex.decode(NUMS_INTERNAL_KEY_HEX), tree, network, true);
  return { pkScript: p2tr.script, pkScriptHex: hex.encode(p2tr.script), address: p2tr.address };
}

/**
 * The bounty scripts the app accepts in a refund the LP built for `primary` and the `backups` the
 * app sent: with those backups, or without any (an LP from before backups).
 */
export function acceptedBountyScripts(primary, backups) {
  const spec = (b) => ({ primary_pubkey: primary, backup_pubkeys: b, backup_csv: BACKUP_CSV_BLOCKS });
  return [...new Set([bountyScriptOf(spec(backupWatchtowers(primary, backups))).pkScriptHex, bountyScriptOf(spec([])).pkScriptHex])];
}

/** The fee rate the bounty floor is priced at on Bitcoin (D9)... */
export const MAINNET_FLOOR_SAT_VB = 20;
/** ...and on test networks (Mutinynet, signet, regtest), whose fees stay near 1 sat/vB. */
export const TEST_FLOOR_SAT_VB = 1;
let floorSatVb = TEST_FLOOR_SAT_VB;

/**
 * Set the fee rate of the bounty floor from the Arkade server's network. The LP and the app both
 * call this when they connect: they read the same server, so they compute the same bounty, which
 * each checks in the other's manifest and refund.
 */
export function setBountyNetwork(network) {
  const net = String(network || "").toLowerCase();
  floorSatVb = net === "bitcoin" || net === "mainnet" ? MAINNET_FLOOR_SAT_VB : TEST_FLOOR_SAT_VB;
  return floorSatVb;
}

/** The fee rate the bounty floor is priced at now. */
export function bountyFloorSatVb() {
  return floorSatVb;
}

// The vbytes the watchtower pays for (`service.rs` in the watchtower): each step is an unroll
// transaction of about 200 vB and the child of 165 vB that pays for both; the last, the refund
// (250 vB) and the sweep of the bounty (140 vB).
const STEP_VBYTES = 200 + 165;
const LAST_VBYTES = 250 + 140;

/** What bringing a coin onchain costs the watchtower at `satVb`: three steps and the refund package. */
export function exitCostSats(satVb = floorSatVb) {
  return Math.ceil((WATCHTOWER_MAX_STEPS * STEP_VBYTES + LAST_VBYTES) * satVb);
}

/** The largest share of the pool the floor may take: 1/20, 5%. */
const FLOOR_POOL_DIVISOR = 20n;

/** True when a pool of `totalCollateralSats` can carry the floor: its contract has the offline promise. */
export function poolCarriesFloor(totalCollateralSats) {
  return BigInt(exitCostSats()) * FLOOR_POOL_DIVISOR <= BigInt(totalCollateralSats || 0);
}

/**
 * Bounty sats reserved for a contract of `totalCollateralSats`: 1% of the pool, at least the floor
 * (`exitCostSats`): 29,700 sats at 20 sat/vB, from a pool of 594,000 sats on Bitcoin; 1,485 sats at
 * 1 sat/vB, from 29,700 sats on test networks. A smaller pool keeps the rule of before D9: 1%, at
 * least 1,000 sats; 600 sats from 2,500; none below that.
 */
export function bountyForCollateral(totalCollateralSats) {
  const total = BigInt(totalCollateralSats || 0);
  const onePercent = total / 100n;
  if (poolCarriesFloor(total)) {
    const floor = BigInt(exitCostSats());
    return onePercent > floor ? onePercent : floor;
  }
  if (total < 4_000n) return total >= 2_500n ? 600n : 0n;
  return onePercent < 1_000n ? 1_000n : onePercent;
}

/** True when a stored position's bounty pays for an exit at the high fee rate: the offline promise. */
export function offlinePromise(pos) {
  return positionBountySats(pos) >= exitCostSats();
}

/**
 * The bounty a stored position actually pays: the third output of its refund, which both parties
 * signed. Positions opened before D9 have the bounty of the rule of their day. Without a refund,
 * the bounty the rule gives now.
 */
export function positionBountySats(pos) {
  const raw = pos?.exitSuite?.refund?.tx_hex;
  if (raw) {
    try {
      const tx = btc.Transaction.fromRaw(hex.decode(String(raw).trim().toLowerCase()), {
        allowUnknownOutputs: true,
        allowUnknownInputs: true,
        disableScriptCheck: true,
      });
      return tx.outputsLength === 3 ? Number(tx.getOutput(2).amount) : 0;
    } catch {
      // fall through to the rule
    }
  }
  return Number(bountyForCollateral(pos?.totalCollateralSats));
}

const outpointOf = (pos) => `${pos?.vtxoTxid}:${Number(pos?.vtxoVout || 0)}`;

/** True when the watchtower confirmed the position's present coin: a roll or renewal makes a new one. */
export function watchtowerConfirmed(pos, watchtowerPubHex) {
  const w = pos?.watchtower;
  return w?.state === "registered" && w.outpoint === outpointOf(pos) && w.pubkey === String(watchtowerPubHex).toLowerCase();
}

/** Why the watchtower refused the present coin, or null. */
export function watchtowerRefusal(pos, watchtowerPubHex) {
  const w = pos?.watchtower;
  const same = w?.outpoint === outpointOf(pos) && w.pubkey === String(watchtowerPubHex).toLowerCase();
  return same && w.state === "rejected" ? w.reason || "no reason given" : null;
}

/** What to store after sending the package. */
export function watchtowerSent(pos, watchtowerPubHex, now = Date.now()) {
  const w = pos?.watchtower;
  const pubkey = String(watchtowerPubHex).toLowerCase();
  const again = w?.outpoint === outpointOf(pos) && w.pubkey === pubkey;
  return { outpoint: outpointOf(pos), pubkey, state: again && w.state === "registered" ? "registered" : "sent", at: now, tries: again ? (w.tries || 0) + 1 : 1 };
}

/** Send (again)? Right away for a new coin; then after 10 minutes, 20, 40, ... up to 6 hours. */
export function watchtowerSyncDue(pos, watchtowerPubHex, now = Date.now()) {
  if (watchtowerConfirmed(pos, watchtowerPubHex)) return false;
  const w = pos?.watchtower;
  if (!w || w.outpoint !== outpointOf(pos) || w.pubkey !== String(watchtowerPubHex).toLowerCase()) return true;
  const wait = w.state === "rejected" ? 6 * 3_600_000 : Math.min(600_000 * 2 ** Math.max(0, (w.tries || 1) - 1), 6 * 3_600_000);
  return now - Number(w.at || 0) >= wait;
}

/**
 * The watchtower's answer `msg` from `sender`, applied to the positions: the changed position, or
 * null when it is not about one of them, its present coin, or the watchtower it was sent to.
 */
export function applyWatchtowerReply(positions, msg, sender) {
  if (msg?.type !== "registered" && msg?.type !== "rejected") return null;
  const pos = positions[msg.package_id];
  const w = pos?.watchtower;
  if (!w || w.pubkey !== String(sender).toLowerCase() || w.outpoint !== outpointOf(pos) || msg.vtxo_outpoint !== w.outpoint) return null;
  if (w.state === "registered") return null; // an old refusal cannot undo it
  return {
    ...pos,
    watchtower: { ...w, state: msg.type, ...(msg.type === "rejected" ? { reason: String(msg.reason || "").slice(0, 200) } : {}) },
  };
}

/**
 * When a coin's batch expires, in unix seconds, for the watchtower: it puts the coin onchain before
 * that. Null when the indexer does not say; the watchtower then asks it itself.
 */
export function batchExpiresAt(coin) {
  const at = secsLeft(coin, 0);
  return at !== null && at > 0 ? Math.floor(at) : null;
}

/** The watchtower puts a coin onchain this long before its batch expires... */
export const WATCHTOWER_LEAD_SECS = 36 * 3_600;
/** ...but leaves the parties this long after the term to settle or roll offchain... */
const AFTER_TERM_SECS = 2 * 3_600;
/** ...unless less than this would be left. */
const LATEST_START_SECS = 22 * 3_600;

/**
 * From when a watchtower is paid for putting the coin of a v8 contract onchain, in unix seconds;
 * 0 when the expiry of the coin's batch is unknown. Both parties compute and sign it, so a
 * watchtower earns nothing by acting without need. A coin that was already old when the contract
 * opened keeps half of the time it had left. The same rule as `exit_start` in the watchtower.
 */
export function watchtowerStartAt({ expiresAt, endsAt, openedAt }) {
  const [expires, ends, opened] = [expiresAt, endsAt, openedAt].map((v) => Math.floor(Number(v || 0)));
  if (!(expires > opened)) return 0;
  const start = Math.max(expires - WATCHTOWER_LEAD_SECS, ends + AFTER_TERM_SECS);
  const half = opened + Math.floor((expires - opened) / 2);
  return Math.max(Math.min(start, expires - LATEST_START_SECS), half);
}

/** When a coin made offchain from `coins` expires: with the first of them; null when one is unknown. */
export function firstExpiry(coins) {
  const at = coins.map((c) => batchExpiresAt(c));
  return at.length && at.every(Boolean) ? Math.min(...at) : null;
}

const P2A_SCRIPT_HEX = "51024e73";

/**
 * Whether a dispute onchain must pay the watchtower of a v8 contract: yes when the watchtower's
 * wallet paid the fee of the transaction that put the coin onchain, and the median time of its block
 * is not before the contract's `watchtower_start_at` (a miner can date the block itself up to two
 * hours ahead). The oracles apply the same rule
 * (nostracle `chain.rs`) and refuse a transaction that does otherwise. That transaction pays no fee
 * itself: the child that spends its anchor, in the same block, does.
 * `get(path)` reads JSON from an esplora server and throws when it cannot.
 */
export async function watchtowerBountyDue(manifest, get) {
  if (!(Number(manifest?.manifest_version) >= 8) || !(Number(manifest.watchtower_bounty_sats) > 0)) return false;
  const low = (v) => String(v ?? "").trim().toLowerCase();
  const txid = low(manifest.vtxo_outpoint).split(":")[0];
  const parent = await get(`/tx/${txid}`);
  const vout = parent.vout.findIndex((o) => low(o.scriptpubkey) === P2A_SCRIPT_HEX);
  if (vout < 0) return false;
  const spend = await get(`/tx/${txid}/outspend/${vout}`);
  if (!spend.spent) return false;
  const child = await get(`/tx/${spend.txid}`);
  const paid =
    Boolean(parent.status?.confirmed && child.status?.confirmed) &&
    Number(child.status.block_height) === Number(parent.status.block_height) &&
    child.vin.some((i) => low(i.prevout?.scriptpubkey) === low(manifest.watchtower_fee_script_hex));
  if (!paid) return false;
  const block = await get(`/block/${parent.status.block_hash}`);
  if (!(Number(block?.mediantime) > 0)) throw new Error("the server does not give the median time of the coin's block");
  return Number(block.mediantime) >= Number(manifest.watchtower_start_at);
}

/** True when the watchtower accepts this position (its bounty meets the minimum). */
export function watchtowerCanProtect(pos, minBountySats = WATCHTOWER_MIN_BOUNTY_SATS) {
  return positionBountySats(pos) >= minBountySats;
}
