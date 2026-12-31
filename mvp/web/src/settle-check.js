// What the wallet checks before it signs a roll or close proposed by an LP: the price against an
// independent one, and the amounts against the position's own terms at that price.
// Pure and DOM-free so it can be unit-tested in Node.
import { accrualEnd } from "./dispute-manifest.js";

export const SETTLE_MAX_DRIFT_PCT = 0.5;
const DUST = 350;

/** Sats worth `fiat` at `spot`, kept within the pool (as the LP computes it). */
function fiatSats(fiat, spot, total) {
  const raw = Math.round((Math.max(0.01, fiat) / spot) * 1e8);
  return Math.min(Math.max(raw, DUST), total - DUST);
}

/** Interest accrued so far, in fiat (negative when the user pays funding). It stops at term end. */
export function accruedFiat(pos, nowSecs) {
  const isLong = pos.side === "long";
  const notional = Number(pos.notional ?? pos.notionalUsd);
  const bps = Number(pos.fundingRateBpsPerDay ?? (isLong ? -3 : 3));
  const until = Math.min(nowSecs, accrualEnd(pos.disputeManifest));
  const elapsed = Math.max(0, until - Number(pos.lastRolledAt || pos.openedAt || nowSecs));
  return Number(pos.carriedInterestUsd || 0) + notional * (bps / 10_000) * (elapsed / 86_400);
}

/** The user's share of `totalSats` at `spot` with `interest` fiat accrued. */
function userShare(pos, spot, interest, totalSats) {
  const notional = Number(pos.notional ?? pos.notionalUsd);
  return pos.side === "long"
    ? totalSats - fiatSats(notional - interest, spot, totalSats)
    : fiatSats(notional + interest, spot, totalSats);
}

/** Exit reserve per party locked in the contract pool (v7+); 0 for v1-v6. */
export function exitReserveOf(pos) {
  return Math.max(0, Number(pos?.exitReserveSats ?? pos?.disputeManifest?.exit_reserve_sats ?? 0));
}

/** What the position pays the user at `spot` now (including returned exit reserve on cooperation). */
export function userEquitySats(pos, spot, nowSecs) {
  const total = Number(pos.totalCollateralSats);
  const res = exitReserveOf(pos);
  const base = total - 2 * res;
  if (res > 0 && base > 2 * DUST) {
    return userShare(pos, spot, accruedFiat(pos, nowSecs), base) + res;
  }
  return userShare(pos, spot, accruedFiat(pos, nowSecs), total);
}

/**
 * The sats the user has in the contract since it was opened or last rolled. `userCollateralSats`
 * is from the opening; a roll changes the price and the amounts, so from then on it is the user's
 * share at the roll price. Null when the position does not say.
 */
export function marginSats(pos) {
  const opened = Number(pos?.userCollateralSats) || null;
  if (!(Number(pos?.rollCount) > 0)) return opened;
  const spot = Number(pos.openSpotPrice ?? pos.openSpotUsd);
  const total = Number(pos.totalCollateralSats);
  const res = exitReserveOf(pos);
  const base = total - 2 * res;
  const notional = Number(pos.notional ?? pos.notionalUsd);
  if (!(spot > 0) || !(base > 2 * DUST) || !(notional > 0)) return opened;
  return userShare(pos, spot, Number(pos.carriedInterestUsd || 0), base) + res;
}

/**
 * What an open position pays out at `spot` now, for the screen: the same sum the wallet checks a
 * close against, or what was put in while there is no price yet.
 */
export function estimatedPayoutSats(pos, spot, nowSecs) {
  if (!(Number(spot) > 0) || !(Number(pos?.totalCollateralSats) - 2 * exitReserveOf(pos) > 2 * DUST)) {
    return Number(pos?.userPayoutSats || pos?.userCollateralSats || 0);
  }
  return Math.max(0, userEquitySats(pos, Number(spot), nowSecs));
}

/** The payout on a position card, naming the exit reserve that is part of it. */
export function payoutText(pos, payoutSats) {
  const res = exitReserveOf(pos);
  const incl = res > 0 ? ` (incl. ${res.toLocaleString()} sats exit reserve)` : "";
  return `Est. payout: ${Number(payoutSats).toLocaleString()} sats${incl}`;
}

