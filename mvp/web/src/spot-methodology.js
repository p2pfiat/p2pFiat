/**
 * Shared BTC/fiat spot-price methodology used by both the LP (`mvp/src/crypto.mjs`)
 * and the Web App (`mvp/web/src/autoroll.js`, `live-spot.js`, `main.js`).
 *
 * Keeps zero DOM and zero Node-only imports so both browser bundles and Node LP/tests
 * can share identical feeds, 3-feed EUR/USD FX cross-conversion, and outlier filtering.
 */

export const MIN_VALID_BTC_SPOT = 1_000;
export const SPOT_OUTLIER_MAX_DEV = 0.05; // drop >5% outlier readings when >=3 exist
export const FX_OUTLIER_MAX_DEV = 0.01; // 1% max spread on EUR/USD cross-rate feeds
export const MIN_FX_FEEDS = 3;
export const DEFAULT_SOFT_TIMEOUT_MS = 1_200; // drop slow stragglers once fast feeds arrive
export const DEFAULT_QUORUM_GRACE_MS = 250; // extra window after quorum before dropping stragglers

export const DIA_BTC_USD_URL =
  "https://api.diadata.org/v1/assetQuotation/Bitcoin/0x0000000000000000000000000000000000000000";

function normCur(cur) {
  return String(cur || "USD").trim().toUpperCase();
}

