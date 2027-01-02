// Renewing the protection of a stable position after a fall of BTC. At 25% down half of the long's
// money is gone. A roll adds no collateral, so the position is closed and opened again at the price
// of now, against a new long: both sides then have the same reserve again.
//
// When the new long is the one there was, it is first asked to do both in one transaction, by adding
// its side to the contract (`topUpFirst`): one price, and the user is never in bitcoin. Nothing
// depends on it: without its signature the position is closed and opened again in two steps.
//
// Those steps, and finishing them after an interruption, are those of a send that sends nothing (see
// fiat-send.js). Pure and DOM-free (the wallet is passed in), so it can be unit-tested in Node.
import { canFundSend, MIN_NOTIONAL, settleFiatSend } from "./fiat-send.js";
import { AUTO_LOCK_SECS, longLockOf } from "./long-lock.js";
import { locksLong, nearestTerm, offerFitsSide, reviewQuorum } from "./oracle-choice.js";
import { offerFeeBps } from "./p2p-close.js";
import { coverPrice, equalReservePrice } from "./settle-check.js";

/** The fall since both sides had the same reserve from which the protection is renewed. */
export const RENEW_COVER_FALL_PCT = 25;
/** What opening again may cost (0.5%), and the lowest rate; also for the LP's quote, see checkQuote. */
export const RENEW_COVER_LIMITS = { maxFeeBps: 50, minRateBps: 0 };
/** What the user may accept beyond that, seeing the cost first: 5%, and about 110% a year. Worse is no offer. */
export const DEARER_COVER_LIMITS = { maxFeeBps: 500, minRateBps: -30 };
/** For a new term without a tap (see term-renewal.js): a fee that the yield of that term pays back, and never above 2%. */
export const TERM_LIMITS = { withinYield: true, maxFeeBps: 200, minRateBps: 0 };
/** What Spending may add, for the spread between closing and opening: 1% of what closing released. */
const SPENDING_SHARE = 0.01;

/**
 * How far BTC fell since both sides of the contract had the same reserve, in %; null without the
 * numbers. From what is in the pool: a roll sets a new opening price, but adds no collateral.
 */
export function coverFallPct(pos, spot) {
  const start = coverPrice(pos, spot) ? equalReservePrice(pos) : null;
  return start ? (1 - Number(spot) / start) * 100 : null;
}

/** Whether this wallet's stable position `pos` should get a new long now. */
export function coverRenewalDue(pos, spot) {
  const fall = canFundSend(pos) ? coverFallPct(pos, spot) : null;
  return fall !== null && fall >= RENEW_COVER_FALL_PCT;
}

/** What the card says then. */
export function coverRenewalText(pos, spot, sym = "$") {
  const { price, dropPct } = coverPrice(pos, spot);
  const at = `${sym}${Math.round(price).toLocaleString("en-US")}`;
  const fell = `⚠ BTC fell ${Math.floor(coverFallPct(pos, spot))}% since this position had its full reserve.`;
  return dropPct > 0
    ? `${fell} You are covered in full down to ${at} (${dropPct < 1 ? "less than 1" : Math.floor(dropPct)}% below now). Renewing brings that back to about 50%.`
    : `${fell} It no longer covers your full amount. Renewing keeps what is left from falling further.`;
}

// never below zero: an offer cannot make its price look better with it
const openingFeeBps = (o) => (String(o?.feePayerRole || "user") === "user" ? Math.max(0, Number(o?.openingFeeBps || 0)) : 0);
/** All that opening with `offer` costs the stable side: what is in the price, and the opening fee. */
export const coverCostBps = (offer) => offerFeeBps(offer, "short") + openingFeeBps(offer);
/**
 * `limits` in numbers, for `offer` and for the quote of its LP (see checkQuote). Those of a new term follow
 * from the offer; its rate is then a limit too, as the fee was weighed against it.
 */
export function limitsFor(offer, limits) {
  if (!limits.withinYield) return limits;
  const rate = Number(offer.fundingRateBpsPerDay);
  const earned = (rate * Number(offer.termSecs)) / 86_400;
  return { maxFeeBps: Math.min(limits.maxFeeBps, earned > 0 ? earned : 0), minRateBps: Math.max(limits.minRateBps, rate - 1e-6) };
}
const within = (o, limits) => {
  const { maxFeeBps, minRateBps } = limitsFor(o, limits);
  return coverCostBps(o) <= maxFeeBps && Number(o.fundingRateBpsPerDay) >= minRateBps;
};

/** The same for what the LP answers: in a quote all that is in the price is in `spreadBps`, also for a locked term. */
const quoteCostBps = (quote, offer) => Number(quote.spreadBps ?? offerFeeBps(offer, "short")) + openingFeeBps(quote);

