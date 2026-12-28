// Manifest v8: a dispute onchain pays the watchtower when, and only when, it put the coin onchain, and not before
// the time both parties signed.
import test from "node:test";
import assert from "node:assert/strict";
import { hex } from "@scure/base";
import { randomEvenKey, schnorrSign } from "../src/crypto.mjs";
import {
  buildDefaultArkScript,
  buildDisputeManifest,
  buildDlcContractScript,
  buildWatchtowerBountyScript,
  defaultOraclePayoutScripts,
} from "../src/contract.mjs";
import { boundTransactions } from "../src/dispute-record.mjs";
import { checkManifest, computeRefundLockTime, payoutScriptHex, watchtowerBountyTerms } from "../web/src/contract-check.js";
import { buildDisputeTx, computeDisputeSplit } from "../web/src/dispute-exit.js";
import { computeDisputeManifestHash, disputeLeavesFromTapTree } from "../web/src/dispute-manifest.js";
import { bountyForCollateral, firstExpiry, watchtowerBountyDue, watchtowerStartAt } from "../web/src/watchtower-bounty.js";

const NOW = 1_795_000_000;
const DAY = 86_400;
const watchtower = randomEvenKey();
const EXPIRES = NOW + 7 * DAY;
const START = EXPIRES - 1.5 * DAY;

/** A signed v8 contract; `pub` is the watchtower of its bounty terms (null: none). */
function contract(pub = watchtower.pubHex) {
  const [user, lp, server, ...oracles] = Array.from({ length: 6 }, randomEvenKey);
  const quorum = { threshold: 2, oracles: oracles.map((o) => ({ pubkey: o.pubHex })) };
  const { vtxoScript, disputeClosure } = buildDlcContractScript(user.pubXOnly, lp.pubXOnly, server.pubXOnly, 2048n, quorum, {
    offchainDisputeV5: true, blindOracleV6: true, manifestV7: true,
  });
  const ark = (k) => hex.encode(buildDefaultArkScript(k.pubXOnly, server.pubXOnly, 2048n).pkScript);
  const manifest = buildDisputeManifest({
    contractId: "pos-v8", txid: "77".repeat(32), currency: "USD", side: "short", totalSats: 300_000, notional: 100,
    openedAt: NOW, fundingBps: 3, userPubHex: user.pubHex, lpKey: lp, contractScript: vtxoScript, disputeClosure, endsAt: NOW + DAY,
    userArkScriptHex: ark(user), lpArkScriptHex: ark(lp), arkServerPubkeyHex: server.pubHex,
    openingFeeBps: 10, exitReserveSats: 5_000, oracleFeeSats: 500,
    oraclePayoutScripts: defaultOraclePayoutScripts(oracles.map((o) => o.pubHex), server.pubXOnly, 2048n),
    watchtowerBounty: watchtowerBountyTerms(pub, 300_000, START),
  });
  const expected = {
    contractId: "pos-v8", outpoint: manifest.vtxo_outpoint, currency: "USD", side: "short", totalSats: 300_000, notional: 100,
    fundingBps: 3, userPubHex: user.pubHex, lpPubHex: lp.pubHex, pkScriptHex: manifest.vtxo_pk_script_hex,
    leafHashesHex: disputeClosure.leafHashesHex, nowSecs: NOW, termSecs: DAY, version: Number(manifest.manifest_version),
    userArkScriptHex: ark(user), lpArkScriptHex: ark(lp), arkServerPubkeyHex: server.pubHex,
    watchtowerPubHex: watchtower.pubHex, coinExpiresAt: EXPIRES,
  };
  const resign = (m) => ({ ...m, lp_manifest_sig_hex: hex.encode(schnorrSign(lp, computeDisputeManifestHash(m))) });
  const leaves = disputeLeavesFromTapTree({
    tapTreeHex: hex.encode(vtxoScript.encode()), pkScriptHex: manifest.vtxo_pk_script_hex, oracleQuorum: quorum, serverPubHex: server.pubHex,
  });
  return { user, lp, oracles, manifest, expected, resign, leaves, csvSequence: disputeClosure.csvSequence };
}