/**
 * Profit or loss of an open 2x long at `spot`. The exit reserve comes back whole, so it is no
 * profit: in fiat it is left out, in sats it is in the margin as well as in the payout.
 */
export function longPnl(pos, spot, nowSecs) {
  const payoutSats = estimatedPayoutSats(pos, spot, nowSecs);
  const notional = Number(pos.notional ?? pos.notionalUsd ?? 0);
  const fiat = Number(spot) > 0 ? ((payoutSats - exitReserveOf(pos)) / 1e8) * Number(spot) - notional : 0;
  return {
    payoutSats,
    sats: payoutSats - Number(marginSats(pos) || 0),
    fiat,
    pct: notional > 0 ? (fiat / notional) * 100 : 0,
  };
}

// Clocks differ a little between wallet and LP, and both round.
const tolerance = (pos) => 10 + Math.ceil(Number(pos.totalCollateralSats) * 0.0005);

/** Throws unless the LP's price is within `maxPct` of an independent one. */
export function checkSpotDrift(what, proposedSpot, independentSpot, maxPct = SETTLE_MAX_DRIFT_PCT) {
  const spot = Number(proposedSpot);
  const live = Number(independentSpot);
  if (!(live > 0)) {
    // the wallet's own price is missing: not a refusal by the LP
    const err = new Error(`No independent BTC price to check the ${what} with; try again later`);
    err.noIndependentSpot = true;
    throw err;
  }
  if (!(spot > 0)) throw new Error(`LP ${what} proposal has no price — refusing to sign`);
  const drift = (Math.abs(spot - live) / live) * 100;
  if (drift > maxPct) {
    throw new Error(
      `LP ${what} spot ${spot} deviates ${drift.toFixed(2)}% from live spot ${live} (limit ${Number(maxPct).toFixed(2)}%) — refusing to sign`
    );
  }
}

/** Throws unless a close pays the user what the position is worth at `spot`. */
export function checkClosePayout(pos, { spot, payoutSats, nowSecs }) {
  const due = userEquitySats(pos, Number(spot), nowSecs);
  if (!(Number(payoutSats) >= due - tolerance(pos))) {
    throw new Error(`LP close pays ${payoutSats} sats, the position is worth ${due} — refusing to sign`);
  }
}

/** What a refund of a position the LP says it does not know may pay less than its worth, in %. */
export const REFUND_MAX_LOSS_PCT = 1;

/**
 * Throws unless a refund pays (about) what the position is worth at `spot`, the wallet's own price.
 * A refund gives both sides back what they put in, for an open that failed at the LP: then the price
 * is still about the same. Later that is not what the user is owed, and for a contract made by a roll
 * the wallet put in nothing at all. An LP that lost by the price could then say it does not know the
 * position.
 */
export function checkRefundPayout(pos, { spot, payoutSats, nowSecs }) {
  if (!(Number(spot) > 0)) {
    const err = new Error("No independent BTC price to check the refund with; try again later");
    err.noIndependentSpot = true;
    throw err;
  }
  const due = userEquitySats(pos, Number(spot), nowSecs);
  if (!(Number(payoutSats) >= due * (1 - REFUND_MAX_LOSS_PCT / 100) - tolerance(pos))) {
    throw new Error(
      `The LP says it does not know this position, and its refund pays ${payoutSats} sats; the position is worth ${due} — refusing to sign. You can close it through the Nostracles, without the LP`
    );
  }
}

/** Interest still carried after a roll: none when it was part of a payout. */
export function carriedAfterRoll(pos, { newTotalSats, userPaidSats, nowSecs }) {
  const lpPaid = Number(pos.totalCollateralSats) - Number(newTotalSats) - Number(userPaidSats || 0);
  const interestPaid = (pos.side === "long" ? lpPaid : Number(userPaidSats || 0)) >= DUST;
  return interestPaid ? 0 : accruedFiat(pos, nowSecs);
}

/**
 * The collateral each side has in a new term at `spot`, without the exit reserve: the position's
 * fiat value in sats (as the LP computes it).
 */
function termCollateralSats(pos, spot) {
  return Math.max(1_000, Math.round((Number(pos.notional ?? pos.notionalUsd) / spot) * 1e8));
}