/** Arithmetic median of positive finite numbers (0 when empty). */
export function medianOf(values) {
  const xs = (Array.isArray(values) ? values : [])
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (xs.length === 0) return 0;
  const mid = Math.floor(xs.length / 2);
  return xs.length % 2 === 1 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

/**
 * Filter BTC spot outliers deviating by more than `maxDev` (default 5%) from the raw median
 * when at least 3 positive readings are available, provided at least 2 readings survive.
 */
export function filterSpotOutliers(values, maxDev = SPOT_OUTLIER_MAX_DEV) {
  const xs = (Array.isArray(values) ? values : [])
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (xs.length < 3) return xs;
  const m = medianOf(xs);
  const kept = xs.filter((x) => Math.abs(x - m) / m <= maxDev);
  return kept.length >= 2 ? kept : xs;
}

/**
 * The Nostracles' price rule (nostracle `price::aggregate` with the live config): at least
 * `minSources` quotes, drop those more than `maxDeviation` from their median, at least
 * `minAgreeing` left, and the median of those.
 */
export const NOSTRACLE_PRICE_RULE = { minSources: 3, minAgreeing: 3, maxDeviation: 0.01 };

/** The Nostracles' exchanges a browser can reach. Bitfinex sends no CORS headers; Bitvavo is no Nostracle source. */
export const NOSTRACLE_EXCHANGES = ["Kraken", "Bitstamp", "Coinbase", "DIA"];

/** `{ price, kept }` by the Nostracles' rule, or null when it cannot be computed. */
export function nostracleMedian(values, rule = NOSTRACLE_PRICE_RULE) {
  const xs = (Array.isArray(values) ? values : [])
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (xs.length < rule.minSources) return null;
  const m = medianOf(xs);
  const kept = xs.filter((x) => Math.abs(x - m) / m <= rule.maxDeviation);
  if (kept.length < rule.minAgreeing) return null;
  return { price: medianOf(kept), kept };
}

/** Aggregate positive spot readings using outlier rejection + median. */
export function aggregateSpotPrices(
  values,
  { filterOutliers = true, maxDev = SPOT_OUTLIER_MAX_DEV } = {}
) {
  const xs = (Array.isArray(values) ? values : [])
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  const kept = filterOutliers ? filterSpotOutliers(xs, maxDev) : xs;
  return {
    price: medianOf(kept),
    kept,
    droppedCount: xs.length - kept.length,
  };
}

/**
 * Median USD-per-EUR cross rate (~1.08). Needs at least 3 FX feeds agreeing within 1%
 * (outliers dropped, then at least 3 must survive); otherwise returns null.
 */
export function usdPerEurRate(rates) {
  const xs = (Array.isArray(rates) ? rates : [])
    .filter((v) => Number.isFinite(v) && v > 0.5 && v < 5)
    .sort((a, b) => a - b);
  if (xs.length < MIN_FX_FEEDS) return null;
  const m = medianOf(xs);
  const kept = xs.filter((x) => Math.abs(x - m) / m <= FX_OUTLIER_MAX_DEV);
  if (kept.length < MIN_FX_FEEDS) return null;
  return medianOf(kept);
}

/**
 * Direct spot feeds shared across LP and Web App.
 * Coinbase and Kraken are kept first for backwards compatibility with destructuring callers.
 * `browserCors` marks which currency endpoints send CORS headers usable from browser origins.
 */
export const DIRECT_SPOT_FEEDS = [
  {
    name: "Coinbase",
    url: (cur) => `https://api.coinbase.com/v2/prices/BTC-${normCur(cur)}/spot`,
    browserCors: { USD: true, EUR: true },
    parse: (j) => Number(j?.data?.amount),
  },
  {
    name: "Kraken",
    url: (cur) => `https://api.kraken.com/0/public/Ticker?pair=XBT${normCur(cur)}`,
    browserCors: { USD: true, EUR: true },
    parse: (j, cur) => {
      const c = normCur(cur);
      const res = j?.result;
      if (!res || typeof res !== "object") return NaN;
      const entry = res[`XXBTZ${c}`] || Object.values(res)[0];
      return Number(entry?.c?.[0]);
    },
  },
  {
    // Bitstamp allows browser CORS on btcusd (`Access-Control-Allow-Origin: *`); btceur only now and then.
    name: "Bitstamp",
    url: (cur) => `https://www.bitstamp.net/api/v2/ticker/btc${normCur(cur).toLowerCase()}/`,
    browserCors: { USD: true, EUR: false },
    parse: (j) => Number(j?.last),
  },
  {
    // Bitvavo serves BTC-EUR with `Access-Control-Allow-Origin: *`.
    name: "Bitvavo",
    url: (cur) => (normCur(cur) === "EUR" ? "https://api.bitvavo.com/v2/ticker/price?market=BTC-EUR" : null),
    browserCors: { USD: false, EUR: true },
    parse: (j) => Number(j?.price),
  },
  {
    // DIA quotes BTC in USD only (`Access-Control-Allow-Origin: *`). For EUR it joins via FX cross-rate.
    name: "DIA",
    url: (cur) => (normCur(cur) === "USD" ? DIA_BTC_USD_URL : null),
    browserCors: { USD: true, EUR: false },
    parse: (j) => Number(j?.Price),
  },
];

/** Browser-safe view of `DIRECT_SPOT_FEEDS`: `url(cur)` returns `null` when that pair lacks CORS. */
export const PUBLIC_SPOT_FEEDS = DIRECT_SPOT_FEEDS.map((f) => ({
  name: f.name,
  url: (cur) => (f.browserCors?.[normCur(cur)] ? f.url(cur) : null),
  parse: f.parse,
}));

/** Direct spot feeds available for `currency` (`browserOnly: true` excludes non-CORS endpoints). */
export function directSpotFeedsFor(currency = "USD", { browserOnly = false } = {}) {
  const cur = normCur(currency);
  return DIRECT_SPOT_FEEDS.filter((f) => f.url(cur) && (!browserOnly || f.browserCors?.[cur] === true));
}

/** Browser-accessible direct public spot feeds for `currency`. */
export function spotFeedsFor(currency = "USD") {
  const cur = normCur(currency);
  return PUBLIC_SPOT_FEEDS.filter((f) => f.url(cur));
}

/** Parse a feed JSON response into a positive spot price, or 0 when unusable. */
export function parseFeedSpot(feed, json, currency = "USD") {
  try {
    const v = feed.parse(json, normCur(currency));
    return Number.isFinite(v) && v > 0 ? v : 0;
  } catch {
    return 0;
  }
}

/** Direct EUR/USD FX feeds (all browser-CORS compatible) used to convert DIA USD -> EUR. */
export const EUR_USD_FX_FEEDS = [
  {
    name: "Kraken",
    url: "https://api.kraken.com/0/public/Ticker?pair=ZEURZUSD",
    parse: (j) => {
      const entry = j?.result?.ZEURZUSD || (j?.result && typeof j.result === "object" ? Object.values(j.result)[0] : null);
      return Number(entry?.c?.[0]);
    },
  },
  {
    name: "Coinbase",
    url: "https://api.coinbase.com/v2/prices/EUR-USD/spot",
    parse: (j) => Number(j?.data?.amount),
  },
  {
    name: "Bitstamp",
    url: "https://www.bitstamp.net/api/v2/ticker/eurusd/",
    parse: (j) => Number(j?.last),
  },
];

async function fetchJsonSafe(fetchFn, url, timeoutMs, batchSignal = null) {
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  const onBatchAbort = () => {
    try {
      ctrl?.abort();
    } catch {}
  };
  if (ctrl && batchSignal) {
    if (batchSignal.aborted) ctrl.abort();
    else batchSignal.addEventListener("abort", onBatchAbort, { once: true });
  }
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetchFn(url, ctrl ? { signal: ctrl.signal } : undefined);
    if (!res || res.ok === false) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    if (batchSignal) batchSignal.removeEventListener?.("abort", onBatchAbort);
  }
}

