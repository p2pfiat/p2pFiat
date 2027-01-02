// The terms that lock the long side in an LP's offer: the same terms, price and checks as an order of a user.
import test from "node:test";
import assert from "node:assert/strict";
import { randomEvenKey } from "../src/crypto.mjs";
import { createLockedOffers, lockedOffersFrom } from "../src/lp-locked-offers.mjs";
import { offeredTerm } from "../src/lp-orders.mjs";
import { verifyOfferEvent as verifyOld } from "../src/offerbook.mjs";
import { signedOffer } from "./fixtures/events.mjs";
import { checkQuote } from "../web/src/contract-check.js";
import { nearestRivals, splitOffers, suggestLocked } from "../web/src/make-order.js";
import { LocalOrderBook, buildOrdersEvent, verifyOfferEvent } from "../web/src/offerbook.js";
import { locksLong, pickAutoOffer, takerCostBps } from "../web/src/oracle-choice.js";
import { offerFeeBps } from "../web/src/p2p-close.js";
import { LOCKED_TERM_DAYS, isLockedTerm, lockedQuoteFields, openFeeText, priceLockedP2pQuote } from "../web/src/p2p-open.js";
import { canTopUp, pickCoverOffer } from "../web/src/renew-cover.js";

const DAY = 86_400;
const NOW = 1_800_000_000;
const SPOT = 60_000;
const CURVE = [[20, 3], [90, 5], [270, 8]];
const key = randomEvenKey();
const RANGE = { min: 1, max: 100 };
const event = (terms = lockedOffersFrom(CURVE)) =>
  buildOrdersEvent(key, { spotPrice: SPOT, availableLiquiditySats: 400_000, orders: terms.flatMap((t) => offeredTerm(t, key.pubHex, RANGE)), createdAt: NOW });
/** As an LP of before January 2027 sent it. */
const oldEvent = (over = {}) =>
  signedOffer(key, { lpName: "LP", rail: "arkade-mutinynet", spotPrice: SPOT, availableLiquiditySats: 400_000, minNotionalUsd: 1, maxNotionalUsd: 100, longLock: true, lockedTerms: lockedOffersFrom(CURVE), ...over }, { createdAt: NOW, dTag: "p2pfiat:v1:BTC-USD:arkade-mutinynet:locked" });
const book = (...events) => {
  const ob = new LocalOrderBook();
  for (const e of events) assert.equal(ob.ingest(e, NOW), true);
  ob.setVerification(key.pubHex, { verifiedLiquiditySats: 400_000, maxVtxoSats: 400_000, vtxoCount: 1 });
  return ob;
};
const offers = (ob = book(event()), opts = {}) => ob.getOffers({ nowSecs: NOW, ...opts });
const term = (days, side = "short", list = offers()) => list.find((o) => o.termSecs === days * DAY && o.takerSide === side);

test("the LP offers every term of a user's order, at the market rate and with half of the yield as opening fee", () => {
  const list = lockedOffersFrom(CURVE);
  assert.deepEqual(list.map((t) => t.termSecs / DAY), LOCKED_TERM_DAYS);
  assert.ok(list.every((t) => isLockedTerm(t.termSecs)));
  const at = (days) => list.find((t) => t.termSecs === days * DAY);
  assert.deepEqual(at(7), { termSecs: 7 * DAY, fundingRateBpsPerDay: 0.82, lockFeeBps: 3 });
  assert.deepEqual(at(274), { termSecs: 274 * DAY, fundingRateBpsPerDay: 2.19, lockFeeBps: 301 });
  // a falling market: the short pays, and gives no fee on top
  const [low] = lockedOffersFrom([[30, -2]]);
  assert.ok(low.fundingRateBpsPerDay < 0);
  assert.equal(low.lockFeeBps, 0);
  assert.ok(Math.abs(lockedOffersFrom([[30, 90]])[0].fundingRateBpsPerDay) < 5.5, "an absurd rate is capped");
  assert.deepEqual(lockedOffersFrom(null), []);
});

test("the market rate is refreshed now and then, and an old one is not offered", async () => {
  let t = 1e12;
  let calls = 0;
  let curve = CURVE;
  const locked = createLockedOffers({ now: () => t, log: () => {}, loadCurve: async () => (calls++, curve === "down" ? Promise.reject(new Error("down")) : curve) });
  assert.deepEqual(locked.current(), []);
  await Promise.all([locked.refresh(), locked.refresh()]);
  assert.equal(calls, 1);
  assert.equal(locked.current().length, 12);
  t += 5 * 60_000;
  await locked.refresh();
  assert.equal(calls, 1, "not at every publication");
  t += 11 * 60_000;
  curve = "down";
  assert.equal((await locked.refresh()).length, 12, "the last one still counts");
  assert.equal(calls, 2);
  t += 25 * 3_600_000;
  assert.deepEqual(locked.current(), [], "not a day later");
  assert.deepEqual(await locked.refresh(), []);
  t += 3 * 60_000;
  curve = CURVE;
  assert.equal((await locked.refresh()).length, 12);
});

