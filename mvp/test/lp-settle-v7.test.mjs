// The LP settling a v7 contract whose coin somebody else put onchain, against simulated oracles with
// nostracle's locks: one price slot per coin, and one payout per coin.
import test from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { randomEvenKey, schnorrSign } from "../src/crypto.mjs";
import { buildDefaultArkScript, buildDisputeManifest, buildDlcContractScript, buildLpExitSuite, defaultOraclePayoutScripts } from "../src/contract.mjs";
import { computeEventId } from "../src/offerbook.mjs";
import { createForcedExits } from "../src/lp-exit.mjs";
import { createBlindExitWatcher } from "../src/lp-blind-watch.mjs";
import { computeBlindSlotPrice, computeDisputeManifestHash, computeExitRequestHash, disputeLeavesFromTapTree, nextBlindSlotEpoch } from "../web/src/dispute-manifest.js";
import { buildDisputeTx, collectDisputeSigs, requestBlindExit } from "../web/src/dispute-exit.js";

const HOUR = 3_600;
const DAY = 24 * HOUR;
const NOW = 1_796_000_400;
const SLOT = 600;
const DELAY = 2048n;
const TXID = "77".repeat(32);

function world({ oracleFeeSats = 500 } = {}) {
  const [user, lp, server, ...oracles] = Array.from({ length: 6 }, randomEvenKey);
  const quorum = { threshold: 2, oracles: oracles.map((o, i) => ({ name: `O${i + 1}`, pubkey: o.pubHex })) };
  const { vtxoScript, exitClosure, disputeClosure } = buildDlcContractScript(user.pubXOnly, lp.pubXOnly, server.pubXOnly, DELAY, quorum, {
    offchainDisputeV5: true, blindOracleV6: true, manifestV7: true,
  });
  const ark = (k) => hex.encode(buildDefaultArkScript(k.pubXOnly, server.pubXOnly, DELAY).pkScript);
  const endsAt = NOW - DAY;
  const total = 340_000;
  const manifest = buildDisputeManifest({
    contractId: "pos-7", txid: TXID, currency: "USD", side: "short", totalSats: total, notional: 100, openedAt: endsAt - DAY, fundingBps: 3,
    userPubHex: user.pubHex, lpKey: lp, contractScript: vtxoScript, disputeClosure, endsAt, userArkScriptHex: ark(user), lpArkScriptHex: ark(lp),
    arkServerPubkeyHex: server.pubHex, openingFeeBps: 10, feePayerRole: "user", exitReserveSats: 3_000, oracleFeeSats,
    oraclePayoutScripts: defaultOraclePayoutScripts(oracles.map((o) => o.pubHex), server.pubXOnly, DELAY), wipeoutThresholdBps: 1_000,
    slotIntervalSecs: SLOT, oracleQuorumThreshold: 2, oraclePubkeysHex: oracles.map((o) => o.pubHex),
  });
  manifest.user_manifest_sig_hex = hex.encode(schnorrSign(user, computeDisputeManifestHash(manifest)));
  const exitSuite = buildLpExitSuite({
    vtxoTxid: TXID, totalCollateralSats: total, notionalUsd: 100, openSpotUsd: 60_000, contractScript: vtxoScript, exitClosure,
    exitDelaySecs: DELAY, userPubXOnly: user.pubXOnly, lpKey: lp, oraclePubHex: oracles[0].pubHex, oracleEventId: "x",
    refundLockTime: endsAt + DAY, termSecs: DAY, includeAdaptorPayouts: false, exitReserveSats: 3_000,
  });
  const pos = {
    positionId: "pos-7", status: "open", side: "short", currency: "USD", notional: 100, openedAt: endsAt - DAY, termSecs: DAY, totalCollateralSats: total,
    vtxoTxid: TXID, vtxoVout: 0, oracleQuorum: quorum, userPubHex: user.pubHex, lpPubHex: lp.pubHex, disputeManifest: manifest,
    contractPkScriptHex: hex.encode(vtxoScript.pkScript), contractTapTreeHex: hex.encode(vtxoScript.encode()), exitScriptHex: hex.encode(exitClosure.script),
    disputeCsvSequence: disputeClosure.csvSequence, exitDelaySecs: Number(DELAY), exitSuite,
  };
  /** The user signs the refund, with `sequence` as its wait when given (contracts of before: a day). */
  const signRefund = (sequence) => {
    const tx = btc.Transaction.fromRaw(hex.decode(exitSuite.refund.tx_hex), { allowUnknownOutputs: true, allowUnknownInputs: true });
    if (sequence) tx.updateInput(0, { sequence }, true);
    const sighash = tx.preimageWitnessV1(0, [vtxoScript.pkScript], 0, [BigInt(total)], -1, exitClosure.script, 0xc0);
    Object.assign(exitSuite.refund, { tx_hex: hex.encode(tx.toBytes(true, false)), user_sig: hex.encode(schnorrSign(user, sighash)), lp_sig: hex.encode(schnorrSign(lp, sighash)) });
  };
  signRefund();
  const w = { signRefund, now: NOW, user, lp, oracles, quorum, manifest, log: [], sent: [], offline: [], unpriced: new Set(), slots: new Map(), payouts: new Map(), events: [], data: { positions: { "pos-7": pos } } };
  const prices = new Map(oracles.map((o, i) => [o.pubHex, 75_000 + i * 100]));
  const alive = (pub) => {
    if (w.offline.includes(pub)) throw new Error("NIP-17 RPC timeout");
    return oracles.find((o) => o.pubHex === pub);
  };
  w.requestExit = async (pub, p) => {
    alive(pub);
    const digest = computeExitRequestHash(hex.encode(computeDisputeManifestHash(manifest)), p.requester_pubkey_hex, p.target_slot_epoch);
    assert.ok(schnorr.verify(hex.decode(p.exit_request_sig_hex), digest, hex.decode(p.requester_pubkey_hex)));
    const have = w.slots.get(pub);
    if (have?.target_slot_epoch === p.target_slot_epoch) return have;
    const replace = have && w.unpriced.has(have.target_slot_epoch) && !w.payouts.has(pub) && w.now >= have.target_slot_epoch + SLOT;
    if (have && !replace) throw new Error(`vtxo_outpoint ${p.vtxo_outpoint} already locked to exit slot ${have.target_slot_epoch} (requested ${p.target_slot_epoch})`);
    if (p.target_slot_epoch < w.now + 30) throw new Error("target_slot_epoch must be in the future");
    const lock = { target_slot_epoch: p.target_slot_epoch, requester_pubkey_hex: p.requester_pubkey_hex };
    w.slots.set(pub, lock);
    return lock;
  };
  w.slotProofs = async ({ slotEpoch }) => {
    const up = w.unpriced.has(slotEpoch) ? [] : oracles.filter((o) => !w.offline.includes(o.pubHex));
    return { pricesByOracle: new Map(up.map((o) => [o.pubHex, prices.get(o.pubHex)])), proofs: up.map((o) => ({ oracle: o.pubHex })) };
  };
  w.requestSig = async (pub, p) => {
    const key = alive(pub);
    const lock = w.slots.get(pub);
    assert.equal(p.target_slot_epoch, lock?.target_slot_epoch, "the locked slot");
    const tx = btc.Transaction.fromRaw(hex.decode(p.raw_tx_hex), { allowUnknownOutputs: true });
    const leaf = disputeLeavesFromTapTree({ tapTreeHex: pos.contractTapTreeHex, pkScriptHex: pos.contractPkScriptHex, oracleQuorum: quorum }).find((l) => l.scriptHex === p.dispute_script_hex);
    const spot = computeBlindSlotPrice(p.slot_attestations.map((a) => prices.get(a.oracle)));
    // the exact payout, with the fees split by who requested the slot
    const want = buildDisputeTx(manifest, { disputeTimestamp: lock.target_slot_epoch, spot, csvSequence: pos.disputeCsvSequence, minerFeeSats: p.miner_fee_sats, leaf, forcingParty: lock.requester_pubkey_hex });
    if (want.tx.id !== tx.id) throw new Error("exact payout mismatch");
    const amounts = `${want.userSats}:${want.lpSats}`;
    if (w.payouts.has(pub) && w.payouts.get(pub) !== amounts) throw new Error("vtxo_outpoint already signed for dispute tx x");
    w.payouts.set(pub, amounts);
    const sighash = want.leafSighash(leaf.script);
    const signature_hex = hex.encode(schnorrSign(key, sighash));
    const content = JSON.stringify({
      type: "p2pfiat-dispute-signature", vtxo_outpoint: manifest.vtxo_outpoint, oracle_pubkey_hex: pub, raw_tx_hex: p.raw_tx_hex,
      dispute_timestamp: p.dispute_timestamp, dispute_script_hex: p.dispute_script_hex, signature_hex, party_sig_hex: p.party_sig_hex,
    });
    const ev = { pubkey: pub, created_at: w.now, kind: 8881, tags: [], content };
    ev.id = computeEventId(ev);
    w.events.push({ ...ev, sig: hex.encode(schnorrSign(key, hex.decode(ev.id))) });
    return { signature_hex };
  };
  w.start = () => {
    w.exits = createForcedExits({
      store: { read: () => structuredClone(w.data), update: (f) => f(w.data) },
      lpPubHex: lp.pubHex, signAsLp: (h) => schnorrSign(lp, h), nowSecs: () => w.now, log: { log: (t) => w.log.push(t) },
      indexerProvider: {}, onchainProvider: { getFeeRate: async () => 1 }, bumper: { address: "x", getBalance: async () => 0 },
      liveOracles: async () => w.live || [],
      requestSig: w.requestSig, requestExit: w.requestExit, fetchSlotProofs: w.slotProofs, records: async () => w.events, getSpot: async () => 1,
      esplora: async (url, body) => {
        if (url === "/tx") {
          const tx = btc.Transaction.fromRaw(hex.decode(body), { allowUnknownOutputs: true, allowUnknownInputs: true });
          w.sent.push(tx);
          return tx.id;
        }
        if (url.endsWith("/outspend/0")) return w.sent[0] ? { spent: true, txid: w.sent[0].id, status: { confirmed: true, block_time: w.now } } : { spent: false };
        if (url.endsWith("/status")) return { confirmed: true, block_time: NOW };
        if (url === "/blocks/tip/hash") return "tip";
        if (url === "/block/tip") return { mediantime: w.now };
        if (w.sent[0] && url === `/tx/${w.sent[0].id}`) return { vout: [0, 1].map((i) => ({ scriptpubkey: hex.encode(w.sent[0].getOutput(i).script), value: Number(w.sent[0].getOutput(i).amount) })) };
        throw new Error(`unexpected ${url}`);
      },
    });
  };
  w.start();
  w.pos = () => w.data.positions["pos-7"];
  w.run = async (secs, step = 180) => {
    for (const end = w.now + secs; w.now < end; w.now += step) await w.exits.tick();
  };
  /** The user asks for a slot, and leaves. */
  w.userLocks = async (which = oracles) => {
    const slot = nextBlindSlotEpoch(w.now, SLOT);
    await requestBlindExit({ manifest, requesterPubHex: user.pubHex, signExitRequest: (h) => schnorrSign(user, h), targetSlotEpoch: slot, disputeMode: "l1", oracles: which.map((o) => ({ pubkey: o.pubHex })), request: w.requestExit });
    return slot;
  };
  const refundOpens = NOW + 2367 * 512;
  w.settledInTime = () => {
    assert.equal(w.pos().status, "closed", w.log.join("\n"));
    assert.ok(!w.pos().forcedExit.isRefund, "not the refund");
    assert.ok(w.now < refundOpens + 180, "before the refund opens");
  };
  return w;
}

