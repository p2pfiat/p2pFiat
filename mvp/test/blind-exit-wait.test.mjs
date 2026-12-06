import test from "node:test";
import assert from "node:assert/strict";
import { blindExitWaitMessage } from "../web/src/dispute-exit.js";

test("a v6 exit that waits for its slot gets a wait message, not a payout toast", () => {
  const now = 1_800_000_000;
  const msg = blindExitWaitMessage({ status: "waiting_slot", targetSlotEpoch: now + 330, waitSecs: 330, lockedCount: 2 }, now);
  assert.match(msg, /2 Nostracles locked the price slot/);
  assert.match(msg, /about 6 min/);
});

test("the wait counts from now, not from when the slot was requested", () => {
  const now = 1_800_000_000;
  const msg = blindExitWaitMessage({ status: "waiting_slot", targetSlotEpoch: now + 10, waitSecs: 600, lockedCount: 1 }, now);
  assert.match(msg, /1 Nostracle locked/);
  assert.match(msg, /about 1 min/);
});

test("a settled exit gets no wait message", () => {
  assert.equal(blindExitWaitMessage({ signedCount: 2, totalOracles: 3, userPayoutSats: 1000 }), null);
  assert.equal(blindExitWaitMessage(undefined), null);
});
