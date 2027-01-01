// The rate of a user's own order: how it compares with the other orders, and what to suggest.
// Rates are yearly percentages that the long side pays to the short side, whoever placed the order.
// An open fee (`feeBps`) goes from the taker to the maker; below zero from the maker to the taker.
// Pure and DOM-free so it can be unit-tested in Node.

import { rateAt } from "./market-curve.js";
import { amountForOrder } from "./order-parts.js";
import { offerFitsSide } from "./oracle-choice.js";
import { MAX_P2P_SPREAD_BPS, isOrder, offerFeeBps, priceP2pQuote } from "./p2p-close.js";

const DAY = 86_400;
const MAX_APR = 100; // more than this is no serious order
const EPS = 1e-9;
export const RATE_LIMITS = { min: -20, max: 40 }; // what the user can set

export const aprToBpsPerDay = (apr) => Math.round((apr * 10_000) / 365) / 100;
export const bpsPerDayToApr = (bps) => (Number(bps) * 365) / 100;
export const roundRate = (apr) => Math.round(apr * 10) / 10 + 0; // + 0: no "-0.0"

/** What the long pays the short under this offer, as APR. An order states the maker's own side. */
export function offerApr(offer) {
  const apr = bpsPerDayToApr(offer.fundingRateBpsPerDay);
  return offer.makerType === "p2p" && offer.makerSide === "long" ? 0 - apr : apr;
}

/** The offers in a usable form: { offer, apr, days, feeBps }, the fee for a taker who is `takerSide`. */
const usable = (offers, takerSide) =>
  offers
    .map((offer) => ({ offer, apr: offerApr(offer), days: Number(offer.termSecs || DAY) / DAY, feeBps: offerFeeBps(offer, takerSide) }))
    .filter((o) => Number.isFinite(o.apr) && Math.abs(o.apr) <= MAX_APR && o.days > 0 && (o.feeBps >= 0 || o.offer.longLock === true));

/**
 * True when the maker has the coin for this offer (`amount`: what the user wants; for an order the nearest
 * amount that it can be taken for).
 * Until the coin is looked up on Arkade, the maker's own claim counts.
 */
export function isFunded(offer, { amount, spot }) {
  const coin = offer.pofVerified ? offer.maxVtxoSats : offer.availableLiquiditySats;
  if (!isOrder(offer)) return !(coin < (amount / spot) * 1e8);
  const [notional, at] = [amountForOrder(offer, amount), Number(offer.spotPrice) || spot];
  // priced as the maker did when he posted it: the coin may be exactly enough
  return notional > 0 && !(coin < priceP2pQuote({ side: offer.takerSide, notional, spotPrice: at, spreadBps: offerFeeBps(offer, offer.takerSide) }).lpCollateralSats);
}

/**
 * Splits the order book for someone who wants to be `side`: what he can take now, and what competes
 * with his own order for the same counterparties. An LP's offer for both sides is in both lists.
 * `longLock`: he chose a term in which the long cannot close. Such an order only competes with others
 * that lock the long: without the lock it is something else, worth less to a short and more to a long.
 * `guides`: the LPs' offers without a lock, the least bad thing to go by while no locked order competes.
 * Their spread is no opening fee, so it is left out.
 */
export function splitOffers(offers, { side, days, longLock = false, ownPubkey = "" }) {
  // canFill false: no coins behind it, so it cannot be taken and competes with nobody
  const others = offers.filter((o) => o.canFill !== false && (!ownPubkey || o.pubkey !== ownPubkey));
  const fits = (o) => {
    // a short who wants the lock gets it, a long who does not want it stays free
    if (side === "short" ? longLock && !o.offer.longLock : !longLock && o.offer.longLock) return false;
    if (!o.offer.longLock) return Math.abs(o.days - days) < 0.01;
    return side === "short" ? o.days >= days : o.days <= days; // the lock: a minimum for the short, a maximum for the long
  };
  return {
    takeable: usable(others, side)
      .filter((o) => offerFitsSide(o.offer, side) && fits(o))
      .sort((a, b) => (side === "short" ? takerApr(b, "short") - takerApr(a, "short") : takerApr(a, "long") - takerApr(b, "long"))),
    competing: usable(others, takerOf(side)).filter((o) => Boolean(o.offer.longLock) === longLock && offerFitsSide(o.offer, takerOf(side))),
    guides: !longLock ? [] : usable(others, takerOf(side)).filter((o) => o.offer.makerType !== "p2p" && !o.offer.longLock).map((o) => ({ ...o, feeBps: 0 })),
  };
}

/** The rate after the open fee, seen by a taker who is `takerSide`. */
export function takerApr({ apr, days, feeBps }, takerSide) {
  const fee = (feeBps * 365) / 100 / days;
  return takerSide === "long" ? apr + fee : apr - fee;
}

const SHOWN_RIVALS = 3;
/** An order further from the market than this (in points) is no serious one: it does not steer the others. */
const SERIOUS = 10;
const takerOf = (side) => (side === "short" ? "long" : "short");

/**
 * The competing orders to go by: at most three, those with the same term first and then those with the
 * nearest shorter or longer one. Of the same term the best for the other side come first.
 */
export function nearestRivals(competing, { side, days, market = null }) {
  const taker = takerOf(side);
  const s = side === "short" ? 1 : -1; // a long wants to pay little, a short to get much
  const gap = (o) => Math.round(Math.abs(Math.log(o.days / days)) * 1000); // 2 months lie between 1 and 4
  const serious = (o) => {
    const mkt = rateAt(market, o.days)?.apr;
    return mkt === undefined || [o.apr, takerApr(o, taker)].every((apr) => Math.abs(apr - mkt) <= SERIOUS + EPS);
  };
  return competing
    .filter(serious)
    .sort((a, b) => gap(a) - gap(b) || s * (takerApr(a, taker) - takerApr(b, taker)))
    .slice(0, SHOWN_RIVALS);
}

