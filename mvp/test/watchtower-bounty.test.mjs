/**
 * Small positions are shown as unprotected by the watchtower instead of being sent to it
 * (`web/src/watchtower-bounty.js`): the watchtower rejects bounties below its 1,000-sat minimum.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyWatchtowerReply,
  batchExpiresAt,
  bountyForCollateral,
  positionBountySats,
  watchtowerCanProtect,
  watchtowerConfirmed,
  watchtowerRefusal,
  watchtowerSent,
  watchtowerSyncDue,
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

const WT = "ab".repeat(32);
const MIN = 60_000;
const held = (extra = {}) => ({ positionId: "pos-1", vtxoTxid: "11".repeat(32), vtxoVout: 0, totalCollateralSats: 33_000, ...extra });
const reply = (pos, type, extra = {}) => ({ type, package_id: "pos-1", vtxo_outpoint: `${pos.vtxoTxid}:0`, ...extra });

test("a position counts as protected only after the watchtower confirmed its present coin", () => {
  const pos = held();
  assert.equal(watchtowerSyncDue(pos, WT), true);
  // what older apps stored on sending is no confirmation
  assert.equal(watchtowerConfirmed({ ...pos, watchtowerRegistered: true, watchtowerPubkey: WT }, WT), false);
  pos.watchtower = watchtowerSent(pos, WT, 0);
  assert.equal(watchtowerConfirmed(pos, WT), false);
  const done = applyWatchtowerReply({ "pos-1": pos }, reply(pos, "registered"), WT);
  assert.equal(watchtowerConfirmed(done, WT), true);
  assert.equal(watchtowerSyncDue(done, WT, 1e15), false);
  // another watchtower, or a new coin after a roll: it must be sent again
  assert.equal(watchtowerSyncDue(done, "cd".repeat(32)), true);
  const rolled = { ...done, vtxoTxid: "22".repeat(32) };
  assert.equal(watchtowerConfirmed(rolled, WT), false);
  assert.equal(watchtowerSyncDue(rolled, WT), true);
  // the answer about the previous coin does not count for the new one
  rolled.watchtower = watchtowerSent(rolled, WT, 0);
  assert.equal(rolled.watchtower.tries, 1);
  assert.equal(applyWatchtowerReply({ "pos-1": rolled }, reply(pos, "registered"), WT), null);
});

test("answers count only from the watchtower it was sent to", () => {
  const pos = held();
  pos.watchtower = watchtowerSent(pos, WT, 0);
  const map = { "pos-1": pos };
  assert.equal(applyWatchtowerReply(map, reply(pos, "registered"), "cd".repeat(32)), null);
  assert.equal(applyWatchtowerReply(map, reply(pos, "registered", { package_id: "pos-2" }), WT), null);
  assert.equal(applyWatchtowerReply(map, reply(pos, "registered", { vtxo_outpoint: undefined }), WT), null, "an old watchtower");
  assert.equal(applyWatchtowerReply(map, { type: "faucet_sent" }, WT), null);
  assert.equal(applyWatchtowerReply({ "pos-1": held() }, reply(pos, "registered"), WT), null, "never sent");
  const refused = applyWatchtowerReply(map, reply(pos, "rejected", { reason: "bounty too small" }), WT);
  assert.equal(watchtowerRefusal(refused, WT), "bounty too small");
  assert.equal(watchtowerRefusal({ ...refused, vtxoTxid: "22".repeat(32) }, WT), null);
  const ok = applyWatchtowerReply({ "pos-1": refused }, reply(pos, "registered"), WT);
  assert.equal(watchtowerConfirmed(ok, WT), true);
  assert.equal(applyWatchtowerReply({ "pos-1": ok }, reply(pos, "rejected"), WT), null);
});

test("without an answer it is sent again, less and less often", () => {
  const pos = held();
  let at = 0;
  for (const wait of [10, 20, 40, 80, 160, 320, 360, 360]) {
    pos.watchtower = watchtowerSent(pos, WT, at);
    assert.equal(watchtowerSyncDue(pos, WT, at + wait * MIN - 1), false, `${wait}`);
    assert.equal(watchtowerSyncDue(pos, WT, at + wait * MIN), true, `${wait}`);
    at += wait * MIN;
  }
  const refused = applyWatchtowerReply({ "pos-1": pos }, reply(pos, "rejected", { reason: "x" }), WT);
  assert.equal(watchtowerSyncDue(refused, WT, Number(refused.watchtower.at) + 359 * MIN), false);
});

test("the package carries the batch expiry in unix seconds", () => {
  assert.equal(batchExpiresAt({ expiresAt: new Date(1_798_000_000_500) }), 1_798_000_000);
  assert.equal(batchExpiresAt({ expiresAt: "2026-12-20T00:00:00Z" }), Date.parse("2026-12-20T00:00:00Z") / 1000);
  for (const coin of [undefined, {}, { expiresAt: null }, { expiresAt: "soon" }]) assert.equal(batchExpiresAt(coin), null);
});
