import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aprToBpsPerDay,
  bpsPerDayToApr,
  chartRange,
  fairFeeBps,
  feeShare,
  isFirstInLine,
  isFunded,
  lockedFeeBps,
  offerApr,
  orderResult,
  paybackDays,
  roundRate,
  splitOffers,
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
  assert.deepEqual(empty, { takeable: [], competing: [] }, "an order without coins behind it counts for nothing");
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

test("a short starts at the lowest yield, a long at the highest, and both are first in line", () => {
  const cases = [
    { side: "short", offers: [lp(10.95), user("short", 4.2)], apr: 3.5 }, // others ask more: the market is lower
    { side: "short", offers: [lp(10.95), user("short", 3.2)], apr: 3.1 }, // equal is not first
    { side: "short", offers: [user("short", 3.5)], apr: 3.4 },
    { side: "long", offers: [user("long", 3)], apr: 3.5 }, // others pay less: the market is higher
    { side: "long", offers: [lp(10.95), user("long", 4)], apr: 11 },
    { side: "long", offers: [user("long", 3.5)], apr: 3.6 },
    { side: "long", offers: [lp(3.6, { spread: 10 })], apr: 3.5 }, // the LP's fee already makes the difference
  ];
  for (const { side, offers, apr } of cases) {
    const { competing } = splitOffers(offers, { side, days: 7 });
    const terms = { side, days: 7, market: MARKET };
    assert.deepEqual(suggestRate(competing, terms), { apr });
    assert.ok(isFirstInLine(competing, { ...terms, apr }));
  }
});

test("an own open fee makes the suggested rate better for the other side", () => {
  for (const side of ["short", "long"]) {
    const { competing } = splitOffers([user(side, 4, { days: 365 })], { side, days: 365 });
    const terms = { side, days: 365, market: MARKET, feeBps: 50 };
    const s = suggestRate(competing, terms);
    assert.deepEqual(s, { apr: side === "short" ? 3.4 : 4.6 });
    assert.ok(isFirstInLine(competing, { ...terms, apr: s.apr }));
  }
});

test("orders of other terms are compared by their distance to the market", () => {
  // 0.4 above the market of 6 months is 0.4 above that of 1 month
  const { competing } = splitOffers([user("long", 4.3, { days: 180 })], { side: "long", days: 30 });
  assert.deepEqual(suggestRate(competing, { side: "long", days: 30, market: MARKET }), { apr: 4 });
});

test("one absurd order does not steer the suggestion; without a market rate there is none", () => {
  const suggest = (side, offers, market = MARKET) => suggestRate(splitOffers(offers, { side, days: 7 }).competing, { side, days: 7, market });
  assert.deepEqual(suggest("long", [user("long", 60)]), { apr: 3.5 });
  assert.deepEqual(suggest("long", [user("long", 60), user("long", 4)]), { apr: 4.1 }, "the serious order still counts");
  assert.deepEqual(suggest("short", [user("short", -20)]), { apr: 3.5 });
  assert.deepEqual(suggest("short", [user("short", 0.05)]), { apr: 0 });
  assert.deepEqual(suggest("short", [user("short", -2)]), { apr: 0 }, "a short does not start by paying");
  assert.deepEqual(suggest("short", [user("short", 2)]), { apr: 1.9 });
  assert.deepEqual(suggest("short", []), { apr: 3.5 });
  assert.equal(suggest("short", [user("short", 4)], null), null);
  assert.equal(suggest("short", [], null), null);
});

test("a high open fee: such an order is no competition and does not steer the suggestion", () => {
  const suggest = (side, offers) => suggestRate(splitOffers(offers, { side, days: 7 }).competing, { side, days: 7, market: MARKET });
  assert.deepEqual(suggest("short", [user("short", 2, { spread: 500 }), user("short", 3)]), { apr: 2.9 });
  assert.deepEqual(suggest("long", [user("long", 5.2, { spread: 500 }), user("long", 4)]), { apr: 4.1 });
  // also when it is the only one
  assert.deepEqual(suggest("short", [user("short", 2, { spread: 500 })]), { apr: 3.5 });
  assert.deepEqual(suggest("long", [user("long", 5.2, { spread: 500 })]), { apr: 3.5 });
});

test("the open fee of an order is spread over its own term, not over the user's", () => {
  const first = (offer, days, apr, market = MARKET) => isFirstInLine(splitOffers([offer], { side: "short", days }).competing, { side: "short", days, market, apr });
  for (const market of [MARKET, null]) {
    // 0.1% for 1 day is 36.5% a year
    assert.equal(first(lp(3.5, { days: 1, spread: 10 }), 30, 30, market), true);
    // 0.5% for 30 days is 6.1% a year
    assert.equal(first(lp(3.5, { days: 30, spread: 50 }), 1, 9, market), true);
    assert.equal(first(lp(3.5, { days: 30, spread: 50 }), 1, 10, market), false);
  }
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
});

test("a negative market rate works too", () => {
  const { competing } = splitOffers([user("short", -0.5)], { side: "short", days: 30 });
  assert.deepEqual(suggestRate(competing, { side: "short", days: 30, market: [[30, -0.3]] }), { apr: -0.6 });
});