/** What to go by: the nearest rivals, or the nearest guides (see splitOffers) without any: { rivals, guided }. */
export function rivalsOrGuides({ competing, guides }, terms) {
  const rivals = nearestRivals(competing, terms);
  if (rivals.length) return { rivals, guided: false };
  const nearest = nearestRivals(guides, terms);
  return { rivals: nearest, guided: nearest.length > 0 };
}

/**
 * How this order stands against its rivals, seen by the other side: "first", "equal" to the best,
 * "behind", or "alone" without any.
 */
export function standing(rivals, { side, days, apr, feeBps = 0 }) {
  if (!rivals.length) return "alone";
  const s = side === "short" ? 1 : -1;
  const net = (o) => s * takerApr(o, takerOf(side));
  const behind = net({ apr, days, feeBps }) - Math.min(...rivals.map(net));
  const rounding = 0.07 + (feeBps ? 1.9 / days : 0); // of a rate to 0.1% a year and a fee to 1 bps
  return behind > rounding ? "behind" : behind < -rounding ? "first" : "equal";
}

/**
 * The most competitive rate, to start with: { apr }, or null without a market rate. It is that of the
 * best rival: the lowest yield for a short, the highest for a long. The market rate without rivals.
 */
export function suggestRate(rivals, { side, days, market = null }) {
  const mkt = rateAt(market, days)?.apr;
  if (mkt === undefined) return null;
  const rates = rivals.map((o) => o.apr);
  if (!rates.length) return { apr: roundRate(mkt) };
  if (side === "long") return { apr: roundRate(Math.max(...rates)) };
  // with yield in the market, a short never starts by paying
  return { apr: roundRate(Math.max(Math.min(...rates), mkt > 0 ? 0 : -Infinity)) };
}

// ---- The opening fee of a locked term: from the short to the long, whoever placed the order. It pays
// for the lock, and is a part of the yield over the whole term.

/** The yield over the term in bps. */
export const yieldBps = (apr, days) => Math.max(0, Math.round((apr * days * 100) / 365));
/** The part of it that an order can give as an opening fee. */
export const wholeFeeBps = (apr, days) => Math.min(MAX_P2P_SPREAD_BPS, yieldBps(apr, days));
/** Half of the yield. */
export const fairFeeBps = (apr, days) => Math.min(MAX_P2P_SPREAD_BPS, Math.round(yieldBps(apr, days) / 2));
/** The days after which the yield has paid an opening fee of `bps` back. */
export const paybackDays = (apr, bps) => (bps > 0 && apr > 0 ? Math.ceil((bps * 365) / (apr * 100) - 1e-9) : 0);
/** The same fee as an order states it: from the taker to the maker. */
export const lockedFeeBps = (side, bps) => (side === "short" ? -bps : bps) + 0;

/** The opening fee that the short gives in this offer, as much per day over a term of `days`. */
export const feeAtTerm = (o, { makerSide, days }) => Math.max(0, (lockedFeeBps(makerSide, o.feeBps) * days) / o.days);

/**
 * The most competitive opening fee: { feeBps }, from short to long. It is that of the best rival: the
 * highest for a short, the lowest for a long, and never more than the whole yield with the user's rate.
 * Half of the yield without rivals; an offer without a lock says nothing about the fee.
 */
export function suggestFee(rivals, { side, days, apr }) {
  rivals = rivals.filter((o) => o.offer.longLock);
  if (!rivals.length) return { feeBps: fairFeeBps(apr, days) };
  const fees = rivals.map((o) => feeAtTerm(o, { makerSide: side, days }));
  return { feeBps: Math.min(wholeFeeBps(apr, days), Math.round(side === "short" ? Math.max(...fees) : Math.min(...fees))) };
}

/** What an order with a locked term starts with: { apr, feeBps } (as above), or null without a market rate. */
export function suggestLocked(rivals, terms) {
  const rate = suggestRate(rivals, terms);
  return rate && { ...rate, ...suggestFee(rivals, { ...terms, apr: rate.apr }) };
}

/** What the order brings its maker over the term. */
export function orderResult({ side, apr, days, feeBps = 0, notional }) {
  const interest = ((side === "short" ? 1 : -1) * notional * apr * days) / 36_500;
  const fee = (notional * feeBps) / 10_000;
  const total = interest + fee;
  return { interest, fee, total, apr: notional > 0 ? (total / notional) * (36_500 / days) : 0 };
}

/**
 * The lowest and highest rate on the chart: whole percents that show everything, within reason.
 * With the user's own `rate` near an edge there is more room beyond it, so he can always go on.
 */
export function chartRange(values, rate = null) {
  const seen = [...values, rate ?? 0].filter((v) => Number.isFinite(v)).map((v) => Math.max(RATE_LIMITS.min, Math.min(RATE_LIMITS.max, v)));
  const range = { min: Math.floor(Math.min(0, ...seen)), max: Math.ceil(Math.max(6, ...seen)) };
  if (rate !== null && rate < range.min + 0.5) range.min = Math.max(RATE_LIMITS.min, range.min - 3);
  if (rate !== null && rate > range.max - 0.5) range.max = Math.min(RATE_LIMITS.max, range.max + 3);
  return range;
}
