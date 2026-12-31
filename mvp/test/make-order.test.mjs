import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aprToBpsPerDay,
  bpsPerDayToApr,
  chartRange,
  fairFeeBps,
  feeAtTerm,
  isFunded,
  lockedFeeBps,
  nearestRivals,
  offerApr,
  orderResult,
  paybackDays,
  rivalsOrGuides,
  roundRate,
  splitOffers,
  standing,
  suggestFee,
  suggestLocked,
  suggestRate,
  takerApr,
  wholeFeeBps,
} from "../web/src/make-order.js";

const DAY = 86_400;
const MARKET = [[30, 3.5], [90, 3.7], [180, 3.9]];
const near = (a, b, tol = 0.02) => assert.ok(Math.abs(a - b) <= tol, `${a} is not about ${b}`);
const lp = (apr, { days = 7, spread = 0, ...x } = {}) => ({ makerType: "lp", pubkey: "lp", fundingRateBpsPerDay: (apr * 100) / 365, spreadBps: spread, termSecs: days * DAY, canFill: true, ...x });
// an order states the rate from the maker's side: a long who pays 3% says -3%
const user = (makerSide, apr, { days = 7, spread = 0, ...x } = {}) => ({
  makerType: "p2p", pubkey: "user", makerSide, takerSide: makerSide === "long" ? "short" : "long",
  fundingRateBpsPerDay: ((makerSide === "long" ? -apr : apr) * 100) / 365, spreadBps: spread, termSecs: days * DAY, canFill: true, ...x,
});

test("rates: APR to and from basis points a day", () => {
  assert.equal(aprToBpsPerDay(3.65), 1);
  assert.equal(aprToBpsPerDay(-3.65), -1);
  near(bpsPerDayToApr(aprToBpsPerDay(3.5)), 3.5);
  assert.ok(Object.is(roundRate(-0.01), 0), "no -0.0");
});

test("the rate of an offer is what the long pays the short, whoever made it", () => {
  for (const o of [lp(3), user("short", 3), user("long", 3)]) near(offerApr(o), 3);
});

test("what can be taken and what competes, per side; an LP is both, the own order neither", () => {
  const offers = [lp(4), user("short", 3.6), user("long", 3.2), user("short", 1, { pubkey: "me" })];
  const names = (l) => l.map((o) => o.offer.makerSide || "lp");
  const s = splitOffers(offers, { side: "short", days: 7, ownPubkey: "me" });
  assert.deepEqual(names(s.takeable), ["lp", "long"], "the highest yield first");
  assert.deepEqual(names(s.competing), ["lp", "short"]);
  const l = splitOffers(offers, { side: "long", days: 7, ownPubkey: "me" });
  assert.deepEqual(names(l.takeable), ["short", "lp"], "the lowest cost first");
  assert.deepEqual(names(l.competing), ["lp", "long"]);
});

test("only offers of the same term can be taken; a lock is a minimum for the short and a maximum for the long", () => {
  const terms = (offers, side, days, longLock) => splitOffers(offers, { side, days, longLock }).takeable.map((o) => o.days);
  assert.deepEqual(terms([lp(4, { days: 1 }), lp(4)], "short", 7), [7]);
  const locked = [30, 91, 183].map((days) => lp(4, { days, longLock: true }));
  assert.deepEqual(terms(locked, "short", 91).sort(), [183, 91]);
  assert.deepEqual(terms(locked, "long", 91, true).sort(), [30, 91]);
  assert.deepEqual(terms(locked, "long", 91), [], "a long who did not choose a lock gets none");
  assert.deepEqual(terms([lp(4, { days: 90 })], "short", 90, true), [], "a short who wants the lock gets it");
  assert.deepEqual(terms([lp(4, { days: 90 })], "long", 90, true), [90], "no lock is fine for a long");
  const empty = splitOffers([lp(4, { canFill: false }), user("short", 1, { canFill: false })], { side: "short", days: 7 });
  assert.deepEqual(empty, { takeable: [], competing: [], guides: [] }, "an order without coins behind it counts for nothing");
});

test("absurd rates and broken offers are ignored", () => {
  const { competing } = splitOffers([lp(500), lp(NaN), lp(3, { termSecs: -5 }), lp(3, { spread: -1 }), lp(3)], { side: "short", days: 7 });
  assert.equal(competing.length, 1);
});

test("the open fee is a cost for the taker, spread over the term", () => {
  near(takerApr({ apr: 3, days: 365, feeBps: 100 }, "long"), 4);
  near(takerApr({ apr: 3, days: 365, feeBps: 100 }, "short"), 2);
  near(takerApr({ apr: 3, days: 73, feeBps: 100 }, "long"), 8);
});

