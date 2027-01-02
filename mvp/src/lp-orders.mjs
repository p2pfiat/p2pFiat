// The operator's own orders and which offers are switched off. An order is what a user makes with
// "Make Order": one side, an amount that several users can take parts of, a term that locks the long
// side, a rate and an opening fee. Unlike a user's order it can stay open until it is cancelled.
// Kept in the LP's records, so it survives a restart. Pure, so it can be unit-tested.

import { RATE_LIMITS, aprToBpsPerDay } from "../web/src/make-order.js";
import { isP2pFeeBps } from "../web/src/p2p-close.js";
import { isLockedTerm } from "../web/src/p2p-open.js";
import { orderIdOf } from "../web/src/offerbook.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";

const DAY = 86_400;
export const MAX_ORDERS = 20;
const MAX_AMOUNT = 1_000_000;
const MIN_OPEN_SECS = 60;
const MAX_OPEN_SECS = 365 * DAY;

const cents = (x) => Math.round(Number(x) * 100) / 100;
const isNum = (v) => typeof v === "number" && Number.isFinite(v);

/**
 * Checks what the operator asks for and returns the order as it is kept. `params` is an order of the
 * Make Order form: the rate is what the maker gets, the fee goes from the taker to the maker. Kept, as
 * in every offer of an LP: the rate that the short gets and the fee that the short gives the long.
 * `expirySecs` null: until it is cancelled.
 */
export function newOrder(params, { id, maxNotional, currencies = ["USD", "EUR"], nowSecs }) {
  const { side, currency, notional, minNotional, termSecs, fundingRateBpsPerDay, spreadBps, expirySecs = null } = params || {};
  if (side !== "short" && side !== "long") throw new Error("side must be short or long");
  if (!currencies.includes(currency)) throw new Error(`currency must be ${currencies.join(" or ")}`);
  if (!isNum(notional) || !(cents(notional) >= 1) || notional > MAX_AMOUNT) throw new Error(`the amount must be between 1 and ${MAX_AMOUNT}`);
  if (!isNum(minNotional) || !(cents(minNotional) >= 1) || cents(minNotional) > cents(notional)) throw new Error("the smallest part must be at least 1, and not more than the amount");
  if (cents(minNotional) > maxNotional) throw new Error(`this LP opens at most ${maxNotional} ${currency} per position: let others take a smaller part`);
  if (!isLockedTerm(termSecs)) throw new Error("this is not a term that locks the long side");
  const takerSide = side === "short" ? "long" : "short";
  if (!Number.isInteger(spreadBps) || !isP2pFeeBps(spreadBps, { takerSide, longLock: true })) throw new Error("bad opening fee");
  const lockFeeBps = (side === "short" ? -spreadBps : spreadBps) + 0;
  if (lockFeeBps < 0) throw new Error("the opening fee goes from the short to the long");
  const rate = (side === "long" ? -fundingRateBpsPerDay : fundingRateBpsPerDay) + 0;
  if (!isNum(fundingRateBpsPerDay) || rate < aprToBpsPerDay(RATE_LIMITS.min) || rate > aprToBpsPerDay(RATE_LIMITS.max)) {
    throw new Error(`the rate must be between ${RATE_LIMITS.min}% and ${RATE_LIMITS.max}% a year`);
  }
  if (expirySecs !== null && !(Number.isInteger(expirySecs) && expirySecs >= MIN_OPEN_SECS && expirySecs <= MAX_OPEN_SECS)) throw new Error("bad time for the order to stay open");
  return {
    id,
    side,
    currency,
    notional: cents(notional),
    minNotional: cents(minNotional),
    termSecs,
    fundingRateBpsPerDay: rate,
    lockFeeBps,
    createdAt: nowSecs,
    expiresAt: expirySecs === null ? null : nowSecs + expirySecs,
  };
}

/**
 * What is left of an order. `taken`: [{ orderId, notional }] of every position made from it, also a
 * closed one, and of every opening that is under way: that part must not be given away twice.
 */
export function leftOf(order, taken) {
  return Math.max(0, cents(order.notional - taken.filter((t) => t.orderId === order.id).reduce((n, t) => n + Number(t.notional), 0)));
}

export const hasEnded = (order, nowSecs) => order.expiresAt !== null && nowSecs >= order.expiresAt;

/**
 * What someone can take of it now: { left, min, max, state }. `lowest`: the smallest locked position
 * there can be at this price; `state`: "open", "filled" (less than the smallest part is left),
 * "expired", or "too small" (what is left cannot pay a watchtower at this price).
 */
export function orderNow(order, { taken, lowest, maxNotional, nowSecs }) {
  const left = leftOf(order, taken);
  const min = Math.max(order.minNotional, lowest);
  const max = Math.min(left, maxNotional);
  const state = hasEnded(order, nowSecs) ? "expired" : left < order.minNotional ? "filled" : max < min ? "too small" : "open";
  return { left, min, max, state };
}

/** The order in the event for the order book. */
export const offeredOrder = (order, { min, max }) => ({
  id: order.id,
  takerSide: order.side === "short" ? "long" : "short",
  termSecs: order.termSecs,
  fundingRateBpsPerDay: order.fundingRateBpsPerDay,
  lockFeeBps: order.lockFeeBps,
  minNotional: min,
  maxNotional: max,
});

// ---- The offers that the LP makes by itself: each has a name, and can be switched off.

/** An offer without a lock, from the configuration. */
export const tierId = (termSecs) => `term-${termSecs}`;
/** An offer at the market rate that locks the long side. */
export const lockedId = (termSecs) => `locked-${termSecs}`;

/**
 * That offer in the order book: an order for each side, as a user would make them. The ids stay the same
 * from one event to the next, also after a restart. `range`: { min, max }, the amounts it can be taken for.
 */
export const offeredTerm = (term, lpPubHex, range) =>
  ["short", "long"].map((takerSide) => ({
    id: orderIdOf(hex.encode(sha256(new TextEncoder().encode(`${lpPubHex}:${term.termSecs}:${takerSide}`)))),
    takerSide,
    termSecs: term.termSecs,
    fundingRateBpsPerDay: term.fundingRateBpsPerDay,
    lockFeeBps: term.lockFeeBps,
    minNotional: range.min,
    maxNotional: range.max,
  }));

export const isOff = (settings, id) => Array.isArray(settings?.off) && settings.off.includes(id);

/** The settings with offer `id` switched on or off. */
export function switchOffer(settings, id, on) {
  const others = (Array.isArray(settings?.off) ? settings.off : []).filter((x) => x !== id);
  return { ...settings, off: on ? others : [...others, id] };
}
