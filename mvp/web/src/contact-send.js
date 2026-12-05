// Combined Spending + Stable (USD/EUR) balance math and send planning for inline contact sends.
// Pure and DOM-free so it can be unit-tested in Node.

import { canFundSend, planFiatSend } from "./fiat-send.js";

const curOf = (p) => String(p?.currency || "USD").toUpperCase();
const notionalOf = (p) => Number(p?.notional ?? p?.notionalUsd ?? 0);
const floorCents = (v) => Math.floor(Number(v) * 100 + 1e-6) / 100;
const roundCents = (v) => Math.round(Number(v) * 100) / 100;
const ceilCents = (v) => Math.ceil(Number(v) * 100 - 1e-9) / 100;

/**
 * Computes combined spendable balance across Spending BTC (`availSats`) and closeable
 * Stable DLC positions (`canFundSend(p)`).
 */
export function computeCombinedBalance({
  availSats = 0,
  positions = [],
  currency = "USD",
  spots = {},
  userEquitySats = null,
  nowSecs = Math.floor(Date.now() / 1000),
} = {}) {
  const avail = Math.max(0, Math.floor(Number(availSats || 0)));
  const cur = String(currency || "USD").toUpperCase();
  const spot = Number(spots?.[cur] || 0);

  let stableNotionalFiat = 0;
  let stableSats = 0;

  for (const p of positions || []) {
    if (!canFundSend(p)) continue;
    const pCur = curOf(p);
    const pSpot = Number(spots?.[pCur] || 0);
    const rate = pCur === cur ? 1 : spot > 0 && pSpot > 0 ? spot / pSpot : 0;
    const pNotional = Math.max(0, notionalOf(p)) * rate;
    stableNotionalFiat += pNotional;

    let pEquitySats = 0;
    if (typeof userEquitySats === "function" && pSpot > 0) {
      pEquitySats = Math.max(0, Math.floor(Number(userEquitySats(p, pSpot, nowSecs) || 0)));
    } else if (spot > 0 && pNotional > 0) {
      pEquitySats = Math.max(0, Math.floor((pNotional / spot) * 1e8));
    }
    stableSats += pEquitySats;
  }

  stableNotionalFiat = roundCents(stableNotionalFiat);
  const stableFiat =
    spot > 0
      ? floorCents(Math.min(stableNotionalFiat, (stableSats / 1e8) * spot))
      : stableNotionalFiat;
  const maxSats = avail + stableSats;
  const maxFiat = spot > 0 ? floorCents((maxSats / 1e8) * spot) : 0;

  return {
    availSats: avail,
    stableSats,
    stableFiat,
    stableNotionalFiat,
    maxSats,
    maxFiat,
    spot,
    currency: cur,
  };
}

/**
 * Converts an amount string/number between `"fiat"` and `"sats"` using `spot`.
 */
export function convertContactAmount({ amount, fromDenom, spot }) {
  const n = Number(amount);
  const sp = Number(spot);
  if (!(n > 0) || !(sp > 0)) return "";
  if (fromDenom === "fiat") {
    const sats = Math.round((n / sp) * 1e8);
    return sats > 0 ? String(sats) : "";
  }
  if (fromDenom === "sats") {
    return ((n / 1e8) * sp).toFixed(2);
  }
  return "";
}

/**
 * Plans a contact send using Spending BTC first, then drawing any shortfall from closeable
 * Stable DLC positions via `planFiatSend` (with smart cumulative-close fallback for `MIN_REST`).
 */
