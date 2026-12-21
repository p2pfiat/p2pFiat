import test from "node:test";
import assert from "node:assert/strict";
import {
  combineAmount,
  finalizeOrFound,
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

test("an open whose LP reply is lost is found on Arkade, without waiting for the timeout", async () => {
  let looks = 0;
  const r = await finalizeOrFound({
    send: () => new Promise(() => {}),
    exists: async () => {
      if (++looks === 1) throw new Error("Load failed"); // offline for a moment
      return looks >= 3;
    },
    pollMs: 1,
  });
  assert.deepEqual(r, { found: true });
});

test("the LP's reply wins when it comes first", async () => {
  const r = await finalizeOrFound({ send: async () => ({ status: "open" }), exists: async () => assert.fail("not needed"), pollMs: 50 });
  assert.deepEqual(r, { reply: { status: "open" } });
});

test("after a timeout the app keeps looking, and then says that the contract may still open", async () => {
  const send = async () => {
    throw new Error("NIP-17 RPC timeout for open/finalize");
  };
  let looks = 0;
  assert.deepEqual(await finalizeOrFound({ send, exists: async () => ++looks >= 4, pollMs: 1, graceMs: 1000 }), { found: true });
  await assert.rejects(
    finalizeOrFound({ send, exists: async () => false, pollMs: 1, graceMs: 10 }),
    (e) => e.openOutcomeUnknown === true && /may still open.*timeout for open\/finalize/.test(e.message)
  );
});

test("a refusal by Arkade is thrown as it is, after one look", async () => {
  let looks = 0;
  const refused = new Error("MALFORMED_ARK_TX (13): invalid anchor output amount: got 340, expected max 329");
  await assert.rejects(
    finalizeOrFound({
      send: async () => {
        throw refused;
      },
      exists: async () => (looks++, false),
      pollMs: 1,
      graceMs: 1000,
    }),
    (e) => e === refused
  );
  assert.equal(looks, 1);
});

test("the waiting notice shows once, and only after the notice time without a reply", async () => {
  let notices = 0;
  let looks = 0;
  const quick = await finalizeOrFound({
    send: () => new Promise((r) => setTimeout(() => r({ status: "open" }), 30)),
    exists: async () => false,
    onWait: () => notices++,
    pollMs: 5,
    noticeMs: 1_000,
  });
  assert.deepEqual(quick, { reply: { status: "open" } });
  assert.equal(notices, 0);
  const slow = await finalizeOrFound({
    send: () => new Promise(() => {}),
    exists: async () => ++looks >= 10,
    onWait: () => notices++,
    pollMs: 5,
    noticeMs: 10,
  });
  assert.deepEqual(slow, { found: true });
  assert.equal(notices, 1);
});
