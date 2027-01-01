// The operator's own orders, and offers that are switched off.
import test from "node:test";
import assert from "node:assert/strict";
import { offerLines } from "../src/lp-admin.mjs";
import { createOrderMarket } from "../src/lp-order-market.mjs";
import { isOff, leftOf, newOrder, offeredOrder, orderNow, switchOffer } from "../src/lp-orders.mjs";
import { createSignedOfferEvent } from "../src/offerbook.mjs";
import { randomEvenKey } from "../src/crypto.mjs";
import { splitOffers } from "../web/src/make-order.js";
import { LocalOrderBook } from "../web/src/offerbook.js";
import { isOrder } from "../web/src/p2p-close.js";
import { createOfferPick } from "../web/src/offer-pick.js";
import { offerFitsSide, pickAutoOffer } from "../web/src/oracle-choice.js";
import { pickCoverOffer } from "../web/src/renew-cover.js";

const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const ASK = { side: "long", currency: "USD", notional: 100, minNotional: 10, termSecs: 7 * DAY, fundingRateBpsPerDay: -2, spreadBps: 30, expirySecs: null };
const make = (change = {}, of = {}) => newOrder({ ...ASK, ...change }, { id: "order-1", maxNotional: 50, nowSecs: NOW, ...of });

test("an order is kept with the rate that the short gets and the fee that the short gives", () => {
  assert.deepEqual(make(), {
    id: "order-1", side: "long", currency: "USD", notional: 100, minNotional: 10, termSecs: 7 * DAY, fundingRateBpsPerDay: 2, lockFeeBps: 30, createdAt: NOW, expiresAt: null,
  });
  const short = make({ side: "short", fundingRateBpsPerDay: 2, spreadBps: -30, expirySecs: 3_600 });
  assert.deepEqual([short.fundingRateBpsPerDay, short.lockFeeBps, short.expiresAt], [2, 30, NOW + 3_600]);
  assert.ok(Object.is(make({ side: "short", fundingRateBpsPerDay: 0, spreadBps: 0 }).lockFeeBps, 0));
});

test("a wrong order is refused", () => {
  for (const [change, why] of [
    [{ side: "both" }, /side/],
    [{ currency: "GBP" }, /currency/],
    [{ notional: 0 }, /amount/],
    [{ notional: "100" }, /amount/],
    [{ minNotional: 101 }, /smallest part/],
    [{ minNotional: 60 }, /at most 50/],
    [{ termSecs: DAY }, /locks the long side/],
    [{ spreadBps: -30 }, /fee/],
    [{ spreadBps: 1.5 }, /fee/],
    [{ spreadBps: 100_000 }, /fee/],
    [{ fundingRateBpsPerDay: 1_000 }, /rate/],
    [{ fundingRateBpsPerDay: NaN }, /rate/],
    [{ expirySecs: 5 }, /time/],
    [{ expirySecs: undefined, notional: NaN }, /amount/],
  ]) assert.throws(() => make(change), why, JSON.stringify(change));
});

test("what is left, and who can take it", () => {
  const o = make();
  const at = (taken, of = {}) => orderNow(o, { taken: taken.map((n) => ({ orderId: "order-1", notional: n })).concat({ orderId: "order-2", notional: 90 }), lowest: 1, maxNotional: 50, nowSecs: NOW + 10 * 365 * DAY, ...of });
  assert.deepEqual(at([]), { left: 100, min: 10, max: 50, state: "open" }, "open for years, until it is cancelled");
  assert.deepEqual(at([30, 30.5]), { left: 39.5, min: 10, max: 39.5, state: "open" });
  assert.equal(at([50, 45]).state, "filled", "5 is less than the smallest part");
  assert.equal(at([50, 30], { lowest: 21 }).state, "too small");
  assert.equal(orderNow(make({ expirySecs: 60 }), { taken: [], lowest: 1, maxNotional: 50, nowSecs: NOW + 60 }).state, "expired");
  assert.equal(leftOf(o, [{ orderId: "order-1", notional: 130 }]), 0);
});

test("switching an offer off and on", () => {
  const off = switchOffer(switchOffer({ paused: true }, "term-86400", false), "term-86400", false);
  assert.deepEqual(off, { paused: true, off: ["term-86400"] });
  assert.ok(isOff(off, "term-86400") && !isOff(off, "locked-604800") && !isOff(undefined, "x"));
  assert.deepEqual(switchOffer(off, "term-86400", true).off, []);
});

const lp = randomEvenKey();
const event = (extra, at = NOW) =>
  createSignedOfferEvent(lp, { lpName: "LP", dTag: "p2pfiat:v1:BTC-USD:arkade-mutinynet:orders", spotPrice: 100_000, availableLiquiditySats: 1_000_000, ...extra }, { ttlSecs: 300, createdAt: at });
const asOffer = (o, now = { min: 10, max: 50 }) => offeredOrder(o, now);