export function planCombinedContactSend({
  rawAmount,
  denom = "sats",
  isMax = false,
  availSats = 0,
  positions = [],
  currency = "USD",
  spots = {},
  userEquitySats = null,
  nowSecs = Math.floor(Date.now() / 1000),
  minSats = 350,
  margin = 0,
  mode = "ark",
} = {}) {
  const closeable = (positions || []).filter((p) => canFundSend(p));
  const bal = computeCombinedBalance({
    availSats,
    positions: closeable,
    currency,
    spots,
    userEquitySats,
    nowSecs,
  });

  let payingSats = 0;
  if (isMax) {
    payingSats = bal.maxSats;
  } else if (denom === "fiat") {
    if (!(bal.spot > 0)) {
      return { ok: false, error: `No ${bal.currency} spot price available yet`, bal };
    }
    const typedFiat = Number(rawAmount);
    if (!(typedFiat > 0)) {
      return { ok: false, error: "Enter an amount to send", bal };
    }
    payingSats = Math.round((typedFiat / bal.spot) * 1e8);
    if (typedFiat >= bal.maxFiat - 0.005 && bal.maxFiat > 0 && payingSats > bal.maxSats) {
      payingSats = bal.maxSats;
    }
  } else {
    const rawNum = Number(rawAmount);
    payingSats = Number.isFinite(rawNum) ? Math.floor(rawNum) : 0;
  }

  if (!(payingSats > 0)) {
    return { ok: false, error: "Enter an amount to send", bal };
  }
  if (mode !== "ln" && payingSats < minSats) {
    return { ok: false, error: `Minimum send is ${minSats} sats`, bal };
  }
  if (payingSats > bal.maxSats) {
    return {
      ok: false,
      error: `Exceeds combined balance (${bal.maxSats.toLocaleString()} sats)`,
      bal,
    };
  }

  const totalFiat = bal.spot > 0 ? roundCents((payingSats / 1e8) * bal.spot) : 0;

  // Case A: Spending alone covers the entire payment.
  if (payingSats <= bal.availSats) {
    return {
      ok: true,
      source: "spending",
      payingSats,
      totalFiat,
      spendingSats: payingSats,
      stableDebitFiat: 0,
      fiatPlan: null,
      bal,
    };
  }

  // Case B: Combined Spending + Stable (or Stable-only when availSats === 0).
  if (!(bal.spot > 0)) {
    return { ok: false, error: `No ${bal.currency} spot price available yet`, bal };
  }
  if (closeable.length === 0) {
    return {
      ok: false,
      error: `Exceeds Spending balance (${bal.availSats.toLocaleString()} sats)`,
      bal,
    };
  }

  const shortfallSats = payingSats - bal.availSats;
  const rateFn = (other) => {
    const oSpot = Number(spots?.[other] || 0);
    return bal.spot > 0 && oSpot > 0 ? bal.spot / oSpot : 0;
  };
  const capDebit = bal.stableNotionalFiat;
  const rawShortfallFiat = Math.min(
    capDebit,
    Math.max(0.01, ceilCents((shortfallSats / 1e8) * bal.spot))
  );

  let fiatPlan = null;
  let lastErr = null;
  try {
    fiatPlan = planFiatSend({
      positions: closeable,
      debit: rawShortfallFiat,
      currency: bal.currency,
      rate: rateFn,
      margin,
    });
  } catch (err) {
    lastErr = err;
    // Smart MIN_REST fallback: if Spending can cover more of the payment so we can close a
    // clean position (or multiple positions with zero re-open) or use up to min(totalFiat, capDebit),
    // try candidates in ascending order and pick the smallest one that succeeds.
    const maxSpendableDebit = roundCents(Math.min(totalFiat, capDebit));
    if (maxSpendableDebit > rawShortfallFiat + 1e-6) {
      const candidates = new Set();
      let cum = 0;
      for (const p of closeable) {
        const pCur = curOf(p);
        const r = pCur === bal.currency ? 1 : rateFn(pCur);
        if (!(r > 0)) continue;
        cum += notionalOf(p) * r;
        const cRounded = roundCents(cum);
        if (cRounded > rawShortfallFiat && cRounded <= maxSpendableDebit + 0.005) {
          candidates.add(Math.min(capDebit, cRounded));
        }
      }
      // Also try each individual closeable position value in range (for single-position exact closes)
      for (const p of closeable) {
        const pCur = curOf(p);
        const r = pCur === bal.currency ? 1 : rateFn(pCur);
        if (!(r > 0)) continue;
        const val = roundCents(notionalOf(p) * r);
        if (val > rawShortfallFiat && val <= maxSpendableDebit + 0.005) {
          candidates.add(Math.min(capDebit, val));
        }
      }
      if (maxSpendableDebit > rawShortfallFiat) {
        candidates.add(maxSpendableDebit);
      }
      const sorted = [...candidates].sort((a, b) => a - b);
      for (const cand of sorted) {
        try {
          fiatPlan = planFiatSend({
            positions: closeable,
            debit: cand,
            currency: bal.currency,
            rate: rateFn,
            margin,
          });
          break;
        } catch (err2) {
          lastErr = err2;
        }
      }
    }
  }

  if (!fiatPlan) {
    return {
      ok: false,
      error: lastErr?.message || `Unable to plan Stable debit from available positions`,
      bal,
    };
  }

  const stableSatsPlanned =
    fiatPlan.debit >= bal.stableNotionalFiat - 1e-6
      ? bal.stableSats
      : Math.round((fiatPlan.debit / bal.spot) * 1e8);
  const spendingSats = Math.max(0, payingSats - stableSatsPlanned);

  return {
    ok: true,
    source: "combined",
    payingSats,
    totalFiat,
    spendingSats,
    stableDebitFiat: fiatPlan.debit,
    fiatPlan,
    bal,
  };
}

/**
 * Computes actual fiat debit from Stable after a combined Lightning payment, subtracting what
 * Spending BTC already covered and clamping to `[0.01, maxClosedFiat]`.
 */
export function computeCombinedLnDebit({
  actualPaidSats = 0,
  availSats = 0,
  spot = 0,
  maxClosedFiat = 0,
  fallbackDebit = 0,
} = {}) {
  const paid = Number(actualPaidSats || 0);
  const avail = Math.max(0, Number(availSats || 0));
  const sp = Number(spot || 0);
  const shortfallSats = Math.max(0, paid - avail);
  if (!(shortfallSats > 0) || !(sp > 0)) {
    return Number(fallbackDebit || 0);
  }
  const fiat = roundCents((shortfallSats / 1e8) * sp);
  const maxCap = Number(maxClosedFiat || 0);
  const bounded = maxCap > 0 ? Math.min(maxCap, Math.max(0.01, fiat)) : Math.max(0.01, fiat);
  return bounded;
}
