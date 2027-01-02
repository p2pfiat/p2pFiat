// Whether the maker of an offer answers now. Makers are strangers to the user: all the order book says of
// them is that they answer, or not. Asked only while Compare Offers is open.
// Pure and DOM-free so it can be unit-tested in Node.

/** An answer, or the lack of one, counts this long. */
export const ANSWER_COUNTS_MS = 5 * 60_000;
/** A maker is asked again after this. */
export const ASK_AGAIN_MS = 60_000;
/** When no relay could be reached, nothing is known about the maker: it is asked again after this. */
export const NO_RELAY_WAIT_MS = 15_000;
/** At most so many makers are asked at once. */
export const MAX_ASKED = 8;

const keyOf = (offer) => String(offer?.pubkey || "").toLowerCase();

/** true or false, or null when not known. `known`: pubkey -> { online, checkedAt }. */
export function makerAnswers(offer, known, nowMs = Date.now()) {
  const seen = known.get(keyOf(offer));
  return seen && nowMs - Number(seen.checkedAt || 0) < ANSWER_COUNTS_MS ? seen.online === true : null;
}

/** One offer of every maker to ask now, in the order of `offers`. `asking`: the pubkeys asked already. */
export function makersToAsk(offers, { known, asking = new Set(), ownPubkey = "", nowMs = Date.now() }) {
  const found = new Map();
  for (const offer of offers) {
    const key = keyOf(offer);
    if (!key || key === ownPubkey.toLowerCase() || found.has(key) || asking.has(key)) continue;
    if (nowMs - Number(known.get(key)?.checkedAt || 0) >= ASK_AGAIN_MS) found.set(key, offer);
  }
  return [...found.values()].slice(0, Math.max(0, MAX_ASKED - asking.size));
}
