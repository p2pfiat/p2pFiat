/**
 * Settlement guards: what the wallet refuses to sign (`web/src/settle-check.js`) and how long an
 * LP's roll or close proposal can be finished (`src/proposals.mjs`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accruedFiat,
  checkClosePayout,
  checkRollSplit,
  carriedAfterRoll,
  checkSpotDrift,
  estimatedPayoutSats,
  longPnl,
  marginSats,
  payoutText,
  userEquitySats,
} from "../web/src/settle-check.js";
import { createProposals } from "../src/proposals.mjs";
import { computeFiatPayoutSats } from "../src/crypto.mjs";

const T0 = 1_795_000_000;
const DAY = 86_400;
const E = 60_000;
const position = (extra = {}) => ({
  positionId: "pos-1",
  status: "open",
  side: "short",
  notional: 100,
  fundingRateBpsPerDay: 3,
  openedAt: T0,
  totalCollateralSats: 333_334,
  vtxoTxid: "aa",
  ...extra,
});
const long = (extra = {}) => position({ side: "long", fundingRateBpsPerDay: -3, ...extra });

// the LP's own close formula (src/lp.mjs)
function lpClose(pos, spot, now) {
  const total = BigInt(pos.totalCollateralSats);
  const acc = accruedFiat(pos, now);
  return pos.side === "long"
    ? Number(total - computeFiatPayoutSats(Math.max(0.01, 100 - acc), spot, total, 350n))
    : Number(computeFiatPayoutSats(Math.max(0.01, 100 + acc), spot, total, 350n));
}

// the LP's own roll formula (src/lp.mjs)
function lpRoll(pos, spot, now) {
  const total = pos.totalCollateralSats;
  const userEquity = lpClose(pos, spot, now);
  const lpEquity = total - userEquity;
  const target = Math.max(1_000, Math.round((100 / spot) * 1e8));
  let userPaid = 0;
  let lpPaid = 0;
  if (userEquity >= target && lpEquity >= target) {
    userPaid = userEquity - target >= 350 ? userEquity - target : 0;
    lpPaid = lpEquity - target >= 350 ? lpEquity - target : 0;
  }
  return { spot, newTotalSats: total - userPaid - lpPaid, userPaidSats: userPaid, nowSecs: now };
}

test("an honest LP passes at every price, during and after the term", () => {
  for (const pos of [position(), long(), position({ carriedInterestUsd: 0.4 }), long({ carriedInterestUsd: -0.4 }), position({ fundingRateBpsPerDay: 100 }), long({ fundingRateBpsPerDay: -100 })]) {
    for (const spot of [20_000, 30_000, 48_000, 60_000, 72_000, 150_000]) {
      for (const days of [0, 0.5, 5, 30]) {
        const now = T0 + days * DAY;
        checkClosePayout(pos, { spot, payoutSats: lpClose(pos, spot, now), nowSecs: now });
        checkClosePayout(pos, { spot, payoutSats: lpClose(pos, spot, now), nowSecs: now + 30 }); // clock skew
        checkRollSplit(pos, lpRoll(pos, spot, now));
      }
    }
  }
});

test("equity follows the contract", () => {
  assert.equal(userEquitySats(position(), 72_000, T0), 138_889);
  assert.equal(userEquitySats(long(), 72_000, T0), 333_334 - 138_889);
  assert.equal(userEquitySats(position(), 24_000, T0), 333_334 - 350, "never more than the pool");
  assert.equal(userEquitySats(long(), 24_000, T0), 350);
});

test("the wallet refuses an underpaid close", () => {
  const now = T0 + DAY;
  for (const pos of [position(), long()]) {
    const due = lpClose(pos, E, now);
    assert.throws(() => checkClosePayout(pos, { spot: E, payoutSats: Math.floor(due * 0.99), nowSecs: now }), /refusing to sign/);
    assert.throws(() => checkClosePayout(pos, { spot: E, payoutSats: 350, nowSecs: now }), /refusing to sign/);
    assert.throws(() => checkClosePayout(pos, { spot: E, payoutSats: undefined, nowSecs: now }), /refusing to sign/);
    assert.throws(() => checkClosePayout(pos, { spot: E, payoutSats: due, nowSecs: NaN }), /refusing to sign/);
    checkClosePayout(pos, { spot: E, payoutSats: BigInt(due), nowSecs: now });
  }
});

test("the wallet refuses a price away from the independent one, or none", () => {
  checkSpotDrift("close", 60_250, E); // 0.42% <= 0.50%
  assert.throws(() => checkSpotDrift("close", 60_400, E), /deviates 0\.67% from live spot 60000 \(limit 0\.50%\)/);
  assert.throws(() => checkSpotDrift("close", 61_300, E), /deviates 2\.17% from live spot/);
  assert.throws(() => checkSpotDrift("close", 59_600, E), /deviates/);
  assert.throws(() => checkSpotDrift("close", 0, E), /no price/);
  assert.throws(() => checkSpotDrift("close", undefined, E), /no price/);
  assert.throws(() => checkSpotDrift("close", E, 0), /No independent BTC price/);
  assert.throws(() => checkSpotDrift("close", E, NaN), /No independent BTC price/);
  // a missing own price is marked, so the app does not treat it as a refusal by the LP
  assert.throws(() => checkSpotDrift("close", E, 0), (e) => e.noIndependentSpot === true);
  assert.throws(() => checkSpotDrift("close", 61_300, E), (e) => !e.noIndependentSpot);
});

test("the wallet refuses a roll that takes value out", () => {
  const now = T0 + DAY;
  for (const pos of [position(), long()]) {
    const ok = lpRoll(pos, 72_000, now);
    // the LP pays itself more than its surplus
    assert.throws(() => checkRollSplit(pos, { ...ok, newTotalSats: ok.newTotalSats - 150_000 }), /refusing to sign/);
    assert.throws(() => checkRollSplit(pos, { ...ok, newTotalSats: 0 }), /do not add up/);
    assert.throws(() => checkRollSplit(pos, { ...ok, newTotalSats: pos.totalCollateralSats + 1 }), /do not add up/);
    assert.throws(() => checkRollSplit(pos, { ...ok, userPaidSats: -1 }), /do not add up/);
  }
  // a long's gain is kept from it
  const ok = lpRoll(long(), 72_000, now);
  assert.ok(ok.userPaidSats > 0);
  assert.throws(() => checkRollSplit(long(), { ...ok, userPaidSats: 0 }), /refusing to sign/);
});

test("proposals expire, are for one transaction, and are used once", () => {
  const props = createProposals({ what: "close", ttlMs: 60_000 });
  const pos = position();
  const set = (now = 0) => props.set("pos-1", { pos, arkTxid: "t1" }, now);
  assert.throws(() => props.take("pos-1", { position: pos, txid: "t1", now: 0 }), /unknown pending close/);

  set();
  assert.equal(props.take("pos-1", { position: pos, txid: "t1", now: 60_000 }).arkTxid, "t1");
  assert.throws(() => props.take("pos-1", { position: pos, txid: "t1", now: 60_000 }), /unknown/, "used once");

  set();
  assert.throws(() => props.take("pos-1", { position: pos, txid: "t1", now: 60_001 }), /expired/);
  set();
  assert.throws(() => props.take("pos-1", { position: pos, txid: "t2", now: 1 }), /not the proposed close/);
  set();
  assert.throws(() => props.take("pos-1", { position: { ...pos, status: "closed" }, txid: "t1", now: 1 }), /position changed/);
  set();
  assert.throws(() => props.take("pos-1", { position: { ...pos, vtxoTxid: "bb" }, txid: "t1", now: 1 }), /position changed/);
  set();
  assert.throws(() => props.take("pos-1", { position: undefined, txid: "t1", now: 1 }), /position changed/);

  set(0);
  props.set("pos-2", { pos, arkTxid: "t9" }, 50_000);
  assert.equal(props.count(55_000), 2);
  assert.equal(props.count(70_000), 1, "an abandoned proposal does not block the LP's maintenance forever");
});

test("the margin follows the last roll, not the opening", () => {
  // $100 opened at $50,000 with 200,000 sats each, rolled at $100,000
  for (const side of ["short", "long"]) {
    const pos = position({
      side,
      fundingRateBpsPerDay: side === "long" ? -3 : 3,
      openSpotPrice: 50_000,
      userCollateralSats: 200_000,
      totalCollateralSats: 400_000,
    });
    assert.equal(marginSats(pos), 200_000, "as opened");
    const now = T0 + DAY / 2;
    const roll = lpRoll(pos, 100_000, now);
    const rolled = {
      ...pos,
      rollCount: 1,
      lastRolledAt: now,
      openSpotPrice: 100_000,
      totalCollateralSats: roll.newTotalSats,
      carriedInterestUsd: carriedAfterRoll(pos, roll),
    };
    assert.ok(Math.abs(marginSats(rolled) - 100_000) < 100, `${side}: ${marginSats(rolled)}`);
    // nothing gained or lost at the moment of the roll
    assert.equal(userEquitySats(rolled, 100_000, now), marginSats(rolled));
    // and what was paid out plus what stays is what the position was worth
    assert.equal(roll.userPaidSats + marginSats(rolled), userEquitySats(pos, 100_000, now));
  }
  assert.equal(marginSats(position()), null, "unknown");
  assert.equal(marginSats(undefined), null);
  assert.equal(marginSats(position({ rollCount: 2, userCollateralSats: 5, openSpotPrice: 0 })), 5, "incomplete record");
});

// Two positions opened and closed on Mutinynet on 2026-12-25: what the app shows has to be what
// the LP paid. Each side has an exit reserve in the contract.
const livePeg = {
  status: "open", side: "short", currency: "EUR", notional: 2, openSpotPrice: 46642, fundingRateBpsPerDay: 3, openedAt: 1798238384,
  userCollateralSats: 4378, lpCollateralSats: 4370, totalCollateralSats: 8748, exitReserveSats: 86,
};
const liveLong = {
  status: "open", side: "long", currency: "USD", notional: 2, openSpotPrice: 49866, fundingRateBpsPerDay: -3, openedAt: 1798238592,
  userCollateralSats: 4094, lpCollateralSats: 4086, totalCollateralSats: 8180, exitReserveSats: 80,
};

test("the payout shown is the one the LP pays, exit reserve included", () => {
  assert.equal(estimatedPayoutSats(livePeg, 46643, 1798238487), 4374);
  assert.equal(estimatedPayoutSats(liveLong, 49842, 1798239568), 4087);
  // without a price yet, or with an incomplete record: what was put in
  assert.equal(estimatedPayoutSats(livePeg, 0, 1798238487), 4378);
  assert.equal(estimatedPayoutSats({ ...livePeg, totalCollateralSats: undefined }, 46643, 1798238487), 4378);
  // contracts without a reserve are as before
  assert.equal(estimatedPayoutSats(position(), 60_000, T0), userEquitySats(position(), 60_000, T0));
});

test("a position card names the exit reserve that is part of the payout", () => {
  const sats = (n) => n.toLocaleString();
  assert.equal(payoutText(livePeg, 4374), `Est. payout: ${sats(4374)} sats (incl. 86 sats exit reserve)`);
  assert.equal(payoutText(position(), 4374), `Est. payout: ${sats(4374)} sats`, "a contract without a reserve");
});

test("a 2x long that was just opened shows no profit", () => {
  const now = longPnl(liveLong, 49866, liveLong.openedAt);
  assert.ok(Math.abs(now.pct) < 0.3, `${now.pct}%`);
  assert.ok(now.sats <= 0 && now.sats >= -10, `${now.sats} sats: the opening fee`);
  const later = longPnl(liveLong, 49842, 1798239568);
  assert.equal(later.payoutSats, 4087);
  assert.equal(later.sats, -7);
  assert.ok(later.fiat < 0);
  // twice the move of the price
  assert.ok(Math.abs(longPnl(liveLong, 49866 * 1.1, liveLong.openedAt).pct - 20) < 0.5);
  assert.equal(longPnl(liveLong, 0, liveLong.openedAt).fiat, 0, "no price yet");
});
