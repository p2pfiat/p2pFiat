// Offers are shown and traded only on the wallet's own network.
import test from "node:test";
import assert from "node:assert/strict";
import { LocalOrderBook, offerNetwork } from "../web/src/offerbook.js";

test("an offer's network: its field, else its rail, else Mutinynet", () => {
  assert.equal(offerNetwork({ network: "bitcoin" }), "bitcoin");
  assert.equal(offerNetwork({ rail: "arkade-bitcoin" }), "bitcoin");
  assert.equal(offerNetwork({ rail: "arkade-mutinynet" }), "mutinynet");
  assert.equal(offerNetwork({}), "mutinynet");
});

test("the order book hides offers of another network", () => {
  const book = new LocalOrderBook();
  const offer = (key, extra) => ({ pubkey: key, pair: "BTC-USD", availableLiquiditySats: 1_000_000, expiresAt: 9e9, createdAt: 1, ...extra });
  book.offers.set("lp-mutiny", offer("aa", { rail: "arkade-mutinynet" }));
  book.offers.set("lp-old", offer("bb", {})); // published before the rail named the network
  book.offers.set("lp-main", offer("cc", { rail: "arkade-bitcoin" }));
  const keys = () => book.getOffers({ nowSecs: 2 }).map((o) => o.pubkey).sort();
  assert.deepEqual(keys(), ["aa", "bb", "cc"]);
  book.setNetwork("mutinynet");
  assert.deepEqual(keys(), ["aa", "bb"]);
  book.setNetwork("bitcoin");
  assert.deepEqual(keys(), ["cc"]);
});
