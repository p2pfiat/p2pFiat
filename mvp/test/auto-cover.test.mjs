/** Renewing the protection of a stable position without a tap (`web/src/auto-cover.js`). */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_COVER, autoCoverNewPositions, autoCoverOn, autoCoverSpot, autoCoverText, coverDueKind, coverProblem, mayAutoCover, needsAsking, noteFall, setAutoCoverNewPositions,
} from "../web/src/auto-cover.js";

const SATS = Math.round((100 / 60_000) * 1e8);
const pos = (extra = {}) => ({
  positionId: "a", status: "open", side: "short", currency: "USD", notional: 100, openSpotPrice: 60_000, autoCover: true,
  userCollateralSats: SATS, lpCollateralSats: SATS, totalCollateralSats: 2 * SATS, ...extra,
});
const MIN = 60_000;

test("on for new positions until switched off, and never for a 2x long", () => {
  const mem = new Map();
  const storage = { getItem: (k) => mem.get(k) ?? null, setItem: (k, v) => mem.set(k, v) };
  assert.equal(autoCoverNewPositions(storage), true);
  setAutoCoverNewPositions(false, storage);
  assert.equal(autoCoverNewPositions(storage), false);
  setAutoCoverNewPositions(true, storage);
  assert.equal(autoCoverNewPositions(storage), true);
  assert.deepEqual([pos(), pos({ side: "long" }), pos({ autoCover: undefined }), null].map(autoCoverOn), [true, false, false, false]);
});

test("the price that starts it: two public sources that agree", () => {
  assert.equal(autoCoverSpot({ price: 45_010, keptPrices: [45_000, 45_020] }), 45_010);
  assert.equal(autoCoverSpot({ price: 45_000, keptPrices: [45_000] }), 0);
  assert.equal(autoCoverSpot({ price: 50_000, keptPrices: [45_000, 55_000] }), 0);
  assert.equal(autoCoverSpot({ price: 45_000, keptPrices: [45_000, 0] }), 0);
  assert.equal(autoCoverSpot(null), 0);
});

test("only a fall that lasts, not one wrong price", () => {
  let s = noteFall(null, pos(), 44_900, 0);
  assert.equal(mayAutoCover(s, 0), false);
  s = noteFall(s, pos(), 44_900, 1 * MIN);
  assert.equal(mayAutoCover(s, 1 * MIN), false);
  s = noteFall(s, pos(), 44_900, 3 * MIN);
  assert.equal(mayAutoCover(s, 3 * MIN), true);
  // the price is back in between: from the start again
  assert.equal(noteFall(s, pos(), 46_000, 4 * MIN), null);
  assert.equal(mayAutoCover(noteFall(null, pos(), 44_900, 5 * MIN), 5 * MIN), false);
  // a phone that slept saw it only once
  s = noteFall(noteFall(null, pos(), 44_900, 0), pos(), 44_900, 20 * MIN);
  assert.equal(mayAutoCover(s, 20 * MIN), false);
  assert.equal(mayAutoCover(noteFall(s, pos(), 44_900, 23 * MIN), 23 * MIN), true);
  assert.equal(mayAutoCover(null, 0), false);
});

test("tried again after 5 minutes, and a long that refused is asked again after 15", () => {
  const seen = { firstAt: 0, lastAt: 60 * MIN, triedAt: 60 * MIN, problem: { kind: "wait" } };
  assert.equal(mayAutoCover(seen, 64 * MIN), false);
  assert.equal(mayAutoCover(seen, 65 * MIN), true);
  const refused = { ...seen, problem: { kind: "refused" } };
  assert.equal(mayAutoCover(refused, 74 * MIN), false);
  assert.equal(mayAutoCover(refused, 75 * MIN), true);
  // what was tried is remembered over a gap
  assert.deepEqual(noteFall(refused, pos(), 44_900, 90 * MIN).problem, { kind: "refused" });
  assert.equal(noteFall(refused, pos(), 44_900, 90 * MIN).triedAt, 60 * MIN);
});

