/**
 * "Clean up Spending coins": renew all Spending coins in one Arkade batch, so they become one
 * coin with a short exit to L1. Each coin made offchain (sends, closes, the faucet) adds
 * transactions to its unilateral exit; every one of those is an L1 transaction to pay for.
 *
 * The batch renewal itself costs an Arkade fee (the server's intent fee) while a coin is fresh,
 * and is free once a coin has less than about 6 days left (FREE_REFRESH_SECS), i.e. about a day
 * after it was made. Pure, so it can be unit-tested in Node.
 */
import { EXIT_STEP_VBYTES } from "./l1-exit.js";
import { FREE_REFRESH_SECS, secsLeft } from "./vtxo-refresh.js";

/** L1 transactions a coin fresh from a batch takes to exit, when no settled coin shows it. */
export const FRESH_BATCH_STEPS = 2;

/** When renewing is free for every coin: the last coin's expiry minus FREE_REFRESH_SECS (s). */
export function freeFromSecs(coins) {
  let latest = null;
  for (const c of coins || []) {
    const left = secsLeft(c, 0); // seconds since the epoch at which the coin expires
    if (left === null) continue;
    latest = latest === null ? left : Math.max(latest, left);
  }
  return latest === null ? null : latest - FREE_REFRESH_SECS;
}

/**
 * The numbers the button shows.
 * `coins`: the live, free Spending coins; `stepsOf(coin)`: L1 transactions its exit takes;
 * `feeRate`: sat/vB on L1; `renewFeeSats`: the Arkade fee for renewing them all now.
 */
export function cleanupPlan({ coins, stepsOf, feeRate, renewFeeSats, nowSecs = Date.now() / 1000 }) {
  const list = (coins || []).filter((c) => Number(c?.value) > 0);
  const totalSats = list.reduce((s, c) => s + Number(c.value), 0);
  const rate = Math.max(1, Number(feeRate) || 1);
  const steps = list.map((c) => Math.max(1, Number(stepsOf(c)) || 1));
  const stepsNow = steps.reduce((s, n) => s + n, 0);
  // a settled coin shows how deep a coin of a batch sits; else a typical depth
  const settled = list.map((c, i) => (c.isPreconfirmed ? null : steps[i])).filter((n) => n !== null);
  const stepsAfter = list.length === 0 ? 0 : settled.length ? Math.min(...settled) : FRESH_BATCH_STEPS;
  const exitCostNow = Math.ceil(stepsNow * EXIT_STEP_VBYTES * rate);
  const exitCostAfter = Math.ceil(stepsAfter * EXIT_STEP_VBYTES * rate);
  const fee = Math.max(0, Math.round(Number(renewFeeSats) || 0));
  const freeAt = freeFromSecs(list);
  return {
    count: list.length,
    totalSats,
    feeRate: rate,
    stepsNow,
    stepsAfter,
    exitCostNow,
    exitCostAfter,
    savingSats: Math.max(0, exitCostNow - exitCostAfter),
    renewFeeSats: fee,
    freeFromSecs: freeAt,
    freeNow: fee === 0 || (freeAt !== null && freeAt <= nowSecs),
    // nothing to gain: one coin that already exits in as few steps as a new one would
    needed: list.length > 1 || stepsNow > stepsAfter,
  };
}

/** "in 3 h", "in 2 days" or "now". */
export function inHowLong(atSecs, nowSecs = Date.now() / 1000) {
  const s = Number(atSecs) - nowSecs;
  if (!(s > 60)) return "now";
  if (s < 3600) return `in ${Math.ceil(s / 60)} min`;
  if (s < 2 * 86_400) return `in ${Math.ceil(s / 3600)} h`;
  return `in ${Math.round(s / 86_400)} days`;
}

/** What the Arkade batch is doing, for the status line. */
export function batchEventText(evt) {
  switch (String(evt?.type || "")) {
    case "stream_started":
      return "Registered with Arkade; waiting for the next batch…";
    case "batch_started":
      return "An Arkade batch started; joining it…";
    case "tree_signing_started":
    case "tree_nonces":
    case "tree_tx":
    case "tree_signature":
      return "Signing the new coin in the Arkade batch…";
    case "batch_finalization":
      return "The Arkade batch is being finalized…";
    case "batch_finalized":
      return "The Arkade batch is final.";
    case "batch_failed":
      return "The Arkade batch failed; Arkade tries again with the next one…";
    default:
      return null;
  }
}