/** What a user who accepts `offer` agrees to: its cost and its rate, or the app's own limits where those are wider. */
export const agreedCoverLimits = (offer, feeBps = coverCostBps(offer)) => ({
  maxFeeBps: Math.max(RENEW_COVER_LIMITS.maxFeeBps, feeBps),
  minRateBps: Math.min(RENEW_COVER_LIMITS.minRateBps, Number(offer.fundingRateBpsPerDay ?? 3)),
});
/** What the user agreed to in coverConfirmText: the `quote` they saw, not the offer, which can be worse. */
export const confirmedCoverLimits = (quote, offer) => agreedCoverLimits(quote, quoteCostBps(quote, offer));

/**
 * The limits of a new term once its `quote` is known, for when that offer is gone after the close: another
 * one may not cost more than this quote, or than the app accepts after a fall.
 */
export const quotedTermLimits = (quote, offer) => ({
  ...TERM_LIMITS,
  maxFeeBps: Math.min(TERM_LIMITS.maxFeeBps, Math.max(RENEW_COVER_LIMITS.maxFeeBps, quoteCostBps(quote, offer))),
});

/** Like pickCoverOffer, but the best offer that costs more than `limits`: only the user can accept it. */
export function pickDearerOffer(offers, { limits = RENEW_COVER_LIMITS, ...opts }) {
  return pickCoverOffer((offers || []).filter((o) => !within(o, limits)), { ...opts, limits: DEARER_COVER_LIMITS });
}

/** What a fee and a rate come to for `amount`. */
function costText({ feeBps, amount, fmt }) {
  const fee = (amount * feeBps) / 10_000;
  return fee === 0 ? "nothing" : `${fee < 0.01 ? `less than ${fmt(0.01)}` : `about ${fmt(fee)}`} (${Number((feeBps / 100).toFixed(2))}%)`;
}
function yieldText({ rateBps, amount, fmt, rate }) {
  const month = (amount * -rateBps * 30) / 10_000;
  return `${rate(rateBps)}${month > 0 ? ` (you pay ${month < 0.01 ? `less than ${fmt(0.01)}` : `about ${fmt(month)}`} a month)` : ""}`;
}

const pct = (bps) => `${Number((bps / 100).toFixed(2))}%`;
/**
 * Why an offer for a new term is too dear for the app, or "" when that is not what `limits` are about.
 * With the numbers: a yield "a year" does not show that an opening fee is more than one term earns.
 */
function dearTerm({ feeBps, rateBps, termSecs, limits }) {
  if (!limits?.withinYield) return "";
  const earned = (rateBps * Number(termSecs)) / 86_400;
  const own = "that the app accepts by itself";
  const why = feeBps > earned ? "than it yields" : feeBps > limits.maxFeeBps ? `than the ${pct(limits.maxFeeBps)} ${own}` : "than the app accepts by itself";
  return `costs more ${why}: opening ${pct(feeBps)}, yield over its ${Math.round(Number(termSecs) / 86_400)} days ${pct(earned)}`;
}

/** Why the app does not take `offer` by itself; `limits`: what it is held against. */
export function dearerCoverText({ offer, amount, fmt, rate, limits = RENEW_COVER_LIMITS }) {
  const feeBps = coverCostBps(offer);
  const rateBps = Number(offer.fundingRateBpsPerDay);
  const term = dearTerm({ feeBps, rateBps, termSecs: offer.termSecs, limits });
  if (term) return `The best offer now ${term} (${rate(rateBps)})`;
  return `The best offer now costs more than the app accepts by itself: opening ${costText({ feeBps, amount, fmt })}, yield ${yieldText({ rateBps, amount, fmt, rate })}`;
}

/** How long the long of the new position should be locked: `pos.lockSecs`, or as long as it was, or about a month. */
const wantedLockSecs = (pos) => Number(pos?.lockSecs) || (longLockOf(pos?.disputeManifest) && Number(pos.termSecs)) || AUTO_LOCK_SECS;

/**
 * The offer that the app takes by itself for the stable side, to open `pos` again or to open a new one,
 * from `offers` (best first for that side), or null. Only an LP: an order of another user has an amount
 * of its own. Its oracles must be on the user's list, its funds proven and its long side locked; the term
 * is the nearest to what `pos` wants. Offers in `failed` (keys) come last.
 */