test("the v8 hash matches the vector of nostracle and the watchtower", () => {
  const scripts = (k, c) => ({ pubkey_hex: k.repeat(32), l1_script_hex: `5120${`${c}1`.repeat(32)}`, ark_script_hex: `5120${`${c}2`.repeat(32)}` });
  const m = {
    contract_id: "pos-vector-1", vtxo_outpoint: `${"aa".repeat(32)}:0`, currency: "USD", side: "short", total_collateral_sats: 333_334,
    notional_fiat: 100, opened_at: NOW, funding_rate_bps_per_day: 3, user_pubkey_hex: "11".repeat(32), lp_pubkey_hex: "22".repeat(32),
    vtxo_pk_script_hex: `5120${"33".repeat(32)}`, user_payout_script_hex: `5120${"44".repeat(32)}`, lp_payout_script_hex: `5120${"55".repeat(32)}`,
    manifest_version: 8, dispute_leaf_hashes_hex: ["bb".repeat(32), "aa".repeat(32), "CC".repeat(32)], ends_at: NOW + DAY,
    user_ark_script_hex: `5120${"66".repeat(32)}`, lp_ark_script_hex: `5120${"77".repeat(32)}`, ark_server_pubkey_hex: "88".repeat(32),
    slot_interval_secs: 600, oracle_quorum_threshold: 2, oracle_pubkeys_hex: ["cc".repeat(32), "aa".repeat(32), "BB".repeat(32)],
    early_exit_fee_bps: 0, opening_fee_bps: 10, fee_payer_role: "user", exit_reserve_sats: 6_667, oracle_fee_sats: 500,
    oracle_payout_scripts: [scripts("cc", "c"), scripts("aa", "a"), scripts("BB", "b")], wipeout_threshold_bps: 1_000,
    watchtower_bounty_sats: 3_333, watchtower_bounty_script_hex: `5120${"d1".repeat(32)}`, watchtower_fee_script_hex: `5120${"D2".repeat(32)}`,
    watchtower_start_at: 1_795_300_000,
  };
  assert.equal(hex.encode(computeDisputeManifestHash(m)), "51764a797fd2beda54d098ce5668912749f7f5834722d6a87f1432424b6704a6");
});

test("the terms pay the same script and amount as the refund", () => {
  const t = watchtowerBountyTerms(watchtower.pubHex, 300_000, START);
  assert.equal(t.watchtower_bounty_sats, Number(bountyForCollateral(300_000)));
  assert.equal(t.watchtower_bounty_script_hex, buildWatchtowerBountyScript({ primary_pubkey: watchtower.pubHex }).pkScriptHex);
  assert.equal(t.watchtower_fee_script_hex, payoutScriptHex(watchtower.pubHex));
  for (const none of [watchtowerBountyTerms(null, 300_000, START), watchtowerBountyTerms(watchtower.pubHex, 2_000, START), watchtowerBountyTerms(watchtower.pubHex, 300_000, 0)]) {
    assert.deepEqual(none, { watchtower_bounty_sats: 0, watchtower_bounty_script_hex: "", watchtower_fee_script_hex: "", watchtower_start_at: 0 });
  }
});

test("the agreed time is late, but leaves the parties and the watchtower their time", () => {
  const at = (expires, ends, opened = 0) => watchtowerStartAt({ expiresAt: expires * 3_600, endsAt: ends * 3_600, openedAt: opened * 3_600 }) / 3_600;
  assert.equal(at(168, 24), 132, "36 h before the expiry");
  assert.equal(at(168, 135), 137, "2 h after the term");
  assert.equal(at(168, 144), 146, "at the latest 22 h before the expiry");
  assert.equal(at(168, 150), 146);
  assert.equal(at(148, 124, 100), 126);
  assert.equal(at(120, 101, 100), 110, "an old coin keeps half of its time");
  assert.equal(watchtowerStartAt({ expiresAt: null, endsAt: 5, openedAt: 1 }), 0);
  const coin = (s) => ({ expiresAt: new Date(s * 1000) });
  assert.equal(firstExpiry([coin(NOW + 9), coin(NOW + 5)]), NOW + 5);
  assert.equal(firstExpiry([coin(NOW + 9), undefined]), null);
});

