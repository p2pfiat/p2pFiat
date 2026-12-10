// Close at Spot is offered only when the LP answered over NIP-17 and its price agrees with the
// wallet's own price; otherwise the reason is shown next to the button.
import { test } from "node:test";
import assert from "node:assert/strict";
import { closeAtSpotVerdict } from "../web/src/position-lp-check.js";

const own = { price: 50_000, source: "own" };

test("connecting, unreachable and no LP price block Close at Spot with their own reason", () => {
  assert.deepEqual(
    [closeAtSpotVerdict(undefined, own).ok, closeAtSpotVerdict(undefined, own).text],
    [false, "Connecting to the LP…"]
  );
  assert.equal(closeAtSpotVerdict({ state: "checking" }, own).text, "Connecting to the LP…");

  const down = closeAtSpotVerdict({ state: "unreachable", error: "LP health timed out" }, own);
  assert.deepEqual([down.ok, down.text], [false, "Cannot reach the LP"]);
  assert.match(down.title, /LP health timed out/);

  assert.equal(closeAtSpotVerdict({ state: "answered", lpSpot: 0 }, own).text, "No price from the LP yet");
});

test("the own price must be there, recent, and not from the LP or the cache", () => {
  const lp = { state: "answered", lpSpot: 50_100 };
  assert.equal(closeAtSpotVerdict(lp, { price: 0, source: "none" }).text, "No own price yet");
  assert.equal(closeAtSpotVerdict(lp, { price: 50_000, source: "lp" }).text, "No own price yet");
  assert.equal(closeAtSpotVerdict(lp, { price: 50_000, source: "cache" }).text, "No own price yet");
  assert.equal(closeAtSpotVerdict(lp, { price: 50_000, source: "nostracle", stale: true }).text, "No own price yet");
  assert.equal(closeAtSpotVerdict(lp, { price: 50_000, source: "nostracle" }).ok, true);
  assert.equal(closeAtSpotVerdict(lp, { price: 50_000, source: "public" }).ok, true);
});

test("prices must agree within the limit", () => {
  const ok = closeAtSpotVerdict({ state: "answered", lpSpot: 50_200 }, own, { limitPct: 0.5 });
  assert.equal(ok.ok, true); // 0.40%
  const off = closeAtSpotVerdict({ state: "answered", lpSpot: 50_300 }, own, { limitPct: 0.5 });
  assert.deepEqual([off.ok, off.text], [false, "No price agreement yet"]); // 0.60%
  assert.match(off.title, /LP \$50,300 vs own \$50,000: 0\.60% apart, more than 0\.5%/);
  // a user who allowed 2% in Settings gets the button at 0.60%
  assert.equal(closeAtSpotVerdict({ state: "answered", lpSpot: 50_300 }, own, { limitPct: 2 }).ok, true);
});
