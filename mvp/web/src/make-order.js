// The rate of a user's own order: how it compares with the other orders, and what to suggest.
// Rates are yearly percentages that the long side pays to the short side, whoever placed the order.
// An open fee (`feeBps`) goes from the taker to the maker; below zero from the maker to the taker.
// Pure and DOM-free so it can be unit-tested in Node.

import { rateAt } from "./market-curve.js";
import { MAX_P2P_SPREAD_BPS, priceP2pQuote } from "./p2p-close.js";

const DAY = 86_400;
const STEP = 0.1; // the smallest change of a rate in the form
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

/** The offers in a usable form: { offer, apr, days, feeBps }. */
const usable = (offers) =>
  offers
    .map((offer) => ({ offer, apr: offerApr(offer), days: Number(offer.termSecs || DAY) / DAY, feeBps: Number(offer.spreadBps || 0) }))
    .filter((o) => Number.isFinite(o.apr) && Math.abs(o.apr) <= MAX_APR && o.days > 0 && (o.feeBps >= 0 || o.offer.longLock === true));

/**
 * True when the maker has the coin for this offer (`amount`: for an LP; an order has its own amount).
 * Until the coin is looked up on Arkade, the maker's own claim counts.
 */
export function isFunded(offer, { amount, spot }) {
  const coin = offer.pofVerified ? offer.maxVtxoSats : offer.availableLiquiditySats;
  if (offer.makerType !== "p2p") return !(coin < (amount / spot) * 1e8);
  const [notional, at] = [Number(offer.exactNotional), Number(offer.spotPrice) || spot];
  // priced as the maker did when he posted it: the coin may be exactly enough
  return notional > 0 && !(coin < priceP2pQuote({ side: offer.takerSide, notional, spotPrice: at, spreadBps: offer.spreadBps }).lpCollateralSats);
}

/**
 * Splits the order book for someone who wants to be `side`: what he can take now, and what competes
 * with his own order for the same counterparties. An LP takes both sides, so it is in both lists.
 * `longLock`: he chose a term in which the long cannot close. Such an order only competes with others
 * that lock the long: without the lock it is something else, worth less to a short and more to a long.
 */
export function splitOffers(offers, { side, days, longLock = false, ownPubkey = "" }) {
  // canFill false: no coins behind it, so it cannot be taken and competes with nobody
  const others = usable(offers.filter((o) => o.canFill !== false && (!ownPubkey || o.pubkey !== ownPubkey)));
  const fits = (o) => {
    // a short who wants the lock gets it, a long who does not want it stays free
    if (side === "short" ? longLock && !o.offer.longLock : !longLock && o.offer.longLock) return false;
    if (!o.offer.longLock) return Math.abs(o.days - days) < 0.01;
    return side === "short" ? o.days >= days : o.days <= days; // the lock: a minimum for the short, a maximum for the long
  };
  return {
    takeable: others
      .filter((o) => (o.offer.makerType !== "p2p" || o.offer.takerSide === side) && fits(o))
      .sort((a, b) => (side === "short" ? takerApr(b, "short") - takerApr(a, "short") : takerApr(a, "long") - takerApr(b, "long"))),
    competing: others.filter((o) => Boolean(o.offer.longLock) === longLock && (o.offer.makerType !== "p2p" || o.offer.makerSide === side)),
  };
}

/** The rate after the open fee, seen by a taker who is `takerSide`. */
export function takerApr({ apr, days, feeBps }, takerSide) {
  const fee = (feeBps * 365) / 100 / days;
  return takerSide === "long" ? apr + fee : apr - fee;
}

/**
 * Orders of other terms are compared by their distance to the market rate of their own term.
 * They keep their own term, because their open fee is spread over that.
 */
const atTerm = (o, days, market) => {
  const [own, mine] = [rateAt(market, o.days), rateAt(market, days)];
  return own && mine ? { ...o, apr: o.apr - own.apr + mine.apr } : o;
};

/** The offer that a counterparty would take instead: { apr (without the fee), net (after the fee) }, or null. */
function bestCompeting(competing, { side, days, market }) {
  const taker = side === "short" ? "long" : "short";
  const s = taker === "short" ? 1 : -1; // a long wants to pay little, a short to get much
  let best = null;
  for (const o of competing) {
    const moved = atTerm(o, days, market);
    const [apr, net] = [moved.apr, takerApr(moved, taker)];
    if (!best || s * (net - best.net) > EPS || (Math.abs(net - best.net) <= EPS && s * (apr - best.apr) > 0)) best = { apr, net };
  }
  return best;
}

