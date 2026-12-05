// Live BTC perpetual/forward funding rates and implied APR calculations for Make Order.
// Pure and DOM-free so it can be unit-tested in Node.

export const COINGLASS_FUNDING_URL = "https://www.coinglass.com/FundingRate";
export const DERIBIT_FUNDING_URL = "https://www.deribit.com/statistics/BTC/metrics/funding-rate";

export const FORWARD_RATE_SOURCES = [
  {
    name: "Deribit",
    url: "https://www.deribit.com/api/v2/public/ticker?instrument_name=BTC-PERPETUAL",
    parse(json) {
      const r = json?.result;
      const raw = r?.funding_8h ?? r?.current_funding;
      const num = Number(raw);
      return raw != null && Number.isFinite(num) && Math.abs(num) < 0.05 ? num : null;
    },
  },
  {
    name: "Binance",
    url: "https://fapi.binance.com/fapi/v1/premiumIndex?symbol=BTCUSDT",
    parse(json) {
      const raw = json?.lastFundingRate;
      const num = Number(raw);
      return raw != null && raw !== "" && Number.isFinite(num) && Math.abs(num) < 0.05 ? num : null;
    },
  },
  {
    name: "OKX",
    url: "https://www.okx.com/api/v5/public/funding-rate?instId=BTC-USDT-SWAP",
    parse(json) {
      const raw = json?.data?.[0]?.fundingRate;
      const num = Number(raw);
      return raw != null && raw !== "" && Number.isFinite(num) && Math.abs(num) < 0.05 ? num : null;
    },
  },
];

/** Converts an 8-hour funding rate fraction (e.g. 0.0001) to daily basis points (3 × 8h/day). */
export const rate8hToDailyBps = (rate8h) =>
  Math.round(Number(rate8h || 0) * 3 * 10_000 * 1e6) / 1e6;

/** Converts daily basis points to annualized percentage rate (APR %). */
export const dailyBpsToAprPct = (bpsPerDay) => (Number(bpsPerDay || 0) * 365) / 100;

/**
 * Aggregates valid `{ name, rate8h }` readings via median into daily bps, APR %, and direction.
 */
export function aggregateForwardRates(readings = []) {
  const valid = (readings || [])
    .filter(
      (r) =>
        r &&
        typeof r.rate8h === "number" &&
        Number.isFinite(r.rate8h) &&
        Math.abs(r.rate8h) < 0.05
    )
    .sort((a, b) => a.rate8h - b.rate8h);

  if (valid.length === 0) {
    return { ok: false, sources: [], count: 0 };
  }

  const mid = Math.floor(valid.length / 2);
  const median8h =
    valid.length % 2 === 1
      ? valid[mid].rate8h
      : (valid[mid - 1].rate8h + valid[mid].rate8h) / 2;

  const bpsPerDay = rate8hToDailyBps(median8h);
  const aprPct = dailyBpsToAprPct(bpsPerDay);
  const direction = bpsPerDay > 0.01 ? "longs_pay" : bpsPerDay < -0.01 ? "shorts_pay" : "flat";

  return {
    ok: true,
    rate8h: median8h,
    bpsPerDay,
    aprPct,
    direction,
    sources: valid.map((r) => r.name),
    count: valid.length,
  };
}

/**
 * Fetches live 8h BTC funding rates in parallel from Deribit, Binance Futures, and OKX.
 */
export async function fetchLiveForwardRates({ fetchImpl = globalThis.fetch, timeoutMs = 4000 } = {}) {
  if (typeof fetchImpl !== "function") {
    return { ok: false, sources: [], count: 0 };
  }
  const settled = await Promise.all(
    FORWARD_RATE_SOURCES.map(async (src) => {
      const ctrl = typeof AbortController === "function" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
      try {
        const res = await fetchImpl(src.url, ctrl ? { signal: ctrl.signal } : undefined);
        if (!res?.ok) return null;
        const json = await res.json();
        const rate8h = src.parse(json);
        return rate8h == null ? null : { name: src.name, rate8h };
      } catch {
        return null;
      } finally {
        if (timer) clearTimeout(timer);
      }
    })
  );
  return aggregateForwardRates(settled.filter(Boolean));
}

/**
 * Computes the implied P2P entry BTC price for a given daily funding rate (`bpsPerDay` where
 * positive means Longs pay Shorts) and contract term in days.
 */
export function priceFromBpsPerDay({ side = "short", spot, bpsPerDay, termDays = 1 }) {
  const sp = Number(spot || 0);
  const days = Math.max(1, Number(termDays || 1));
  if (!(sp > 0)) return 0;
  // Both Short (earns +bpsPerDay) and Long (pays +bpsPerDay) share forward price = spot * (1 + bpsPerDay * days / 10_000).
  void side;
  return Math.round(sp * (1 + (Number(bpsPerDay || 0) * days) / 10_000));
}

/**
 * Computes implied P2P pricing, APR yield/cost semantics, net fiat, and market attractiveness.
 */
export function computeP2pImpliedPricing({
  side = "short",
  spot,
  userPrice,
  bestMarketPrice,
  termDays = 1,
  notionalFiat = 0,
}) {
  const sp = Number(spot || 0);
  const price = Number(userPrice || 0);
  const best = Number(bestMarketPrice || 0);
  const days = Math.max(1, Number(termDays || 1));
  const vsSpotBps = sp > 0 ? ((price - sp) / sp) * 10_000 : 0;
  const makerTotalBps = side === "short" ? vsSpotBps : -vsSpotBps;
  const makerBpsPerDay = makerTotalBps / days;
  const makerAprPct = dailyBpsToAprPct(makerBpsPerDay);
  const netFiat = Number(notionalFiat || 0) * (makerTotalBps / 10_000);
  const rawDiffBps = sp > 0 && best > 0 ? ((price - best) / sp) * 10_000 : 0;
  const attractivenessBps = side === "short" ? -rawDiffBps : rawDiffBps;

  const isCost = side === "short" ? makerAprPct < -0.005 : makerAprPct <= 0.005;
  const metricLabel = isCost ? "Implied APR Cost" : "Implied APR Yield";
  const displayAprPct = isCost ? Math.abs(makerAprPct) : makerAprPct;

  return {
    makerTotalBps,
    makerBpsPerDay,
    makerAprPct,
    counterpartyAprPct: -makerAprPct,
    netFiat,
    attractivenessBps,
    isCost,
    metricLabel,
    displayAprPct,
  };
}
