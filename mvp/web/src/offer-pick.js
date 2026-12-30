/**
 * The offer that the user picked under Compare Offers; none means the automatic choice.
 *
 * An order of another user has a fixed amount and side, so it stays picked only as long as the user
 * leaves those as they are. An LP's offer stays picked with any amount and side.
 */
import { orderAmountInput } from "./p2p-open.js";

export function createOfferPick() {
  let key = null;
  let quorum = null;
  let order = null; // { side, input, notional } of an order of another user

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
    /** Pick `offer`. For an order with a fixed amount: what the amount field must say, else null. */
    choose(offerKey, offer) {
      key = offerKey;
      quorum = offer?.oracleQuorum || null;
      const input = orderAmountInput(offer);
      order =
        offer?.makerType === "p2p"
          ? { side: offer.takerSide === "long" ? "long" : "short", input, notional: Number(offer.exactNotional || 0) }
          : null;
      return input;
    },
    /** The user chose another amount or side: an order of another user no longer fits. */
    amountOrSideChanged() {
      if (order) pick.clear();
    },
    /** Lets go of an order that is taken, cancelled or expired. `offers`: the live ones, by key. */
    dropIfGone(offers, nowSecs = Math.floor(Date.now() / 1000)) {
      if (!order || offers.get(key)?.expiresAt > nowSecs) return false;
      pick.clear();
      return true;
    },
    /** The exact amount of the picked order while `input` and `side` are still its own, else null. */
    notional(input, side, offers, nowSecs = Math.floor(Date.now() / 1000)) {
      if (!order?.input || order.input !== input || order.side !== side) return null;
      return offers.get(key)?.expiresAt > nowSecs ? order.notional : null;
    },
  };
  return pick;
}
