// The watchtower bounty a position pays, and whether the watchtower will protect it.
//
// The contract reserves a bounty output for the watchtower that broadcasts its exit: 1% of the
// total collateral, at least 1,000 and at most 20,000 sats. The exit has many steps, each of which
// costs a fee, and the watchtower does not exit at a loss. The oracles allow the same maximum. The watchtower refuses packages whose bounty is below its configured
// minimum (1,000 sats on the default deployment), so smaller positions are not registered:
// the app shows them as unprotected by the watchtower instead of retrying forever. Their
// Nostracle dispute protection is unaffected.
// Pure and DOM-free so it can be unit-tested in Node.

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

/** Bounty sats reserved for a contract of `totalCollateralSats` (0 when it is too small). */
export function bountyForCollateral(totalCollateralSats) {
  const total = BigInt(totalCollateralSats || 0);
  if (total < 4_000n) return total >= 2_500n ? 600n : 0n;
  const onePercent = total / 100n;
  return onePercent < 1_000n ? 1_000n : onePercent > 20_000n ? 20_000n : onePercent;
}

/** The bounty a stored position actually pays, from its collateral. */
export function positionBountySats(pos) {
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

/**
 * What to store after sending the package. `alertAt`: when the address for warnings in it was set
 * (0 without one).
 */
export function watchtowerSent(pos, watchtowerPubHex, now = Date.now(), alertAt = 0) {
  const w = pos?.watchtower;
  const pubkey = String(watchtowerPubHex).toLowerCase();
  const again = w?.outpoint === outpointOf(pos) && w.pubkey === pubkey;
  const sameAlert = (w?.alertAt || 0) === alertAt;
  return {
    outpoint: outpointOf(pos),
    pubkey,
    state: again && w.state === "registered" ? "registered" : "sent",
    at: now,
    tries: again && sameAlert ? (w.tries || 0) + 1 : 1,
    ...(alertAt ? { alertAt } : {}),
    // the watchtower has the coin, but not yet this address
    ...(again && w.state === "registered" && (!sameAlert || w.alertPending) ? { alertPending: true } : {}),
  };
}

/** Send (again)? Right away for a new coin; then after 10 minutes, 20, 40, ... up to 6 hours. */
export function watchtowerSyncDue(pos, watchtowerPubHex, now = Date.now(), alertAt = 0) {
  const w = pos?.watchtower;
  if (watchtowerConfirmed(pos, watchtowerPubHex)) {
    if ((w.alertAt || 0) !== alertAt) return true;
    if (!w.alertPending) return false;
  }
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
  if (w.state === "registered") {
    if (!w.alertPending || msg.type !== "registered") return null; // an old refusal cannot undo it
    const { alertPending, ...rest } = w;
    return { ...pos, watchtower: rest };
  }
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
