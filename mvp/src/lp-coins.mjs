// How the LP keeps its own coins, so that a forced exit stays affordable. Every position made from
// a coin adds steps to the exit of all later ones from it. Renewing (a batch) resets that, but is
// free only about a day after the last time. So a renewal also splits the coins, and each new
// position takes the one with the shortest chain.
// Pure, so it can be unit-tested.
import { isLiveCoin, outlivesTerm, pickCoin, secsLeft } from "../web/src/vtxo-refresh.js";

/** Renew (for free) once an exit of a coin would take more steps than this. */
export const LP_MAX_STEPS = 2;
/** Part of the total kept in one coin, for large positions. */
const BIG_PART = 0.5;
const SMALL_MIN = 30_000;
const SMALL_MAX_COUNT = 6;
export const MAX_COINS = SMALL_MAX_COUNT + 1;
/** The server's rule (2026-12): a coin with more than this left costs 0.2% to renew. */
const FREE_BELOW_SECS = 518_656;
const FEE_RATE = 0.002;

/** Split `total` sats: one big coin and some equal smaller ones. Adds up exactly. */
export function splitAmounts(total) {
  const n = Math.floor(Number(total));
  const rest = Math.floor(n * (1 - BIG_PART));
  const count = Math.min(SMALL_MAX_COUNT, Math.floor(rest / SMALL_MIN));
  if (count < 1) return [n];
  const small = Math.floor(rest / count);
  return [n - small * count, ...Array(count).fill(small)];
}

/** The `split` option of the SDK's renewVtxos. */
export const renewSplit = {
  maxOutputs: MAX_COINS,
  plan: ({ subtotal, outputFeeOn }) => {
    const amounts = splitAmounts(subtotal).map(BigInt);
    const fees = amounts.reduce((sum, a) => sum + BigInt(outputFeeOn?.(a) ?? 0n), 0n);
    amounts[0] -= fees;
    return amounts;
  },
};

/**
 * The coin for a new position of `minValue` sats: one that outlives the term, with the fewest exit
 * steps; the largest is kept for large positions. `coin.steps` is filled in by the caller. Falls
 * back to the usual choice, so it never finds nothing where that would.
 */
export function chooseCoin(coins, minValue, termSecs, nowSecs = Date.now() / 1000) {
  const fit = (coins || []).filter(
    (c) => isLiveCoin(c, nowSecs) && Number(c.value) >= Number(minValue) && outlivesTerm(c, termSecs, nowSecs)
  );
  if (fit.length === 0) return pickCoin(coins, minValue, nowSecs);
  const largest = (coins || []).reduce((a, b) => (Number(b.value) > Number(a?.value ?? -1) ? b : a), null);
  const choice = fit.length > 1 ? fit.filter((c) => c !== largest) : fit;
  return choice.sort((a, b) => Number(a.steps ?? 0) - Number(b.steps ?? 0) || Number(a.value) - Number(b.value))[0];
}

/**
 * The coin for a top-up of `minValue` sats. A user can leave that half done, which keeps the coin
 * locked: the smallest one that will do, before one with fewer steps (of those with few enough).
 */
export function chooseTopUpCoin(coins, minValue, termSecs, nowSecs = Date.now() / 1000) {
  const deep = (c) => (Number(c.steps ?? 0) > LP_MAX_STEPS ? 1 : 0);
  const fit = (coins || []).filter(
    (c) => isLiveCoin(c, nowSecs) && Number(c.value) >= Number(minValue) && outlivesTerm(c, termSecs, nowSecs)
  );
  return fit.sort((a, b) => deep(a) - deep(b) || Number(a.value) - Number(b.value))[0] || pickCoin(coins, minValue, nowSecs);
}

/** About what renewing all coins costs now; 0 once they are a day old. */
export function renewFee(coins, nowSecs = Date.now() / 1000) {
  return (coins || [])
    .filter((c) => isLiveCoin(c, nowSecs) && (secsLeft(c, nowSecs) ?? 0) > FREE_BELOW_SECS)
    .reduce((sum, c) => sum + Math.ceil(Number(c.value) * FEE_RATE), 0);
}

/**
 * The LP's coin for a strict (batch) open of `minValue` sats. The new contract coin is born in the
 * batch, so the coin need not outlive the term. One that is free to renew comes first (then the
 * LP pays no Arkade fee on its change), then the fewest exit steps, then the smallest.
 */
export function chooseStrictCoin(coins, minValue, nowSecs = Date.now() / 1000) {
  const fit = (coins || []).filter((c) => isLiveCoin(c, nowSecs) && !c.isSwept && Number(c.value) >= Number(minValue));
  const free = (c) => ((secsLeft(c, nowSecs) ?? Infinity) <= FREE_BELOW_SECS ? 0 : 1);
  return (
    fit.sort(
      (a, b) => free(a) - free(b) || Number(a.steps ?? 0) - Number(b.steps ?? 0) || Number(a.value) - Number(b.value)
    )[0] || null
  );
}