const A_DAY_LONGER = (1 << 22) | 173;

test("a refund of before opens after a day: the LP settles before that", async () => {
  const w = world();
  w.signRefund(A_DAY_LONGER);
  await w.run(8 * HOUR);
  w.settledInTime();
});

test("v7: the LP requests a slot itself and settles at its price", async () => {
  const w = world();
  await w.run(24 * HOUR);
  assert.equal(w.pos().forcedExit, undefined);
  await w.run(2 * HOUR);
  w.settledInTime();
  assert.equal(w.pos().closeSpotUsd, 75_100);
});

test("v7: the user locked a slot and left: the LP settles that slot", async () => {
  const w = world();
  const slot = await w.userLocks();
  await w.run(26 * HOUR);
  w.settledInTime();
  assert.equal(w.pos().forcedExit.disputeTimestamp, slot);
  assert.equal(w.pos().forcedExit.slotRequester, w.user.pubHex);
});

test("v7: one oracle locked for the user, two free: the LP gets its own slot", async () => {
  const w = world();
  await w.userLocks([w.oracles[0]]);
  await w.run(26 * HOUR);
  w.settledInTime();
  assert.equal(w.pos().forcedExit.slotRequester, w.lp.pubHex);
});

test("v7: an LP that restarts after locking a slot goes on with that slot", async () => {
  const w = world();
  for (w.now = NOW + 25 * HOUR; w.slots.size === 0; w.now += 60) await w.exits.tick();
  w.pos().forcedExit = undefined; // it stopped before it could store the slot
  w.start();
  await w.run(HOUR);
  w.settledInTime();
});

