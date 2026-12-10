import test from "node:test";
import assert from "node:assert/strict";
import {
  combineAmount,
  isRetryableOpenError,
  notEnoughText,
  planOpenCoin,
} from "../web/src/open-recovery.js";

test("a timeout or a moment without an LP price is asked again; a refusal or price disagreement is not", () => {
  assert.ok(isRetryableOpenError(new Error("NIP-17 RPC timeout for open/propose")));
  assert.ok(isRetryableOpenError(new Error("no reliable BTC/USD price right now; try again later")));
  assert.ok(isRetryableOpenError(new Error("LP is renewing its coins; try again in a minute")));
  assert.ok(isRetryableOpenError(new Error("quote expired")));
  assert.ok(isRetryableOpenError(new Error("unknown quoteId")));
  assert.ok(!isRetryableOpenError(new Error("This LP is not taking new positions at the moment")));
  assert.ok(!isRetryableOpenError(new Error("LP lacks a VTXO >= 5000 sats")));
  const mismatch = new Error("price differs: timeout");
  mismatch.spotMismatch = { diffPct: 1 };
  assert.ok(!isRetryableOpenError(mismatch), "a price disagreement goes to the user, not a retry");
});

const coin = (txid, value) => ({ txid, vout: 0, value });

test("one free coin big enough is used", () => {
  const plan = planOpenCoin([coin("a", 3000), coin("b", 5000)], 4220);
  assert.equal(plan.action, "use");
  assert.equal(plan.largestFree, 5000);
});

test("free coins that are only big enough together are combined", () => {
  const plan = planOpenCoin([coin("a", 2000), coin("b", 1500), coin("c", 1000)], 4220);
  assert.equal(plan.action, "combine");
  assert.equal(plan.freeCount, 3);
  assert.equal(plan.freeSum, 4500);
  assert.equal(combineAmount(4220, plan.freeSum), Math.ceil(4220 * 1.003));
  assert.equal(combineAmount(4220, 4225), 4225, "never more than there is");
});

test("a big coin in use by another transaction in progress is waited for", () => {
  const busy = coin("big", 10_000);
  const plan = planOpenCoin([busy, coin("a", 1000)], 4220, (c) => c.txid === "big");
  assert.equal(plan.action, "wait");
  assert.equal(plan.freeSum, 1000);
  assert.equal(plan.allSum, 11_000);
});

test("not enough at all says what is needed and what there is", () => {
  const plan = planOpenCoin([coin("a", 1000), coin("b", 500)], 4220);
  assert.equal(plan.action, "short");
  assert.match(notEnoughText(plan), /needs 4,220 sats, you have 1,500 sats/);
});