// an order with a locked term: the short gives `fee` bps, whoever placed it
const locked = (makerSide, apr, fee, x = {}) => user(makerSide, apr, { days: 90, longLock: true, spread: lockedFeeBps(makerSide, fee), ...x });
const lockedTerms = (side, x = {}) => ({ side, days: 90, market: MARKET, ...x });
const rivals = (side, offers) => splitOffers(offers, { side, days: 90, longLock: true }).competing;
const firstWith = (side, offers, { apr, feeBps }) => isFirstInLine(rivals(side, offers), { ...lockedTerms(side), apr, feeBps: lockedFeeBps(side, feeBps) });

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
    near(feeShare(o, maker), 0.5);
    // 3.65% a year less 0.45% per 90 days, for both sides
    for (const taker of ["short", "long"]) if (taker !== maker) near(takerApr(o, taker), 1.825);
    near(orderResult({ side: maker, apr: 3.65, days: 90, feeBps: o.feeBps, notional: 1000 }).total, maker === "short" ? 4.5 : -4.5);
  }
  assert.equal(feeShare({ apr: 0, days: 90, feeBps: 0 }, "long"), 0);
  assert.equal(feeShare({ apr: 3, days: 1, feeBps: 500 }, "long"), 1);
});

test("only orders that lock the long compete with one that does", () => {
  assert.equal(rivals("short", [lp(3), user("short", 3, { days: 90 }), locked("short", 3, 40)]).length, 1);
  const { competing } = splitOffers([lp(3), locked("short", 3, 40)], { side: "short", days: 30 });
  assert.deepEqual(competing.map((o) => o.offer.makerType), ["lp"]);
});

test("a locked order starts at the market with a fair fee, or just ahead of the best other order", () => {
  for (const side of ["short", "long"]) assert.deepEqual(suggestLocked([], lockedTerms(side)), { apr: 3.7, feeBps: fairFeeBps(3.7, 90) });
  assert.equal(suggestLocked([], lockedTerms("short", { market: null })), null);
  const cases = [
    ["short", [locked("short", 3.7, 39)], { apr: 3.7, feeBps: 40 }],
    ["short", [locked("short", 3.7, 0), locked("short", 3.7, 39)], { apr: 3.7, feeBps: 40 }],
    // another rate with another fee is the same to the other side: keep the market rate
    ["short", [locked("short", 3.9, 39)], { apr: 3.7, feeBps: 35 }],
    ["short", [locked("short", 3.5, 39)], { apr: 3.7, feeBps: 44 }],
    ["short", [locked("short", 15, 300)], { apr: 3.7, feeBps: 22 }],
    ["short", [locked("short", 20, 400)], { apr: 3.7, feeBps: 0 }],
    // the others ask more than the market
    ["short", [locked("short", 4.5, 0)], { apr: 3.7, feeBps: 0 }],
    // the start value of an earlier order can be beaten
    ["short", [locked("short", 3.7, 46)], { apr: 3.7, feeBps: 47 }],
    ["short", [locked("short", 3, 39)], { apr: 3.7, feeBps: 57 }],
    ["long", [locked("long", 3.7, 39)], { apr: 3.7, feeBps: 38 }],
    // the others give more than the market and ask nothing
    ["long", [locked("long", 3.7, 0)], { apr: 3.8, feeBps: 2 }],
    ["long", [locked("long", 3, 0)], { apr: 3.7, feeBps: 17 }],
  ];
  for (const [side, offers, want] of cases) {
    const s = suggestLocked(rivals(side, offers), lockedTerms(side));
    assert.deepEqual(s, { ...want });
    assert.ok(firstWith(side, offers, s), JSON.stringify(want));
    // one basis point less is not enough
    if (s.feeBps > 0) assert.equal(firstWith(side, offers, { ...s, feeBps: s.feeBps + (side === "short" ? -1 : 1) }), false);
  }
  // no yield to give a fee from: a lower rate then
  const negative = { side: "short", days: 90, market: [[90, -0.3]] };
  assert.deepEqual(suggestLocked(rivals("short", [locked("short", -0.3, 0)]), negative), { apr: -0.4, feeBps: 0 });
});

test("locked: a short gives at most the whole yield, a long goes as high as serious others", () => {
  const start = (side, ...offers) => suggestLocked(rivals(side, offers), lockedTerms(side));
  const market = { apr: 3.7, feeBps: fairFeeBps(3.7, 90) };
  assert.deepEqual(start("short", locked("short", 3.7, 70)), { apr: 3.7, feeBps: 71 });
  assert.deepEqual(start("short", locked("short", 3.7, 91)), { apr: 3.7, feeBps: wholeFeeBps(3.7, 90) });
  assert.deepEqual(start("short", locked("short", -20, 0)), market, "absurd");
  assert.equal(start("long", locked("long", 5.4, 0)).apr, 5.5);
  assert.deepEqual(start("long", locked("long", 30, 0)), market, "absurd");
  // a long who asks everything: a fair fee is still first in line
  assert.deepEqual(start("long", locked("long", 3.7, 91)), market);
  assert.deepEqual(start("long", locked("long", 9, 500)), market);
});

test("the most competitive fee follows the rate that the user chose", () => {
  const fee = (side, offers, apr) => suggestFee(rivals(side, offers), { ...lockedTerms(side), apr });
  const offers = [locked("short", 3.7, 40)]; // 2.1% a year after the fee
  for (const apr of [3, 3.7, 5]) {
    const f = fee("short", offers, apr);
    assert.ok(firstWith("short", offers, { apr, ...f }));
    assert.equal(firstWith("short", offers, { apr, feeBps: f.feeBps - 1 }), false);
  }
  assert.deepEqual(fee("short", offers, 1.5), { feeBps: 0 }, "the rate alone is good enough");
  assert.deepEqual(fee("long", [locked("long", 3.7, 0)], 3), { feeBps: 0 }, "no fee makes this rate first in line");
  assert.deepEqual(fee("short", [], 5), { feeBps: fairFeeBps(5, 90) });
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
