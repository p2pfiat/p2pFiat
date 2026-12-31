// Manifest v3 (the end of the term) and the LP's forced exit, against simulated oracles and chain.
import test from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { base64, hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { Unroll } from "@arkade-os/sdk";
import { keyFromHex, randomEvenKey, schnorrSign } from "../src/crypto.mjs";
import { buildDlcContractScript, buildDisputeManifest, buildLpExitSuite } from "../src/contract.mjs";
import { coinStateOf, createForcedExits, exitDecision, findPosition, hasSweptCoin, offchainCloseOf, findSignedManifest, settledAmounts, termEnd } from "../src/lp-exit.mjs";
import { accrualEnd, computeDisputeManifestHash, disputeLeavesFromTapTree, exitConsentHash, manifestAccrued } from "../web/src/dispute-manifest.js";
import { checkManifest, payoutScriptHex } from "../web/src/contract-check.js";
import { accruedFiat } from "../web/src/settle-check.js";
import { buildDisputeTx, collectDisputeSigs, oraclesSigned } from "../web/src/dispute-exit.js";
import { boundTransactions, parseDisputeRecords } from "../src/dispute-record.mjs";
import { computeEventId } from "../src/offerbook.mjs";

const HOUR = 3_600;
const DAY = 24 * HOUR;
const NOW = 1_796_000_000;
const user = randomEvenKey();
const lpKey = randomEvenKey();
const server = randomEvenKey();
const oracleKeys = [1, 2, 3].map((i) => keyFromHex(String(i).repeat(64)));
const quorum = { threshold: 2, oracles: oracleKeys.map((k, i) => ({ name: `O${i + 1}`, pubkey: k.pubHex })) };
/** Run by lp-exit-v4.test.mjs for contracts whose dispute leaves hold a party's key. */
const V4 = process.env.CONTRACT === "v4";
const VERSION = V4 ? 4 : 3;
const { vtxoScript, exitClosure, disputeClosure } = buildDlcContractScript(user.pubXOnly, lpKey.pubXOnly, server.pubXOnly, 2048n, quorum, { partyLeaves: V4 });
const txid = "ab".repeat(32);

function manifestOf({ side = "short", openedAt = NOW - 2 * DAY, endsAt = NOW - DAY, fundingBps = side === "long" ? -3 : 3, total = 40_000, notional = 12 } = {}) {
  const m = buildDisputeManifest({
    contractId: "pos-1", txid, currency: "USD", side, totalSats: total, notional, openedAt, fundingBps,
    userPubHex: user.pubHex, lpKey, contractScript: vtxoScript, disputeClosure, endsAt,
  });
  return { ...m, user_manifest_sig_hex: hex.encode(schnorrSign(user, computeDisputeManifestHash(m))) };
}
function position(opts = {}) {
  const m = manifestOf(opts);
  return {
    positionId: "pos-1", status: "open", side: m.side, currency: "USD", notional: m.notional_fiat, openedAt: m.opened_at, termSecs: DAY,
    fundingRateBpsPerDay: m.funding_rate_bps_per_day, carriedInterestUsd: 0, totalCollateralSats: m.total_collateral_sats,
    vtxoTxid: txid, vtxoVout: 0, oracleQuorum: quorum, userPubHex: user.pubHex, lpPubHex: lpKey.pubHex, disputeManifest: m,
    contractPkScriptHex: hex.encode(vtxoScript.pkScript), contractTapTreeHex: hex.encode(vtxoScript.encode()),
    disputeCsvSequence: disputeClosure.csvSequence, exitDelaySecs: 2048, ...opts.pos,
  };
}
const coin = (hoursLeft, extra = {}) => ({ txid, vout: 0, value: 40_000, expiresAt: new Date((NOW + hoursLeft * HOUR) * 1000), ...extra });

test("manifest v3 hash and exit consent match the oracles' (vector shared with nostracle)", () => {
  const m = {
    contract_id: "pos-vector-1", vtxo_outpoint: `${"aa".repeat(32)}:0`, currency: "USD", side: "short", total_collateral_sats: 333_334,
    notional_fiat: 100, opened_at: 1_795_000_000, funding_rate_bps_per_day: 3, user_pubkey_hex: "11".repeat(32), lp_pubkey_hex: "22".repeat(32),
    vtxo_pk_script_hex: `5120${"33".repeat(32)}`, dispute_script_hex: "51", user_payout_script_hex: `5120${"44".repeat(32)}`,
    lp_payout_script_hex: `5120${"55".repeat(32)}`, manifest_version: 3, ends_at: 1_795_086_400,
    dispute_leaf_hashes_hex: ["bb".repeat(32), "aa".repeat(32), "CC".repeat(32)],
  };
  assert.equal(hex.encode(computeDisputeManifestHash(m)), "6078b3619c7b26760c3d6b545af5d9d3586c8d1624d7402674d72f4e0cf6e281");
  assert.equal(hex.encode(exitConsentHash(m)), "587b9526d5c8b5642ea7784594565b74ce12a793747771d0e956c722af8941a9");
  assert.equal(hex.encode(computeDisputeManifestHash({ ...m, manifest_version: 2 })), "362770732e8595c4c6c159e5aa17b142188bbd8e1ed09f7fde9547b801005116");
});

test("the wallet accepts only a manifest with the agreed end", () => {
  const m = manifestOf({ openedAt: NOW, endsAt: NOW + DAY });
  const expected = {
    contractId: "pos-1", outpoint: `${txid}:0`, currency: "USD", side: "short", totalSats: 40_000, notional: 12, fundingBps: 3,
    userPubHex: user.pubHex, lpPubHex: lpKey.pubHex, pkScriptHex: hex.encode(vtxoScript.pkScript), leafHashesHex: disputeClosure.leafHashesHex, nowSecs: NOW,
  };
  const version = VERSION;
  checkManifest(m, { ...expected, version, termSecs: DAY });
  checkManifest(m, { ...expected, version, endsAt: NOW + DAY });
  assert.throws(() => checkManifest(m, { ...expected, version, termSecs: HOUR }), /wrong end of term/);
  assert.throws(() => checkManifest(m, { ...expected, version, endsAt: NOW + DAY - 1 }), /wrong end of term/);
  // a new contract must be v4 unless something else was asked for
  if (V4) checkManifest(m, { ...expected, termSecs: DAY });
  else assert.throws(() => checkManifest(m, { ...expected, termSecs: DAY }), /wrong version/);
  assert.throws(() => checkManifest(m, expected), /wrong version/, "no end agreed");
  // an LP that leaves the end out could force an exit at any time
  const v2 = manifestOf({ openedAt: NOW, endsAt: null });
  assert.equal(v2.manifest_version, 2);
  assert.throws(() => checkManifest(v2, { ...expected, version, termSecs: DAY }), /wrong version/);
  checkManifest(v2, expected);
  // the end is covered by the signature
  assert.throws(() => checkManifest({ ...m, ends_at: NOW + HOUR }, { ...expected, version, termSecs: HOUR }), /signature is invalid/);
});

test("funding stops at the end of the term, in the wallet and in a forced exit", () => {
  const pos = position();
  const oneDay = 12 * 0.0003;
  assert.ok(Math.abs(accruedFiat(pos, NOW) - oneDay) < 1e-12);
  assert.ok(Math.abs(accruedFiat(pos, NOW + 30 * DAY) - oneDay) < 1e-12);
  assert.ok(Math.abs(accruedFiat(pos, NOW - 1.5 * DAY) - oneDay / 2) < 1e-12);
  assert.ok(Math.abs(manifestAccrued(pos.disputeManifest, NOW + 30 * DAY) - oneDay) < 1e-12);
  const a = buildDisputeTx(pos.disputeManifest, { disputeTimestamp: NOW - DAY, spot: 60_000, csvSequence: 1 });
  const b = buildDisputeTx(pos.disputeManifest, { disputeTimestamp: NOW + 9 * DAY, spot: 60_000, csvSequence: 1 });
  assert.equal(a.userSats, b.userSats);
  assert.equal(b.params.ends_at, NOW - DAY);
  // v2 contracts keep accruing until their next roll
  const v2 = position({ endsAt: null });
  assert.equal(accrualEnd(v2.disputeManifest), Infinity);
  assert.ok(accruedFiat(v2, NOW + DAY) > 2.9 * oneDay);
  assert.equal(termEnd(v2), NOW - DAY);
});

test("when the LP exits", () => {
  const decide = (pos, c, { spot = 60_000, cost = 0, at = NOW } = {}) => exitDecision(pos, { coin: c, spot, cost, nowSecs: at });
  const at60k = position(); // the user is owed 12.0036 USD = 20,006 sats of 40,000
  // before the end: never, however close the expiry
  assert.match(decide(position({ endsAt: NOW + HOUR }), coin(2)).why, /term has not ended/);
  // expiry near: always
  assert.deepEqual(decide(at60k, coin(35)), { exit: true, why: "the coin expires in 35 h" });
  assert.equal(decide(at60k, coin(37)).exit, true, "before the watchtower, which starts at 36 h");
  assert.equal(decide(at60k, coin(39)).exit, false, "no reason: the LP holds half");
  // after the grace period: when the LP is up, or on a long
  assert.equal(decide(at60k, coin(100), { spot: 70_000 }).exit, true);
  assert.equal(decide(at60k, coin(100), { spot: 70_000, at: NOW - HOUR }).exit, false, "still in the grace period");
  assert.equal(decide(at60k, coin(100), { spot: 50_000 }).exit, false, "the LP is down");
  assert.equal(decide(position({ side: "long" }), coin(100)).exit, true);
  // not possible
  assert.match(decide(at60k, coin(-1)).why, /expired/);
  assert.match(decide(at60k, coin(10, { isSwept: true })).why, /expired/);
  assert.match(decide(at60k, coin(10, { isSpent: true })).why, /not there/);
  assert.match(decide(at60k, undefined).why, /not there/);
  assert.match(decide({ ...at60k, status: "closed" }, coin(10)).why, /not open/);
  const noSig = position();
  delete noSig.disputeManifest.user_manifest_sig_hex;
  assert.match(decide(noSig, coin(10)).why, /lacks a signature/);
  assert.match(decide({ ...at60k, vtxoTxid: "cd".repeat(32) }, coin(10)).why, /no manifest for this coin/);
  assert.match(decide(at60k, coin(10), { spot: 0 }).why, /no price/);
  // not worth it
  assert.match(decide(at60k, coin(10), { cost: 11_000 }).why, /costs about 11000 sats of a 1999/);
  // already onchain (someone put it there): settle it
  assert.equal(decide(at60k, coin(100, { isUnrolled: true })).exit, true);
});

test("settled amounts are read from the manifest's addresses", () => {
  const m = manifestOf();
  const tx = { vout: [{ scriptpubkey: m.lp_payout_script_hex, value: 7 }, { scriptpubkey: payoutScriptHex(user.pubHex), value: 5 }, { scriptpubkey: "51", value: 1_000 }] };
  assert.deepEqual(settledAmounts(tx, m), { userPayoutSats: 5, lpPayoutSats: 7 });
});

/** Nostracles as in nostracle's dispute.rs: one tx per coin, committed leaf with the own key, v3 end, v4 party. */
function oracles({ nowSecs, offline = [] }) {
  const locks = new Map();
  const asked = [];
  return {
    asked,
    locks,
    request: async (pub, p) => {
      asked.push(pub);
      const key = oracleKeys.find((k) => k.pubHex === pub);
      if (offline.includes(pub)) throw new Error("NIP-17 RPC timeout for sign_dispute");
      const hash = computeDisputeManifestHash(p);
      for (const who of ["user", "lp"]) assert.ok(schnorr.verify(hex.decode(p[`${who}_manifest_sig_hex`]), hash, hex.decode(p[`${who}_pubkey_hex`])));
      if (p.manifest_version === 3 && nowSecs() < p.ends_at) {
        if (!p.user_exit_sig_hex) throw new Error("before that only the user may force an exit");
        assert.ok(schnorr.verify(hex.decode(p.user_exit_sig_hex), exitConsentHash(p), hex.decode(p.user_pubkey_hex)));
      }
      const tx = btc.Transaction.fromRaw(hex.decode(p.raw_tx_hex), { allowUnknownOutputs: true });
      if (p.manifest_version === 4) {
        assert.equal(p.bounty_sats, 0);
        const script = hex.decode(p.dispute_script_hex);
        const party = p.dispute_script_hex.slice(14, 78); // after 03040040 b2 75 20
        assert.ok([p.user_pubkey_hex, p.lp_pubkey_hex].includes(party), "a party is in the leaf");
        if (party === p.lp_pubkey_hex && nowSecs() < p.ends_at) throw new Error("before that only the user may force an exit");
        const msg = tx.preimageWitnessV1(0, [hex.decode(p.vtxo_pk_script_hex)], 0, [BigInt(p.total_collateral_sats)], undefined, script, 0xc0);
        assert.ok(schnorr.verify(hex.decode(p.party_sig_hex), msg, hex.decode(party)), "the party signed this transaction");
      }
      const lock = locks.get(`${pub}:${p.vtxo_outpoint}`);
      if (lock && lock !== tx.id) throw new Error(`vtxo_outpoint already signed for dispute tx ${lock}`);
      assert.ok(p.dispute_script_hex.includes(pub), "the leaf holds this oracle's key");
      const leaf = hex.decode(p.dispute_script_hex);
      const sighash = tx.preimageWitnessV1(0, [hex.decode(p.vtxo_pk_script_hex)], 0, [BigInt(p.total_collateral_sats)], undefined, leaf, 0xc0);
      locks.set(`${pub}:${p.vtxo_outpoint}`, tx.id);
      return { signature_hex: hex.encode(schnorrSign(key, sighash)) };
    },
  };
}

/** A whole LP around one position: chain, indexer, oracles and clock. */
function world({ pos = position(), hours = 20, hops = 3, funds = 50_000, ask = true, offline = [], spot = 60_000, landsOnchain = true } = {}) {
  if (ask) pos.forcedExit = { stage: "requested" };
  const w = { now: NOW, spot, log: [], sent: [], step: 0, coin: coin(hours), chain: { txs: new Set() }, data: { positions: { [pos.positionId]: pos } }, offline };
  const store = { read: () => structuredClone(w.data), update: (f) => f(w.data) };
  w.oracles = oracles({ nowSecs: () => w.now, offline: w.offline });
  w.exits = createForcedExits({
    store,
    lpPubHex: lpKey.pubHex,
    signAsLp: (sighash) => schnorrSign(lpKey, sighash),
    nowSecs: () => w.now,
    log: { log: (t) => w.log.push(t) },
    indexerProvider: (w.indexer = {
      getVtxos: async () => ({ vtxos: [w.coin] }),
      getVtxoChain: async () => ({ chain: [...Array.from({ length: hops }, (_, i) => ({ txid: String(i).repeat(64), type: "INDEXER_CHAINED_TX_TYPE_TREE" })), { type: "INDEXER_CHAINED_TX_TYPE_COMMITMENT" }] }),
    }),
    onchainProvider: { getFeeRate: async () => 1 },
    bumper: { address: "tb1lp", getBalance: async () => funds },
    openUnroll: async () => ({
      next: async () => {
        if (w.refused) return { type: Unroll.StepType.UNROLL, tx: { id: "f".repeat(64) } }; // the same step, again and again
        if (w.step < hops) {
          const n = w.step++;
          if (n % 2) return { type: Unroll.StepType.WAIT };
          const id = String(n).padStart(64, "a");
          if (!w.refused) w.chain.txs.add(id); // the bumper broadcast it
          return { type: Unroll.StepType.UNROLL, tx: { id } };
        }
        w.coin.isUnrolled = true;
        w.onchainAt = w.now;
        return { type: Unroll.StepType.DONE };
      },
    }),
    esplora: async (url, body) => {
      if (url === "/tx") {
        w.sent.push(body);
        const tx = btc.Transaction.fromRaw(hex.decode(body), { allowUnknownOutputs: true, allowUnknownInputs: true });
        if (landsOnchain) w.chain.spend = { txid: tx.id, outs: [0, 1].map((i) => ({ scriptpubkey: hex.encode(tx.getOutput(i).script), value: Number(tx.getOutput(i).amount) })) };
        return tx.id;
      }
      if (url.endsWith("/outspend/0")) return w.chain.spend ? { spent: true, txid: w.chain.spend.txid, status: { confirmed: true, block_time: w.now } } : { spent: false };
      if (url.endsWith("/status")) return { confirmed: true, block_time: w.onchainAt ?? NOW };
      if (url === "/blocks/tip/hash") return "tip";
      if (url === "/block/tip") return { mediantime: w.now - 200 };
      if (url === `/tx/${w.chain.spend?.txid}`) return { vout: w.chain.spend.outs };
      if (w.chain.txs.has(url.slice(4))) return { txid: url.slice(4), status: { confirmed: true } };
      throw new Error(`unexpected ${url}`);
    },
    requestSig: (...a) => w.oracles.request(...a),
    records: async () => w.records || [],
    getSpot: async () => w.spot,
  });
  w.pos = () => w.data.positions[pos.positionId];
  w.run = async (minutes) => {
    for (let i = 0; i < minutes; i += 5) {
      await w.exits.tick();
      w.now += 300;
    }
  };
  return w;
}

test("a whole exit: unroll, wait, sign at the live price, broadcast, close", async () => {
  const w = world();
  await w.exits.tick();
  assert.equal(w.pos().forcedExit.stage, "unrolling");
  assert.ok(w.exits.isExiting(w.pos()));
  await w.run(25);
  assert.equal(w.pos().forcedExit.stage, "waiting");
  assert.equal(w.oracles.asked.length, 0, "nothing is signed before the coin is onchain and the delay is over");
  w.spot = 66_000; // the price when it is signed counts
  await w.run(60);
  const p = w.pos();
  assert.equal(p.status, "closed");
  assert.equal(p.closeSpotUsd, 66_000);
  assert.ok(Math.abs(p.userPayoutSats - Math.round((12.0036 / 66_000) * 1e8)) <= 1, `${p.userPayoutSats}`);
  assert.equal(p.userPayoutSats + p.lpPayoutSats, 40_000 - 350);
  assert.equal(p.settledOnchain, true);
  assert.equal(w.sent.length, 1);
  // the witness is that of a committed 2-of-3 leaf
  const sentTx = btc.Transaction.fromRaw(hex.decode(w.sent[0]), { allowUnknownOutputs: true, allowUnknownInputs: true });
  const wit = sentTx.getInput(0).finalScriptWitness;
  assert.equal(wit.length, V4 ? 5 : 4);
  assert.ok(disputeClosure.allLeaves.some((l) => l.scriptHex === hex.encode(wit.at(-2))));
  assert.equal(w.exits.isExiting(p), false);
});

test("far from expiry, nothing is exited unless the operator asks", async () => {
  const w = world({ ask: false, hours: 100 });
  await w.run(60);
  assert.equal(w.pos().forcedExit, undefined);
  assert.deepEqual(w.log, []);
});

test("a coin about to expire: the LP exits it by itself", async () => {
  const w = world({ ask: false, hours: 37 });
  await w.exits.tick();
  assert.equal(w.pos().forcedExit.reason, "expiry");
  assert.equal(w.pos().forcedExit.coin, txid);
  assert.equal(w.pos().forcedExit.stage, "unrolling");
  assert.match(w.log.join("\n"), /exit requested by the LP: the coin expires in 37 h/);
  await w.run(90);
  assert.equal(w.pos().status, "closed");
  assert.equal(w.pos().settledOnchain, true);
});

test("a locked coin that Arkade swept is marked as swept, not taken for spent", async () => {
  const w = world({ ask: false, hours: 100 });
  w.coin = coin(-2, { isSwept: true, isSpent: true, arkTxId: "9c".repeat(32) });
  await w.run(35);
  assert.deepEqual([w.pos().status, w.pos().sweptCoin], ["open", txid]);
});

test("a coin that a half-done roll or close locks: the LP exits with it, but not in the first ten minutes", async () => {
  const by = "9c".repeat(32);
  const w = world({ ask: false, hours: 30 });
  w.coin = coin(30, { isSpent: true, arkTxId: by });
  w.data.pendingCheckpoints = { "roll:pos-1": { arkTxid: by, createdAt: (NOW - 300) * 1000, finalizeSpec: { positionId: "pos-1" } } };
  assert.equal((await w.exits.commands.list()).positions[0].coinState, "locked");
  await w.exits.tick();
  assert.equal(w.pos().forcedExit, undefined);
  assert.match(w.log.join("\n"), /is being finished/);
  await w.run(130);
  assert.equal(w.pos().status, "closed");
  assert.equal(w.pos().settledOnchain, true);

  // finished after all, while the exit is under way
  const done = world({ ask: false, hours: 30 });
  done.coin = coin(30, { isSpent: true, arkTxId: by });
  done.data.pendingCheckpoints = { "roll:pos-1": { arkTxid: by, createdAt: (NOW - 3_600) * 1000, finalizeSpec: { positionId: "pos-1" } } };
  await done.run(10);
  assert.equal(done.pos().forcedExit.stage, "unrolling");
  done.indexer.getVtxos = async ({ outpoints: [o] }) => ({ vtxos: [o.txid === by ? { txid: by, vout: 0 } : done.coin] });
  await done.exits.tick();
  assert.equal(done.pos().forcedExit.stage, "dropped");

  // the LP has every signature of it and finishes it itself
  const own = world({ ask: false, hours: 30 });
  own.coin = coin(30, { isSpent: true, arkTxId: by });
  own.data.pendingFinalizes = { [by]: { kind: "close", positionId: "pos-1", at: NOW - 3_600 } };
  await own.run(60);
  assert.equal(own.pos().forcedExit, undefined);
});

test("the LP looks every half hour, and only below 38 h", async () => {
  const w = world({ ask: false, hours: 39 });
  await w.exits.tick();
  assert.equal(w.pos().forcedExit, undefined, "39 h left: the app renews long before, the LP waits");
  w.coin = coin(37.5);
  await w.run(25);
  assert.equal(w.pos().forcedExit, undefined, "not looked again yet");
  await w.run(10);
  assert.equal(w.pos().forcedExit.reason, "expiry");
});

test("not before the term ends, not for a coin the operator cancelled, once per coin", async () => {
  const early = world({ ask: false, hours: 30, pos: position({ endsAt: NOW + DAY, openedAt: NOW - HOUR }) });
  await early.exits.tick();
  assert.equal(early.pos().forcedExit, undefined);
  assert.match(early.log.join("\n"), /expires in 30 h, but no exit: the term has not ended/);

  for (const fe of [{ stage: "cancelled", coin: txid }, { stage: "cancelled" }, { stage: "stopped", coin: txid }]) {
    const w = world({ ask: false, hours: 30, pos: position({ pos: { forcedExit: fe } }) });
    await w.exits.tick();
    assert.deepEqual(w.pos().forcedExit, fe, JSON.stringify(fe));
  }
  // an exit of an older coin does not count
  const renewed = world({ ask: false, hours: 30, pos: position({ pos: { forcedExit: { stage: "stopped", coin: "cd".repeat(32) } } }) });
  await renewed.exits.tick();
  assert.equal(renewed.pos().forcedExit.reason, "expiry");
});

test("an exit the LP asked for is dropped when the coin is swept or replaced before it starts", async () => {
  const poor = world({ ask: false, hours: 30, funds: 100 });
  await poor.exits.tick();
  assert.equal(poor.pos().forcedExit.stage, "requested");
  assert.match(poor.log.join("\n"), /fund tb1lp/);
  poor.coin.isSwept = true;
  await poor.exits.tick();
  assert.equal(poor.pos().forcedExit.stage, "stopped");
  assert.match(poor.pos().forcedExit.why, /expired/);

  const moved = world({ ask: false, hours: 30, funds: 100 });
  await moved.exits.tick();
  moved.data.positions["pos-1"].vtxoTxid = "cd".repeat(32);
  await moved.exits.tick();
  assert.equal(moved.pos().forcedExit.stage, "stopped");
  assert.match(moved.pos().forcedExit.why, /another coin/);
});

/** A position with a signed refund, whose coin somebody put onchain at NOW. */
function onchainPosition({ endsAt = NOW - DAY } = {}) {
  const exitSuite = buildLpExitSuite({
    vtxoTxid: txid, totalCollateralSats: 40_000, notionalUsd: 12, openSpotUsd: 60_000, contractScript: vtxoScript, exitClosure,
    exitDelaySecs: 2048n, userPubXOnly: user.pubXOnly, lpKey, oraclePubHex: oracleKeys[0].pubHex, oracleEventId: "x",
    refundLockTime: endsAt + DAY, termSecs: DAY, includeAdaptorPayouts: false,
  });
  exitSuite.refund.user_sig = "aa".repeat(64);
  return position({ endsAt, openedAt: endsAt - DAY, pos: { exitSuite, exitScriptHex: hex.encode(exitClosure.script) } });
}

test("a coin somebody put onchain: the LP settles it at the oracle price a day later", async () => {
  const w = world({ ask: false, hours: 100, pos: onchainPosition(), spot: 75_000 });
  await w.run(23 * 60);
  assert.equal(w.pos().forcedExit, undefined, "first the user's time to settle it");
  await w.run(120);
  assert.equal(w.pos().status, "closed");
  assert.equal(w.pos().forcedExit.auto, true);
  assert.equal(w.pos().closeSpotUsd, 75_000, "at the price of now, not of the last roll");
  assert.ok(w.now < NOW + 10129 * 512, "before the refund could be sent");
});

test("a coin onchain during the term is left alone until after the term", async () => {
  const w = world({ ask: false, pos: onchainPosition({ endsAt: NOW + 2 * DAY }) });
  await w.run(2 * 24 * 60 + 5 * 60);
  assert.equal(w.pos().forcedExit, undefined);
  await w.run(120);
  assert.equal(w.pos().status, "closed");
});

test("the oracles stay away: the LP sends the refund, but not before its own delay", async () => {
  const w = world({ ask: false, pos: onchainPosition(), offline: oracleKeys.map((k) => k.pubHex) });
  await w.run(13 * 24 * 60);
  assert.equal(w.sent.length, 0);
  assert.equal(w.pos().forcedExit.stage, "waiting");
});

test("asking for an exit: the plan, the request, and no other reason needed", async () => {
  const w = world({ ask: false, hours: 100 }); // no expiry near, the LP holds half
  const { exit, plan } = w.exits.commands;
  const p = await plan({ id: txid.slice(0, 8) });
  assert.deepEqual([p.possible, p.steps, p.costSats, p.feeAddress, p.feeSats], [true, 3, 3 * 350, "tb1lp", 50_000]);
  assert.equal(p.userSats + p.lpSats, 40_000);
  await assert.rejects(exit({ id: "pos-1", seen: "cd".repeat(32) }), /another coin/);
  assert.equal((await exit({ id: "pos-1", seen: txid })).stage, "requested");
  await w.run(120);
  assert.equal(w.pos().status, "closed");
  const done = (await w.exits.commands.status()).exits[0];
  assert.deepEqual([done.stage, done.lpPayoutSats], ["closed", w.pos().lpPayoutSats]);
  await assert.rejects(exit({ id: "pos-1" }), /no open position/);
});

test("the operator can accept a higher fee", async () => {
  const w = world({ ask: false, hops: 40 }); // 14,000 sats of a 20,000 share
  const { exit, plan } = w.exits.commands;
  await assert.rejects(exit({ id: "pos-1" }), /costs about 14000 sats/);
  await assert.rejects(exit({ id: "pos-1", maxCost: 13_999 }), /costs about 14000 sats/);
  assert.equal((await plan({ id: "pos-1", maxCost: 14_000 })).possible, true);
  await exit({ id: "pos-1", maxCost: 14_000 });
  await w.exits.tick();
  assert.equal(w.pos().forcedExit.stage, "unrolling", "also accepted when it starts");
  // nothing else is loosened by it
  const early = world({ ask: false, pos: position({ endsAt: NOW + HOUR, openedAt: NOW - HOUR }) });
  await assert.rejects(early.exits.commands.exit({ id: "pos-1", maxCost: 1e9 }), /term has not ended/);
  assert.equal(exitDecision(position(), { coin: coin(100), spot: 60_000, cost: 14_000, maxCost: 1e9, nowSecs: NOW }).exit, false);
});

test("not before the term ends, and not twice", async () => {
  const early = world({ ask: false, pos: position({ endsAt: NOW + HOUR, openedAt: NOW - HOUR }) });
  await assert.rejects(early.exits.commands.exit({ id: "pos-1" }), /term has not ended/);
  assert.equal(early.pos().forcedExit, undefined);
  const w = world();
  await w.run(10);
  await assert.rejects(w.exits.commands.exit({ id: "pos-1" }), /being exited already/);
});

test("cancelling works until the first step is onchain", async () => {
  const w = world({ ask: false });
  await assert.rejects(w.exits.commands.cancel({ id: "pos-1" }), /no exit was requested/);
  await w.exits.commands.exit({ id: "pos-1" });
  await w.exits.commands.cancel({ id: "pos-1" });
  await w.run(60);
  assert.equal(w.pos().forcedExit.stage, "cancelled");
  assert.equal(w.step, 0);
  await w.exits.commands.exit({ id: "pos-1" });
  await w.run(15);
  await assert.rejects(w.exits.commands.cancel({ id: "pos-1" }), /too late/);
});

test("the plan names other contracts that go onchain with it", async () => {
  const w = world({ ask: false });
  w.data.positions["pos-9"] = { ...position(), positionId: "pos-9", vtxoTxid: "1".repeat(64), totalCollateralSats: 17_197 };
  w.data.positions["pos-8"] = { ...position(), positionId: "pos-8", vtxoTxid: "8".repeat(64) };
  w.data.positions["pos-7"] = { ...position(), positionId: "pos-7", vtxoTxid: "2".repeat(64), status: "closed" };
  const p = await w.exits.commands.plan({ id: "pos-1" });
  assert.deepEqual(p.alsoOnchain, [{ positionId: "pos-9", coinTxid: "1".repeat(64), collateralSats: 17_197 }]);
  assert.equal((await w.exits.commands.list()).positions.length, 3);
});

test("an exit that takes away other contracts' exits is refused until that is accepted", async () => {
  const w = world({ ask: false });
  const own = [0, 1, 2].map((i) => String(i).repeat(64)); // the chain of pos-1 in this world
  const chain = { [txid]: own, ["5".repeat(64)]: [own[0], "f".repeat(64)], ["6".repeat(64)]: ["e".repeat(64)], [own[1]]: own.slice(0, 2) };
  w.data.positions.hang = { ...position(), positionId: "hang", vtxoTxid: "5".repeat(64), totalCollateralSats: 33_252 };
  w.data.positions.apart = { ...position(), positionId: "apart", vtxoTxid: "6".repeat(64) };
  w.data.positions.onway = { ...position(), positionId: "onway", vtxoTxid: own[1] };
  w.data.positions.old = { ...position(), positionId: "old", vtxoTxid: "7".repeat(64), status: "closed" };
  w.indexer.getVtxoChain = async ({ txid: t }) => ({ chain: (chain[t] || []).map((x) => ({ txid: x, type: "ARK" })) });
  const { plan, exit } = w.exits.commands;
  const p = await plan({ id: "pos-1" });
  assert.deepEqual(p.losesExit.map((x) => x.positionId), ["hang"]);
  assert.deepEqual(p.alsoOnchain.map((x) => x.positionId), ["onway"]);
  assert.equal(p.lossUnknown, 0);
  await assert.rejects(exit({ id: "pos-1" }), /1 other contracts would lose/);
  assert.equal(w.pos().forcedExit, undefined);
  // one that cannot be checked counts as well
  w.data.positions.dark = { ...position(), positionId: "dark", vtxoTxid: "8".repeat(64) };
  assert.equal((await plan({ id: "pos-1" })).lossUnknown, 1);
  await assert.rejects(exit({ id: "pos-1", acceptLoss: 1 }), /2 other contracts/);
  assert.equal((await exit({ id: "pos-1", acceptLoss: 2 })).stage, "requested");
});

test("naming positions", () => {
  const all = { a: position(), b: { ...position(), positionId: "pos-2", vtxoTxid: "ab".repeat(8) + "cd".repeat(24) } };
  assert.equal(findPosition(all, "pos-1").positionId, "pos-1");
  assert.equal(findPosition(all, ` ${txid.toUpperCase()} `).positionId, "pos-1");
  assert.throws(() => findPosition(all, "abababab"), /more than one/);
  for (const x of ["pos-", "pos-11", "ababab", "", undefined]) assert.throws(() => findPosition(all, x), /no open position/);
});

test("the user's signature can come from elsewhere, if it is the real one", async () => {
  const signed = manifestOf();
  const bare = position();
  delete bare.disputeManifest.user_manifest_sig_hex;
  assert.equal(findSignedManifest(bare, [null, {}, signed], lpKey.pubHex), signed);
  const bad = {
    "another coin": { ...signed, vtxo_outpoint: `${"cd".repeat(32)}:0` },
    "another position": { ...signed, contract_id: "pos-2" },
    "other terms": { ...signed, notional_fiat: 1 },
    "another payout address": { ...signed, user_payout_script_hex: signed.lp_payout_script_hex },
    "a forged signature": { ...signed, user_manifest_sig_hex: "11".repeat(64) },
    "the LP's signature as the user's": { ...signed, user_manifest_sig_hex: signed.lp_manifest_sig_hex },
  };
  for (const [what, m] of Object.entries(bad)) assert.equal(findSignedManifest(bare, [m], lpKey.pubHex), null, what);
  assert.equal(findSignedManifest(bare, [signed], user.pubHex), null, "signed by another LP");
  assert.equal(findSignedManifest(bare, "nonsense", lpKey.pubHex), null);

  const w = world({ ask: false, pos: structuredClone(bare) });
  await assert.rejects(w.exits.commands.exit({ id: "pos-1" }), /lacks a signature/);
  assert.deepEqual(await w.exits.commands.import({ manifests: Object.values(bad) }), { imported: [] });
  assert.deepEqual(await w.exits.commands.import({ manifests: [signed] }), { imported: [{ positionId: "pos-1", coinTxid: txid }] });
  await w.exits.commands.exit({ id: "pos-1" });
  await w.run(120);
  assert.equal(w.pos().status, "closed");
});

test("it does not start without fee money, nor before the term ends", async () => {
  const poor = world({ funds: 100 });
  await poor.run(10);
  assert.equal(poor.pos().forcedExit.stage, "requested");
  assert.match(poor.log[0], /fund tb1lp/);
  const early = world({ pos: position({ endsAt: NOW + DAY, openedAt: NOW }) });
  await early.run(30);
  assert.equal(early.pos().forcedExit.stage, "requested");
  assert.match(early.log[0], /waits: the term has not ended/);
});

test("one oracle offline: the other two do it", async () => {
  const w = world({ offline: [oracleKeys[0].pubHex] });
  await w.run(120);
  assert.equal(w.pos().status, "closed");
});

test("too few oracles: it keeps its price and finishes when one returns", async () => {
  const offline = oracleKeys.slice(0, 2).map((k) => k.pubHex);
  const w = world({ offline });
  await w.run(120);
  assert.equal(w.pos().forcedExit.stage, "waiting");
  assert.equal(w.pos().forcedExit.spot, 60_000);
  w.spot = 80_000; // the oracle that signed is bound to the first transaction
  w.offline.length = 0;
  await w.run(15);
  assert.equal(w.pos().status, "closed");
  assert.equal(w.pos().closeSpotUsd, 60_000);
});

test("settled by a watchtower or the user first: it does not compete", async () => {
  const w = world();
  await w.run(25);
  for (const k of oracleKeys) w.oracles.locks.set(`${k.pubHex}:${txid}:0`, "ff".repeat(32));
  await w.run(60);
  assert.equal(w.pos().forcedExit.stage, "waiting");
  assert.equal(w.pos().forcedExit.spot, null, "no price is kept");
  assert.equal(w.sent.length, 0);
  assert.ok(w.log.some((l) => /someone else/.test(l)));
  const m = w.pos().disputeManifest;
  w.chain.spend = { txid: "ee".repeat(32), outs: [{ scriptpubkey: m.user_payout_script_hex, value: 19_000 }, { scriptpubkey: m.lp_payout_script_hex, value: 20_000 }] };
  await w.run(10);
  assert.equal(w.pos().status, "closed");
  assert.equal(w.pos().lpPayoutSats, 20_000);
});

/** What nostracle publishes after signing `params` (signature_record in its dispute.rs). */
async function publish(w, key, params) {
  const script = hex.decode(params.dispute_script_hex);
  const unsigned = btc.Transaction.fromRaw(hex.decode(params.raw_tx_hex), { allowUnknownOutputs: true });
  const party_sig_hex = V4
    ? hex.encode(schnorrSign(user, unsigned.preimageWitnessV1(0, [hex.decode(params.vtxo_pk_script_hex)], 0, [BigInt(params.total_collateral_sats)], undefined, script, 0xc0)))
    : undefined;
  params = { ...params, party_sig_hex };
  const { signature_hex } = await w.oracles.request(key.pubHex, params);
  return recordEvent(key, {
    type: "p2pfiat-dispute-signature", vtxo_outpoint: params.vtxo_outpoint, contract_id: params.contract_id, oracle_pubkey_hex: key.pubHex,
    raw_tx_hex: params.raw_tx_hex, dispute_timestamp: params.dispute_timestamp, dispute_script_hex: params.dispute_script_hex, signature_hex, party_sig_hex,
  });
}
function recordEvent(key, content) {
  const ev = { pubkey: key.pubHex, created_at: NOW, kind: 8881, tags: [["x", content.vtxo_outpoint]], content: JSON.stringify(content) };
  ev.id = computeEventId(ev);
  return { ...ev, sig: hex.encode(schnorrSign(key, hex.decode(ev.id))) };
}
const theirTx = (m) => buildDisputeTx(m, { disputeTimestamp: NOW + HOUR, spot: 61_000, csvSequence: disputeClosure.csvSequence });
const leafOf = (...ks) => disputeClosure.allLeaves.find((l) => ks.every((k) => l.scriptHex.includes(k.pubHex))).scriptHex;

test("signed for someone who never broadcasts: the LP finishes it with the published signatures", async () => {
  const w = world();
  await w.run(25);
  const m = w.pos().disputeManifest;
  const { params, tx } = theirTx(m);
  // the holder got two oracles on one leaf and the third oracle is gone: nothing more is needed
  const leaf = leafOf(oracleKeys[0], oracleKeys[1]);
  w.records = [await publish(w, oracleKeys[0], { ...params, dispute_script_hex: leaf }), await publish(w, oracleKeys[1], { ...params, dispute_script_hex: leaf })];
  w.offline.push(oracleKeys[2].pubHex);
  await w.run(60);
  assert.equal(w.pos().status, "closed");
  assert.equal(btc.Transaction.fromRaw(hex.decode(w.sent[0]), { allowUnknownOutputs: true, allowUnknownInputs: true }).id, tx.id);
  assert.ok(w.log.some((l) => /someone else had signed/.test(l)));
});

test("published signatures on different leaves: the oracles complete the same transaction", async () => {
  const w = world();
  await w.run(25);
  const { params } = theirTx(w.pos().disputeManifest);
  w.records = [
    await publish(w, oracleKeys[0], { ...params, dispute_script_hex: leafOf(oracleKeys[0], oracleKeys[1]) }),
    await publish(w, oracleKeys[2], { ...params, dispute_script_hex: leafOf(oracleKeys[1], oracleKeys[2]) }),
  ];
  await w.run(60);
  assert.equal(w.pos().status, "closed");
  assert.equal(w.sent.length, 1);
});

test("records are only believed from the contract's own oracles", async () => {
  const w = world();
  const m = w.pos().disputeManifest;
  const { params } = theirTx(m);
  const p = { ...params, dispute_script_hex: leafOf(oracleKeys[0], oracleKeys[1]) };
  const good = await publish(w, oracleKeys[0], p);
  const parse = (ev) => parseDisputeRecords([ev], `${txid}:0`, quorum.oracles).length;
  assert.equal(parse(good), 1);
  assert.equal(parse({ ...good, content: good.content.replace("pos-1", "pos-2") }), 0, "changed");
  assert.equal(parse(recordEvent(user, JSON.parse(good.content))), 0, "a stranger");
  assert.equal(parse(recordEvent(oracleKeys[1], JSON.parse(good.content))), 0, "another oracle's signature");
  assert.equal(parse({}), 0);
  assert.equal(parseDisputeRecords([good], `${"cd".repeat(32)}:0`, quorum.oracles).length, 0, "another coin");
  const r = JSON.parse(good.content);
  const bound = (x) => boundTransactions(m, [x], async () => {}).length;
  assert.equal(bound(r), 1);
  assert.equal(bound({ ...r, signature_hex: "11".repeat(64) }), 0, "not signed");
  assert.equal(bound({ ...r, raw_tx_hex: "00" }), 0);
  const stolen = new btc.Transaction({ version: 2, allowUnknownOutputs: true });
  stolen.addInput({ txid, index: 0, sequence: disputeClosure.csvSequence });
  stolen.addOutput({ script: hex.decode(m.lp_payout_script_hex), amount: 20_000n });
  stolen.addOutput({ script: hex.decode(m.lp_payout_script_hex), amount: 19_650n });
  const raw = hex.encode(stolen.toBytes(true, false));
  const digest = stolen.preimageWitnessV1(0, [hex.decode(m.vtxo_pk_script_hex)], 0, [40_000n], undefined, hex.decode(p.dispute_script_hex), 0xc0);
  const signature_hex = hex.encode(schnorrSign(oracleKeys[0], digest));
  assert.equal(bound({ ...r, raw_tx_hex: raw, signature_hex }), 0, "pays other addresses");
});

test("a coin swept by Arkade stops its exit, and the next exit goes ahead", async () => {
  const w = world({ hops: 9 });
  w.data.positions["pos-2"] = { ...position(), positionId: "pos-2", forcedExit: { stage: "requested" } };
  await w.run(10);
  assert.equal(w.pos().forcedExit.stage, "unrolling");
  w.coin.isSwept = true;
  await w.exits.tick();
  assert.equal(w.pos().forcedExit.stage, "stopped");
  assert.match(w.pos().forcedExit.why, /swept/);
  assert.equal(w.exits.isExiting(w.pos()), false);
  w.coin.isSwept = false; // pos-2 has a coin of its own in a real LP
  w.step = 0;
  await w.exits.tick();
  assert.equal(w.data.positions["pos-2"].forcedExit.stage, "unrolling");
  const st = (await w.exits.commands.status()).exits.find((e) => e.positionId === "pos-1");
  assert.match(st.message, /swept/);
});

test("steps the network refuses are not counted, and an hour of them stops the exit", async () => {
  const w = world({ hops: 9 });
  await w.run(10);
  const landed = w.pos().forcedExit.steps;
  assert.equal(landed, 1);
  w.refused = true;
  w.step = 2;
  await w.run(55);
  assert.equal(w.pos().forcedExit.stage, "unrolling", "still trying within the hour");
  assert.equal(w.pos().forcedExit.steps, landed, "nothing counted");
  assert.ok(w.log.some((l) => /not accepted by the network/.test(l)));
  // the LP's own log of 2 December: hundreds of 'broadcast' steps, none onchain
  assert.ok(!w.log.some((l) => /exit step 2 broadcast/.test(l)));
  await w.run(15);
  assert.equal(w.pos().forcedExit.stage, "stopped");
  assert.match(w.pos().forcedExit.why, /no step reached the chain for \d+ minutes/);
  // it can be asked for again later, which plans it afresh
  assert.equal(w.exits.isExiting(w.pos()), false);
});

test("the user closes meanwhile: the exit is dropped", async () => {
  const w = world({ hops: 9 });
  await w.run(10);
  w.coin.isSpent = true;
  await w.run(10);
  assert.equal(w.pos().forcedExit.stage, "dropped");
  assert.equal(w.sent.length, 0);
});

test("a payout that is not accepted yet is sent again", async () => {
  const w = world({ landsOnchain: false });
  await w.run(90);
  assert.equal(w.pos().forcedExit.stage, "signed");
  assert.ok(w.sent.length > 1);
  assert.equal(new Set(w.sent).size, 1, "always the same transaction");
});

test("the oracles refuse the LP before the end, and take the user's consent", async () => {
  const pos = position({ endsAt: NOW + HOUR, openedAt: NOW - HOUR });
  const o = oracles({ nowSecs: () => NOW });
  const collect = async (consent) => {
    const by = consent ? user : lpKey;
    const built = buildDisputeTx(pos.disputeManifest, { disputeTimestamp: NOW, spot: 60_000, csvSequence: pos.disputeCsvSequence });
    if (consent && !V4) built.params.user_exit_sig_hex = hex.encode(schnorrSign(user, exitConsentHash(pos.disputeManifest)));
    return collectDisputeSigs({
      manifest: pos.disputeManifest, built, oracles: quorum.oracles, request: o.request,
      leaves: disputeLeavesFromTapTree({ tapTreeHex: pos.contractTapTreeHex, pkScriptHex: pos.contractPkScriptHex, oracleQuorum: quorum }),
      controlBlockHex: "00",
      partyPubHex: by.pubHex,
      signParty: (sighash) => schnorrSign(by, sighash),
    });
  };
  const refused = await collect(false);
  assert.equal(refused.signedAny, false);
  assert.match(refused.errors[0], /only the user/);
  const ok = await collect(true);
  assert.equal(oraclesSigned(ok), 2);
});

test("a swept coin: its open position is marked once, and the mark ends with a new coin", async () => {
  assert.deepEqual(
    [coinStateOf(null), coinStateOf({}), coinStateOf({ isSwept: true }), coinStateOf({ isSwept: true, isSpent: true }), coinStateOf({ isSwept: true, isUnrolled: true })],
    ["unknown", "live", "swept", "spent", "onchain"]
  );
  const w = world({ ask: false, hours: 100 });
  await w.exits.tick();
  assert.equal(w.pos().sweptCoin, undefined, "a live coin is not marked");
  assert.equal((await w.exits.commands.list()).positions[0].coinState, "live");

  w.coin = coin(-2, { isSwept: true });
  await w.run(35);
  assert.equal(w.pos().status, "open", "the contract still holds: the app recovers it");
  assert.equal(w.pos().sweptCoin, txid);
  assert.equal(w.pos().sweptSeenAt, NOW + 30 * 60);
  assert.equal(w.pos().forcedExit, undefined, "nothing to exit: the coin is gone from the tree");
  assert.ok(hasSweptCoin(w.pos()));
  assert.equal((await w.exits.commands.list()).positions[0].coinState, "swept");
  await w.run(60);
  assert.equal(w.log.filter((l) => /swept by the operator/.test(l)).length, 1, "said once");

  // recovered: the position has another coin, so the old mark no longer counts
  assert.equal(hasSweptCoin({ ...w.pos(), vtxoTxid: "cd".repeat(32) }), false);
  assert.equal(hasSweptCoin({ ...w.pos(), status: "closed" }), false);
});

// ---- A contract settled offchain without the LP (the user's app with the oracles)

const ARK = { user: `5120${"71".repeat(32)}`, lp: `5120${"72".repeat(32)}` };
function payoutTx(outs) {
  const tx = new btc.Transaction({ version: 3, allowUnknownOutputs: true });
  tx.addInput({ txid: "cd".repeat(32), index: 0, witnessUtxo: { script: hex.decode(ARK.user), amount: 40_000n } });
  for (const [script, amount] of outs) tx.addOutput({ script: hex.decode(script), amount: BigInt(amount) });
  return tx;
}
function withArkScripts(pos) {
  pos.disputeManifest = { ...pos.disputeManifest, user_ark_script_hex: ARK.user, lp_ark_script_hex: ARK.lp };
  return pos;
}

test("offchainCloseOf: only a payout to the manifest's parties", () => {
  const pos = withArkScripts(position());
  const anchor = { script: "51024e73", amount: 0 };
  assert.deepEqual(offchainCloseOf(pos, [{ script: ARK.user, amount: 21_000 }, { script: ARK.lp, amount: 18_900 }, anchor]), { userPayoutSats: 21_000, lpPayoutSats: 18_900 });
  assert.deepEqual(offchainCloseOf(pos, [{ script: ARK.lp, amount: 39_900 }, anchor]), { userPayoutSats: 0, lpPayoutSats: 39_900 }, "a wipeout");
  assert.equal(offchainCloseOf(pos, [{ script: `5120${"73".repeat(32)}`, amount: 40_000 }, anchor]), null, "a new contract coin: a roll or renewal");
  assert.equal(offchainCloseOf(pos, [{ script: ARK.user, amount: 21_000 }, { script: `5120${"73".repeat(32)}`, amount: 19_000 }]), null);
  assert.equal(offchainCloseOf(pos, [{ script: ARK.user, amount: 40_001 }]), null, "more than the collateral");
  assert.equal(offchainCloseOf(pos, [anchor]), null);
  assert.equal(offchainCloseOf(position(), [{ script: ARK.user, amount: 21_000 }]), null, "a manifest without Arkade scripts");
});

test("a coin the user's app settled with the oracles: the LP closes the position", async () => {
  const w = world({ ask: false, hours: 100, pos: withArkScripts(position()) });
  const tx = payoutTx([[ARK.user, 21_000], [ARK.lp, 18_900], ["51024e73", 0]]);
  w.coin = coin(100, { isSpent: true, arkTxId: tx.id });
  w.indexer.getVirtualTxs = async (ids) => ({ txs: ids.includes(tx.id) ? [base64.encode(tx.toPSBT())] : [] });
  w.indexer.getVtxos = async () => ({ vtxos: [w.coin] });
  await w.exits.tick();
  assert.equal(w.pos().status, "open", "Arkade has no payout yet: that transaction was never finished");
  w.indexer.getVtxos = async ({ outpoints: [o] }) => ({ vtxos: [o.txid === tx.id ? { txid: tx.id, vout: 0 } : w.coin] });
  w.now += HOUR;
  await w.exits.tick();
  const p = w.pos();
  assert.equal(p.status, "closed");
  assert.equal(p.closeTxid, tx.id);
  assert.equal(p.closedWithoutLp, true);
  assert.deepEqual([p.userPayoutSats, p.lpPayoutSats], [21_000, 18_900]);
  assert.match(w.log.join("\n"), /settled offchain without the LP/);
});

test("a spent coin is left open when it is not a payout, or the LP has work in flight for it", async () => {
  const roll = world({ ask: false, hours: 100, pos: withArkScripts(position()) });
  const tx = payoutTx([[`5120${"73".repeat(32)}`, 40_000]]);
  roll.coin = coin(100, { isSpent: true, arkTxId: tx.id });
  roll.indexer.getVtxos = async ({ outpoints: [o] }) => ({ vtxos: [o.txid === tx.id ? { txid: tx.id, vout: 0 } : roll.coin] });
  roll.indexer.getVirtualTxs = async () => ({ txs: [base64.encode(tx.toPSBT())] });
  await roll.exits.tick();
  assert.equal(roll.pos().status, "open");
  assert.match(roll.log.join("\n"), /not a payout of this contract; left open/);

  const busy = world({ ask: false, hours: 100, pos: withArkScripts(position()) });
  const close = payoutTx([[ARK.user, 21_000], [ARK.lp, 18_900]]);
  busy.coin = coin(100, { isSpent: true, arkTxId: close.id });
  let asked = 0;
  busy.indexer.getVirtualTxs = async () => (asked++, { txs: [base64.encode(close.toPSBT())] });
  busy.data.pendingFinalizes = { [close.id]: { kind: "close", positionId: "pos-1" } };
  await busy.exits.tick();
  assert.equal(busy.pos().status, "open", "the LP's own close finishes it");
  assert.equal(asked, 0);
});

test("expiry scan does not overwrite a position that changed while it was checking", async () => {
  // 1. Position closed concurrently before expiry patch applies
  const closedRace = world({ ask: false, hours: 10 }); // expires within EXIT_BEFORE_EXPIRY_SECS
  const origGetVtxoChain1 = closedRace.indexer.getVtxoChain;
  closedRace.indexer.getVtxoChain = async (args) => {
    closedRace.data.positions["pos-1"].status = "closed";
    return origGetVtxoChain1(args);
  };
  await closedRace.exits.tick();
  assert.equal(closedRace.pos().forcedExit, undefined, "closed position must not get forcedExit");

  // 2. Position renewed to a new coin concurrently before expiry patch applies
  const renewedRace = world({ ask: false, hours: 10 });
  const newTxid = "99".repeat(32);
  const origGetVtxoChain2 = renewedRace.indexer.getVtxoChain;
  renewedRace.indexer.getVtxoChain = async (args) => {
    renewedRace.data.positions["pos-1"].vtxoTxid = newTxid;
    return origGetVtxoChain2(args);
  };
  await renewedRace.exits.tick();
  assert.equal(renewedRace.pos().forcedExit, undefined, "renewed position must not get forcedExit for old coin");

  // 3. Position already has an active forcedExit before expiry patch applies
  const activeRace = world({ ask: false, hours: 10 });
  const existingExit = { stage: "unrolling", reason: "operator", coin: txid, at: NOW };
  const origGetVtxoChain3 = activeRace.indexer.getVtxoChain;
  activeRace.indexer.getVtxoChain = async (args) => {
    activeRace.data.positions["pos-1"].forcedExit = { ...existingExit };
    return origGetVtxoChain3(args);
  };
  await activeRace.exits.tick();
  assert.deepEqual(activeRace.pos().forcedExit, existingExit, "existing forcedExit must not be overwritten");
});