test("the refund waits for the watchtower's start, and for the end of the term", () => {
  const at = (watchtowerStartAt) => computeRefundLockTime({ endsAt: NOW + DAY, watchtowerStartAt });
  assert.equal(at(undefined), NOW + 2 * DAY, "older contracts: a day after the term");
  assert.equal(at(0), NOW + 2 * DAY);
  assert.equal(at(START), START);
  assert.equal(at(NOW + 1.5 * DAY), NOW + 2 * DAY);
});

test("each party bears half of the bounty, and output 2 pays it on every leaf", () => {
  const c = contract();
  assert.equal(c.manifest.manifest_version, 8);
  const bounty = BigInt(c.manifest.watchtower_bounty_sats);
  for (const leaf of c.leaves.filter((l) => l.mode !== "ark")) {
    const build = (payBounty) =>
      buildDisputeTx(c.manifest, { disputeTimestamp: NOW + DAY, spot: 100_000, csvSequence: c.csvSequence, minerFeeSats: 350, leaf, payBounty });
    const [free, paid] = [build(false), build(true)];
    assert.equal(free.tx.outputsLength, 4);
    assert.equal(free.params.bounty_sats, 0);
    assert.equal(paid.tx.outputsLength, 5);
    assert.equal(paid.params.bounty_sats, Number(bounty));
    assert.equal(hex.encode(paid.tx.getOutput(2).script), c.manifest.watchtower_bounty_script_hex);
    assert.equal(paid.tx.getOutput(2).amount, bounty);
    assert.equal(free.userSats - paid.userSats, bounty - bounty / 2n);
    assert.equal(free.lpSats - paid.lpSats, bounty / 2n);
    assert.equal(paid.userSats + paid.lpSats + bounty + 1_000n + 350n, 300_000n);
    assert.equal(paid.params.watchtower_fee_script_hex, c.manifest.watchtower_fee_script_hex);
  }
  // an older contract pays none, whatever is asked
  const v7 = { ...c.manifest, manifest_version: 7 };
  assert.equal(computeDisputeSplit(v7, { disputeTimestamp: NOW + DAY, spot: 100_000, oracleCount: 2, bountySats: 3_000n }).userSats,
    computeDisputeSplit(v7, { disputeTimestamp: NOW + DAY, spot: 100_000, oracleCount: 2 }).userSats);
});

// the same numbers as in nostracle's test of that name
const PAYOUTS = [[166_855, 128_796], [165_505, 130_146], [165_481, 130_170], [166_913, 128_738]];
test("exact payouts match nostracle (v8_payouts_match_p2pfiat)", () => {
  const { manifest } = contract();
  const at = (forcingParty, disputeTimestamp) => {
    const s = computeDisputeSplit(manifest, { disputeTimestamp, spot: 61_234.56, minerFeeSats: 350n, forcingParty, oracleCount: 2, bountySats: 2_999n });
    return [Number(s.userSats), Number(s.lpSats)];
  };
  assert.deepEqual([at("user", NOW + DAY), at("lp", NOW + DAY), at("user", NOW + DAY / 2), at("lp", NOW + DAY / 2)], PAYOUTS);
});

