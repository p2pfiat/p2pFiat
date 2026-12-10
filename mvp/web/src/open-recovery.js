/**
 * Making "open a position" survive a slow LP and a Spending balance split over small coins:
 * - `open/propose` is asked again, with a new quote, when the LP did not answer in time or could
 *   not answer right now (no fresh price, renewing its coins, the quote ran out meanwhile);
 * - when no single coin is big enough but together they are, they are combined first;
 * - when the big coin is only in use by another transaction in progress, the open waits for it.
 */

/** How often `open/propose` is tried, and how long to wait before the next try. */
export const OPEN_TRIES = 3;
export const OPEN_RETRY_MS = 5_000;

/** How long to wait for a coin in use by another transaction in progress, and how often to look. */
export const OPEN_COIN_WAIT_MS = 60_000;
export const OPEN_COIN_POLL_MS = 5_000;

/** Combining coins sends a little more than needed, so a new quote a moment later still fits. */
export const COMBINE_MARGIN = 1.003;

/**
 * True when asking the LP again (with a new quote) may work: it did not answer in time, or it
 * could not answer right now. A price disagreement or a refusal is not retried.
 */
export function isRetryableOpenError(err) {
  if (err?.spotMismatch || err?.noIndependentSpot) return false;
  return /timeout|timed out|no reliable BTC\/[A-Z]{3} price|renewing its coins|quote expired|unknown quoteId/i.test(
    String(err?.message || err || "")
  );
}

/**
 * What to do to get one coin of at least `need` sats for an open.
 * `coins`: the wallet's live coins; `isReserved(coin)`: in use by another transaction in progress.
 * Returns `{ action, need, freeSum, freeCount, allSum, largestFree }` with action:
 * - "use": a free coin is big enough;
 * - "combine": no free coin is, but the free coins together are;
 * - "wait": only together with coins in use is there enough: wait for those;
 * - "short": not enough in Spending at all.
 */
export function planOpenCoin(coins, need, isReserved = () => false) {
  const n = Number(need);
  const live = (coins || []).filter((c) => Number(c?.value) > 0);
  const free = live.filter((c) => !isReserved(c));
  const freeSum = free.reduce((s, c) => s + Number(c.value), 0);
  const allSum = live.reduce((s, c) => s + Number(c.value), 0);
  const largestFree = free.reduce((m, c) => Math.max(m, Number(c.value)), 0);
  const base = { need: n, freeSum, freeCount: free.length, allSum, largestFree };
  if (largestFree >= n) return { action: "use", ...base };
  if (freeSum >= n) return { action: "combine", ...base };
  if (allSum >= n) return { action: "wait", ...base };
  return { action: "short", ...base };
}

/** How much to send to oneself when combining coins: a little margin, never more than there is. */
export function combineAmount(need, freeSum) {
  return Math.min(Number(freeSum), Math.ceil(Number(need) * COMBINE_MARGIN));
}

/** The message when Spending does not hold enough for the open at all. */
export function notEnoughText(plan) {
  return `Not enough bitcoin in Spending for this position: it needs ${plan.need.toLocaleString("en-US")} sats, you have ${plan.allSum.toLocaleString("en-US")} sats. Add bitcoin to Spending or lock a smaller amount.`;
}
