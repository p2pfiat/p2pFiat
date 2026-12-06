// Pure midpoint spot price negotiation with configurable tolerance on both LP and Web Wallet.
// Default ON with 0.1% max deviation so tiny timing differences (e.g. $40,002 vs $40,000) settle
// cleanly at the exact midpoint ($40,001) on open and close.

export const LS_PRICE_NEGOTIATION = "p2pfiat_price_negotiation";
export const DEFAULT_PRICE_NEGOTIATION_ENABLED = true;
export const DEFAULT_PRICE_TOLERANCE_PCT = 0.1;
export const MAX_PRICE_TOLERANCE_PCT = 2.0;

/** Normalizes price negotiation settings `{ enabled, maxDiffPct }`. */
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
 * Negotiates the midpoint between `lpSpot` and `clientSpot` when both sides enable negotiation
 * and their percentage difference is within `min(lpMaxDiffPct, clientMaxDiffPct)`.
 * Rejects out-of-range client spots to protect against stale or spoofed counterparty prices.
 */
export function negotiateMidpointSpot({
  lpSpot,
  clientSpot = 0,
  lpEnabled = DEFAULT_PRICE_NEGOTIATION_ENABLED,
  lpMaxDiffPct = DEFAULT_PRICE_TOLERANCE_PCT,
  clientEnabled = DEFAULT_PRICE_NEGOTIATION_ENABLED,
  clientMaxDiffPct = DEFAULT_PRICE_TOLERANCE_PCT,
} = {}) {
  const lp = Number(lpSpot || 0);
  const client = Number(clientSpot || 0);
  if (!(lp > 0)) {
    throw new Error("LP spot price must be positive");
  }
  if (!lpEnabled || !clientEnabled || !(client > 0)) {
    return {
      spot: lp,
      negotiated: false,
      lpSpot: lp,
      clientSpot: client > 0 ? client : 0,
      diffPct: 0,
      maxDiffPct: 0,
    };
  }

  const lpTol = sanitizePriceNegotiation({ enabled: lpEnabled, maxDiffPct: lpMaxDiffPct }).maxDiffPct;
  const clTol = sanitizePriceNegotiation({ enabled: clientEnabled, maxDiffPct: clientMaxDiffPct }).maxDiffPct;
  const effectiveMaxDiffPct = Math.min(lpTol, clTol);
  const diffPct = (Math.abs(lp - client) / lp) * 100;

  if (diffPct <= effectiveMaxDiffPct + 1e-9) {
    const agreed = Math.round(((lp + client) / 2) * 100) / 100;
    return {
      spot: agreed,
      negotiated: true,
      lpSpot: lp,
      clientSpot: client,
      diffPct,
      maxDiffPct: effectiveMaxDiffPct,
    };
  }

  return {
    spot: lp,
    negotiated: false,
    exceededTolerance: true,
    lpSpot: lp,
    clientSpot: client,
    diffPct,
    maxDiffPct: effectiveMaxDiffPct,
  };
}

/**
 * Returns the maximum allowed spot price deviation (%) for wallet-side `checkSpotDrift`
 * enforcement: always respects `cfg.maxDiffPct` (default 0.1%, capped by `fallbackPct`),
 * even if midpoint averaging (`enabled`) is turned off.
 */
export function effectiveSpotDriftPct(cfg = loadPriceNegotiation(), fallbackPct = 2.0) {
  const fb = Number.isFinite(Number(fallbackPct)) && Number(fallbackPct) > 0 ? Number(fallbackPct) : 2.0;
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