test("the web app shows the order to one side only", () => {
  const book = new LocalOrderBook();
  assert.ok(book.ingest(event({ lockedOrders: [asOffer(make()), asOffer({ ...make({ side: "short", fundingRateBpsPerDay: 3, spreadBps: 0 }), id: "order-2" }, { min: 5, max: 20 })] })));
  const offers = book.getOffers({ pair: "BTC-USD" });
  const [forShort, forLong] = ["order-1", "order-2"].map((id) => offers.find((o) => o.orderId === id));
  assert.deepEqual([forShort.makerSide, forShort.takerSide, forShort.minNotionalUsd, forShort.maxNotionalUsd, forShort.longLock], ["long", "short", 10, 50, true]);
  assert.deepEqual([forLong.takerSide, forLong.termSecs], ["long", 7 * DAY]);
  assert.notEqual(forShort.offerKey, forLong.offerKey);
  assert.deepEqual([offerFitsSide(forShort, "short"), offerFitsSide(forShort, "long")], [true, false]);
  assert.equal(pickAutoOffer(offers, [], "short"), forShort);
  assert.equal(pickAutoOffer([forShort], [], "long"), null);
  assert.equal(pickCoverOffer([{ ...forLong, canFill: true, pofVerified: true }], { pos: {}, approved: [], keyOf: (o) => o.offerKey })?.orderId, undefined, "a renewal is a short");

  // who makes a short order takes the long's order, and competes with the other short
  const keys = (list) => list.map((o) => o.offer.orderId);
  const split = splitOffers(offers, { side: "short", ownPubkey: "", longLock: true, days: 7 });
  assert.deepEqual([keys(split.takeable), keys(split.competing)], [["order-1"], ["order-2"]]);

  const pick = createOfferPick();
  assert.equal(pick.choose(forShort.offerKey, forShort, 200), "50", "the most it can be taken for");
  assert.ok(pick.isOrder);
  assert.equal(pick.dropIfGone(book), false, "one of several in the same event");
  assert.equal(pick.notional("50", "short", book), 50);
  assert.equal(book.get(forLong.offerKey).orderId, "order-2");
  assert.equal(book.get(`${forLong.offerKey}x`), undefined);
  book.ingest(event({ lockedOrders: [asOffer({ ...make({ side: "short", fundingRateBpsPerDay: 3, spreadBps: 0 }), id: "order-2" })] }, NOW + 1));
  assert.ok(pick.dropIfGone(book), "taken or cancelled, while the other is still there");
  pick.choose(forShort.offerKey, forShort, 200);
  pick.sideChanged();
  assert.equal(pick.key, null);
});

test("orders that only the other side can take also come best first, for that side", () => {
  const order = (side, id, bps, fee) => asOffer({ ...make({ side, fundingRateBpsPerDay: side === "long" ? -bps : bps, spreadBps: side === "long" ? fee : -fee }), id });
  const book = new LocalOrderBook();
  // long makers, for a short: the highest yield and the lowest fee is best; short makers, for a long, the reverse
  const lockedOrders = [order("long", "s-bad", 1, 30), order("long", "s-good", 3, 10), order("short", "l-bad", 3, 10), order("short", "l-good", 1, 30)];
  assert.ok(book.ingest(event({ lockedOrders })));
  const ids = (side) => book.getOffers({ pair: "BTC-USD", side }).map((o) => o.orderId);
  assert.deepEqual(ids("short"), ["s-good", "s-bad", "l-good", "l-bad"]);
  assert.deepEqual(ids("long"), ["l-good", "l-bad", "s-good", "s-bad"]);
});

test("a cancelled offer leaves the book, and an older copy does not bring it back", () => {
  const book = new LocalOrderBook();
  const old = event({ lockedOrders: [asOffer(make())] }, NOW - 20);
  const later = event({ lockedOrders: [asOffer(make())] }, NOW - 10);
  book.ingest(old);
  assert.equal(book.getOffers({}).length, 1);
  assert.ok(book.ingest(event({ cancelled: true })));
  book.ingest(later);
  assert.equal(book.getOffers({}).length, 0);
});

test("a bad list of orders is not an offer", () => {
  const o = asOffer(make());
  for (const list of [[], [{ ...o, takerSide: "both" }], [{ ...o, id: "a b" }], [o, o], [{ ...o, minNotional: 60 }], [{ ...o, lockFeeBps: -1 }], [{ ...o, maxNotional: "50" }]]) {
    assert.equal(new LocalOrderBook().ingest(event({ lockedOrders: list })), false, JSON.stringify(list));
  }
});

test("the market for the console is read once a minute, and says only what the form needs", async () => {
  let reads = 0;
  let now = NOW * 1000;
  const load = createOrderMarket({
    relays: () => ["wss://r"], network: "mutinynet", now: () => now,
    read: async () => {
      reads++;
      const book = new LocalOrderBook();
      book.ingest(event({ lockedOrders: [asOffer(make())] }));
      return book;
    },
    loadRates: async () => { throw new Error("down"); },
  });
  const r = await load("USD");
  assert.deepEqual(r.rates, { today: null, weeks: [] });
  assert.equal(r.offers[0].rawEvent, undefined);
  assert.equal(r.offers[0].takerSide, "short");
  // an order of another LP stays an order: it competes on its own side only
  assert.ok(isOrder(r.offers[0]));
  const split = (side) => splitOffers(r.offers, { side, ownPubkey: "", longLock: true, days: 7 }).competing.length;
  assert.deepEqual([split("long"), split("short")], [1, 0]);
  assert.equal((await load("EUR")).offers.length, 0);
  assert.equal(reads, 1);
  now += 61_000;
  await load("USD");
  assert.equal(reads, 2);
});

test("the list on the command line names everything that can be cancelled", () => {
  const lines = offerLines({
    orders: [{ ...make(), left: 70, state: "open" }],
    locked: [{ id: "locked-604800", termSecs: 7 * DAY, fundingRateBpsPerDay: 1, lockFeeBps: 5, on: true }, { id: "locked-1209600", termSecs: 14 * DAY, fundingRateBpsPerDay: null, lockFeeBps: null, on: false }],
    unlocked: [{ id: "term-86400", termSecs: DAY, fundingRateBpsPerDay: 1, spreadBps: 10, on: false }],
  });
  assert.match(lines[0], /^order-1 .*long 100 USD, 70 left.*until cancelled$/);
  assert.match(lines[2], /^locked-1209600 .*no market rate now  CANCELLED$/);
  assert.match(lines[3], /^term-86400 .*not locked.*CANCELLED$/);
});
