import test from "node:test";
import assert from "node:assert/strict";
import { blindExitWaitMessage, blindExitCountdown, BLIND_SETTLE_DELAY_SECS } from "../web/src/dispute-exit.js";

test("a v6 exit that waits for its slot gets a wait message, not a payout toast", () => {
  const now = 1_800_000_000;
  const msg = blindExitWaitMessage({ status: "waiting_slot", targetSlotEpoch: now + 330, waitSecs: 330, lockedCount: 2 }, now);
  assert.match(msg, /2 Nostracles locked the price slot/);
  assert.match(msg, /Keep this app open/);
  // 330 s to the slot, then 75 s for the Nostracles' slot prices
  assert.match(msg, /about 7 min/);
});

test("the wait counts from now, not from when the slot was requested", () => {
  const now = 1_800_000_000;
  const msg = blindExitWaitMessage({ status: "waiting_slot", targetSlotEpoch: now + 10, waitSecs: 600, lockedCount: 1 }, now);
  assert.match(msg, /1 Nostracle locked/);
  assert.match(msg, /about 2 min/);
});

test("the countdown runs to 75 s after the slot, then the exit is due", () => {
  const slot = 1_800_000_600;
  const pending = { targetSlotEpoch: slot, locks: [{}, {}] };
  const before = blindExitCountdown(pending, slot - 125);
  assert.equal(before.secsLeft, 125 + BLIND_SETTLE_DELAY_SECS);
  assert.equal(before.label, "3:20");
  assert.equal(before.slotPassed, false);
  assert.equal(before.due, false);
  const grace = blindExitCountdown(pending, slot + 10);
  assert.equal(grace.slotPassed, true);
  assert.equal(grace.due, false);
  assert.equal(grace.label, "1:05");
  const due = blindExitCountdown(pending, slot + 200);
  assert.equal(due.due, true);
  assert.equal(due.label, "0:00");
  assert.equal(blindExitCountdown(null), null);
  assert.equal(blindExitCountdown({ targetSlotEpoch: "x" }), null);
});

test("a settled exit gets no wait message", () => {
  assert.equal(blindExitWaitMessage({ signedCount: 2, totalOracles: 3, userPayoutSats: 1000 }), null);
  assert.equal(blindExitWaitMessage(undefined), null);
});
