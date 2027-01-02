// The list under Compare Offers: what a taker compares, grouped by term. It must stay readable with many
// LPs and many orders of users, so a term shows one offer until the user asks for the others. Who made an
// offer is left out: nobody has to trust the maker. Only oracles that are not approved are worth a warning.
// Pure and DOM-free so it can be unit-tested in Node.

import { offerApr, takerApr } from "./make-order.js";
import { reviewQuorum } from "./oracle-choice.js";
import { offerFeeBps } from "./p2p-close.js";

const DAY = 86_400;
/** At most this many offers of one term are listed. */
export const MAX_PER_TERM = 20;

/**
 * The offers for a taker who is `side`, by term, shortest first: [{ termSecs, rows }]. A row has the rate
 * per year, the fee that he pays (below zero: gets) and the rate after that fee. `offers` come best first;
 * in a term those stay ahead that have coins behind them, whose maker did not fail to answer (`answers`:
 * true, false, or null when not known) and whose oracles are all in `approved`. The user's own order,
 * which he cannot take, comes last.
 */
export function offersByTerm(offers, { side, approved = [], ownPubkey = "", answers = () => null }) {
  const groups = new Map();
  for (const offer of offers) {
    const termSecs = Number(offer.termSecs || DAY);
    const [apr, feeBps] = [offerApr(offer), offerFeeBps(offer, side)];
    const row = {
      offer,
      apr,
      feeBps,
      net: takerApr({ apr, days: termSecs / DAY, feeBps }, side),
      own: Boolean(ownPubkey) && offer.pubkey === ownPubkey,
      funded: offer.canFill !== false,
      answers: answers(offer),
      oraclesOk: reviewQuorum(offer.oracleQuorum, approved).allApproved,
    };
    groups.set(termSecs, [...(groups.get(termSecs) || []), row]);
  }
  const last = (r) => (r.own ? 8 : 0) + (r.funded ? 0 : 4) + (r.answers === false ? 2 : 0) + (r.oraclesOk ? 0 : 1);
  return [...groups].sort(([a], [b]) => a - b).map(([termSecs, rows]) => ({ termSecs, rows: rows.sort((a, b) => last(a) - last(b)) }));
}

/** The rows of a term to show: the first and the one in use, or all of them (at most `MAX_PER_TERM`) when `open`. */
export function shownRows(rows, { open = false, inUse = () => false } = {}) {
  return rows.filter((r, i) => i < (open ? MAX_PER_TERM : 1) || inUse(r));
}
