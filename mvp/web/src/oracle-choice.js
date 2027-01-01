// Which oracles an offer uses, and whether the user accepts them. The LP (or P2P maker) chooses;
// the user sees them in the offer and takes it or leaves it. The contract must then use exactly
// the oracles of the offer that was taken.
// Pure and DOM-free so it can be unit-tested in Node.

import { AUTO_LOCK_SECS } from "./long-lock.js";
import { P2P_FEE_ASK_BPS, isOrder, offerFeeBps, offerRateBps, sanitizeP2pSpreadBps } from "./p2p-close.js";

const HEX_64 = /^[0-9a-f]{64}$/;

/** { threshold, pubkeys } of a usable k-of-n quorum, or null. */
export function normalizeQuorum(q) {
  const pubkeys = (Array.isArray(q?.oracles) ? q.oracles : []).map((o) => String(o?.pubkey || "").trim().toLowerCase());
  const threshold = Number(q?.threshold);
  if (pubkeys.length < 2 || !pubkeys.every((pk) => HEX_64.test(pk))) return null;
  if (new Set(pubkeys).size !== pubkeys.length) return null; // one oracle must not count twice
  if (!Number.isInteger(threshold) || threshold < 2 || threshold > pubkeys.length) return null;
  return { threshold, pubkeys };
}

/** True when both are the same oracles with the same threshold (names and order do not matter). */
export function sameQuorum(a, b) {
  const x = normalizeQuorum(a);
  const y = normalizeQuorum(b);
  if (!x || !y || x.threshold !== y.threshold) return false;
  return [...x.pubkeys].sort().join() === [...y.pubkeys].sort().join();
}

/**
 * The oracles of an offer for display: [{ pubkey, name, approved }]. A name is only shown for an
 * approved oracle, from the list; what the LP calls an unknown key is not evidence of anything.
 * `approved` is the user's pool: the p2pFiat list plus oracles they added themselves.
 */
export function reviewQuorum(q, approved = []) {
  const quorum = normalizeQuorum(q);
  if (!quorum) return { valid: false, allApproved: false, threshold: 0, oracles: [] };
  const known = new Map(approved.map((o) => [String(o.pubkey).toLowerCase(), o]));
  const oracles = quorum.pubkeys.map((pubkey) => ({
    pubkey,
    name: known.get(pubkey)?.name || "",
    approved: known.has(pubkey),
    own: Boolean(known.get(pubkey)?.custom),
  }));
  return { valid: true, allApproved: oracles.every((o) => o.approved), threshold: quorum.threshold, oracles };
}

/** Whether `offer` can be taken as `side`: an order, of a user or an LP, has one side; else an LP takes both. */
export const offerFitsSide = (offer, side) => !isOrder(offer) || offer.takerSide === side;

/**
 * What taking `offer` as `side` costs, in bps of the amount for a day; below 0 it pays. An LP states
 * the rate the stable side gets, another user the rate they get themselves. The opening fee of a
 * locked term counts per day of that term.
 */
export function takerCostBps(offer, side) {
  const fee = offerFeeBps(offer, side);
  const paid = 0 - offerRateBps(offer.fundingRateBpsPerDay, { p2p: offer.makerType === "p2p", side });
  return paid + (offer.longLock ? fee / Math.max(1, (Number(offer.termSecs) || 0) / 86_400) : fee);
}

/** Whether the long side of `offer` is locked until the end of the term. No other offer is taken, on either side. */
export const locksLong = (offer) => offer?.longLock === true;

/** The offers with the term nearest to `termSecs`, in the order they have. */
export function nearestTerm(offers, termSecs) {
  const apart = (o) => Math.abs(Number(o.termSecs) - termSecs);
  const least = Math.min(...offers.map(apart));
  return offers.filter((o) => apart(o) === least);
}

/**
 * The offer to use for `side` when the user picked none, from `offers` (best first): one whose oracles
 * are all approved, when there is one. The stable side gets a term of about a month; a long, who is the
 * one locked, the shortest there is.
 */
export function pickAutoOffer(offers, approved, side = "short") {
  // a high open fee of another user is for the user to pick
  const open = offers.filter((o) => locksLong(o) && offerFitsSide(o, side) && !(o.makerType === "p2p" && sanitizeP2pSpreadBps(o.spreadBps) > P2P_FEE_ASK_BPS));
  const known = open.filter((o) => reviewQuorum(o.oracleQuorum, approved).allApproved);
  const pool = known.length ? known : open;
  const able = pool.filter((o) => o.canFill !== false);
  return nearestTerm(able.length ? able : pool, side === "long" ? 0 : AUTO_LOCK_SECS)[0] || null;
}

/**
 * Throws unless the quote's oracles may be used: the same as in the offer that was taken, and
 * all approved unless the user picked that offer (`accepted`).
 */
export function checkQuoteOracles({ quoteQuorum, offerQuorum = null, accepted = false, approved = [] }) {
  const review = reviewQuorum(quoteQuorum, approved);
  if (!review.valid) throw new Error("LP quote has no valid set of oracles — refusing");
  if (offerQuorum && !sameQuorum(quoteQuorum, offerQuorum)) {
    throw new Error("LP quote uses other oracles than its offer — refusing");
  }
  if (!review.allApproved && !(accepted && offerQuorum)) {
    throw new Error("This LP uses oracles that are not on your list. Pick its offer under Compare Offers to accept them");
  }
}
