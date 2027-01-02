// The only thing the order book says about the maker of an offer: whether they answer now.
import test from "node:test";
import assert from "node:assert/strict";
import { ANSWER_COUNTS_MS, ASK_AGAIN_MS, MAX_ASKED, makerAnswers, makersToAsk } from "../web/src/maker-answers.js";

const NOW = 1_800_000_000_000;
const of = (pubkey, x = {}) => ({ pubkey, ...x });

test("an answer, or the lack of one, counts for a few minutes", () => {
  const known = new Map([["aa", { online: true, checkedAt: NOW }], ["bb", { online: false, checkedAt: NOW }]]);
  assert.deepEqual(["AA", "bb", "cc", undefined].map((k) => makerAnswers(of(k), known, NOW)), [true, false, null, null]);
  assert.equal(makerAnswers(of("aa"), known, NOW + ANSWER_COUNTS_MS - 1), true);
  assert.equal(makerAnswers(of("aa"), known, NOW + ANSWER_COUNTS_MS), null);
});

test("every maker is asked once, not the user, and again after a minute", () => {
  const known = new Map([["aa", { online: false, checkedAt: NOW }]]);
  const offers = [of("me"), of("aa"), of("bb", { id: 1 }), of("BB", { id: 2 }), of("cc"), of(undefined)];
  const ask = (nowMs, asking) => makersToAsk(offers, { known, asking, ownPubkey: "ME", nowMs }).map((o) => o.pubkey);
  assert.deepEqual(ask(NOW), ["bb", "cc"]);
  assert.deepEqual(ask(NOW, new Set(["bb"])), ["cc"]);
  assert.deepEqual(ask(NOW + ASK_AGAIN_MS), ["aa", "bb", "cc"]);
});

test("not too many are asked at once", () => {
  const offers = Array.from({ length: 20 }, (_, i) => of(`k${i}`));
  const count = (n) => makersToAsk(offers, { known: new Map(), asking: new Set(offers.slice(0, n).map((o) => o.pubkey)), nowMs: NOW }).length;
  assert.deepEqual([count(0), count(5), count(MAX_ASKED), count(MAX_ASKED + 2)], [MAX_ASKED, MAX_ASKED - 5, 0, 0]);
});
