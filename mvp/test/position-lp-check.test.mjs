// Close at Spot is offered only when the LP answered over NIP-17 and its price agrees with the
// wallet's own price; otherwise the reason is shown next to the button.
import { test } from "node:test";
import assert from "node:assert/strict";
import { closeAtSpotVerdict, LP_GIVE_UP_MS, nextFailingSince } from "../web/src/position-lp-check.js";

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

test("after a minute of failing on the LP's side, the Nostracle exit is offered", () => {
  const t0 = 1_800_000_000_000;
  const mismatch = { state: "answered", lpSpot: 51_000, at: t0 };
  const first = closeAtSpotVerdict(mismatch, own, { nowMs: t0 });
  assert.deepEqual([first.kind, first.offerNostracles], ["mismatch", false]);

  // the failure clock starts at the first LP-side failure and keeps running while it fails
  const since = nextFailingSince(null, first, t0);
  assert.equal(since, t0);
  assert.equal(nextFailingSince(since, first, t0 + 10_000), t0);

  const early = closeAtSpotVerdict({ ...mismatch, failingSince: since }, own, { nowMs: t0 + LP_GIVE_UP_MS - 1 });
  assert.equal(early.offerNostracles, false);
  const late = closeAtSpotVerdict({ ...mismatch, failingSince: since }, own, { nowMs: t0 + LP_GIVE_UP_MS });
  assert.deepEqual([late.offerNostracles, late.text], [true, "No price agreement for 1 min"]);

  const down = closeAtSpotVerdict({ state: "unreachable", failingSince: t0 }, own, { nowMs: t0 + 3 * 60_000 });
  assert.deepEqual([down.offerNostracles, down.text], [true, "LP unreachable for 3 min"]);

  // agreement clears the clock; a missing own price neither starts nor clears it
  const okV = closeAtSpotVerdict({ state: "answered", lpSpot: 50_100 }, own, { nowMs: t0 });
  assert.equal(nextFailingSince(since, okV, t0), null);
  const noOwn = closeAtSpotVerdict({ state: "answered", lpSpot: 50_100 }, { price: 0, source: "none" });
  assert.equal(nextFailingSince(null, noOwn, t0), null);
  assert.equal(nextFailingSince(since, noOwn, t0), since);
  // and it never offers the exit for the app's own missing price
  assert.equal(closeAtSpotVerdict({ state: "answered", lpSpot: 50_100, failingSince: t0 }, { price: 0 }, { nowMs: t0 + 5 * 60_000 }).offerNostracles, false);
});

test("a position with another user: their app names no price beforehand, its answer is enough", () => {
  // live 2026-12-30: "No price from the LP yet" kept the short side of such a position from closing
  const check = { state: "answered", lpSpot: 0 };
  assert.equal(closeAtSpotVerdict(check, own, { p2p: true }).ok, true);
  assert.equal(closeAtSpotVerdict(check, own).ok, false);
  assert.equal(closeAtSpotVerdict(check, { price: 0, source: "none" }, { p2p: true }).text, "No own price yet");
  assert.equal(closeAtSpotVerdict({ state: "checking" }, own, { p2p: true }).ok, false);
  assert.equal(closeAtSpotVerdict({ state: "unreachable" }, own, { p2p: true }).ok, false);
});