test("v7: one oracle signed the user's payout, with another fee and other prices: the LP finishes that one", async () => {
  const w = world();
  const slot = await w.userLocks();
  w.now = slot + 70;
  w.offline = [w.oracles[2].pubHex];
  const fetched = await w.slotProofs({ slotEpoch: slot });
  const leaves = disputeLeavesFromTapTree({ tapTreeHex: w.pos().contractTapTreeHex, pkScriptHex: w.pos().contractPkScriptHex, oracleQuorum: w.quorum });
  const build = (leaf) =>
    buildDisputeTx(w.manifest, { disputeTimestamp: slot, spot: 75_050, csvSequence: w.pos().disputeCsvSequence, minerFeeSats: 1_234, leaf, forcingParty: w.user.pubHex, targetSlotEpoch: slot, slotAttestations: fetched.proofs });
  await collectDisputeSigs({
    manifest: w.manifest, buildForLeaf: build, leaves, oracles: w.quorum.oracles, partyPubHex: w.user.pubHex, signParty: (h) => schnorrSign(w.user, h),
    request: (pub, p) => (pub === w.oracles[0].pubHex ? w.requestSig(pub, p) : Promise.reject(new Error("the user left"))),
  });
  assert.equal(w.payouts.size, 1);
  w.offline = [];
  w.now = NOW + 24 * HOUR;
  await w.run(2 * HOUR);
  w.settledInTime();
  assert.equal(w.pos().forcedExit.minerFeeSats, 1_234);
  assert.equal(w.pos().closeSpotUsd, 75_050);
});

