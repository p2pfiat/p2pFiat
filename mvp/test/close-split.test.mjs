import { test } from "node:test";
import assert from "node:assert/strict";
import { splitClosePayout } from "../src/close-split.mjs";
import { checkClosePayout } from "../web/src/settle-check.js";
import { computeFiatPayoutSats } from "../src/crypto.mjs";

const spot = 94_746;
const notional = 4;
// A v7 short like the one in the first bug report: 2% exit reserve per side on ~4,222 sats.
const reserve = 84;
const total = 2 * (4_222 + reserve);
const now = 1_765_300_000;
const pos = (over = {}) => ({
  side: "short",
  notional,
  fundingRateBpsPerDay: 0,
  openedAt: now - 3_600,
  totalCollateralSats: total,
  exitReserveSats: reserve,
  disputeManifest: { ends_at: now + 86_400, exit_reserve_sats: reserve },
  ...over,
});

test("v7 close returns both exit reserves and passes the wallet's check", () => {
  const { userPayout, lpPayout } = splitClosePayout({
    side: "short",
    notional,
    accruedInterestUsd: 0,
    closeSpot: spot,
    distributableSats: BigInt(total),
    exitReserveSats: BigInt(reserve),
  });
  const fiat = Number(computeFiatPayoutSats(notional, spot, BigInt(total - 2 * reserve)));
  assert.equal(Number(userPayout), fiat + reserve);
  assert.equal(Number(userPayout + lpPayout), total);
  assert.ok(Number(lpPayout) >= reserve, "the LP gets its own reserve back too");
  checkClosePayout(pos(), { spot, payoutSats: Number(userPayout), nowSecs: now });
  // The old split (reserve ignored) is what the wallet refused in the bug report.
  const old = Number(computeFiatPayoutSats(notional, spot, BigInt(total)));
  assert.throws(() => checkClosePayout(pos(), { spot, payoutSats: old, nowSecs: now }), /refusing to sign/);
});

test("v7 long close: the LP's fiat share comes out of the pool without reserves", () => {
  const { userPayout, lpPayout } = splitClosePayout({
    side: "long",
    notional,
    accruedInterestUsd: 0,
    closeSpot: spot,
    distributableSats: BigInt(total),
    exitReserveSats: BigInt(reserve),
  });
  const lpFiat = Number(computeFiatPayoutSats(notional, spot, BigInt(total - 2 * reserve)));
  assert.equal(Number(lpPayout), lpFiat + reserve);
  checkClosePayout(pos({ side: "long" }), { spot, payoutSats: Number(userPayout), nowSecs: now });
});

test("v6 close (no reserve) splits exactly as before", () => {
  for (const side of ["short", "long"]) {
    const { userPayout, lpPayout } = splitClosePayout({
      side,
      notional,
      accruedInterestUsd: 0.01,
      closeSpot: spot,
      distributableSats: 9_000n,
    });
    const fiat = computeFiatPayoutSats(side === "long" ? notional - 0.01 : notional + 0.01, spot, 9_000n);
    assert.equal(side === "long" ? lpPayout : userPayout, fiat);
    assert.equal(userPayout + lpPayout, 9_000n);
  }
});

test("a reserve too large for the pool is ignored rather than breaking the split", () => {
  const { userPayout, lpPayout } = splitClosePayout({
    side: "short",
    notional,
    accruedInterestUsd: 0,
    closeSpot: spot,
    distributableSats: 1_500n,
    exitReserveSats: 600n,
  });
  assert.equal(userPayout + lpPayout, 1_500n);
});
