// When to renew Arkade coins through a batch, and which coins to open a contract with. Shared by
// the wallet and the LP.
//
// A batch lives 7 days; a coin made offchain inherits what is left of its oldest input, and so
// does a contract opened with it. After that the operator may sweep the coin. Each offchain step
// also adds transactions to a unilateral exit. Renewing gives 7 new days and a short chain; it is
// free once less than about 6 days are left.
// Uses the coin fields of the SDK (`expiresAt`, `isSwept`, `isUnrolled`, `isSpent`,
// `isPreconfirmed`). Pure, so it can be unit-tested in Node.

const DAY = 86_400;
/** Renew when a coin has less than this left... */
export const REFRESH_SECS = 5 * DAY;
/** ...taking along every coin that renews for free (the server's limit is 518,656 s). */
export const FREE_REFRESH_SECS = 6 * DAY;
/** Renew earlier when an exit would take more transactions than this. */
export const REFRESH_MAX_HOPS = 6;
/** A contract should outlive its term by this much, to leave time for a forced exit. */
export const CONTRACT_MARGIN_SECS = DAY;
/**
 * A term that locks the long side (v9) lasts longer than any coin: its coin is renewed on the way,
 * and the watchtower puts it onchain when the other side does not renew. Its coin must have this
 * much left, so that there is time to renew before the watchtower steps in (22 h before expiry).
 */
export const LOCKED_COIN_SECS = 3 * DAY;

/** Seconds until the coin's batch expires; null when the coin does not say. */
export function secsLeft(coin, nowSecs = Date.now() / 1000) {
  const at = coin?.expiresAt;
  if (at === undefined || at === null || at === "") return null;
  const ms = at instanceof Date ? at.getTime() : typeof at === "number" ? at : Date.parse(at);
  return Number.isFinite(ms) ? ms / 1000 - nowSecs : null;
}

/** Spendable in an offchain transaction now. */
export function isLiveCoin(coin, nowSecs) {
  if (!coin || coin.isSpent || coin.isSwept || coin.isUnrolled) return false;
  const left = secsLeft(coin, nowSecs);
  return left === null || left > 0;
}

/**
 * Whether to renew now: { reason, thresholdSeconds } for `renewVtxos`, or null. Coins renewed
 * within the last day are not free yet and are left alone, also when their chain is long.
 */
export function refreshPlan(coins, { maxHops = 0, nowSecs } = {}) {
  const left = (coins || [])
    .filter((c) => !c?.isSpent && !c?.isUnrolled)
    .map((c) => secsLeft(c, nowSecs))
    .filter((s) => s !== null && s < FREE_REFRESH_SECS);
  if (left.length === 0) return null;
  const least = Math.min(...left);
  if (least < REFRESH_SECS) {
    return { reason: `coins expire in ${Math.max(0, least / DAY).toFixed(1)} days`, thresholdSeconds: FREE_REFRESH_SECS };
  }
  if (maxHops > REFRESH_MAX_HOPS) {
    return { reason: `${maxHops} transactions to exit`, thresholdSeconds: FREE_REFRESH_SECS };
  }
  return null;
}

/** Best coin first: the longest life (to the hour), then the largest. */
export function byLifeThenValue(nowSecs = Date.now() / 1000) {
  const hours = (c) => {
    const s = secsLeft(c, nowSecs);
    return s === null ? 0 : Math.floor(s / 3600);
  };
  return (a, b) => hours(b) - hours(a) || Number(b.value) - Number(a.value);
}

/** The best live coin of at least `minValue`, or null. */
export function pickCoin(coins, minValue, nowSecs = Date.now() / 1000) {
  return (
    (coins || [])
      .filter((c) => isLiveCoin(c, nowSecs) && Number(c.value) >= Number(minValue))
      .sort(byLifeThenValue(nowSecs))[0] || null
  );
}

/** The part of a contract's term (a quote, or { termSecs, longLock }) that its first coin must outlive. */
export function coinTermSecs({ termSecs, longLock = false }) {
  const term = Number(termSecs || DAY);
  return longLock ? Math.min(term, LOCKED_COIN_SECS - CONTRACT_MARGIN_SECS) : term;
}

/** True when a contract opened with this coin lasts its term (see `coinTermSecs`) plus a margin. */
export function outlivesTerm(coin, termSecs, nowSecs) {
  const left = secsLeft(coin, nowSecs);
  return left === null || left >= Number(termSecs || DAY) + CONTRACT_MARGIN_SECS;
}

/** The longest exit chain among a few coins, in transactions. */
export async function chainHops(indexer, coins, sample = 3) {
  let max = 0;
  for (const c of (coins || []).filter((c) => c?.isPreconfirmed).slice(0, sample)) {
    try {
      const r = await indexer.getVtxoChain({ txid: c.txid, vout: c.vout });
      const chain = r?.txs?.length ? r.txs : r?.chain || [];
      // a transaction that several branches share is listed more than once
      const steps = chain.filter((t) => !String(t.type).toLowerCase().includes("commitment") && t.type !== 1);
      max = Math.max(max, new Set(steps.map((t, i) => t.txid ?? i)).size);
    } catch {}
  }
  return max;
}