test("one event becomes an offer per term for each side; an app that does not know it leaves it out", () => {
  const list = offers();
  assert.equal(list.length, 24);
  assert.equal(new Set(list.map((o) => o.offerKey)).size, 24);
  assert.ok(list.every((o) => o.longLock && o.spreadBps === 0 && o.orders === undefined && o.canFill));
  assert.deepEqual(offers().map((o) => o.orderId), list.map((o) => o.orderId), "the ids stay the same");
  assert.equal(term(91).bidPrice, Math.round(SPOT * (1 - term(91).lockFeeBps / 10_000)));
  assert.equal(verifyOld(event(), NOW), null);
});

test("the terms of an older LP read the same, but it knows no ids", () => {
  const plain = (list) => list.map(({ takerSide, makerSide, termSecs, fundingRateBpsPerDay, lockFeeBps, minNotionalUsd, maxNotionalUsd, askPrice, longLock }) => ({ takerSide, makerSide, termSecs, fundingRateBpsPerDay, lockFeeBps, minNotionalUsd, maxNotionalUsd, askPrice, longLock }));
  const old = offers(book(oldEvent()));
  assert.deepEqual(plain(old), plain(offers()));
  assert.ok(old.every((o) => o.orderId === undefined && o.lpName === undefined));
  assert.equal(new Set(old.map((o) => o.offerKey)).size, 24);
});

test("an event with bad terms is refused whole", () => {
  const [a, b] = lockedOffersFrom(CURVE);
  assert.ok(verifyOfferEvent(oldEvent({ lockedTerms: [a, b] }), NOW));
  const bad = [[], "x", [a, a], [{ ...a, lockFeeBps: -1 }], [{ ...a, lockFeeBps: 501 }], [{ ...a, lockFeeBps: 1.5 }], [{ ...a, fundingRateBpsPerDay: "3" }], [{ ...a, termSecs: 0 }], [null], Array.from({ length: 25 }, (_, i) => ({ ...a, termSecs: i + 1 }))];
  for (const lockedTerms of bad) assert.equal(verifyOfferEvent(oldEvent({ lockedTerms }), NOW), null, JSON.stringify(lockedTerms).slice(0, 80));
});

test("the short gives the fee and the long gets it, whoever takes the offer", () => {
  const o = term(91);
  assert.ok(o.lockFeeBps > 50);
  assert.equal(offerFeeBps(o, "short"), o.lockFeeBps);
  assert.equal(offerFeeBps(o, "long"), -o.lockFeeBps);
  assert.equal(offerFeeBps({ spreadBps: 5 }, "long"), 5);
  const perDay = o.lockFeeBps / 91;
  assert.ok(Math.abs(takerCostBps(o, "short") - (perDay - o.fundingRateBpsPerDay)) < 1e-9);
  assert.ok(Math.abs(takerCostBps(o, "long") - (o.fundingRateBpsPerDay - perDay)) < 1e-9);
  assert.match(openFeeText(o, 100, "$", "short"), /^This offer has an open fee of 0\.\d\d%/);
  assert.equal(openFeeText(o, 100, "$", "long"), null, "nothing to agree to: the long gets it");
});

test("the price in the order book is not moved by the opening fee", () => {
  const p = book(event()).getOrderbookPrice({ nowSecs: NOW });
  assert.equal(p.medianMidUsd, SPOT);
  assert.equal(p.spreadMinBps, null, "a locked term has no spread");
  // of an LP that also has a free term, that one counts, whichever the order book shows first
  const free = signedOffer(key, { spotPrice: SPOT, availableLiquiditySats: 400_000, spreadBps: 10, fundingRateBpsPerDay: 1, termSecs: DAY, bidPrice: 59_940, askPrice: 60_060 }, { createdAt: NOW, dTag: "free" });
  for (const verified of [true, false]) {
    const ob = book(event(), free);
    if (!verified) ob.verifications.clear();
    const both = ob.getOrderbookPrice({ nowSecs: NOW });
    assert.deepEqual([both.spreadMinBps, both.lpCount, both.shortMedianUsd, both.longMedianUsd], [10, 1, 59_940, 60_060]);
  }
});