export function pickCoverOffer(
  offers,
  { pos, approved, limits = RENEW_COVER_LIMITS, offerKey = null, failed = new Set(), keyOf = (o) => o.offerKey }
) {
  const all = (offers || []).filter(
    (o) =>
      o.makerType !== "p2p" &&
      locksLong(o) &&
      offerFitsSide(o, "short") &&
      o.canFill &&
      o.pofVerified &&
      within(o, limits) &&
      reviewQuorum(o.oracleQuorum, approved).allApproved
  );
  const untried = all.filter((o) => !failed.has(keyOf(o)));
  const fits = untried.length ? untried : all;
  const seen = offerKey && fits.find((o) => keyOf(o) === offerKey);
  if (seen) return seen;
  const near = nearestTerm(fits, wantedLockSecs(pos));
  const best = near[0] || null;
  // at the same terms the long there is comes first
  const asGood = (o) =>
    Number(o.termSecs) === Number(best.termSecs) &&
    Number(o.fundingRateBpsPerDay) >= Number(best.fundingRateBpsPerDay) &&
    coverCostBps(o) <= coverCostBps(best);
  return near.find((o) => sameLong(pos, o) && asGood(o)) || best;
}

/**
 * The first offer whose LP answers with a good quote: { target, quote }, or null without an offer.
 * `find()` gives the best target that is not in `failed` (or one that is, when there is no other),
 * `quote(target)` asks its LP. An LP that does not answer goes in `failed` and the next one is asked;
 * when none is left the last error comes out. Without a price of our own no LP can be checked.
 */
export async function firstQuote({ find, quote, keyOf, failed }) {
  let last = null;
  for (;;) {
    const target = await find();
    if (!target || failed.has(keyOf(target))) {
      if (last) throw last;
      return null;
    }
    try {
      return { target, quote: await quote(target) };
    } catch (err) {
      if (err?.noIndependentSpot) throw err;
      failed.add(keyOf(target));
      last = err;
    }
  }
}

const low = (x) => String(x || "").toLowerCase();
/** Whether `offer` is of the LP that is on the other side of `pos` now. */
const sameLong = (pos, offer) => Boolean(offer?.pubkey) && low(offer.pubkey) === low(pos?.lpPubkey || pos?.lpPubHex);

/**
 * Whether the renewal can be tried in one transaction: with the LP that is there, for the whole
 * `amount`, and without a lock. A lock is always a new contract, and the app takes no offer without
 * one any more, so now this is never so.
 */
export function canTopUp(pos, offer, amount) {
  return (
    !pos.p2p &&
    offer.makerType !== "p2p" &&
    !offer.longLock &&
    !longLockOf(pos.disputeManifest) &&
    sameLong(pos, offer) &&
    Number(amount) === Number(pos.notional ?? pos.notionalUsd)
  );
}

/**
 * One transaction with the long there is: `wallet.topUp()` resolves to the renewed position. Null
 * when that did not work and the position is untouched, so that the two steps can follow. Throws
 * when it is half done: then those would come on top of it.
 */
export async function topUpFirst(positionId, wallet) {
  try {
    return await wallet.topUp();
  } catch (err) {
    if (!untouched(wallet.positions()[positionId])) throw err;
    wallet.onRefused?.(err);
    return null;
  }
}

/**
 * How much to open again, given a `quote` for the whole `notional`: all of it, or what the sats that
 * closing releases still buy when the price fell through the cover. Spending adds at most 1%: the
 * user's other bitcoin is not used to make up a loss.
 */
export function coverAmount({ notional, quote, releasedSats, spendingSats }) {
  const needed = Number(quote.userCollateralSats);
  const have = Number(releasedSats) + Math.min(Number(spendingSats), Number(releasedSats) * SPENDING_SHARE);
  // a small difference is left to the open itself, which knows the price then
  if (have >= needed * 0.997) return notional;
  return Math.floor(notional * (have / needed) * 0.998 * 100) / 100;
}

/** The most sats the new position may take: what the close paid, and a little from Spending. */
export const coverMaxSats = (releasedSats) => Math.floor(Number(releasedSats) * (1 + SPENDING_SHARE));

/**
 * The record of a renewal, as fiat-send.js stores one: close `pos`, open `amount` again (all of it by
 * default). `limits`: what the user agreed to, when that is more than the app accepts by itself. `term`: it
 * is for a new term.
 */
export function coverRecord(pos, { amount = null, offerKey = null, limits = null, term = false, autoRoll = pos.autoRoll === true, autoCover = pos.autoCover === true, renewLeftPct = pos.renewLeftPct ?? null, id = `cover-${Date.now().toString(36)}`, now = Date.now } = {}) {
  const value = Math.round(Number(pos.notional ?? pos.notionalUsd) * 100) / 100;
  const notional = amount ?? value;
  if (!(notional >= MIN_NOTIONAL)) throw new Error("This position is too small to open again");
  const currency = String(pos.currency || "USD").toUpperCase();
  return {
    id,
    cover: true,
    ...(term ? { term: true } : {}),
    state: "sent",
    at: now(),
    currency,
    debit: 0,
    rate: 1,
    close: [{ positionId: pos.positionId, value }],
    parts: [notional],
    opened: 0,
    from: {
      cover: true,
      positionId: pos.positionId,
      currency,
      lpPubkey: pos.lpPubkey || pos.lpPubHex || null,
      termSecs: Number(pos.termSecs || 86_400),
      autoRoll,
      autoCover,
      renewLeftPct,
      offerKey,
      ...(limits ? { limits } : {}),
      disputeManifest: longLockOf(pos.disputeManifest)
        ? { manifest_version: pos.disputeManifest.manifest_version, side: pos.disputeManifest.side }
        : null,
    },
  };
}

