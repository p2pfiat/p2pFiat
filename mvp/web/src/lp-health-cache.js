// Non-blocking stale-while-revalidate cache and LP status pill resolution.
// Shared between Node LP (`mvp/src/lp.mjs`) and Web App (`mvp/web/src/main.js`).

/**
 * Stale-while-revalidate async cache whose `getNonBlocking()` always returns immediately.
 * Never throws when a background refresh fails if a previous value is cached (and returns
 * `null` cleanly from `refreshNow()` if no value exists and the fetcher fails). When
 * `accept` is provided, results for which `accept(val)` is falsy are returned by `refreshNow()`
 * without overwriting a previously cached accepted value.
 */
export function createWarmCache({ fetcher, ttlMs = 15_000, now = Date.now, accept = null }) {
  let cachedValue = null;
  let hasCached = false;
  let cachedAt = 0;
  let inFlight = null;

  const isAccepted = (val) => !accept || Boolean(accept(val));

  const refreshNow = () => {
    if (inFlight) return inFlight;
    let p;
    try {
      p = Promise.resolve(fetcher());
    } catch (err) {
      p = Promise.reject(err);
    }
    inFlight = p
      .then(
        (val) => {
          if (isAccepted(val)) {
            cachedValue = val;
            hasCached = true;
            cachedAt = now();
          }
          return val;
        },
        () => (hasCached ? cachedValue : null)
      )
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };

  const getNonBlocking = () => {
    if (!hasCached || now() - cachedAt >= ttlMs) {
      refreshNow().catch(() => {});
    }
    return hasCached ? cachedValue : null;
  };

  const peek = () => (hasCached ? cachedValue : null);

  /** How old the cached value is in ms, or null when nothing is cached. */
  const ageMs = () => (hasCached ? Math.max(0, now() - cachedAt) : null);

  const getFresh = (maxAgeMs = ttlMs) =>
    hasCached && now() - cachedAt <= maxAgeMs ? cachedValue : null;

  // Refreshes, then returns the cached value only if it is at most `maxAgeMs` old. Unlike
  // `refreshNow()`, a failed fetch never yields an old cached value.
  const refreshFresh = async (maxAgeMs = ttlMs) => {
    await refreshNow();
    return getFresh(maxAgeMs);
  };

  const prime = (val) => {
    if (!isAccepted(val)) return;
    cachedValue = val;
    hasCached = true;
    cachedAt = now();
  };

  return { getNonBlocking, refreshNow, peek, prime, getFresh, refreshFresh, ageMs };
}

/**
 * Keep `caches` warm only while someone uses them. `touch()` marks demand: from then on the caches
 * are checked every `intervalMs` and those older than their TTL refreshed, so a request that
 * cannot fetch at that moment still finds a recent value. `idleMs` after the last `touch()` the
 * checks stop, so an unused LP fetches nothing extra.
 */
export function createDemandWarmer(
  caches,
  { intervalMs, idleMs, now = Date.now, setIntervalFn = setInterval, clearIntervalFn = clearInterval }
) {
  let lastDemand = -Infinity;
  let timer = null;
  const stop = () => {
    if (timer !== null) clearIntervalFn(timer);
    timer = null;
  };
  const tick = () => {
    if (now() - lastDemand > idleMs) return stop();
    for (const c of caches) c.getNonBlocking();
  };
  const touch = () => {
    lastDemand = now();
    if (timer !== null) return;
    tick();
    timer = setIntervalFn(tick, intervalMs);
    timer?.unref?.();
  };
  return { touch, stop, active: () => timer !== null };
}

/**
 * What a failed LP health check says about the LP: "unknown" when this device reached no Nostr
 * relay (the request never left, so the LP may be fine), else "offline".
 */
export function lpHealthFailureVerdict(err) {
  return err?.code === "NIP17_NO_RELAY" ? "unknown" : "offline";
}

/**
 * True when `spot` (a `fetchBtcSpot` result) has at least `minSources` sources. A warm cache that
 * has not answered yet holds `null`: that is no price, not an error.
 */
export function spotHasPrice(spot, minSources) {
  return Number(spot?.sources || 0) >= minSources;
}

/**
 * Pure resolver for `#lp-status` pill text, CSS class, and boolean reachability.
 * Treats an LP as online immediately upon receiving a live Nostr orderbook offer or a
 * `/health` response even when BTC spot feeds are still warming up / unaligned.
 */
export function resolveLpStatusPill({
  selected,
  health = null,
  orderBookHasOffer = false,
  lpOnlineEntry = null,
  checking = false,
  fallbackText = "No LP yet",
} = {}) {
  if (!selected?.url && !selected?.pubkey) {
    return { text: fallbackText, cls: "pill muted-pill", online: null };
  }
  const name = selected.lpName || "LP";
  const nip17 = selected.preferNip17 ? " (NIP-17)" : "";

  if (health && health.ok !== false) {
    const sats = Number(health.arkBalance?.available || 0).toLocaleString();
    const warming = !health.spotUsd && !health.spotEur ? " · spot warming…" : "";
    return {
      text: `${health.lpName || name}${nip17}: ${sats} sats${warming}`,
      cls: "pill ok",
      online: true,
    };
  }

  if (lpOnlineEntry?.online === true) {
    return {
      text: `${name}${nip17} online`,
      cls: "pill ok",
      online: true,
    };
  }

  // A failed /health beats an offer: the offer only says the LP published once, not that it
  // answers now. While a new check runs, an offer may still show the LP as reachable.
  if (lpOnlineEntry?.online === false && !checking) {
    return {
      text: `${name} offline`,
      cls: "pill err",
      online: false,
    };
  }

  if (orderBookHasOffer) {
    return {
      text: `${name}${checking ? " (checking…)" : " (live offer)"}`,
      cls: "pill ok",
      online: true,
    };
  }

  if (lpOnlineEntry?.online === false) {
    return {
      text: `${name} offline`,
      cls: "pill err",
      online: false,
    };
  }

  return {
    text: `${name} checking…`,
    cls: "pill muted-pill",
    online: null,
  };
}
