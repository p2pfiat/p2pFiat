/** The offer picked under Compare Offers (`web/src/offer-pick.js`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createOfferPick } from "../web/src/offer-pick.js";

const NOW = 1_000;
const quorum = { threshold: 2, oracles: [] };
const order = { makerType: "p2p", takerSide: "long", exactNotional: 10, spotPrice: 50_000, expiresAt: NOW + 60, oracleQuorum: quorum };
const live = (offer = order) => new Map([["k", offer]]);

test("the amount of a picked order is exact, only while the field, side and order are the same", () => {
  const p = createOfferPick();
  assert.equal(p.notional("20000", "long", live(), NOW), null, "nothing picked");
  assert.equal(p.choose("k", order), "20000");
  assert.equal(p.notional("20000", "long", live(), NOW), 10);
  assert.equal(p.notional("20001", "long", live(), NOW), null);
  assert.equal(p.notional("20000", "short", live(), NOW), null);
  assert.equal(p.notional("20000", "long", new Map(), NOW), null, "taken or cancelled");
  assert.equal(p.notional("20000", "long", live(), NOW + 60), null, "expired");
});

test("an order is let go for good when the user changes the amount or side, an LP's offer is not", () => {
  const p = createOfferPick();
  p.choose("k", order);
  assert.deepEqual([p.key, p.quorum, p.isOrder], ["k", quorum, true]);
  p.amountOrSideChanged();
  assert.deepEqual([p.key, p.quorum, p.isOrder], [null, null, false]);
  assert.equal(p.notional("20000", "long", live(), NOW), null, "not back with the same amount");

  assert.equal(p.choose("lp", { oracleQuorum: quorum }), null);
  p.amountOrSideChanged();
  assert.equal(p.dropIfGone(new Map(), NOW), false);
  assert.deepEqual([p.key, p.quorum], ["lp", quorum]);
  p.clear();
  assert.deepEqual([p.key, p.quorum], [null, null]);
});

test("picking an LP after an order forgets the amount of the order", () => {
  const p = createOfferPick();
  p.choose("k", order);
  p.choose("lp", {});
  assert.equal(p.isOrder, false);
  assert.equal(p.notional("20000", "long", live(), NOW), null);
});

test("an order that is gone or expired is let go", () => {
  for (const [offers, now] of [[new Map(), NOW], [live(), NOW + 60]]) {
    const p = createOfferPick();
    p.choose("k", order);
    assert.equal(p.dropIfGone(live(), NOW), false);
    assert.equal(p.key, "k");
    assert.equal(p.dropIfGone(offers, now), true);
    assert.equal(p.key, null);
    assert.equal(p.dropIfGone(offers, now), false, "told once");
  }
});
