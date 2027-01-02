/** Oracles of an offer (`web/src/oracle-choice.js`) and markup in foreign data (`web/src/markup.js`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  checkQuoteOracles,
  normalizeQuorum,
  offerFitsSide,
  pickAutoOffer,
  reviewQuorum,
  sameQuorum,
  takerCostBps,
} from "../web/src/oracle-choice.js";
import { containsMarkup, stripMarkup } from "../web/src/markup.js";
import { LocalOrderBook, verifyOfferEvent } from "../web/src/offerbook.js";
import { createSignedOfferEvent } from "../src/offerbook.mjs";
import { randomEvenKey } from "../src/crypto.mjs";

const pk = (c) => c.repeat(64);
const approved = [
  { name: "Nostracle-1", pubkey: pk("a") },
  { name: "Nostracle-2", pubkey: pk("b") },
  { name: "Mine", pubkey: pk("c"), custom: true },
];
const quorum = (keys, threshold = 2, name) => ({ threshold, oracles: keys.map((k) => ({ name: name || "x", pubkey: pk(k) })) });

test("a quorum must be a real k-of-n of different keys", () => {
  assert.deepEqual(normalizeQuorum(quorum(["a", "b"])), { threshold: 2, pubkeys: [pk("a"), pk("b")] });
  for (const bad of [null, {}, quorum(["a"]), quorum(["a", "a"]), quorum(["a", "b"], 1), quorum(["a", "b"], 3), quorum(["a", "b"], "x"), { threshold: 2, oracles: [{ pubkey: "zz" }, { pubkey: pk("b") }] }]) {
    assert.equal(normalizeQuorum(bad), null, JSON.stringify(bad));
  }
  assert.ok(sameQuorum(quorum(["a", "b"]), quorum(["b", "a"], 2, "other name")));
  assert.ok(!sameQuorum(quorum(["a", "b"]), quorum(["a", "c"])));
  assert.ok(!sameQuorum(quorum(["a", "b", "c"], 2), quorum(["a", "b", "c"], 3)));
  assert.ok(!sameQuorum(null, null));
});

test("names come from the approved list, never from the LP", () => {
  const r = reviewQuorum(quorum(["a", "d"], 2, "Nostracle-1"), approved);
  assert.deepEqual(r.oracles.map((o) => [o.name, o.approved]), [["Nostracle-1", true], ["", false]]);
  assert.equal(r.allApproved, false);
  assert.equal(reviewQuorum(quorum(["a", "c"]), approved).allApproved, true, "an oracle the user added counts");
  assert.equal(reviewQuorum(undefined, approved).valid, false);
});

test("without a choice, the best offer with approved oracles is used", () => {
  const offers = [{ id: 1, oracleQuorum: quorum(["d", "e"]) }, { id: 2, oracleQuorum: quorum(["a", "b"]) }, { id: 3, oracleQuorum: quorum(["a", "c"]) }].map((o) => ({ ...o, termSecs: 30 * 86_400, longLock: true }));
  assert.equal(pickAutoOffer(offers, approved).id, 2);
  assert.equal(pickAutoOffer(offers.slice(0, 1), approved).id, 1, "shown, but locking is refused");
  assert.equal(pickAutoOffer([], approved), null);
});

test("an offer that does not lock the long side is never used, on either side", () => {
  const offer = (id, days, extra = {}) => ({ id, oracleQuorum: quorum(["a", "b"]), termSecs: days * 86_400, longLock: true, ...extra });
  const pick = (offers, side) => pickAutoOffer(offers, approved, side)?.id ?? null;
  for (const side of ["short", "long"]) {
    for (const longLock of [undefined, false, "true", 1]) assert.equal(pick([offer("open", 30, { longLock })], side), null);
    assert.equal(pick([offer("open", 30, { longLock: false }), offer("locked", 270)], side), "locked");
  }
  // about a month for the stable side, the shortest for the long, who is the one locked
  const terms = [offer("270", 270), offer("30", 30), offer("30-worse", 30), offer("7", 7)];
  assert.deepEqual([pick(terms, "short"), pick(terms, "long")], ["30", "7"]);
  assert.equal(pick([offer("30", 30, { canFill: false }), offer("60", 60)], "short"), "60", "one that can be filled first");
  assert.equal(pick([offer("30", 30, { canFill: false })], "short"), "30", "shown, as before");
  // one whose maker does not answer, or with a fee that the user is asked about, only without another
  const silent = { answers: (o) => (o.id === "30" ? false : null) };
  assert.equal(pickAutoOffer([offer("30", 30), offer("60", 60)], approved, "short", silent).id, "60");
  assert.equal(pickAutoOffer([offer("30", 30)], approved, "short", silent).id, "30");
  assert.equal(pick([offer("30", 30, { lockFeeBps: 51 }), offer("60", 60, { lockFeeBps: 50 })], "short"), "60");
  assert.equal(pick([offer("30", 30, { lockFeeBps: 51 })], "short"), "30");
  assert.equal(pick([offer("7", 7, { lockFeeBps: 51 }), offer("60", 60)], "long"), "7", "the long gets it");
});

test("an order fits only the side it asks for, an offer without a lock both", () => {
  for (const side of ["long", "short"]) {
    assert.equal(offerFitsSide({ takerSide: side }, side), true);
    assert.equal(offerFitsSide({ takerSide: side }, side === "long" ? "short" : "long"), false);
    assert.equal(offerFitsSide({}, side), true);
    assert.equal(offerFitsSide(null, side), true);
  }
});

test("the offers are sorted by what they cost the side the user wants", () => {
  const book = new LocalOrderBook();
  const add = (id, o) =>
    book.offers.set(id, { id, pubkey: id, pair: "BTC-USD", spreadBps: 0, termSecs: 86_400, availableLiquiditySats: 1e6, spotPrice: 50_000, minNotionalUsd: 1, maxNotionalUsd: 100, expiresAt: 9e9, createdAt: 1, ...o });
  const order = (side) => book.getOffers({ side, nowSecs: 1 }).map((o) => o.id);
  // every offer states what the stable side gets
  add("lp-2", { fundingRateBpsPerDay: 2 });
  add("lp-3", { fundingRateBpsPerDay: 3 });
  add("user-pays-4", { takerSide: "short", fundingRateBpsPerDay: 4 });
  add("user-pays-1", { takerSide: "short", fundingRateBpsPerDay: 1 });
  add("user-asks-1", { takerSide: "long", fundingRateBpsPerDay: 1 });
  add("user-asks-4", { takerSide: "long", fundingRateBpsPerDay: 4 });
  assert.deepEqual(order("short").slice(0, 4), ["user-pays-4", "lp-3", "lp-2", "user-pays-1"], "the highest yield first");
  assert.deepEqual(order("long").slice(0, 4), ["user-asks-1", "lp-2", "lp-3", "user-asks-4"], "the lowest interest first");
  // the opening fee of a locked term counts per day: 45 bps over 90 days is half a bp a day
  const locked = { takerSide: "long", fundingRateBpsPerDay: 1, longLock: true, termSecs: 90 * 86_400 };
  assert.equal(takerCostBps({ ...locked, lockFeeBps: 45 }, "long"), 0.5);
  for (const termSecs of [undefined, null, "x", 0, -5]) {
    assert.equal(takerCostBps({ ...locked, termSecs, lockFeeBps: 45 }, "long"), -44, "a bad term counts as a day");
  }
  add("user-gives-fee", { ...locked, lockFeeBps: 45 });
  assert.equal(order("long")[0], "user-gives-fee");
});

test("the quote must use the oracles of the offer that was taken", () => {
  const ok = quorum(["a", "b"]);
  const unknown = quorum(["d", "e"]);
  checkQuoteOracles({ quoteQuorum: ok, offerQuorum: ok, approved });
  checkQuoteOracles({ quoteQuorum: ok, approved }); // no offer (welcome lock): approved oracles only
  const refuses = (args, why) => assert.throws(() => checkQuoteOracles({ approved, ...args }), why);
  refuses({ quoteQuorum: unknown, offerQuorum: ok }, /other oracles than its offer/);
  refuses({ quoteQuorum: unknown, offerQuorum: ok, accepted: true }, /other oracles than its offer/);
  refuses({ quoteQuorum: ok, offerQuorum: quorum(["a", "c"]), accepted: true }, /other oracles/);
  refuses({ quoteQuorum: unknown, offerQuorum: unknown }, /not on your list/);
  checkQuoteOracles({ quoteQuorum: unknown, offerQuorum: unknown, accepted: true, approved });
  refuses({ quoteQuorum: unknown, accepted: true }, /not on your list/);
  refuses({ quoteQuorum: null, accepted: true }, /no valid set of oracles/);
  refuses({ quoteQuorum: quorum(["a", "a"]), offerQuorum: quorum(["a", "a"]), accepted: true }, /no valid set/);
});

test("markup is found anywhere", () => {
  assert.equal(containsMarkup({ a: [1, { b: "fine & 'ok'" }], c: null }), false);
  for (const bad of ["<img src=x>", { a: { b: ['x" onclick'] } }, { "<b>": 1 }, ["`"]]) assert.equal(containsMarkup(bad), true);
  let deep = "x";
  for (let i = 0; i < 20; i++) deep = [deep];
  assert.equal(containsMarkup(deep), true);
  assert.equal(stripMarkup('<b>"hi"</b>'), "bhi/b");
});

test("an offer that carries markup is not shown", () => {
  const key = randomEvenKey();
  const offer = (extra = {}) =>
    createSignedOfferEvent(key, {
      lpName: "LP", pair: "BTC-USD", currency: "USD", spotPrice: 60_000, spotUsd: 60_000, bidPrice: 60_000, askPrice: 60_000,
      spreadBps: 1, fundingRateBpsPerDay: 3, minNotionalUsd: 1, maxNotionalUsd: 100, availableLiquiditySats: 1_000, termSecs: 86_400,
      endpointUrl: "", transports: ["nostr-nip17"], nip17Relays: [], ...extra,
    });
  assert.ok(verifyOfferEvent(offer()), "a normal offer is fine");
  const book = new LocalOrderBook();
  for (const bad of [{ lpName: "<img src=x onerror=alert(1)>" }, { endpointUrl: "https://x/<b>" }, { currency: 'USD"' }, { oracleQuorum: quorum(["a", "b"], 2, "<i>") }]) {
    const ev = offer(bad);
    assert.equal(verifyOfferEvent(ev), null, JSON.stringify(bad));
    assert.equal(book.ingest(ev), false);
  }
  assert.equal(book.getLastSeenLp(), null);
});
