// What the app says about a term that locks the long side, and that it is true.
import { test } from "node:test";
import assert from "node:assert/strict";
import { lockLongText, lockedRules } from "../web/src/locked-rules.js";
import { RENEW_COVER_FALL_PCT, coverFallPct, coverRenewalDue } from "../web/src/renew-cover.js";
import { coverPrice, userEquitySats } from "../web/src/settle-check.js";

const OPENED = 1_700_000_000;
/** $100 at $60,000, both sides with the same collateral. */
const pos = (side) => ({
  status: "open", side, notional: 100, currency: "USD", openSpotPrice: 60_000, openedAt: OPENED, termSecs: 90 * 86_400, fundingRateBpsPerDay: 0,
  userCollateralSats: 166_667, lpCollateralSats: 166_667, totalCollateralSats: 333_334,
});
const worth = (side, price) => (userEquitySats(pos(side), price, OPENED) * price) / 1e8;

test("a long is told that the other side normally closes at -25%, with half of the value left", () => {
  const rules = lockedRules({ side: "long", term: "3 months", currency: "EUR", renews: true }).join(" ");
  assert.match(rules, /cannot close for 3 months.*BTC falls 25%, the other side normally closes.*about half of the EUR value you put in.*50% and nobody closed, your money is gone/);
  assert.match(lockLongText(90 * 86_400, "USD", 0), /locked until about .*falls 25%.*half of the USD value you put in.*Go on\?/s, "also when it takes an order");
  assert.ok(Math.abs(worth("long", 60_000) - 100) < 0.01);
  assert.ok(Math.abs(worth("long", 60_000 * (1 - RENEW_COVER_FALL_PCT / 100)) - 50) < 0.01);
  assert.ok(worth("long", 30_000) < 0.2, "only what an output needs at least");
});

test("a short is told when the app renews the term, and when it does not", () => {
  const last = (renewLeftPct) => lockedRules({ side: "short", term: "3 months", termSecs: 90 * 86_400, currency: "USD", renews: true, renewLeftPct }).at(-1);
  assert.match(last(10), /renews the term by itself about 9 days before the end, when it is open.*Otherwise the yield stops after 3 months and the other side can close/);
  assert.match(last(0), /^After 3 months the yield stops and the other side can close\. The app does not renew it: that is switched off/);
});

test("a short is told what the app does at -25%, and only when it does", () => {
  const rules = (renews) => lockedRules({ side: "short", term: "3 months", termSecs: 90 * 86_400, currency: "USD", renews, renewLeftPct: 10 }).join(" ");
  assert.match(rules(true), /falls 25%, the app renews your protection by itself while it is open.*does not sign along, you decide.*fallen about 50%/);
  assert.doesNotMatch(rules(true), /switched off/);
  assert.match(rules(false), /falls 25%.*you can renew it.*switched off/);
  assert.doesNotMatch(rules(false), /by itself while/);
  // that is where the app starts, and where the protection ends
  assert.ok(coverRenewalDue(pos("short"), 44_990) && !coverRenewalDue(pos("short"), 45_100));
  assert.ok(Math.abs(coverFallPct(pos("short"), 45_000) - 25) < 0.01);
  assert.ok(Math.abs(coverPrice(pos("short"), 60_000).price / 60_000 - 0.5) < 0.01);
  assert.ok(Math.abs(worth("short", 45_000) - 100) < 0.01);
});