/** True when this order is better for the other side than every competing one. */
export function isFirstInLine(competing, { side, days, market = null, apr, feeBps = 0 }) {
  const best = bestCompeting(competing, { side, days, market });
  if (!best) return true;
  const mine = takerApr({ apr, days, feeBps }, side === "short" ? "long" : "short");
  return side === "short" ? mine < best.net - EPS : mine > best.net + EPS;
}

/** An order further from the market than this (in points) is no serious one: it does not steer the others. */
const SERIOUS = 10;
const serious = (competing, { side, days, market }, mkt) => {
  const taker = side === "short" ? "long" : "short";
  return competing.filter((o) => Math.abs(takerApr(atTerm(o, days, market), taker) - mkt) <= SERIOUS + EPS);
};
/** With yield in the market, a short never starts by giving more than all of it away. */
const shortFloor = (mkt) => (mkt > 0 ? 0 : -Infinity);

/**
 * The most competitive rate, to start with: { apr }, or null without a market rate.
 * - a short asks the lowest yield: the market rate, or less when another order asks less
 * - a long pays the highest: the market rate, or more when another order pays more
 */
export function suggestRate(competing, { side, days, market = null, feeBps = 0 }) {
  const mkt = rateAt(market, days)?.apr;
  if (mkt === undefined) return null;
  const best = bestCompeting(serious(competing, { side, days, market }, mkt), { side, days, market });
  if (!best) return { apr: roundRate(mkt) };
  const fee = (feeBps * 365) / 100 / days;
  // seen from the user: the higher `s * apr`, the better for him
  const s = side === "short" ? 1 : -1;
  const most = Math.min(s * mkt, s * best.net - fee);
  let v = Math.floor(most / STEP + 1e-6) * STEP;
  if (v + fee >= s * best.net - EPS) v -= STEP; // as good as the best is not first in line
  // nothing asks less than the market: that rate as it is shown, not rounded down
  if (s * roundRate(mkt) + fee < s * best.net - EPS) v = s * roundRate(mkt);
  return { apr: roundRate(side === "short" ? Math.max(v, shortFloor(mkt)) : s * v) };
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

/** The part of the yield that the short gives away in this offer, 0 to 1. `makerSide`: the maker's side. */
export function feeShare({ apr, days, feeBps }, makerSide) {
  const all = (apr * days * 100) / 365;
  const given = lockedFeeBps(makerSide, feeBps);
  return all > 0 ? Math.max(0, Math.min(1, given / all)) : given > 0 ? 1 : 0;
}

/**
 * The most competitive opening fee with the rate `apr` that the user chose: { feeBps }, from short to long.
 * Just enough to be first in line: a short gives at most the whole yield, a long asks at most the fair fee
 * (0 when his rate is too low to be first). Half of the yield when nothing competes.
 */
export function suggestFee(competing, { side, days, market = null, apr }) {
  const fair = fairFeeBps(apr, days);
  const mkt = rateAt(market, days)?.apr;
  const rivals = mkt === undefined ? competing : serious(competing, { side, days, market }, mkt);
  const best = bestCompeting(rivals, { side, days, market });
  if (!best) return { feeBps: fair };
  const equal = ((apr - best.net) * days * 100) / 365; // with this fee it is as good as the best
  const feeBps = side === "short" ? Math.min(wholeFeeBps(apr, days), Math.floor(equal + 1e-6) + 1) : Math.min(fair, Math.ceil(equal - 1e-6) - 1);
  return { feeBps: Math.max(0, feeBps) };
}

/** What an order with a locked term starts with: { apr, feeBps } (as above), or null without a market rate. */
export function suggestLocked(competing, { side, days, market = null }) {
  const mkt = rateAt(market, days)?.apr;
  if (mkt === undefined) return null;
  const best = bestCompeting(serious(competing, { side, days, market }, mkt), { side, days, market });
  // The market rate; the fee makes the difference. Not the rate of the best order: a high rate with a high
  // fee is worth the same to the other side, but the short does not get the fee back when he leaves early.
  let apr = roundRate(mkt);
  if (best) {
    const above = roundRate((Math.floor(best.net / STEP + 1e-6) + 1) * STEP);
    const below = roundRate((Math.ceil(best.net / STEP - 1e-6) - 1) * STEP);
    // a long pays more when others do; a short without a yield to give a fee from asks less
    if (side === "long") apr = Math.max(apr, above);
    else if (!(apr > 0)) apr = Math.min(apr, below);
  }
  return { apr, ...suggestFee(competing, { side, days, market, apr }) };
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