/**
 * Throws unless a roll leaves the user with the same value at `spot`: sats paid out now plus the
 * share of the new contract. Interest not paid out yet stays in the contract.
 * And each side may take out of the contract only what it holds above the collateral of a new term:
 * the value check alone would let the LP take its own collateral away, which leaves the user
 * without protection against the next price move.
 */
export function checkRollSplit(pos, { spot, newTotalSats, userPaidSats, nowSecs, newExitReserveSats = null }) {
  const total = Number(pos.totalCollateralSats);
  const newTotal = Number(newTotalSats);
  const paid = Number(userPaidSats || 0);
  const lpPaid = total - newTotal - paid;
  const oldRes = exitReserveOf(pos);
  const newRes = newExitReserveSats !== null && newExitReserveSats !== undefined ? Number(newExitReserveSats) : oldRes;
  if (!(newTotal - 2 * newRes > 2 * DUST) || paid < 0 || lpPaid < 0) {
    throw new Error("LP roll amounts do not add up — refusing to sign");
  }
  const accrued = accruedFiat(pos, nowSecs);
  const due = userShare(pos, Number(spot), accrued, total - 2 * oldRes) + oldRes;
  const carried = carriedAfterRoll(pos, { newTotalSats, userPaidSats, nowSecs });
  const kept = userShare(pos, Number(spot), carried, newTotal - 2 * newRes) + newRes;
  if (paid + kept < due - tolerance(pos)) {
    throw new Error(`LP roll leaves ${paid + kept} sats of value, the position is worth ${due} — refusing to sign`);
  }
  const needed = termCollateralSats(pos, Number(spot)) + oldRes;
  const freeLp = Math.max(0, total - due - needed);
  if (lpPaid > freeLp + tolerance(pos)) {
    throw new Error(`LP roll takes ${lpPaid} sats of collateral out of the contract, ${freeLp} are free — refusing to sign`);
  }
  const freeUser = Math.max(0, due - needed);
  if (paid > freeUser + tolerance(pos)) {
    throw new Error(`LP roll pays out ${paid} sats of your own collateral, ${freeUser} are free — refusing to sign`);
  }
}

/** A top-up is for a real fall of BTC: the LP adds money from this one on. The app asks from 25%. */
export const TOP_UP_MIN_FALL_PCT = 20;

/**
 * What the LP adds to a stable position's contract in a new term at `spot`, so that both sides have
 * the same reserve again; `userEquity` and `lpEquity` are their shares now, in sats with the exit
 * reserve. Throws when there is nothing to renew, or when the contract no longer holds the user's
 * whole amount: a new contract for less is a new position.
 */
export function topUpSats(pos, { spot, lpEquity, userEquity }) {
  const price = Number(spot);
  const base = Number(pos.totalCollateralSats) - 2 * exitReserveOf(pos);
  const start = equalReservePrice(pos);
  const needed = termCollateralSats(pos, price) + exitReserveOf(pos);
  if (pos.side === "long" || !(price > 0) || !(base > 2 * DUST) || !start) throw new Error("this position cannot be topped up");
  if ((1 - price / start) * 100 < TOP_UP_MIN_FALL_PCT) throw new Error("BTC did not fall far enough to renew the protection");
  if (Number(lpEquity) - exitReserveOf(pos) <= DUST || Number(userEquity) < needed - tolerance(pos)) {
    throw new Error("the contract no longer covers this position in full");
  }
  const added = needed - Number(lpEquity);
  if (!(added > 0)) throw new Error("the other side still has its full reserve");
  return added;
}

/**
 * Throws unless a roll in which the LP adds collateral (`topUp`) keeps the user's whole value in
 * the contract or pays it out, takes nothing out for the LP, and leaves the other side with the
 * full reserve of a new term, no more: the watchtower's bounty is a part of the whole contract and
 * half of it comes from the user. Returns how many sats the LP adds.
 */
