// What the order book says about the coins behind an offer: that they are the maker's, and what they are enough for.
import test from "node:test";
import assert from "node:assert/strict";
import { hex } from "@scure/base";
import { signedOffer } from "./fixtures/events.mjs";
import { randomEvenKey as newKey } from "../web/src/nip17.js";
import { LocalOrderBook, buildOrdersEvent, verifyOfferEvent } from "../web/src/offerbook.js";
import { mostForCoin, orderRange, partsNow, pricePart } from "../web/src/order-parts.js";

const randomEvenKey = () => { const k = newKey(); return { ...k, privHex: hex.encode(k.privBytes) }; };
const NOW = 1_800_000_000;
const SPOT = 47_000;
const TERM = 30 * 86_400;
const [maker, ark, other] = [randomEvenKey(), randomEvenKey(), randomEvenKey()];
const order = (x = {}) => ({ id: "order-a", takerSide: "short", termSecs: TERM, fundingRateBpsPerDay: 1, lockFeeBps: 15, minNotional: 1, maxNotional: 100, ...x });
const event = (x = {}) => buildOrdersEvent(maker, { spotPrice: SPOT, orders: [order()], availableLiquiditySats: 334_656, createdAt: NOW, ...x });
/** `ev` with something else in it, signed by `by`. */
const changed = (ev, change, by = maker) => signedOffer(by, { ...JSON.parse(ev.content), lpPubkey: by.pubHex, ...change }, { createdAt: NOW, dTag: ev.tags[0][1] });
const book = (ev, maxVtxoSats) => {
  const ob = new LocalOrderBook();
  assert.equal(ob.ingest(ev, NOW), true);
  if (maxVtxoSats !== undefined) ob.setVerification(ev.pubkey, { verifiedLiquiditySats: 334_656, maxVtxoSats, vtxoCount: 14 });
  return ob;
};
const first = (ob, notionalFiat = 0) => ob.getOffers({ nowSecs: NOW, notionalFiat })[0];

test("a maker proves that the address with the coins is theirs", () => {
  const proven = (ev) => verifyOfferEvent(ev, NOW).coinsProven;
  const ev = event({ arkKey: ark });
  assert.equal(JSON.parse(ev.content).arkPubkey, ark.pubHex);
  assert.equal(proven(ev), true);
  assert.equal(proven(event()), true, "one key for both");
  assert.equal(proven(changed(ev, { arkProof: undefined })), false, "no proof");
  assert.equal(proven(changed(ev, { arkProof: "zz" })), false);
  assert.equal(proven(changed(ev, { arkPubkey: other.pubHex })), false, "the address of someone else");
  assert.equal(proven(changed(ev, {}, other)), false, "address and proof copied from another maker");
  assert.equal(proven(changed(ev, { arkPubkey: undefined, arkProof: undefined })), true, "then it is the maker's own key");
  assert.equal(proven(changed(event(), { arkProof: undefined })), true, "an LP of before the proof: the same key signs the event");
});

test("coins at an address that is not proven are not looked up", async () => {
  const asked = [];
  const look = (ob) =>
    ob.verifyOffersOnArkade({
      indexerProvider: { getVtxos: async ({ scripts }) => (asked.push(...scripts), { vtxos: [{ value: 147_998 }, { value: 17_620 }] }) },
      serverXOnly: new Uint8Array(32),
      exitDelaySecs: 512n,
      DefaultVtxo: { Script: class { constructor({ pubKey }) { this.pkScript = pubKey; } } },
    });
  const live = { createdAt: Math.floor(Date.now() / 1000) };
  const ob = new LocalOrderBook();
  const ev = event({ arkKey: ark, ...live });
  ob.ingest(signedOffer(other, { ...JSON.parse(ev.content), lpPubkey: other.pubHex }, { ...live, dTag: ev.tags[0][1] }));
  assert.equal(await look(ob), 0);
  assert.deepEqual([asked, ob.getOffers()[0].pofVerified], [[], false]);
  ob.ingest(ev);
  assert.equal(await look(ob), 1);
  assert.deepEqual(asked, [hex.encode(hex.decode(ark.pubHex))]);
  assert.deepEqual(ob.getOffers().map((o) => [o.pubkey === maker.pubHex, o.pofVerified]), [[true, true], [false, false]], "proven coins come first");
});

