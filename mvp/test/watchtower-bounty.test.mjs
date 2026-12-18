/**
 * The bounty has a floor at what an exit costs at a high fee rate (exit design draft 6, D9). A pool
 * too small for that floor keeps the old bounty, without the offline promise
 * (`web/src/watchtower-bounty.js`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  acceptedBountyScripts,
  applyWatchtowerReply,
  backupWatchtowers,
  bountyScriptOf,
  bountySpecFor,
  MAX_BACKUP_WATCHTOWERS,
  batchExpiresAt,
  bountyFloorSatVb,
  bountyForCollateral,
  exitCostSats,
  offlinePromise,
  poolCarriesFloor,
  positionBountySats,
  setBountyNetwork,
  watchtowerCanProtect,
  watchtowerConfirmed,
  watchtowerRefusal,
  watchtowerSent,
  watchtowerSyncDue,
  WATCHTOWER_MIN_BOUNTY_SATS,
} from "../web/src/watchtower-bounty.js";

test("the floor is the cost of three steps and the refund package", () => {
  assert.equal(exitCostSats(20), 29_700);
  assert.equal(exitCostSats(1), 1_485);
  assert.equal(setBountyNetwork("bitcoin"), 20);
  assert.equal(setBountyNetwork("mainnet"), 20);
  assert.equal(setBountyNetwork("mutinynet"), 1);
  assert.equal(setBountyNetwork(undefined), 1);
  assert.equal(bountyFloorSatVb(), 1);
});

test("on Bitcoin the bounty is 1% with a floor of 29,700 sats, from a pool of 594,000", () => {
  setBountyNetwork("bitcoin");
  try {
    assert.equal(bountyForCollateral(593_999), 5_939n, "the floor would take more than 5%: 1% as before");
    assert.equal(poolCarriesFloor(593_999), false);
    assert.equal(bountyForCollateral(594_000), 29_700n);
    assert.equal(poolCarriesFloor(594_000), true);
    assert.equal(bountyForCollateral(100_000), 1_000n);
    assert.equal(bountyForCollateral(2_970_000), 29_700n);
    assert.equal(bountyForCollateral(5_000_000), 50_000n, "1% once it is more");
    assert.equal(bountyForCollateral(50_000_000), 500_000n, "no cap");
  } finally {
    setBountyNetwork("mutinynet");
  }
});

test("on test networks the floor is priced at 1 sat/vB", () => {
  // below the floor's pool, the rule of before D9
  assert.equal(bountyForCollateral(2_499), 0n);
  assert.equal(bountyForCollateral(2_500), 600n);
  assert.equal(bountyForCollateral(3_999), 600n);
  assert.equal(bountyForCollateral(4_000), 1_000n);
  assert.equal(bountyForCollateral(29_699), 1_000n);
  assert.equal(bountyForCollateral(29_700), 1_485n);
  assert.equal(bountyForCollateral("100000"), 1_485n);
  // 1% of the pool, rounded down
  assert.equal(bountyForCollateral("250000"), 2_500n);
  assert.equal(bountyForCollateral(333_334), 3_333n);
  assert.equal(bountyForCollateral(50_000_000), 500_000n);
  assert.equal(bountyForCollateral(undefined), 0n);
});

/** A refund with `bounty` sats in a third output, or none. */
function refundHex(bounty) {
  const tx = new btc.Transaction({ allowUnknownOutputs: true });
  tx.addInput({ txid: "11".repeat(32), index: 0 });
  const p2tr = btc.p2tr(hex.decode("22".repeat(32)), undefined, btc.TEST_NETWORK).script;
  tx.addOutput({ script: p2tr, amount: 10_000n });
  tx.addOutput({ script: p2tr, amount: 10_000n });
  if (bounty) tx.addOutput({ script: p2tr, amount: BigInt(bounty) });
  return hex.encode(tx.unsignedTx);
}

test("a position pays the bounty its refund holds, also from before D9", () => {
  // pos-5e4c66758362: a 600-sat bounty the watchtower rejected
  const old = { totalCollateralSats: 3_374, exitSuite: { refund: { tx_hex: refundHex(600) } } };
  assert.equal(positionBountySats(old), 600);
  assert.equal(watchtowerCanProtect(old), false);
  assert.equal(watchtowerCanProtect(old, 500), true, "a lower minimum accepts it");
  // 100,000 sats paid 1,000 before D9: protected, but without the offline promise
  const before = { totalCollateralSats: 100_000, exitSuite: { refund: { tx_hex: refundHex(1_000) } } };
  assert.equal(positionBountySats(before), 1_000);
  assert.equal(watchtowerCanProtect(before), true);
  assert.equal(offlinePromise(before), false);
  assert.equal(positionBountySats({ totalCollateralSats: 100_000, exitSuite: { refund: { tx_hex: refundHex(0) } } }), 0);
  // without a refund, the rule of now
  assert.equal(positionBountySats({ totalCollateralSats: 100_000 }), 1_485);
  assert.equal(offlinePromise({ totalCollateralSats: 100_000 }), true);
  assert.equal(offlinePromise({ totalCollateralSats: 20_000 }), false);
  assert.equal(WATCHTOWER_MIN_BOUNTY_SATS, 1_000);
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

const xonly = (seed) => hex.encode(schnorr.getPublicKey(new Uint8Array(32).fill(seed)));

test("the bounty script is the watchtower's, also with backups", () => {
  // the same vectors as `bounty_scripts_match_the_app` in watchtower/src/bounty.rs
  const vectors = [
    [[], "51202610363f0aacddd4e68f11829377ac3fda58961e32a900a4f9626b96711e6aaa"],
    [[2], "512022a6dd32f0579869d4b600155de632b2fb12a58e34902e55185a080dc1726c0a"],
    [[2, 3], "51201d962fd8727714668067dc686a6d2f10cef6b7379b6da7c80fd979f0e1ad243c"],
  ];
  for (const [backups, want] of vectors) {
    const spec = bountySpecFor(xonly(1), backups.map(xonly), 1_485);
    assert.equal(bountyScriptOf(spec).pkScriptHex, want, JSON.stringify(backups));
  }
});

test("backups are valid, distinct keys other than the primary, at most two", () => {
  const [p, a, b, c] = [1, 2, 3, 4].map(xonly);
  assert.equal(MAX_BACKUP_WATCHTOWERS, 2);
  assert.deepEqual(backupWatchtowers(p, [p, a, a.toUpperCase(), "zz", b, c]), [a, b]);
  assert.deepEqual(backupWatchtowers(null, [a, b]), [], "none without a primary");
  assert.deepEqual(backupWatchtowers(p, "not a list"), []);
  const spec = bountySpecFor(p.toUpperCase(), [a, p], 2_000);
  assert.deepEqual(spec, { amount_sats: 2_000, vout: 2, primary_pubkey: p, backup_pubkeys: [a], backup_csv: 4 });
  // with the chosen backups, or none from an older LP; never others
  const ok = acceptedBountyScripts(p, [a, b]);
  assert.equal(ok.length, 2);
  assert.ok(ok.includes(bountyScriptOf(bountySpecFor(p, [a, b], 1)).pkScriptHex));
  assert.ok(ok.includes(bountyScriptOf(bountySpecFor(p, [], 1)).pkScriptHex));
  assert.ok(!ok.includes(bountyScriptOf(bountySpecFor(p, [c], 1)).pkScriptHex));
  assert.equal(acceptedBountyScripts(p, []).length, 1);
});