/** What `side` starts with and how it then stands, against these offers. */
const start = (side, offers, x = {}) => {
  const terms = { side, days: 7, market: MARKET, ...x };
  const list = nearestRivals(splitOffers(offers, { ...terms, longLock: x.longLock }).competing, terms);
  const s = suggestRate(list, terms);
  return { list, apr: s?.apr, standing: s && standing(list, { ...terms, ...s }) };
};

test("a short starts at the lowest yield of its rivals, a long at the highest, not at the market rate", () => {
  const cases = [
    ["short", [user("short", 4.6), user("short", 4.2), user("short", 5)], 4.2],
    ["short", [user("short", 3.2)], 3.2],
    ["long", [user("long", 3), user("long", 2.8)], 3],
    ["long", [lp(10.95), user("long", 4)], 11],
  ];
  for (const [side, offers, apr] of cases) {
    const s = start(side, offers);
    assert.deepEqual([s.apr, s.standing], [apr, "equal"]);
  }
  for (const side of ["short", "long"]) {
    const s = start(side, []);
    assert.deepEqual([s.apr, s.standing], [3.5, "alone"], "the market rate without rivals");
  }
});

test("three rivals: of the same term first, then of the nearest shorter or longer one", () => {
  const at = (apr, days) => user("short", apr, { days });
  const days = (offers, own) => start("short", offers, { days: own }).list.map((o) => o.days);
  const book = [at(4, 7), at(3, 14), at(4, 61), at(4, 91), at(4, 274)];
  assert.deepEqual(days(book, 30), [61, 14, 91]);
  assert.deepEqual(days(book, 7), [7, 14, 61]);
  assert.deepEqual(days(book, 213), [274, 91, 61]);
  // enough of the same term: the best three of them, also when another term asks less
  const same = [at(5, 30), at(4.4, 30), at(4.2, 30), at(4.8, 30), at(1, 14)];
  const s = start("short", same, { days: 30 });
  s.list.forEach((o, i) => near(o.apr, [4.2, 4.4, 4.8][i]));
  assert.equal(s.apr, 4.2);
  // too few: the rate of the nearest term counts as it is
  assert.equal(start("short", [at(5, 30), at(3, 14)], { days: 30 }).apr, 3);
});

test("first, equal or behind: with the open fee, spread over the term of each order", () => {
  const list = start("short", [user("short", 4, { days: 30, spread: 50 })], { days: 30 }).list; // 10.1% a year for the long
  const at = (apr, feeBps, days = 30) => standing(list, { side: "short", days, apr, feeBps });
  assert.deepEqual([at(4, 50), at(4, 45), at(4, 55), at(9, 0), at(11, 0)], ["equal", "first", "behind", "first", "behind"]);
  assert.equal(at(4, 100, 61), "equal", "twice the fee over twice the term");
  assert.equal(standing([], { side: "long", days: 7, apr: 1 }), "alone");
});

test("one absurd order does not steer the suggestion; without a market rate there is none", () => {
  const apr = (side, offers, x) => start(side, offers, x).apr;
  assert.equal(apr("long", [user("long", 60)]), 3.5);
  assert.equal(apr("long", [user("long", 60), user("long", 4)]), 4, "the serious order still counts");
  assert.equal(apr("long", [user("long", 5.2, { spread: 500 })]), 3.5, "nor one with a high open fee");
  assert.equal(apr("short", [user("short", -20)]), 3.5);
  assert.equal(apr("short", [user("short", -2)]), 0, "a short does not start by paying");
  assert.equal(apr("short", [user("short", -0.5)], { market: [[7, -0.3]] }), -0.5, "unless the market does");
  assert.equal(apr("short", [user("short", 4)], { market: null }), undefined);
  assert.equal(start("short", [user("short", 4)], { market: null }).list.length, 1, "but the orders are shown");
});