test("an offer never gets the coins of another address of its maker", () => {
  const ob = book(event({ arkKey: ark }));
  ob.setVerification(ark.pubHex, { verifiedLiquiditySats: 334_656, maxVtxoSats: 334_656, vtxoCount: 1 });
  const seen = (ev) => {
    if (ev) assert.equal(ob.ingest(ev, NOW), true);
    const o = first(ob);
    return [o.pofVerified, ob.getOffers({ nowSecs: NOW, verifiedOnly: true }).length, o.mostNow];
  };
  assert.deepEqual(seen(), [true, 1, 100]);
  const later = { createdAt: NOW + 1, availableLiquiditySats: 50_000 };
  const unproven = signedOffer(maker, { ...JSON.parse(event(later).content), arkPubkey: other.pubHex, arkProof: undefined }, { createdAt: NOW + 1, dTag: event().tags[0][1] });
  const claimed = seen(unproven);
  assert.deepEqual(claimed.slice(0, 2), [false, 0], "no proof: as if nothing was looked up");
  assert.ok(claimed[2] < 25, "only what it claims itself");
  assert.deepEqual(seen(event({ ...later, createdAt: NOW + 2, arkKey: other })).slice(0, 2), [false, 0], "proven, but not looked up yet");
});

test("an offer is for what the largest coin of the maker covers, not for all coins together", () => {
  const o = first(book(event(), 147_998));
  assert.ok(o.mostNow > 66 && o.mostNow < 69, String(o.mostNow));
  assert.deepEqual(orderRange(o), { min: 1, max: o.mostNow });
  // enough at the price of now, and when BTC is a little cheaper at the open
  const need = (spot) => pricePart({ takerSide: "short", longLock: true, spreadBps: 15 }, o.mostNow, spot).lpCollateralSats;
  assert.ok(need(SPOT) <= 147_998 && need(SPOT * 0.992) <= 147_998);
  const ob = book(event(), 147_998);
  assert.deepEqual([first(ob, 60).canFill, first(ob, 80).canFill], [true, false]);
  assert.equal(ob.get(o.offerKey).mostNow, o.mostNow, "also when it is picked");
  assert.equal(first(book(event(), 334_656)).mostNow, 100, "one coin that is enough for all of it");
});

test("without a coin for the smallest amount there is nothing to take", () => {
  for (const [coin, min] of [[0, 1], [2_000, 1], [147_998, 90]]) {
    const o = first(book(event({ orders: [order({ minNotional: min })] }), coin));
    assert.deepEqual([o.mostNow, o.canFill], [0, false], `${coin} ${min}`);
    assert.deepEqual(orderRange(o), { min, max: 100 }, "what the maker asks");
  }
});

test("what a user offers with a coin that is just enough, can be taken whole", () => {
  for (const takerSide of ["short", "long"])
    for (const coinSats of [50_000, 123_457, 147_998]) {
      const spreadBps = takerSide === "long" ? -15 : 15;
      const terms = { takerSide, longLock: true, termSecs: TERM, notional: 100, minNotional: 1, spreadBps };
      const { max } = partsNow(terms, { left: 100, coinSats, spotPrice: SPOT, watchtowerPubHex: other.pubHex });
      assert.ok(max < 100);
      const offer = { takerSide, longLock: true, lockFeeBps: 15, spreadBps: 0, spotPrice: SPOT, minNotionalUsd: 1, maxNotionalUsd: max };
      assert.equal(mostForCoin(offer, coinSats), max, `${takerSide} ${coinSats}`);
    }
});