/** Whether the old position is untouched: open, and no close of it is signed. */
const untouched = (p) => p?.status === "open" && !p.pendingClose && !p.checkpointInFlight;

/**
 * Close the old position and open the new one. When nothing was closed the record goes and the error
 * comes out: the old position still protects. After that the record stays until the new one is open.
 * Returns how much smaller the new position is.
 */
export async function renewCover(record, wallet) {
  wallet.save(record);
  try {
    return await settleFiatSend(record, wallet);
  } catch (err) {
    if (untouched(wallet.positions()[record.from.positionId])) wallet.save(null);
    throw err;
  }
}

/**
 * Finish a renewal that was interrupted: open again when the old position is closed. It never starts
 * a close: the price and the offer the user agreed to are old by then. A close that was signed is
 * finished by the app's own check of half-done steps, or found by `wallet.confirmClosed(id)`; until
 * then this throws and the record stays. When nothing was closed the record goes, and this is null.
 */
export async function resumeCover(record, wallet) {
  const id = record.from.positionId;
  const old = () => wallet.positions()[id];
  const drop = () => (wallet.save(null), null);
  // leaving through Bitcoin: its sats do not come to Spending
  if (old()?.onchain || old()?.settledOnchain || old()?.pendingDispute || old()?.disputeBroadcastTxid) return drop();
  if (old()?.status === "open") {
    if (old().checkpointInFlight) throw new Error("The close of the old position is not finished yet");
    if (old().pendingClose) await wallet.confirmClosed(id);
    if (old()?.status === "open") return drop();
  }
  return settleFiatSend(record, wallet);
}

/**
 * What the user agrees to before anything happens; the rate and the fee are those of the LP's `quote`.
 * `dearer`: the offer costs more than the app accepts by itself. `term`: it is for a new term.
 */
export function coverConfirmText({ pos, amount = Number(pos.notional ?? pos.notionalUsd), offer, quote, spot, fmt, rate, sym = "$", oneStep = false, dearer = false, term = false }) {
  const notional = Number(pos.notional ?? pos.notionalUsd);
  const feeBps = quoteCostBps(quote, offer);
  const rateBps = Number(quote.fundingRateBpsPerDay ?? 3);
  // from what will be in the contract, as for the position there is now: with a few dollars the sats
  // that Arkade needs at least count
  const covered = coverPrice({ ...quote, side: "short", notional: amount }, spot)?.price ?? spot / 2;
  const down = (price) => `${sym}${Math.round(price).toLocaleString("en-US")}`;
  return [
    term ? `Lock ${fmt(notional)} for a new term?` : `Renew the protection of ${fmt(notional)}?`,
    "",
    ...(dearer
      ? [`⚠ ${term ? `The best offer now ${dearTerm({ feeBps, rateBps, termSecs: offer.termSecs, limits: TERM_LIMITS })}` : `This costs more than usual: there is no offer now with an opening fee of at most ${pct(RENEW_COVER_LIMITS.maxFeeBps)} and a yield of 0% or more`}. If you do not take it, nothing changes: your position stays as it is.`, ""]
      : []),
    `• Your position is closed and opened again at about ${down(spot)}, with ${offer.lpName || "LP"} on the other side.`,
    ...(amount < notional ? [`• What it releases is worth less than before: about ${fmt(amount)} is opened again, not ${fmt(notional)}.`] : []),
    `• Covered down to about ${down(covered)}, now ${down(coverPrice(pos, spot).price)}.`,
    `• Your yield: ${yieldText({ rateBps, amount, fmt, rate })}, now ${rate(Number(pos.fundingRateBpsPerDay ?? 3))}.`,
    `• Cost of opening: ${costText({ feeBps, amount, fmt })}${longLockOf(pos.disputeManifest) ? ". An opening fee you paid before is not returned" : ""}.`,
    `• The new other side is locked for ${Math.round(Number(offer.termSecs) / 86_400)} days; you can close at any time.`,
    ...(oneStep ? ["• First tried in one transaction, so that your amount is never in bitcoin. If the other side does not sign along, in two steps:"] : []),
    "• Between closing and opening, about a minute, this amount is in bitcoin. If BTC falls meanwhile, the new position is smaller. Spending adds at most 1%.",
    "• Keep the app open.",
  ].join("\n");
}