test("the bounty is due only when the watchtower paid the step that put the coin onchain", async () => {
  const { manifest } = contract();
  const coin = manifest.vtxo_outpoint.split(":")[0];
  const chain = ({ payer = manifest.watchtower_fee_script_hex, childHeight = 100, spent = true, anchor = "51024e73", time = START } = {}) => async (path) => {
    const out = {
      [`/tx/${coin}`]: { vout: [{ scriptpubkey: "5120aa" }, { scriptpubkey: anchor }], status: { confirmed: true, block_height: 100, block_time: time + 7_200, block_hash: "aa" } },
      "/block/aa": { height: 100, mediantime: time },
      [`/tx/${coin}/outspend/1`]: { spent, txid: "child" },
      "/tx/child": { vin: [{ prevout: { scriptpubkey: "51024e73" } }, { prevout: { scriptpubkey: payer } }], status: { confirmed: true, block_height: childHeight } },
    }[path];
    if (!out) throw new Error(`no ${path}`);
    return out;
  };
  assert.equal(await watchtowerBountyDue(manifest, chain()), true);
  assert.equal(await watchtowerBountyDue(manifest, chain({ payer: manifest.user_payout_script_hex })), false);
  assert.equal(await watchtowerBountyDue(manifest, chain({ childHeight: 101 })), false);
  assert.equal(await watchtowerBountyDue(manifest, chain({ spent: false })), false);
  assert.equal(await watchtowerBountyDue(manifest, chain({ time: START - 1 })), false, "before the agreed time");
  assert.equal(await watchtowerBountyDue(manifest, chain({ anchor: "5120bb" })), false);
  const offline = async () => assert.fail("nothing to look up");
  assert.equal(await watchtowerBountyDue({ ...manifest, manifest_version: 7 }, offline), false);
  assert.equal(await watchtowerBountyDue(contract(null).manifest, offline), false);
  await assert.rejects(watchtowerBountyDue(manifest, async () => { throw new Error("down"); }), /down/);
});

test("the wallet signs only its own watchtower's bounty, and none only when none is due", () => {
  const c = contract();
  checkManifest(c.manifest, c.expected);
  const none = contract(null);
  assert.equal(none.manifest.manifest_version, 8);
  // left out although this wallet has a watchtower and the expiry is known
  assert.throws(() => checkManifest(none.manifest, none.expected), /watchtower bounty/);
  none.expected.watchtowerPubHex = null;
  checkManifest(none.manifest, none.expected);
  for (const change of [
    { watchtower_bounty_sats: 4_000 },
    { watchtower_bounty_script_hex: c.manifest.lp_payout_script_hex },
    { watchtower_fee_script_hex: c.manifest.lp_payout_script_hex },
    watchtowerBountyTerms(c.lp.pubHex, 300_000, START),
  ]) {
    assert.throws(() => checkManifest(c.resign({ ...c.manifest, ...change }), c.expected), /watchtower bounty/);
  }
  assert.throws(() => checkManifest(c.manifest, { ...c.expected, watchtowerPubHex: null }), /watchtower bounty/);
  // the time follows from the expiry of the coin, as this wallet sees it
  checkManifest(c.resign({ ...c.manifest, watchtower_start_at: START + 600 }), c.expected);
  for (const at of [START - 601, START + 601, NOW, 0]) {
    assert.throws(() => checkManifest(c.resign({ ...c.manifest, watchtower_start_at: at }), c.expected), /watchtower start/);
  }
  assert.throws(() => checkManifest(none.resign({ ...none.manifest, watchtower_start_at: 1 }), none.expected), /watchtower start/);
  assert.throws(() => checkManifest(c.manifest, { ...c.expected, coinExpiresAt: null }), /watchtower bounty/);
  // a version this code does not know
  assert.throws(() => checkManifest(c.resign({ ...c.manifest, manifest_version: 10 }), { ...c.expected, version: 10 }), /wrong version/);
});

test("a payout someone else had signed is finished with the bounty it really pays", () => {
  const c = contract();
  const leaf = c.leaves.find((l) => l.mode !== "ark" && l.partyPubHex === c.user.pubHex);
  const oracle = c.oracles.find((o) => leaf.pubkeysHex.includes(o.pubHex));
  for (const payBounty of [true, false]) {
    const built = buildDisputeTx(c.manifest, { disputeTimestamp: NOW + DAY, spot: 100_000, csvSequence: c.csvSequence, minerFeeSats: 350, leaf, payBounty });
    const [bound] = boundTransactions(c.manifest, [{
      raw_tx_hex: built.params.raw_tx_hex, dispute_timestamp: NOW + DAY, dispute_script_hex: hex.encode(leaf.script),
      oracle_pubkey_hex: oracle.pubHex, signature_hex: hex.encode(schnorrSign(oracle, built.leafSighash(leaf.script))),
    }], null);
    assert.equal(bound.built.params.bounty_sats, payBounty ? 3_000 : 0);
    assert.equal(bound.built.params.miner_fee_sats, 350);
  }
});
