/**
 * Finishing a two-step close or roll late. Its amounts were priced at step 1; finishing it later
 * at that price moves value from one party to the other when the price moved since. Both must
 * sign (the user its checkpoint, the LP its half), so each decides for itself: it refuses when
 * the move costs it more than its own limit. A refusal leaves the coin locked until the LP's
 * onchain exit, as when nobody finishes it.
 *
 * Within STALE_FINISH_AFTER_MS of step 1 the price is not checked: that is the normal step 2.
 */

export const STALE_FINISH_AFTER_MS = 10 * 60_000;
export const DEFAULT_STALE_FINISH_MAX_LOSS_BPS = 50;
export const MAX_STALE_FINISH_MAX_LOSS_BPS = 200;

/** A limit in basis points, whole, between 0 (never finish late) and the maximum. */
export function normalizeStaleFinishBps(bps, fallback = DEFAULT_STALE_FINISH_MAX_LOSS_BPS) {
  const n = Number(bps);
  if (bps === undefined || bps === null || bps === "" || !Number.isFinite(n)) return fallback;
  return Math.min(MAX_STALE_FINISH_MAX_LOSS_BPS, Math.max(0, Math.round(n)));
}

/**
 * What finishing at `agreedSpot` instead of `nowSpot` costs `party` ("user" or "lp"), in basis
 * points of the price; 0 when it gains. `userSide` is the user's side: a short user holds the
 * stable side, so an old price below today's pays it too many sats and costs the LP; for a long
 * user it is the other way round. Infinity without two usable prices.
 */
export function staleFinishLossBps(party, userSide, agreedSpot, nowSpot) {
  const a = Number(agreedSpot);
  const b = Number(nowSpot);
  if (!(a > 0) || !(b > 0)) return Infinity;
  const moveBps = ((b - a) / a) * 10_000;
  const lpLoses = userSide === "long" ? -moveBps : moveBps;
  const loss = party === "lp" ? lpLoses : -lpLoses;
  return Math.max(0, loss);
}

/** Null when `party` may finish; otherwise the reason it refuses. */
export function staleFinishRefusal({ party, userSide, agreedSpot, nowSpot, maxLossBps, what = "step" }) {
  const loss = staleFinishLossBps(party, userSide, agreedSpot, nowSpot);
  if (loss <= Number(maxLossBps)) return null;
  const who = party === "lp" ? "the LP" : "you";
  return Number.isFinite(loss)
    ? `the price moved ${(loss / 100).toFixed(2)}% against ${who} since this ${what} was priced (limit ${(Number(maxLossBps) / 100).toFixed(2)}%); it is not finished`
    : `no usable price to check this late ${what} against; it is not finished`;
}

// The user's own limit, kept in this browser
const LS_STALE_FINISH = "p2pfiat_stale_finish_max_loss_bps";

export function loadStaleFinishMaxLossBps(storage = globalThis.localStorage) {
  try {
    return normalizeStaleFinishBps(storage?.getItem(LS_STALE_FINISH));
  } catch {
    return DEFAULT_STALE_FINISH_MAX_LOSS_BPS;
  }
}

export function saveStaleFinishMaxLossBps(bps, storage = globalThis.localStorage) {
  const clean = normalizeStaleFinishBps(bps);
  try {
    storage?.setItem(LS_STALE_FINISH, String(clean));
  } catch {}
  return clean;
}