export function checkTopUpSplit(pos, { spot, newTotalSats, userPaidSats, nowSecs, newExitReserveSats = null }) {
  const total = Number(pos.totalCollateralSats);
  const newTotal = Number(newTotalSats);
  const paid = Number(userPaidSats || 0);
  const res = exitReserveOf(pos);
  const newRes = newExitReserveSats ?? res;
  const refuse = (why) => {
    throw new Error(`LP renewal ${why} — refusing to sign`);
  };
  if (pos.side === "long" || paid < 0 || !(newTotal - 2 * newRes > 2 * DUST)) refuse("amounts do not add up");
  const added = newTotal + paid - total;
  if (!(added > 0)) refuse("adds no collateral");
  const due = userShare(pos, Number(spot), accruedFiat(pos, nowSecs), total - 2 * res) + res;
  const carried = carriedAfterRoll(pos, { newTotalSats, userPaidSats, nowSecs });
  const kept = userShare(pos, Number(spot), carried, newTotal - 2 * newRes) + newRes;
  if (paid + kept < due - tolerance(pos)) refuse(`leaves ${paid + kept} sats of value, the position is worth ${due}`);
  const needed = termCollateralSats(pos, Number(spot)) + newRes;
  if (Math.abs(newTotal - kept - needed) > tolerance(pos)) refuse(`leaves the other side ${newTotal - kept} sats, a new term needs ${needed}`);
  if (paid > Math.max(0, due - needed) + tolerance(pos)) refuse(`pays out ${paid} sats of your own collateral`);
  return added;
}

/**
 * The price down to which (a stable position) or from which (a 2x long) the contract pool still
 * pays the other side in full, and how far that is from `spot`. Null without the numbers for it.
 */
export function coverPrice(pos, spot) {
  const base = Number(pos?.totalCollateralSats) - 2 * exitReserveOf(pos);
  const notional = Number(pos?.notional ?? pos?.notionalUsd);
  if (!(base > 2 * DUST) || !(notional > 0) || !(Number(spot) > 0)) return null;
  const isLong = pos.side === "long";
  const carried = Number(pos.carriedInterestUsd || 0);
  // the fiat side is the user's on a stable position and the LP's on a 2x long
  const fiat = isLong ? notional - carried : notional + carried;
  const price = (Math.max(0.01, fiat) / (base - DUST)) * 1e8;
  return { price, dropPct: (1 - price / Number(spot)) * 100 };
}

/** The price at which both sides of a stable position have the same reserve: that of its opening. */
export function equalReservePrice(pos) {
  const base = Number(pos?.totalCollateralSats) - 2 * exitReserveOf(pos);
  const fiat = Number(pos?.notional ?? pos?.notionalUsd) + Number(pos?.carriedInterestUsd || 0);
  return base > 0 && fiat > 0 ? ((2 * fiat) / base) * 1e8 : null;
}

/** The price at which a 2x long (a position, or a quote for one) has lost its margin. */
export function liquidationPriceOf(pos, spot) {
  const total = Number(pos.totalCollateralSats) || Number(pos.userCollateralSats) + Number(pos.lpCollateralSats);
  const c = coverPrice({ ...pos, side: "long", totalCollateralSats: total }, spot);
  return Math.round(c?.price ?? Number(pos.liquidationPrice || Number(pos.openSpotPrice ?? pos.openSpotUsd ?? spot) * 0.5));
}

/** Under this distance the pool covers noticeably less than the 50% fall of a new contract. */
export const COVER_WARN_PCT = 40;

/** The warning on a position card when the pool has less room left than that; null otherwise. */
export function coverWarning(pos, spot, sym = "$") {
  const c = coverPrice(pos, spot);
  if (!c || c.dropPct >= COVER_WARN_PCT) return null;
  const at = `${sym}${Math.round(c.price).toLocaleString("en-US")}`;
  const isLong = pos.side === "long";
  if (c.dropPct <= 0) {
    return isLong
      ? `⚠ BTC is below ${at}: your margin is used up`
      : `⚠ BTC is below ${at}: this contract no longer covers your full amount`;
  }
  const drop = `${c.dropPct < 1 ? "less than 1" : Math.floor(c.dropPct)}% below now`;
  return isLong
    ? `⚠ Your margin lasts down to BTC ${at} (${drop})`
    : `⚠ Covered in full down to BTC ${at} (${drop}), a new contract covers 50%. Rolling adds no collateral; closing and locking again does.`;
}
