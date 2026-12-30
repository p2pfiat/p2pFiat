// The rate of a user's own order: how it compares with the other orders, and what to suggest.
// Rates are yearly percentages that the long side pays to the short side, whoever placed the order.
// Pure and DOM-free so it can be unit-tested in Node.

import { rateAt } from "./market-curve.js";

const DAY = 86_400;
const STEP = 0.1; // the smallest change of a rate in the form
const MAX_APR = 100; // more than this is no serious order
const EPS = 1e-9;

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
    .filter((o) => Number.isFinite(o.apr) && Math.abs(o.apr) <= MAX_APR && o.days > 0 && o.feeBps >= 0);

/**
 * Splits the order book for someone who wants to be `side`: what he can take now, and what competes
 * with his own order for the same counterparties. An LP takes both sides, so it is in both lists.
 */
export function splitOffers(offers, { side, days, ownPubkey = "" }) {
  // canFill false: no coins behind it, so it cannot be taken and competes with nobody
  const others = usable(offers.filter((o) => o.canFill !== false && (!ownPubkey || o.pubkey !== ownPubkey)));
  const fits = (o) => {
    if (!o.offer.longLock) return Math.abs(o.days - days) < 0.01;
    return side === "short" ? o.days >= days : o.days <= days; // the lock: a minimum for the short, a maximum for the long
  };
  return {
    takeable: others
      .filter((o) => (o.offer.makerType !== "p2p" || o.offer.takerSide === side) && fits(o))
      .sort((a, b) => (side === "short" ? takerApr(b, "short") - takerApr(a, "short") : takerApr(a, "long") - takerApr(b, "long"))),
    competing: others.filter((o) => o.offer.makerType !== "p2p" || o.offer.makerSide === side),
  };
}

/** The rate after the open fee, which the taker pays, seen by a taker who is `takerSide`. */
export function takerApr({ apr, days, feeBps }, takerSide) {
  const fee = (feeBps * 365) / 100 / days;
  return takerSide === "long" ? apr + fee : apr - fee;
}

/** Orders of other terms are compared by their distance to the market rate of their own term. */
const atTerm = (o, days, market) => {
  const [own, mine] = [rateAt(market, o.days), rateAt(market, days)];
  return own && mine ? { ...o, apr: o.apr - own.apr + mine.apr, days } : { ...o, days };
};

/** The best that a counterparty can get elsewhere: { apr (without fees), net (after the fee) }, or null. */
function bestCompeting(competing, { side, days, market }) {
  if (!competing.length) return null;
  const pick = side === "short" ? Math.min : Math.max; // a long wants to pay little, a short to get much
  const moved = competing.map((o) => atTerm(o, days, market));
  return { apr: pick(...moved.map((o) => o.apr)), net: pick(...moved.map((o) => takerApr(o, side === "short" ? "long" : "short"))) };
}

/** True when this order is better for the other side than every competing one. */
export function isFirstInLine(competing, { side, days, market = null, apr, feeBps = 0 }) {
  const best = bestCompeting(competing, { side, days, market });
  if (!best) return true;
  const mine = takerApr({ apr, days, feeBps }, side === "short" ? "long" : "short");
  return side === "short" ? mine < best.net - EPS : mine > best.net + EPS;
}

/**
 * The rate to start with: { apr, kind }.
 * - "best": just good enough to be first in line.
 * - "market": the market rate, because nothing competes or because being first would cost the user
 *   far more than the market does. Otherwise one absurd (fake) order steers everybody.
 * - null without a market rate: then nothing tells a serious order from an absurd one.
 */
export function suggestRate(competing, { side, days, market = null, feeBps = 0 }) {
  const mkt = rateAt(market, days)?.apr;
  if (mkt === undefined) return null;
  const atMarket = { apr: roundRate(mkt), kind: "market" };
  const best = bestCompeting(competing, { side, days, market });
  if (!best) return atMarket;
  const fee = (feeBps * 365) / 100 / days;
  // seen from the user: the higher `s * apr`, the better for him
  const s = side === "short" ? 1 : -1;
  const most = Math.min(s * best.apr, s * best.net - fee);
  let v = Math.floor(most / STEP + 1e-6) * STEP;
  if (v + fee >= s * best.net - EPS) v -= STEP; // as good as the best is not first in line
  const apr = roundRate(s * v);
  if (s * apr < s * mkt - Math.max(1, Math.abs(mkt) / 2)) return atMarket;
  return { apr, kind: "best" };
}

/** What the order brings its maker over the term. The taker pays the open fee to the maker. */
export function orderResult({ side, apr, days, feeBps = 0, notional }) {
  const interest = ((side === "short" ? 1 : -1) * notional * apr * days) / 36_500;
  const fee = (notional * feeBps) / 10_000;
  const total = interest + fee;
  return { interest, fee, total, apr: notional > 0 ? (total / notional) * (36_500 / days) : 0 };
}

/** The lowest and highest rate on the chart: whole percents that show everything, within reason. */
export function chartRange(values) {
  const seen = values.filter((v) => Number.isFinite(v)).map((v) => Math.max(-20, Math.min(40, v)));
  return { min: Math.min(0, Math.floor(Math.min(0, ...seen))), max: Math.max(6, Math.ceil(Math.max(0, ...seen))) };
}
