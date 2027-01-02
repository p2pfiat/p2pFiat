// An order of a user can be taken in parts, as an LP's offer: anyone takes an amount between the
// smallest part and what is left, until less than the smallest part is left.

import { fillState } from "./my-order.js";
import { lockedOrderRefusal, paysWatchtower, priceLockedP2pQuote } from "./p2p-open.js";
import { offerFeeBps, priceP2pQuote } from "./p2p-close.js";

const cents = (x) => Math.floor(Number(x) * 100 + 1e-6) / 100;

/**
 * What an order in the order book can be taken for, { min, max }, or null. Older apps only name one amount.
 * `mostNow`, when known: no more than the maker has a coin for. Without any coin it is what the maker asks.
 */
export function orderRange(offer) {
  const exact = Number(offer?.exactNotional || 0);
  const [min, max] = exact > 0 ? [exact, exact] : [Number(offer?.minNotionalUsd), Number(offer?.maxNotionalUsd)];
  return min > 0 && max >= min && Number.isFinite(max) ? { min, max: offer.mostNow > 0 ? Math.min(max, offer.mostNow) : max } : null;
}

/** How the range of an order reads: "exactly $5.00" or "$2.00 to $50.00". */
export const rangeText = (r, money) => (!r ? "" : r.min === r.max ? `exactly ${money(r.max)}` : `${money(r.min)} to ${money(r.max)}`);

/** Whether an order can be taken for `amount`. */
export function orderTakes(offer, amount) {
  const r = orderRange(offer);
  return Boolean(r) && amount >= r.min && amount <= r.max;
}

/** The amount nearest to `amount` that an order can be taken for, or 0. */
export function amountForOrder(offer, amount) {
  const r = orderRange(offer);
  return r ? Math.min(r.max, Math.max(r.min, Number(amount) || 0)) : 0;
}

/** The smallest part of an order; the whole of it when the maker allows no parts. */
export const smallestPart = (order) => Math.min(Number(order.minNotional || order.notional), order.notional);

/**
 * What is left of an order: { left, busy }. `fills`: every try to fill it, { positionId, at, notional,
 * done }; `positions`: this wallet's records. A try whose outcome is not known yet (`busy`) counts as
 * filled, or that part could be filled twice.
 */
export function orderLeft(order, fills, positions, nowSecs) {
  let left = order.notional;
  let busy = false;
  for (const f of fills) {
    const state = f.done ? "filled" : fillState(f, positions, nowSecs);
    if (state === "free") continue;
    left -= f.notional;
    busy ||= state === "busy";
  }
  return { left: Math.max(0, cents(left + 1e-9)), busy };
}

/** What both sides put in for `notional` of the order. */
export const pricePart = (order, notional, spotPrice) =>
  (order.longLock ? priceLockedP2pQuote : priceP2pQuote)({ side: order.takerSide, notional, spotPrice, spreadBps: order.spreadBps || 0 });

/**
 * The most that an offer of the order book can be taken for with one coin of `coinSats` of its maker, as one
 * coin fills an open; 0 when that is less than its smallest amount. When the coin is the limit there is a
 * little room: the BTC price may be lower at the open.
 */
export function mostForCoin(offer, coinSats) {
  const r = orderRange({ ...offer, mostNow: undefined });
  const spot = Number(offer.spotPrice);
  if (!r || !(coinSats > 0) || !(spot > 0)) return 0;
  const order = { takerSide: offer.takerSide, longLock: offer.longLock, spreadBps: offerFeeBps(offer, offer.takerSide) };
  const need = pricePart(order, r.max, spot).lpCollateralSats;
  const most = need <= coinSats ? r.max : cents((r.max * coinSats * 0.99) / need);
  return most >= r.min ? most : 0;
}

/**
 * The smallest amount that anyone can take of such an order at this price, whatever its maker chose: a
 * locked term must pay a watchtower, which costs more dollars when BTC rises. Not above `most`.
 */
export function lowestPart(order, spotPrice, most) {
  const enough = (notional) => !order.longLock || paysWatchtower(pricePart(order, notional, spotPrice).totalCollateralSats);
  let [no, yes] = [99, Math.floor(most * 100)]; // in cents; from 1 dollar or euro on
  if (yes <= 100 || enough(1)) return Math.min(1, most);
  while (yes - no > 1) {
    const mid = Math.floor((no + yes) / 2);
    if (enough(mid / 100)) yes = mid;
    else no = mid;
  }
  return yes / 100;
}

/**
 * What the order can be taken for now: { min, max }, or { problem: { text, coins } }.
 * `left`: see orderLeft; `coinSats`: the largest coin that can be used for it, as one coin fills a part;
 * `spotPrice` and `watchtowerPubHex` of now.
 */
export function partsNow(order, { left, coinSats, spotPrice, watchtowerPubHex }) {
  const { totalCollateralSats } = pricePart(order, left, spotPrice);
  const why = order.longLock && lockedOrderRefusal({ ...order, totalCollateralSats, watchtowerPubHex });
  if (why) return { problem: { text: why } };
  const min = Math.max(smallestPart(order), order.longLock ? lowestPart(order, spotPrice, left) : 0);
  const need = (notional) => pricePart(order, notional, spotPrice).lpCollateralSats;
  let max = left;
  if (need(max) > coinSats) max = cents((left * coinSats) / need(left));
  while (max >= min && need(max) > coinSats) max = cents(max - 0.01);
  if (max < min) {
    const text = `your Spending has no coin of ${need(min).toLocaleString("en-US")} sats${order.longLock ? " that lasts long enough" : ""} for it now`;
    return { problem: { text, coins: true } };
  }
  return { min, max };
}