test("v7: a slot that got no price is replaced", async () => {
  const w = world();
  w.unpriced.add(await w.userLocks());
  await w.run(27 * HOUR);
  w.settledInTime();
});

test("v7: oracles that answer but refuse do not lead to the refund; oracles that are gone do", async () => {
  const w = world();
  w.requestExit = async () => {
    throw new Error("vtxo_outpoint x already locked to exit slot 600 (requested 1200)");
  };
  w.start();
  await w.run(3 * DAY);
  assert.equal(w.sent.length, 0);
  assert.equal(w.pos().forcedExit.oraclesFailingSince, undefined);
  const gone = world();
  gone.offline = gone.oracles.map((o) => o.pubHex);
  await gone.run(28 * HOUR);
  assert.ok(gone.pos().forcedExit.oraclesFailingSince > 0, "it counts from here");
});

test("v7: the oracles are gone: the LP sends the refund, after its two weeks and not before", async () => {
  const w = world();
  w.offline = w.oracles.map((o) => o.pubHex);
  await w.run(14 * DAY, 6 * HOUR);
  assert.equal(w.sent.length, 0);
  await w.run(4 * HOUR, HOUR);
  assert.equal(w.pos().forcedExit.isRefund, true, w.log.join("\n"));
  assert.equal(w.sent.length, 1);
});

test("v7: oracles that sign prices but do not answer the LP hold up the refund", async () => {
  const w = world();
  w.offline = w.oracles.map((o) => o.pubHex);
  w.live = w.oracles.slice(0, 2).map((o) => o.pubHex);
  w.signRefund(A_DAY_LONGER);
  await w.run(5 * DAY, HOUR);
  assert.equal(w.sent.length, 0);
  assert.match(w.log.join("\n"), /no refund, because 2 oracles still sign prices/);
  const one = world();
  one.offline = one.oracles.map((o) => o.pubHex);
  one.live = one.offline.slice(1, 2);
  one.signRefund(A_DAY_LONGER);
  await one.run(5 * DAY, HOUR);
  assert.equal(one.pos().forcedExit.isRefund, true, "one oracle is not enough for an exit");
  w.live = [];
  await w.run(HOUR, HOUR);
  assert.equal(w.pos().forcedExit.isRefund, true, "once they are gone too");
});

test("the offchain watcher asks no oracle to sign for a coin that is onchain", async () => {
  for (const [mode, onchain] of [["l1", false], ["ark", true]]) {
    const w = world();
    let asked = 0;
    const slot = NOW - SLOT;
    const pos = { ...w.pos(), blindExitLock: { targetSlotEpoch: slot, requesterPubHex: w.user.pubHex, disputeMode: mode, lockedOracles: w.oracles.map((o) => o.pubHex) } };
    const watcher = createBlindExitWatcher({
      store: { read: () => w.data, update: (f) => f(w.data) }, arkProvider: {}, lpKey: w.lp, serverXOnly: w.lp.pubXOnly, checkpointTapscript: "51",
      fetchExitRequests: async () => [], requestDisputeSig: async () => asked++, fetchSlotProofs: w.slotProofs, isOnchain: async () => onchain, nowSecs: () => NOW,
    });
    assert.equal((await watcher.checkPosition(pos)).status, "onchain", mode);
    assert.equal(asked, 0);
  }
});
