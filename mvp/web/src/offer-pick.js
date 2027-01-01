/**
 * The offer that the user picked under Compare Offers; none means the automatic choice.
 *
 * An order, of another user or an LP, has one side, so it stays picked only as long as the user keeps that. With an
 * order that has one amount the same goes for the amount; one that can be taken in parts stays picked with
 * any amount, as an LP's offer does.
 */
import { amountForOrder, orderRange } from "./order-parts.js";
import { isOrder } from "./p2p-close.js";
import { orderAmountInput } from "./p2p-open.js";

export function createOfferPick() {
  let key = null;
  let quorum = null;
  let order = null; // { side, input, notional, parts } of an order

  const pick = {
    get key() {
      return key;
    },
    /** The oracles that the offer had when it was picked. */
    get quorum() {
      return quorum;
    },
    get isOrder() {
      return order !== null;
    },
    clear() {
      key = quorum = order = null;
    },
    /** Pick `offer`. `wanted`: the amount set now. For an order: what the amount field must say, else null. */
    choose(offerKey, offer, wanted = 0) {
      key = offerKey;
      quorum = offer?.oracleQuorum || null;
      order = null;
      if (!isOrder(offer)) return null;
      const notional = amountForOrder(offer, wanted);
      const range = orderRange(offer);
      order = { side: offer.takerSide === "long" ? "long" : "short", input: orderAmountInput(offer, notional), notional, parts: Boolean(range && range.max > range.min) };
      return order.input;
    },
    /** The user chose another amount: an order with one amount no longer fits. */
    amountChanged() {
      if (order && !order.parts) pick.clear();
    },
    /** The user chose the other side: an order of another user no longer fits. */
    sideChanged() {
      if (order) pick.clear();
    },
    /** Lets go of an order that is taken, cancelled or expired. `offers`: the live ones, by key. */
    dropIfGone(offers, nowSecs = Math.floor(Date.now() / 1000)) {
      if (!order || offers.get(key)?.expiresAt > nowSecs) return false;
      pick.clear();
      return true;
    },
    /** The amount that was set with the picked order while `input` and `side` are still its own, else null. */
    notional(input, side, offers, nowSecs = Math.floor(Date.now() / 1000)) {
      if (!order?.input || order.input !== input || order.side !== side) return null;
      return offers.get(key)?.expiresAt > nowSecs ? order.notional : null;
    },
  };
  return pick;
}
