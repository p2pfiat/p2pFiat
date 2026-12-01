/**
 * Small positions are shown as unprotected by the watchtower instead of being sent to it
 * (`web/src/watchtower-bounty.js`): the watchtower rejects bounties below its 1,000-sat minimum.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bountyForCollateral,
  positionBountySats,
  watchtowerCanProtect,
  WATCHTOWER_MIN_BOUNTY_SATS,
} from "../web/src/watchtower-bounty.js";

test("bounty tiers follow total collateral", () => {
  assert.equal(bountyForCollateral(2_499), 0n);
  assert.equal(bountyForCollateral(2_500), 600n);
  assert.equal(bountyForCollateral(3_999), 600n);
  assert.equal(bountyForCollateral(4_000), 1_000n);
  assert.equal(bountyForCollateral("100000"), 1_000n);
  // 1% of the pool, rounded down: the same as nostracle's max_bounty_sats
  assert.equal(bountyForCollateral("250000"), 2_500n);
  assert.equal(bountyForCollateral(333_334), 3_333n);
  assert.equal(bountyForCollateral(50_000_000), 20_000n);
  assert.equal(bountyForCollateral(undefined), 0n);
});

test("only positions whose bounty meets the watchtower minimum are protected", () => {
  assert.equal(WATCHTOWER_MIN_BOUNTY_SATS, 1_000);
  // pos-5e4c66758362: a 600-sat bounty the watchtower rejected
  assert.equal(positionBountySats({ totalCollateralSats: 3_374 }), 600);
  assert.equal(watchtowerCanProtect({ totalCollateralSats: 3_374 }), false);
  assert.equal(watchtowerCanProtect({ totalCollateralSats: 2_000 }), false, "no bounty output at all");
  assert.equal(watchtowerCanProtect({ totalCollateralSats: 4_000 }), true);
  assert.equal(watchtowerCanProtect({ totalCollateralSats: 3_374 }, 500), true, "a lower minimum accepts it");
});