test("more than 1% smaller is the user's choice", () => {
  assert.equal(needsAsking(100, 100), false);
  assert.equal(needsAsking(99.2, 100), false);
  assert.equal(needsAsking(98.9, 100), true);
  assert.equal(needsAsking(0.995, 1), true, "below what can be opened");
});

test("a refusal is only what the other side did", () => {
  const err = (message, extra) => Object.assign(new Error(message), extra);
  assert.deepEqual(coverProblem(err("LP busy.", { otherSide: true }), 7), { kind: "refused", text: "LP busy", at: 7 });
  assert.equal(coverProblem(err("x".repeat(500)), 7).text.length, 161);
  assert.equal(coverProblem(err("no price of our own", { otherSide: true, noIndependentSpot: true }), 7).kind, "wait");
  assert.equal(coverProblem(err("no offer"), 7).kind, "wait");
  assert.equal(coverProblem(err("NIP-17 RPC timeout for close/propose", { otherSide: true }), 7).text, "no answer in time");
  // only dearer offers: looked at again like any other wait, but the user hears that a tap can do
  const dearer = coverProblem(err("The best offer costs 0.8%", { coverDearer: true }), 7);
  assert.equal(dearer.kind, "dearer");
  assert.match(autoCoverText({ problem: dearer }, { auto: true }), /costs 0.8%\. The app takes it only when you tap/);
  assert.equal(coverDueKind([{ pos: { side: "short", autoCover: true }, state: { problem: dearer } }]), "tap");
  assert.equal(coverProblem(err("The Arkade server cannot be reached right now", { otherSide: true }), 7).kind, "wait");
  // no answer once can pass; twice in a row the user hears it, whatever the other side says it is
  for (const m of ["NIP-17 RPC timeout for close/propose", "This position is being renewed; try again in a few minutes", "no reliable BTC/USD price"]) {
    const first = coverProblem(err(m, { otherSide: true }), 7);
    assert.deepEqual([first.kind, first.unclear], ["wait", true], m);
    const second = coverProblem(err(m, { otherSide: true }), 8, first);
    assert.equal(second.kind, "refused", m);
    assert.equal(coverProblem(err(m, { otherSide: true }), 9, second).kind, "refused", m);
    assert.equal(coverProblem(err(m, { otherSide: true }), 9, coverProblem(err("no offer"), 8, first)).kind, "wait", m);
  }
  assert.equal(coverProblem(err("less", { coverSmaller: true }), 7).kind, "smaller");
});

test("the card: the app's own work, or a choice of the user", () => {
  const [on, off] = [{ auto: true }, { auto: false }];
  assert.match(autoCoverText(null, on), /by itself in a few minutes.*Keep it open/);
  assert.equal(autoCoverText(null, off), "");
  const at = (kind) => ({ problem: { kind, text: "LP timeout" } });
  const refused = autoCoverText(at("refused"), on);
  assert.match(refused, /did not sign along \(LP timeout\), so nothing was closed\. You decide\. The Nostracles close/);
  assert.match(refused, /again every 15 minutes\.$/);
  // the same choice after a tap with the switch off, without the promise to ask again
  assert.match(autoCoverText(at("refused"), off), /You decide.*nothing is opened again\.$/);
  assert.match(autoCoverText(at("wait"), on), /Not renewed yet: LP timeout.*every 5 minutes/);
  assert.equal(autoCoverText(at("wait"), off), "");
  assert.match(autoCoverText(at("smaller"), on), /only when you tap/);
});

test("the main screen asks for a tap only when one is needed", () => {
  const due = (kind, extra) => ({ pos: pos(extra), state: kind ? { problem: { kind } } : null });
  assert.equal(coverDueKind([due(null), due("wait")]), "auto");
  assert.equal(coverDueKind([due(null), due("refused")]), "refused");
  assert.equal(coverDueKind([due(null), due("smaller")]), "tap");
  assert.equal(coverDueKind([due(null, { autoCover: false })]), "tap");
  assert.equal(coverDueKind([]), "tap");
  assert.ok(AUTO_COVER.nearPct < 25);
});