/**
 * Concurrently fetch direct BTC spot feeds + (for EUR) DIA USD cross-converted via the
 * 3-feed EUR/USD median rate, dropping slow straggler feeds early once fast feeds answer,
 * then aggregate with outlier filtering + median.
 */
export async function fetchSpotReadings(
  currency = "USD",
  {
    browserOnly = false,
    fetchFn = fetch,
    timeoutMs = 8_000,
    softTimeoutMs = DEFAULT_SOFT_TIMEOUT_MS,
    quorumCount = 3,
    quorumGraceMs = DEFAULT_QUORUM_GRACE_MS,
    // After the soft timeout, stop early only once this many feeds answered. The LP needs
    // 2 sources for a price, so stopping at 1 would turn a slow second feed into "no price".
    minEarlyReadings = 2,
    minPrice = MIN_VALID_BTC_SPOT,
    filterOutliers = true,
    onReading = null,
  } = {}
) {
  const cur = normCur(currency);
  const directFeeds = directSpotFeedsFor(cur, { browserOnly });
  const readings = [];
  const batchCtrl = typeof AbortController !== "undefined" ? new AbortController() : null;

  let settled = false;
  let softExpired = false;
  let graceTimer = null;
  let softTimer = null;
  let hardTimer = null;
  let resolveWait;
  const waitPromise = new Promise((resolve) => {
    resolveWait = resolve;
  });

  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(graceTimer);
    clearTimeout(softTimer);
    clearTimeout(hardTimer);
    try {
      batchCtrl?.abort();
    } catch {}
    resolveWait();
  };

  const recordReading = (name, price) => {
    if (settled) return;
    readings.push({ name, price });
    onReading?.({ name, currency: cur, price });
    if (softExpired && readings.length >= minEarly) {
      if (quorumGraceMs > 0) {
        if (!graceTimer) graceTimer = setTimeout(finish, quorumGraceMs);
      } else {
        finish();
      }
      return;
    }
    if (quorumCount > 0 && readings.length >= quorumCount && !graceTimer) {
      graceTimer = setTimeout(finish, quorumGraceMs);
    }
  };

  const minEarly = Math.max(1, Math.floor(Number(minEarlyReadings) || 1));
  const effSoft = Math.max(0, Math.min(Number(softTimeoutMs || 0), Number(timeoutMs || 0)));
  if (effSoft > 0 && effSoft < timeoutMs) {
    softTimer = setTimeout(() => {
      softExpired = true;
      if (readings.length >= minEarly) finish();
    }, effSoft);
  }
  hardTimer = setTimeout(finish, Math.max(10, Number(timeoutMs || 8_000)));

  const directTask = Promise.allSettled(
    directFeeds.map(async (f) => {
      const url = f.url(cur);
      if (!url) return;
      const json = await fetchJsonSafe(fetchFn, url, timeoutMs, batchCtrl?.signal);
      if (!json || settled) return;
      const price = parseFeedSpot(f, json, cur);
      if (price >= minPrice) {
        recordReading(f.name, price);
      }
    })
  );

  let fxRate = null;
  const diaEurTask =
    cur === "EUR"
      ? (async () => {
          const diaFeed = DIRECT_SPOT_FEEDS.find((f) => f.name === "DIA");
          const [diaJson, ...fxJsons] = await Promise.all([
            fetchJsonSafe(fetchFn, DIA_BTC_USD_URL, timeoutMs, batchCtrl?.signal),
            ...EUR_USD_FX_FEEDS.map((fx) => fetchJsonSafe(fetchFn, fx.url, timeoutMs, batchCtrl?.signal)),
          ]);
          if (settled) return;
          const diaUsd = diaJson && diaFeed ? parseFeedSpot(diaFeed, diaJson, "USD") : 0;
          const fxVals = EUR_USD_FX_FEEDS.map((fx, i) => {
            try {
              return fxJsons[i] ? fx.parse(fxJsons[i]) : NaN;
            } catch {
              return NaN;
            }
          });
          fxRate = usdPerEurRate(fxVals);
          if (diaUsd >= minPrice && fxRate !== null) {
            recordReading("DIA", diaUsd / fxRate);
          }
        })()
      : Promise.resolve();

  Promise.all([directTask, diaEurTask]).then(finish, finish);
  await waitPromise;

  const snapshot = readings.slice();
  const agg = aggregateSpotPrices(
    snapshot.map((r) => r.price),
    { filterOutliers }
  );

  return {
    currency: cur,
    readings: snapshot,
    fxRate,
    keptPrices: agg.kept,
    droppedCount: agg.droppedCount,
    price: agg.kept.length > 0 ? Math.round(agg.price) : 0,
    sources: agg.kept.length,
  };
}
