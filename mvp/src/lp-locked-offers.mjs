// What the LP offers for the terms that lock the long side (manifest v9): the same terms as orders
// between users, at the market rate of each term. The short pays the long an opening fee for being
// locked: half of the yield, as the app suggests to a user who has no competing orders.

import { aprToBpsPerDay, fairFeeBps, roundRate } from "../web/src/make-order.js";
import { loadTodayCurve, rateAt } from "../web/src/market-curve.js";
import { LOCKED_TERM_DAYS } from "../web/src/p2p-open.js";

const DAY = 86_400;
const MAX_APR = 20; // the market is never far from this; an answer beyond it is an error
const REFRESH_MS = 15 * 60_000;
const RETRY_MS = 2 * 60_000;
/** Without a newer market rate the LP stops offering locked terms after this long. */
const MAX_AGE_MS = 24 * 3_600_000;

/** One offer per term: { termSecs, fundingRateBpsPerDay (what the short gets), lockFeeBps (from short to long) }. */
export function lockedOffersFrom(curve) {
  if (!curve?.length) return [];
  return LOCKED_TERM_DAYS.map((days) => {
    const apr = roundRate(Math.max(-MAX_APR, Math.min(MAX_APR, rateAt(curve, days).apr)));
    return { termSecs: days * DAY, fundingRateBpsPerDay: aprToBpsPerDay(apr) + 0, lockFeeBps: fairFeeBps(apr, days) };
  });
}

/** Keeps the offers up to date with the market: `refresh()` before publishing, `current()` for a quote. */
export function createLockedOffers({ loadCurve = loadTodayCurve, now = Date.now, log = console.warn } = {}) {
  let offers = [];
  let loadedAt = 0;
  let nextTry = 0;
  let loading = null;
  const current = () => (now() - loadedAt <= MAX_AGE_MS ? offers : []);
  return {
    current,
    async refresh() {
      if (now() >= nextTry) {
        loading ??= (async () => {
          const next = lockedOffersFrom(await loadCurve().catch(() => null));
          if (next.length) [offers, loadedAt] = [next, now()];
          else log(`  Locked terms   : no market rate from Deribit; ${current().length ? "keeping the last one" : "not offered now"}`);
          nextTry = now() + (next.length ? REFRESH_MS : RETRY_MS);
        })().finally(() => (loading = null));
        await loading;
      }
      return current();
    },
  };
}