test("funded: an LP for the user's amount, an order for its own amount at its own price", () => {
  const at = { amount: 100, spot: 50_000 }; // 200,000 sats
  const looked = (maxVtxoSats) => ({ pofVerified: true, maxVtxoSats, availableLiquiditySats: 9e9 });
  assert.equal(isFunded(lp(3, looked(199_000)), at), false);
  assert.equal(isFunded(lp(3, looked(200_000)), at), true);
  assert.equal(isFunded(lp(3, { availableLiquiditySats: 0 }), at), false, "not looked up yet: its own claim");
  assert.equal(isFunded(lp(3, { availableLiquiditySats: 200_000 }), at), true);
  const order = (x) => user("short", 3, { exactNotional: 10, spotPrice: 50_000, ...x });
  assert.equal(isFunded(order(looked(20_000)), { amount: 100, spot: 45_000 }), true, "the price fell after it was posted");
  assert.equal(isFunded(order({ ...looked(19_050), spreadBps: 500 }), at), true, "the taker's open fee is not in the coin");
  assert.equal(isFunded(order(looked(19_000)), at), false);
  assert.equal(isFunded(user("short", 3, looked(20_000)), at), false, "no amount");
  const parts = order({ ...looked(20_000), exactNotional: undefined, minNotionalUsd: 5, maxNotionalUsd: 50 });
  assert.deepEqual([1, 10, 11, 100].map((amount) => isFunded(parts, { amount, spot: 50_000 })), [true, true, false, false], "in parts: for the amount wanted, else the nearest");
});

// an order with a locked term: the short gives `fee` bps, whoever placed it
const locked = (makerSide, apr, fee, x = {}) => user(makerSide, apr, { days: 90, longLock: true, spread: lockedFeeBps(makerSide, fee), ...x });
const lockedTerms = (side, x = {}) => ({ side, days: 90, market: MARKET, ...x });
const rivals = (side, offers) => nearestRivals(splitOffers(offers, { side, days: 90, longLock: true }).competing, lockedTerms(side));
const stands = (side, offers, { apr, feeBps }) => standing(rivals(side, offers), { ...lockedTerms(side), apr, feeBps: lockedFeeBps(side, feeBps) });

test("the opening fee is a part of the yield, from the short to the long, whoever placed the order", () => {
  assert.equal(wholeFeeBps(3.65, 100), 100);
  assert.equal(fairFeeBps(3.65, 100), 50);
  assert.equal(wholeFeeBps(-1, 100), 0);
  assert.equal(wholeFeeBps(40, 180), 500, "an order can show no more");
  assert.equal(fairFeeBps(15, 180), 370, "half of the yield, not of what an order can show");
  assert.equal(paybackDays(3.65, 50), 50);
  assert.equal(paybackDays(15, 500), 122);
  assert.equal(paybackDays(-1, 50) + paybackDays(3, 0), 0);
  assert.ok(Object.is(lockedFeeBps("short", 0), 0));
  for (const maker of ["short", "long"]) {
    const [o] = splitOffers([locked(maker, 3.65, 45)], { side: maker, days: 90, longLock: true }).competing;
    assert.equal(feeAtTerm(o, { makerSide: maker, days: 90 }), 45);
    assert.equal(feeAtTerm(o, { makerSide: maker, days: 30 }), 15, "as much per day");
    // 3.65% a year less 0.45% per 90 days, for both sides
    for (const taker of ["short", "long"]) if (taker !== maker) near(takerApr(o, taker), 1.825);
    near(orderResult({ side: maker, apr: 3.65, days: 90, feeBps: o.feeBps, notional: 1000 }).total, maker === "short" ? 4.5 : -4.5);
  }
  assert.equal(feeAtTerm({ days: 90, feeBps: 40 }, { makerSide: "short", days: 90 }), 0, "a fee to the short is no opening fee");
});

test("only orders that lock the long compete with one that does", () => {
  assert.equal(rivals("short", [lp(3), user("short", 3, { days: 90 }), locked("short", 3, 40)]).length, 1);
  const { competing } = splitOffers([lp(3), locked("short", 3, 40)], { side: "short", days: 30 });
  assert.deepEqual(competing.map((o) => o.offer.makerType), ["lp"]);
});

test("without a locked rival the LPs' short offers are the guide for the rate, not for the fee", () => {
  const short = [lp(1, { days: 1 / 24, spread: 1 }), lp(11, { days: 1, spread: 1 })]; // what LP-Home offers
  const by = (side, offers, opts = {}) => rivalsOrGuides(splitOffers(offers, { side, days: 90, longLock: true }), lockedTerms(side, opts));
  for (const [side, apr] of [["short", 1], ["long", 11]]) {
    const v = by(side, short);
    assert.equal(v.guided, true);
    assert.deepEqual(v.rivals.map((o) => Math.round(o.days * 24)), [24, 1], "the nearest term first");
    assert.deepEqual(suggestLocked(v.rivals, lockedTerms(side)), { apr, feeBps: fairFeeBps(apr, 90) }, "half of the yield, whatever the spread");
    // one locked rival, and the short offers do not count any more
    const real = by(side, [...short, locked(side, 3.9, 30)]);
    assert.deepEqual([real.guided, real.rivals.length, real.rivals[0].offer.longLock], [false, 1, true]);
    // an absurd one is no rival, so the guides stay
    assert.equal(by(side, [...short, locked(side, 60, 30)]).guided, true);
  }
  assert.deepEqual(by("short", [user("short", 3, { days: 1 })]), { rivals: [], guided: false }, "only an LP");
  assert.deepEqual(by("short", [lp(40, { days: 1 })]), { rivals: [], guided: false }, "nor a rate far from the market");
  assert.deepEqual(splitOffers(short, { side: "short", days: 1 }).guides, [], "an order without a lock has real rivals");
});