test("Make Order: the LP competes with a locked order on both sides", () => {
  const list = offers();
  for (const side of ["short", "long"]) {
    const { competing, takeable } = splitOffers(list, { side, days: 91, longLock: true });
    assert.equal(competing.length, 12);
    const market = CURVE;
    const rivals = nearestRivals(competing, { side, days: 91, market });
    assert.equal(rivals.length, 3);
    assert.equal(rivals[0].days, 91);
    assert.equal(rivals[0].feeBps, side === "short" ? -term(91).lockFeeBps : term(91).lockFeeBps, "as the other side sees it");
    assert.ok(suggestLocked([rivals[0]], { side, days: 91, market }).feeBps === term(91).lockFeeBps);
    assert.ok(takeable.length > 0 && takeable.every((o) => (side === "short" ? o.days >= 91 : o.days <= 91)));
  }
  assert.equal(splitOffers(list, { side: "short", days: 91 }).competing.length, 0);
});

test("the app picks a locked term of the LP by itself: about a month as the short, the shortest as the long", () => {
  const days = (side) => pickAutoOffer(offers(), [], side).termSecs / DAY;
  assert.ok(offers().every(locksLong));
  assert.deepEqual([days("short"), days("long")], [30, Math.min(...offers().map((o) => o.termSecs / DAY))]);
});

const quoteFor = (o, side, over = {}) => {
  const priced = priceLockedP2pQuote({ side, notional: 50, spotPrice: SPOT, spreadBps: offerFeeBps(o, side) });
  return { side, currency: "USD", notional: 50, spotPrice: SPOT, termSecs: o.termSecs, fundingRateBpsPerDay: side === "long" ? -o.fundingRateBpsPerDay : o.fundingRateBpsPerDay, ...priced, ...lockedQuoteFields(priced), ...over };
};

test("the app refuses a quote with another fee, price or rate than the offer", () => {
  const o = term(274);
  for (const side of ["short", "long"]) {
    const rateBps = side === "long" ? -o.fundingRateBpsPerDay : o.fundingRateBpsPerDay;
    const ask = { notional: 50, side, currency: "USD", termSecs: o.termSecs, longLock: true, p2pFeeBps: offerFeeBps(o, side), rateBps };
    const q = quoteFor(o, side);
    checkQuote(q, ask);
    checkQuote({ ...q, fundingRateBpsPerDay: rateBps + 0.1 }, ask); // better for the user
    assert.throws(() => checkQuote({ ...q, fundingRateBpsPerDay: rateBps - 0.01 }, ask), /wrong rate/);
    assert.throws(() => checkQuote({ ...q, fundingRateBpsPerDay: undefined }, ask), /wrong rate/);
    assert.throws(() => checkQuote({ ...q, spreadBps: q.spreadBps + 1 }, ask), /open fee/);
    assert.throws(() => checkQuote({ ...q, openingFeeBps: 10 }, ask), /open fee/);
    assert.throws(() => checkQuote({ ...q, userCollateralSats: q.userCollateralSats + 5, totalCollateralSats: q.totalCollateralSats + 5 }, ask), /collateral/);
  }
});

test("renewing protection: the same term first, never above the fee limit, and not in one transaction", () => {
  const pos = { side: "short", notional: 50, lpPubkey: key.pubHex, termSecs: 91 * DAY, disputeManifest: { manifest_version: 9, ends_at: NOW, side: "short", user_pubkey_hex: "a", lp_pubkey_hex: "b", long_exit_delay_secs: 1 } };
  const list = offers();
  const oracleQuorum = list[0].oracleQuorum;
  const pick = (limits, p = pos) => pickCoverOffer(list, { pos: p, approved: oracleQuorum.oracles, limits });
  assert.equal(pick({ maxFeeBps: 100, minRateBps: -5 }).termSecs, 91 * DAY);
  const cheap = pick({ maxFeeBps: 10, minRateBps: -5 });
  assert.ok(cheap.lockFeeBps <= 10 && cheap.longLock);
  assert.equal(cheap.termSecs, Math.max(...list.filter((o) => o.lockFeeBps <= 10).map((o) => o.termSecs)), "the nearest term that is not too expensive");
  assert.equal(pick(undefined).termSecs, 61 * DAY, "within the limit of an automatic renewal (0.5%)");
  assert.equal(pick({ maxFeeBps: 100, minRateBps: -5 }, { ...pos, disputeManifest: { manifest_version: 7 } }).termSecs, 30 * DAY, "one from before gets a lock too");
  assert.equal(canTopUp(pos, term(91), 50), false);
});
