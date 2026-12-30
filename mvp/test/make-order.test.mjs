import { test } from "node:test";
import assert from "node:assert/strict";
import { aprToBpsPerDay, bpsPerDayToApr, chartRange, isFirstInLine, isFunded, offerApr, orderResult, roundRate, splitOffers, suggestRate, takerApr } from "../web/src/make-order.js";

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
  const locked = [28, 90, 180].map((days) => lp(4, { days, longLock: true }));
  assert.deepEqual(terms(locked, "short", 90).sort(), [180, 90]);
  assert.deepEqual(terms(locked, "long", 90, true).sort(), [28, 90]);
  assert.deepEqual(terms(locked, "long", 90), [], "a long who did not choose a lock gets none");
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

test("the suggestion is first in line on both sides, and not further than needed", () => {
  const cases = [
    { side: "short", offers: [lp(5, { spread: 10 }), user("short", 4.2)], apr: 4.1 }, // equal is not first
    { side: "short", offers: [lp(4.2, { spread: 10 })], apr: 4.2 }, // the LP's fee already makes the difference
    { side: "long", offers: [lp(2, { spread: 10 }), user("long", 3)], apr: 3.1 },
    { side: "long", offers: [lp(3, { spread: 10 })], apr: 3 },
  ];
  for (const { side, offers, apr } of cases) {
    const { competing } = splitOffers(offers, { side, days: 7 });
    const terms = { side, days: 7, market: MARKET };
    assert.deepEqual(suggestRate(competing, terms), { apr, kind: "best" });
    assert.ok(isFirstInLine(competing, { ...terms, apr }));
  }
});

test("an own open fee makes the suggested rate better for the other side", () => {
  for (const side of ["short", "long"]) {
    const { competing } = splitOffers([user(side, 4, { days: 365 })], { side, days: 365 });
    const terms = { side, days: 365, market: MARKET, feeBps: 50 };
    const s = suggestRate(competing, terms);
    assert.deepEqual(s, { apr: side === "short" ? 3.4 : 4.6, kind: "best" });
    assert.ok(isFirstInLine(competing, { ...terms, apr: s.apr }));
  }
});

test("orders of other terms are compared by their distance to the market", () => {
  // 0.4 above the market of 6 months is 0.4 above that of 1 month
  const { competing } = splitOffers([user("short", 4.3, { days: 180 })], { side: "short", days: 30 });
  assert.deepEqual(suggestRate(competing, { side: "short", days: 30, market: MARKET }), { apr: 3.8, kind: "best" });
});

test("one absurd order does not steer the suggestion; without a market rate there is none", () => {
  const suggest = (side, offers, market = MARKET) => suggestRate(splitOffers(offers, { side, days: 7 }).competing, { side, days: 7, market });
  assert.deepEqual(suggest("short", [user("short", 0.1)]), { apr: 3.5, kind: "market" });
  assert.deepEqual(suggest("long", [user("long", 60)]), { apr: 3.5, kind: "market" });
  assert.deepEqual(suggest("short", [user("short", 2)]), { apr: 1.9, kind: "best" });
  assert.deepEqual(suggest("short", []), { apr: 3.5, kind: "market" });
  assert.equal(suggest("short", [user("short", 4)], null), null);
  assert.equal(suggest("short", [], null), null);
});

test("a high open fee: such an order is no competition and does not steer the suggestion", () => {
  const suggest = (side, offers) => suggestRate(splitOffers(offers, { side, days: 7 }).competing, { side, days: 7, market: MARKET });
  assert.deepEqual(suggest("short", [user("short", 2, { spread: 500 }), user("short", 4)]), { apr: 3.9, kind: "best" });
  assert.deepEqual(suggest("long", [user("long", 5.2, { spread: 500 }), user("long", 3)]), { apr: 3.1, kind: "best" });
  // also when it is the only one
  assert.deepEqual(suggest("short", [user("short", 2, { spread: 500 })]), { apr: 3.5, kind: "best" });
  assert.deepEqual(suggest("long", [user("long", 5.2, { spread: 500 })]), { apr: 3.5, kind: "best" });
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
  assert.deepEqual(suggestRate(competing, { side: "short", days: 30, market: [[30, -0.3]] }), { apr: -0.6, kind: "best" });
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
