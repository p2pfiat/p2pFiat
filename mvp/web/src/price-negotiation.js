// Wallet-side price warning threshold on open and close. The LP / P2P maker always prices at
// its own spot (taker market); the wallet warns the user when the offer deviates beyond the
// configured % (default 0.5%) from the wallet's own independent spot.

export const LS_PRICE_NEGOTIATION = "p2pfiat_price_negotiation";
export const DEFAULT_PRICE_NEGOTIATION_ENABLED = true;
export const DEFAULT_PRICE_TOLERANCE_PCT = 0.5;
export const MAX_PRICE_TOLERANCE_PCT = 2.0;

/** Normalizes price warning threshold settings `{ enabled, maxDiffPct }`. */
export function sanitizePriceNegotiation({
  enabled = DEFAULT_PRICE_NEGOTIATION_ENABLED,
  maxDiffPct = DEFAULT_PRICE_TOLERANCE_PCT,
} = {}) {
  const num = Number(maxDiffPct);
  const clamped = Number.isFinite(num)
    ? Math.max(0, Math.min(MAX_PRICE_TOLERANCE_PCT, Math.round(num * 10_000) / 10_000))
    : DEFAULT_PRICE_TOLERANCE_PCT;
  return {
    enabled: Boolean(enabled),
    maxDiffPct: clamped,
  };
}

export function loadPriceNegotiation(storage = globalThis.localStorage) {
  try {
    const raw = storage?.getItem?.(LS_PRICE_NEGOTIATION);
    if (!raw) {
      return sanitizePriceNegotiation();
    }
    const parsed = JSON.parse(raw);
    return sanitizePriceNegotiation({
      enabled: parsed?.enabled !== undefined ? parsed.enabled : DEFAULT_PRICE_NEGOTIATION_ENABLED,
      maxDiffPct: parsed?.maxDiffPct ?? DEFAULT_PRICE_TOLERANCE_PCT,
    });
  } catch {
    return sanitizePriceNegotiation();
  }
}

export function savePriceNegotiation(cfg, storage = globalThis.localStorage) {
  const clean = sanitizePriceNegotiation(cfg);
  try {
    storage?.setItem?.(LS_PRICE_NEGOTIATION, JSON.stringify(clean));
  } catch {}
  return clean;
}

/**
 * Returns the maximum allowed spot price deviation (%) before the wallet warns on open/close:
 * always respects `cfg.maxDiffPct` (default 0.5%, capped by `fallbackPct`).
 */
export function effectiveSpotDriftPct(cfg = loadPriceNegotiation(), fallbackPct = DEFAULT_PRICE_TOLERANCE_PCT) {
  const fb =
    Number.isFinite(Number(fallbackPct)) && Number(fallbackPct) > 0
      ? Number(fallbackPct)
      : DEFAULT_PRICE_TOLERANCE_PCT;
  const clean = sanitizePriceNegotiation(cfg);
  return Math.min(fb, clean.maxDiffPct);
}

/**
 * Computes percentage spot difference, implied USD/EUR notional cost of accepting `proposedSpot`
 * instead of `walletSpot`, and whether the difference favors the user (`open`/`close`, `short`/`long`).
 */
export function computeSpotDriftCost({
  notionalFiat = 0,
  proposedSpot = 0,
  walletSpot = 0,
  side = "short",
  action = "open",
} = {}) {
  const prop = Number(proposedSpot || 0);
  const wal = Number(walletSpot || 0);
  const amt = Math.abs(Number(notionalFiat || 0));
  if (!(prop > 0) || !(wal > 0)) {
    return { diffPct: 0, impliedCostFiat: 0, favorable: false };
  }
  const diffPct = (Math.abs(prop - wal) / wal) * 100;
  const impliedCostFiat = Math.round(amt * (diffPct / 100) * 10_000) / 10_000;
  const isLong = side === "long";
  const isClose = action === "close";
  const favorable = isClose
    ? isLong
      ? prop > wal
      : prop < wal
    : isLong
      ? prop < wal
      : prop > wal;
  return { diffPct, impliedCostFiat, favorable };
}
