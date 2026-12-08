import test from "node:test";
import assert from "node:assert/strict";
import { DISPUTE_MINER_FEE_SATS, computeDisputeMinerFeeSats, keptDisputeMinerFeeSats } from "../web/src/dispute-exit.js";
import { batchAtOpenDue } from "../web/src/renew.js";

const total = 200_000;

test("a dispute attempt keeps its stored miner fee", () => {
  assert.equal(keptDisputeMinerFeeSats({ disputeTimestamp: 1, minerFeeSats: 1250 }, { feeRateSatVb: 1, totalCollateralSats: total }), 1250);
});

test("an attempt stored before fees were kept is rebuilt with the old fixed fee", () => {
  // oracles that signed it are locked to the 350-sat tx: a live fee (500 sats at 2 sat/vB) would be refused
  const prev = { disputeTimestamp: 1_800_000_000, spot: 90_000 };
  assert.equal(keptDisputeMinerFeeSats(prev, { feeRateSatVb: 2, totalCollateralSats: total }), Number(DISPUTE_MINER_FEE_SATS));
  assert.equal(keptDisputeMinerFeeSats(prev, { feeRateSatVb: null, totalCollateralSats: total }), 350);
  assert.notEqual(Number(computeDisputeMinerFeeSats(2, total)), 350);
});

test("a first attempt gets the live bounded fee", () => {
  assert.equal(keptDisputeMinerFeeSats(null, { feeRateSatVb: 2, totalCollateralSats: total }), 500);
  assert.equal(keptDisputeMinerFeeSats({}, { feeRateSatVb: 5, totalCollateralSats: total }), 1250);
});

test("batch at open: only a fresh open, and only when the LP pays the Arkade fee", () => {
  const coin = { isPreconfirmed: true };
  const fresh = { positionId: "p", openedAt: 1 };
  assert.equal(batchAtOpenDue(fresh, coin, { lpSponsors: true }), true);
  assert.equal(batchAtOpenDue(fresh, coin, { lpSponsors: false }), false, "LP without batchAtOpen");
  assert.equal(batchAtOpenDue(fresh, coin), false, "unknown LP health");
  assert.equal(batchAtOpenDue(fresh, { isPreconfirmed: false }, { lpSponsors: true }), false, "already in a batch");
  assert.equal(batchAtOpenDue({ ...fresh, lastRolledAt: 5, rollCount: 1 }, coin, { lpSponsors: true }), false, "after a roll");
  assert.equal(batchAtOpenDue({ ...fresh, renewCount: 1, renewedAt: 5 }, coin, { lpSponsors: true }), false, "after a renewal");
});
