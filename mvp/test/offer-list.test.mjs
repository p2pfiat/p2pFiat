/** The list under Compare Offers (`web/src/offer-list.js`). */
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_PER_TERM, offersByTerm, shownRows } from "../web/src/offer-list.js";

const DAY = 86_400;
const pk = (n) => String(n).padStart(64, "0");
const approved = [1, 2, 3].map((n) => ({ pubkey: pk(n), name: `N${n}` }));
const quorum = (...ns) => ({ threshold: 2, oracles: ns.map((n) => ({ pubkey: pk(n) })) });
const lp = (o = {}) => ({ pubkey: pk(50), termSecs: 73 * DAY, fundingRateBpsPerDay: 1, lockFeeBps: 40, longLock: true, canFill: true, oracleQuorum: quorum(1, 2, 3), ...o });
const user = (o = {}) => ({ ...lp(), pubkey: pk(60), ...o });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);

test("terms come shortest first, each with its offers in the order they have", () => {
  const list = [lp({ termSecs: 90 * DAY }), lp({ id: "a", termSecs: 7 * DAY }), lp({ id: "b", termSecs: 7 * DAY })];
  const groups = offersByTerm(list, { side: "short", approved });
  assert.deepEqual(groups.map((g) => g.termSecs / DAY), [7, 90]);
  assert.deepEqual(groups[0].rows.map((r) => r.offer.id), ["a", "b"]);
});

test("the net rate has the fee in it, for each side its own way", () => {
  // 1 bps a day is 3.65% a year; 0.40% over 73 days is 2% a year
  const [short] = offersByTerm([lp()], { side: "short", approved })[0].rows;
  near(short.apr, 3.65);
  assert.equal(short.feeBps, 40);
  near(short.net, 1.65);
  const [long] = offersByTerm([lp()], { side: "long", approved })[0].rows;
  near(long.apr, 3.65);
  assert.equal(long.feeBps, -40); // the long gets it
  near(long.net, 1.65);
});

test("a maker who does not answer comes after one who does, or may", () => {
  const list = [lp({ id: "silent" }), lp({ id: "unknown" }), lp({ id: "empty", canFill: false }), lp({ id: "online" })];
  const answers = (o) => ({ silent: false, online: true })[o.id] ?? null;
  const [{ rows }] = offersByTerm(list, { side: "short", approved, answers });
  assert.deepEqual(rows.map((r) => [r.offer.id, r.answers]), [["unknown", null], ["online", true], ["silent", false], ["empty", null]]);
});

test("a term never starts with an offer that is worse to take", () => {
  const list = [user({ id: "own", pubkey: pk(9) }), lp({ id: "empty", canFill: false }), lp({ id: "unknown", oracleQuorum: quorum(1, 2, 8) }), lp({ id: "good" })];
  const [{ rows }] = offersByTerm(list, { side: "short", approved, ownPubkey: pk(9) });
  assert.deepEqual(rows.map((r) => r.offer.id), ["good", "unknown", "empty", "own"]);
  assert.deepEqual(rows.map((r) => r.oraclesOk), [true, false, true, true]);
});

test("without the own key no order counts as one's own", () => {
  assert.equal(offersByTerm([user({ pubkey: "" })], { side: "short", approved })[0].rows[0].own, false);
});

test("a term shows its first offer and the one in use; all of them only when open, up to a limit", () => {
  const rows = Array.from({ length: 50 }, (_, i) => i);
  assert.deepEqual(shownRows(rows), [0]);
  assert.deepEqual(shownRows(rows, { inUse: (r) => r === 7 }), [0, 7]);
  assert.equal(shownRows(rows, { open: true }).length, MAX_PER_TERM);
  assert.equal(shownRows(rows, { open: true, inUse: (r) => r === 49 }).at(-1), 49);
});