test("a locked order starts at the best rate and the best fee of its rivals", () => {
  for (const side of ["short", "long"]) assert.deepEqual(suggestLocked([], lockedTerms(side)), { apr: 3.7, feeBps: fairFeeBps(3.7, 90) });
  assert.equal(suggestLocked([], lockedTerms("short", { market: null })), null);
  const three = (side) => [locked(side, 4.2, 30), locked(side, 3.9, 10), locked(side, 4.5, 50)];
  const cases = [
    ["short", three("short"), { apr: 3.9, feeBps: 50 }, "first"], // the lowest yield, the highest fee
    ["long", three("long"), { apr: 4.5, feeBps: 10 }, "first"], // the highest interest, the lowest fee
    ["short", [locked("short", 3.7, 39)], { apr: 3.7, feeBps: 39 }, "equal"],
    ["long", [locked("long", 3.7, 0)], { apr: 3.7, feeBps: 0 }, "equal"],
    // never more than the whole yield
    ["short", [locked("short", 2, 10), locked("short", 5, 100)], { apr: 2, feeBps: wholeFeeBps(2, 90) }, "first"],
    // the fee of another term: as much per day
    ["short", [locked("short", 3.7, 80, { days: 180 })], { apr: 3.7, feeBps: 40 }, "equal"],
    // absurd ones count for nothing
    ["short", [locked("short", -20, 0)], { apr: 3.7, feeBps: 46 }, "alone"],
    ["long", [locked("long", 15, 300)], { apr: 3.7, feeBps: 46 }, "alone"],
  ];
  for (const [side, offers, want, place] of cases) {
    const s = suggestLocked(rivals(side, offers), lockedTerms(side));
    assert.deepEqual(s, want);
    assert.equal(stands(side, offers, s), place);
  }
});

test("the most competitive fee stays the same with another rate, up to the whole yield", () => {
  const fee = (side, offers, apr) => suggestFee(rivals(side, offers), { ...lockedTerms(side), apr }).feeBps;
  const offers = [locked("short", 3.7, 40)];
  assert.deepEqual([5, 3, 1].map((apr) => fee("short", offers, apr)), [40, 40, wholeFeeBps(1, 90)]);
  assert.equal(fee("short", [], 5), fairFeeBps(5, 90));
});

test("result: the short gets the interest, the long pays it, the maker gets the open fee", () => {
  const s = orderResult({ side: "short", apr: 3.65, days: 30, feeBps: 10, notional: 1000 });
  near(s.interest, 3, 1e-9);
  near(s.fee, 1, 1e-9);
  near(s.total, 4, 1e-9);
  near(s.apr, 4.8667);
  const l = orderResult({ side: "long", apr: 3.65, days: 30, notional: 1000 });
  near(l.total, -3, 1e-9);
  near(l.apr, -3.65, 1e-9);
  assert.equal(orderResult({ side: "long", apr: 3, days: 30, notional: 0 }).apr, 0);
});

test("chart range: whole percents, 0 to 6 at least, and never stretched by an odd offer", () => {
  assert.deepEqual(chartRange([3.5, 2]), { min: 0, max: 6 });
  assert.deepEqual(chartRange([-0.55, 11.2, NaN, undefined]), { min: -1, max: 12 });
  assert.deepEqual(chartRange([99, -99]), { min: -20, max: 40 });
  assert.deepEqual(chartRange([3.5], 3.5), { min: 0, max: 6 });
  assert.deepEqual(chartRange([3.5], 6), { min: 0, max: 9 }, "room to go on above");
  assert.deepEqual(chartRange([3.5], 9), { min: 0, max: 12 });
  assert.deepEqual(chartRange([3.5], 0), { min: -3, max: 6 }, "and below");
  assert.deepEqual(chartRange([], 40), { min: 0, max: 40 });
  assert.deepEqual(chartRange([], -20), { min: -20, max: 6 });
});
