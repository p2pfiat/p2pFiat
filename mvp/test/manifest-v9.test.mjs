// Manifest v9: the long side cannot leave before the end of its term, by any path of the contract; the short always can.
import test from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { CSVMultisigTapscript } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { randomEvenKey, schnorrSign } from "../src/crypto.mjs";
import { createForcedExits } from "../src/lp-exit.mjs";
import { createBlindExitWatcher } from "../src/lp-blind-watch.mjs";
import {
  buildDefaultArkScript,
  buildDisputeManifest,
  buildDlcContractScript,
  buildLpExitSuite,
  defaultOraclePayoutScripts,
} from "../src/contract.mjs";
import {
  checkKeptTerms,
  checkManifest,
  checkQuote,
  computeRefundLockTime,
  refundDelaySecs,
  refundSequence,
  watchtowerBountyTerms,
} from "../web/src/contract-check.js";
import { buildDisputeTx, collectDisputeSigs, collectOffchainDisputeSigs } from "../web/src/dispute-exit.js";
import { computeDisputeManifestHash, disputeLeavesFromTapTree } from "../web/src/dispute-manifest.js";
import { evaluatePositionExitPolicy } from "../web/src/l1-exit.js";
import { isAutoRollDue } from "../web/src/autoroll.js";
import {
  MAX_LONG_LOCK_SECS,
  checkRenewedDelay,
  csvSequenceOf,
  lastDisputeDelaySecs,
  lockedUntil,
  longExitDelaySecs,
  longLockOf,
  longPubHex,
  partyExitDelaySecs,
} from "../web/src/long-lock.js";

const NOW = 1_795_000_000;
const DAY = 86_400;
const EXIT = 2048;
const TERM = 28 * DAY;

/** A signed v9 contract, made `made` after the opening; `lock` overrides the lock in the script. */
function contract(side, { made = NOW, lock = {}, version = 9 } = {}) {
  const [user, lp, server, ...oracles] = Array.from({ length: 6 }, randomEvenKey);
  const quorum = { threshold: 2, oracles: oracles.map((o) => ({ pubkey: o.pubHex })) };
  const endsAt = NOW + TERM;
  const long = side === "long" ? user : lp;
  const short = side === "long" ? lp : user;
  const delaySecs = longExitDelaySecs({ endsAt, madeAt: made, exitDelaySecs: EXIT });
  const longLock = version >= 9 ? { longPubHex: (lock.swapped ? short : long).pubHex, endsAt, delaySecs, ...lock } : null;
  const built = buildDlcContractScript(user.pubXOnly, lp.pubXOnly, server.pubXOnly, BigInt(EXIT), quorum, {
    offchainDisputeV5: true, blindOracleV6: true, manifestV7: true, longLock,
  });
  const ark = (k) => hex.encode(buildDefaultArkScript(k.pubXOnly, server.pubXOnly, BigInt(EXIT)).pkScript);
  const manifest = buildDisputeManifest({
    contractId: "pos-v9", txid: "77".repeat(32), currency: "USD", side, totalSats: 300_000, notional: 100,
    openedAt: NOW, fundingBps: 3, userPubHex: user.pubHex, lpKey: lp, contractScript: built.vtxoScript, disputeClosure: built.disputeClosure, endsAt,
    userArkScriptHex: ark(user), lpArkScriptHex: ark(lp), arkServerPubkeyHex: server.pubHex,
    openingFeeBps: 10, exitReserveSats: 5_000, oracleFeeSats: 500,
    oraclePayoutScripts: defaultOraclePayoutScripts(oracles.map((o) => o.pubHex), server.pubXOnly, BigInt(EXIT)),
    watchtowerBounty: watchtowerBountyTerms(null, 300_000, 0),
    ...(version >= 9 ? { longExitDelaySecs: delaySecs } : {}),
  });
  const expected = {
    contractId: "pos-v9", outpoint: manifest.vtxo_outpoint, currency: "USD", side, totalSats: 300_000, notional: 100,
    fundingBps: 3, userPubHex: user.pubHex, lpPubHex: lp.pubHex, pkScriptHex: manifest.vtxo_pk_script_hex,
    leafHashesHex: built.disputeClosure.leafHashesHex, nowSecs: NOW, termSecs: TERM, version, exitDelaySecs: EXIT,
    userArkScriptHex: ark(user), lpArkScriptHex: ark(lp), arkServerPubkeyHex: server.pubHex, watchtowerPubHex: null, coinExpiresAt: NOW + 30 * DAY,
  };
  const resign = (m) => ({ ...m, lp_manifest_sig_hex: hex.encode(schnorrSign(lp, computeDisputeManifestHash(m))) });
  const tapTreeHex = hex.encode(built.vtxoScript.encode());
  const leaves = disputeLeavesFromTapTree({ tapTreeHex, pkScriptHex: manifest.vtxo_pk_script_hex, oracleQuorum: quorum, serverPubHex: server.pubHex });
  return { ...built, user, lp, long, short, server, oracles, quorum, manifest, expected, resign, leaves, tapTreeHex, endsAt, delaySecs, made };
}

/** What a leaf asks of its spender: the keys, and the earliest time a coin made at `made` can be spent. */
function leafNeeds(script, made) {
  const ops = btc.Script.decode(script);
  const num = (x) => (typeof x === "number" ? x : x instanceof Uint8Array ? Number(btc.ScriptNum(6).decode(x)) : NaN);
  let opens = made;
  ops.forEach((op, i) => {
    if (op === "CHECKLOCKTIMEVERIFY") opens = Math.max(opens, num(ops[i - 1]));
    if (op === "CHECKSEQUENCEVERIFY") {
      const n = num(ops[i - 1]);
      assert.ok(n & (1 << 22), "a delay in time, not in blocks");
      opens = Math.max(opens, made + (n & 0xffff) * 512);
    }
  });
  assert.ok(Number.isFinite(opens));
  return { keys: ops.filter((x) => x instanceof Uint8Array && x.length === 32).map((x) => hex.encode(x)), opens };
}
/** The earliest time these parties together, without anyone else, can spend a coin of `c`. */
function earliest(c, who, scripts = c.vtxoScript.scripts) {
  const have = new Set(who.map((k) => k.pubHex));
  const times = scripts.map((s) => leafNeeds(s, c.made)).filter((n) => n.keys.every((k) => have.has(k))).map((n) => n.opens);
  return times.length ? Math.min(...times) : Infinity;
}

test("the v9 hash matches the vector of nostracle and the watchtower", () => {
  const scripts = (k, c) => ({ pubkey_hex: k.repeat(32), l1_script_hex: `5120${`${c}1`.repeat(32)}`, ark_script_hex: `5120${`${c}2`.repeat(32)}` });
  const m = {
    contract_id: "pos-vector-1", vtxo_outpoint: `${"aa".repeat(32)}:0`, currency: "USD", side: "short", total_collateral_sats: 333_334,
    notional_fiat: 100, opened_at: NOW, funding_rate_bps_per_day: 3, user_pubkey_hex: "11".repeat(32), lp_pubkey_hex: "22".repeat(32),
    vtxo_pk_script_hex: `5120${"33".repeat(32)}`, user_payout_script_hex: `5120${"44".repeat(32)}`, lp_payout_script_hex: `5120${"55".repeat(32)}`,
    manifest_version: 9, dispute_leaf_hashes_hex: ["bb".repeat(32), "aa".repeat(32), "CC".repeat(32)], ends_at: NOW + DAY,
    user_ark_script_hex: `5120${"66".repeat(32)}`, lp_ark_script_hex: `5120${"77".repeat(32)}`, ark_server_pubkey_hex: "88".repeat(32),
    slot_interval_secs: 600, oracle_quorum_threshold: 2, oracle_pubkeys_hex: ["cc".repeat(32), "aa".repeat(32), "BB".repeat(32)],
    early_exit_fee_bps: 0, opening_fee_bps: 10, fee_payer_role: "user", exit_reserve_sats: 6_667, oracle_fee_sats: 500,
    oracle_payout_scripts: [scripts("cc", "c"), scripts("aa", "a"), scripts("BB", "b")], wipeout_threshold_bps: 1_000,
    watchtower_bounty_sats: 3_333, watchtower_bounty_script_hex: `5120${"d1".repeat(32)}`, watchtower_fee_script_hex: `5120${"D2".repeat(32)}`,
    watchtower_start_at: 1_795_300_000, long_exit_delay_secs: 86_528,
  };
  const hash = hex.encode(computeDisputeManifestHash(m));
  assert.equal(hash, "d180cb451eaabc322f95de8408a55736b3c2a720fcb07de7f5c312b54eb9cdaa");
  assert.notEqual(hex.encode(computeDisputeManifestHash({ ...m, long_exit_delay_secs: 86_016 })), hash);
});

test("no path lets the long out before the end of the term without the short, whoever helps it", () => {
  for (const side of ["long", "short"]) {
    // a coin of the opening, and renewed ones: halfway, on the last day and after the term
    for (const made of [NOW, NOW + 14 * DAY + 77, NOW + TERM - 3_600, NOW + TERM + DAY]) {
      const c = contract(side, { made });
      const name = `user ${side}, coin made at +${((made - NOW) / DAY).toFixed(1)} d`;
      assert.equal(longPubHex({ side, userPubHex: c.user.pubHex, lpPubHex: c.lp.pubHex }), c.long.pubHex);
      const allOracles = c.oracles;
      const early = earliest(c, [c.long, c.server, ...allOracles]);
      assert.ok(early >= c.endsAt, `${name}: the long is out at ${early}`);
      assert.ok(early <= Math.max(c.endsAt, made) + EXIT, `${name}: and not held longer offchain`);
      // onchain it waits for the rest of the term from the coin's making, at most one step more
      const onchain = earliest(c, [c.long, ...allOracles]);
      assert.ok(onchain >= c.endsAt, name);
      assert.ok(onchain <= Math.max(c.endsAt + 512, made + EXIT), `${name}: ${onchain - c.endsAt}`);
      // the short: at once on Arkade, after the exit delay onchain, with a majority of the oracles
      const two = allOracles.slice(1);
      assert.equal(earliest(c, [c.short, c.server, ...two]), made, name);
      assert.equal(earliest(c, [c.short, ...two]), made + EXIT, name);
      // together both may always settle, and nobody else ever can
      assert.equal(earliest(c, [c.long, c.short, c.server]), made, name);
      assert.equal(earliest(c, [c.long, c.short]), made + EXIT, name);
      assert.equal(earliest(c, [c.long, c.server, allOracles[0]]), Infinity, name);
      assert.equal(earliest(c, [c.server, ...allOracles]), Infinity, name);
    }
  }
});

test("without the lock the long is out at once: the test above sees the difference", () => {
  const c = contract("long", { version: 7 });
  assert.equal(earliest(c, [c.long, c.server, ...c.oracles]), NOW);
});

test("the leaves read back from the tree carry the lock", () => {
  for (const side of ["long", "short"]) {
    const c = contract(side);
    assert.equal(c.leaves.length, 12);
    for (const l of c.leaves) {
      const locked = l.partyPubHex === c.long.pubHex;
      if (l.mode === "ark") assert.equal(l.opensAt || 0, locked ? c.endsAt : 0);
      else assert.equal(l.csvSequence, csvSequenceOf(locked ? c.delaySecs : EXIT));
    }
  }
});

test("the wallet signs only a manifest and script with exactly the agreed lock", () => {
  for (const side of ["long", "short"]) {
    const c = contract(side);
    checkManifest(c.manifest, c.expected);
    for (const long_exit_delay_secs of [0, EXIT, c.delaySecs - 512, c.delaySecs + 512, undefined]) {
      assert.throws(() => checkManifest(c.resign({ ...c.manifest, long_exit_delay_secs }), c.expected), /lock of the long side/);
    }
    // the LP's script opens sooner for the long, or waits longer: the wallet's own script differs
    for (const lock of [{ endsAt: c.endsAt - DAY }, { delaySecs: EXIT }, { delaySecs: c.delaySecs + 512 }, { swapped: true }]) {
      const o = contract(side, { lock });
      // what the wallet builds itself, from the terms in the LP's manifest and its own keys
      const mine = buildDlcContractScript(o.user.pubXOnly, o.lp.pubXOnly, o.server.pubXOnly, BigInt(EXIT), o.quorum, {
        offchainDisputeV5: true, blindOracleV6: true, manifestV7: true, longLock: longLockOf(o.manifest),
      });
      const expected = { ...o.expected, leafHashesHex: mine.disputeClosure.leafHashesHex, pkScriptHex: hex.encode(mine.vtxoScript.pkScript) };
      assert.throws(() => checkManifest(o.manifest, expected), /wrong contract script|wrong .*leaves|wrong/);
    }
    // a contract without the lock, or with a lock nobody asked for
    assert.throws(() => checkManifest(contract(side, { version: 7 }).manifest, c.expected), /wrong/);
    assert.throws(() => checkManifest(c.manifest, { ...c.expected, version: 8 }), /wrong version/);
    assert.throws(() => checkManifest(c.resign({ ...c.manifest, manifest_version: 10 }), { ...c.expected, version: 10 }), /wrong version/);
  }
});

test("a quote and a roll neither add nor drop the lock", () => {
  const q = { notional: 100, side: "long", currency: "USD", termSecs: TERM, spotPrice: 60_000, totalCollateralSats: 333_334, userCollateralSats: 166_667, lpCollateralSats: 166_667, fundingRateBpsPerDay: -3 };
  const ask = { notional: 100, side: "long", currency: "USD", termSecs: TERM };
  assert.throws(() => checkQuote({ ...q, longLock: true }, ask), /it locks the long side/);
  assert.throws(() => checkQuote(q, { ...ask, longLock: true }), /does not lock the long side/);

  const c = contract("short");
  const v7 = contract("short", { version: 7 });
  const pos = (x) => ({ positionId: "pos-v9", side: "short", notional: 100, fundingRateBpsPerDay: 3, openedAt: NOW, totalCollateralSats: 300_000, disputeManifest: x.manifest });
  // a new term takes no opening fee
  const rolled = { ...c.manifest, opening_fee_bps: 0 };
  checkKeptTerms(rolled, pos(c), { roll: true });
  assert.throws(() => checkKeptTerms(v7.manifest, pos(c), { roll: true }), /contract version/);
  assert.throws(() => checkKeptTerms(c.manifest, pos(v7), { roll: true }), /contract version/);
  // the user is short: a roll must not end the LP's lock sooner
  assert.throws(() => checkKeptTerms({ ...rolled, ends_at: c.endsAt - 1 }, pos(c), { roll: true }), /lock of the long side/);
});

test("the delay of a renewed coin is the rest of the term, by this wallet's own clock", () => {
  const terms = { endsAt: NOW + TERM, exitDelaySecs: EXIT };
  const at = (nowSecs) => ({ ...terms, nowSecs });
  const want = longExitDelaySecs({ ...terms, madeAt: NOW + 20 * DAY });
  assert.equal(checkRenewedDelay(want, at(NOW + 20 * DAY)), want);
  assert.equal(checkRenewedDelay(want, at(NOW + 20 * DAY + 300)), want, "the clocks differ a little");
  for (const bad of [want - 2_048, want + 2_048, want + 1, EXIT, 0, NaN, undefined, "x"]) {
    assert.throws(() => checkRenewedDelay(bad, at(NOW + 20 * DAY)), /refusing to sign/, String(bad));
  }
  // within the clock tolerance of the longest lock, but more than a relative delay can hold
  const longest = { endsAt: NOW + MAX_LONG_LOCK_SECS, exitDelaySecs: EXIT, nowSecs: NOW };
  assert.equal(checkRenewedDelay(MAX_LONG_LOCK_SECS, longest), MAX_LONG_LOCK_SECS);
  assert.throws(() => checkRenewedDelay(MAX_LONG_LOCK_SECS + 512, longest), /refusing to sign/);
  // after the term only the contract's own exit delay is left
  assert.equal(checkRenewedDelay(EXIT, at(NOW + TERM + DAY)), EXIT);
  assert.throws(() => checkRenewedDelay(DAY - (DAY % 512), at(NOW + TERM + DAY)), /refusing to sign/);
  assert.throws(() => longExitDelaySecs({ endsAt: NOW + MAX_LONG_LOCK_SECS + 1, madeAt: NOW, exitDelaySecs: EXIT }), /longer than a contract can lock/);
  assert.throws(() => longExitDelaySecs({ endsAt: 0, madeAt: NOW, exitDelaySecs: EXIT }), /needs the end/);
});

test("the refund at the last price comes after both sides could settle at a fresh one", () => {
  const c = contract("long");
  const wait = lastDisputeDelaySecs(c.manifest, EXIT);
  assert.equal(wait, c.delaySecs);
  const refundLockTime = computeRefundLockTime({ endsAt: c.endsAt, watchtowerStartAt: 0 });
  const suite = (disputeDelaySecs) =>
    buildLpExitSuite({
      vtxoTxid: "77".repeat(32), contractScript: c.vtxoScript, exitClosure: c.exitClosure, totalCollateralSats: 300_000, openSpotUsd: 60_000,
      notionalUsd: 100, side: "long", lpKey: c.lp, userPubXOnly: c.user.pubXOnly, watchtowerPubHex: c.lp.pubHex, includeAdaptorPayouts: false, oraclePubHex: c.oracles[0].pubHex, oracleEventId: "x",
      refundLockTime, exitDelaySecs: BigInt(EXIT), fundingRateBpsPerDay: 3, termSecs: TERM, disputeDelaySecs,
    }).refund;
  assert.ok(refundDelaySecs(suite(wait).tx_hex) >= c.delaySecs + 60 * DAY);
  assert.ok(refundDelaySecs(suite(null).tx_hex) < c.delaySecs + 60 * DAY, "without it, it would come sooner");
  // Bitcoin counts to 388 days: with a longer lock the extra wait gets shorter, but never too short
  const extra = (days) => (refundSequence(days * DAY) & 0xffff) * 512 - days * DAY;
  assert.ok(extra(327) >= 60 * DAY - 512);
  assert.ok(extra(335) > 53 * DAY);
  assert.ok(extra(365) > 23 * DAY);
  for (const days of [330, 365]) assert.equal(refundSequence(days * DAY) >> 16, 1 << 6, "still a delay in seconds");
  assert.throws(() => refundSequence(368 * DAY), /too long/);
  assert.throws(() => refundSequence(NaN), /too long/);
});

test("the transactions the Nostracles are asked to sign carry the lock of their leaf", async () => {
  const checkpointTapscript = CSVMultisigTapscript.encode({ timelock: { type: "seconds", value: 604_672n }, pubkeys: [randomEvenKey().pubXOnly] });
  for (const side of ["long", "short"]) {
    const c = contract(side);
    for (const party of [c.long, c.short]) {
      const locked = party === c.long;
      const slot = Math.ceil((NOW + TERM) / 600) * 600;
      const asked = [];
      const request = async (_pub, p) => {
        asked.push(p);
        throw new Error("stop here");
      };
      const common = {
        manifest: c.manifest, disputeTimestamp: slot, targetSlotEpoch: slot, slotAttestations: [], spot: 60_000,
        oracles: c.quorum.oracles, request, partyPubHex: party.pubHex, signParty: (h) => schnorrSign(party, h),
      };
      await collectOffchainDisputeSigs({ ...common, leaves: c.leaves, tapTreeHex: c.tapTreeHex, checkpointTapscript });
      const arkAsked = asked.splice(0);
      assert.ok(arkAsked.length, `${side}: an offchain request`);
      for (const p of arkAsked) {
        assert.equal(p.long_exit_delay_secs, c.delaySecs);
        for (const raw of [p.raw_tx_hex, p.raw_ck_tx_hex]) {
          const tx = btc.Transaction.fromRaw(hex.decode(raw), { allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true, version: 3 });
          assert.equal(tx.lockTime, locked ? c.endsAt : 0);
          if (locked) assert.equal(tx.getInput(0).sequence, 0xfffffffe);
        }
      }
      await collectDisputeSigs({
        ...common,
        leaves: c.leaves.filter((l) => l.mode !== "ark"),
        buildForLeaf: (leaf) =>
          buildDisputeTx(c.manifest, {
            disputeTimestamp: slot, targetSlotEpoch: slot, slotAttestations: [], spot: 60_000, minerFeeSats: 350, leaf, forcingParty: party.pubHex,
            csvSequence: csvSequenceOf(partyExitDelaySecs(c.manifest, party.pubHex, EXIT)),
          }),
      });
      const l1Asked = asked.splice(0);
      assert.ok(l1Asked.length, `${side}: an onchain request`);
      for (const p of l1Asked) {
        const tx = btc.Transaction.fromRaw(hex.decode(p.raw_tx_hex), { allowUnknownOutputs: true });
        assert.equal(tx.getInput(0).sequence, csvSequenceOf(locked ? c.delaySecs : EXIT));
      }
    }
  }
});

/** The LP's record of a position with contract `c`, whose coin is onchain and waits to be settled. */
const atLp = (c, extra = {}) => ({
  positionId: "pos-v9", status: "open", side: c.manifest.side, currency: "USD", notional: 100, openedAt: NOW, termSecs: TERM,
  userPubHex: c.user.pubHex, lpPubHex: c.lp.pubHex, vtxoTxid: "77".repeat(32), vtxoVout: 0, totalCollateralSats: 300_000, exitDelaySecs: EXIT,
  oracleQuorum: c.quorum, contractPkScriptHex: c.manifest.vtxo_pk_script_hex, contractTapTreeHex: c.tapTreeHex, disputeCsvSequence: c.disputeClosure.csvSequence,
  disputeManifest: { ...c.manifest, user_manifest_sig_hex: hex.encode(schnorrSign(c.user, computeDisputeManifestHash(c.manifest))) }, ...extra,
});

test("the LP's exit loop asks nothing of the Nostracles before its own leaf can open", async () => {
  for (const side of ["short", "long"]) {
    const c = contract(side);
    const data = { positions: { "pos-v9": atLp(c, { forcedExit: { stage: "waiting" } }) } };
    let now = NOW + 10 * DAY;
    const asked = [];
    const exits = createForcedExits({
      store: { read: () => structuredClone(data), update: (f) => f(data) },
      lpPubHex: c.lp.pubHex,
      signAsLp: (h) => schnorrSign(c.lp, h),
      nowSecs: () => now,
      log: { log: () => {} },
      indexerProvider: { getVtxos: async () => ({ vtxos: [] }) },
      onchainProvider: { getFeeRate: async () => 1 },
      esplora: async (url) => {
        if (url.endsWith("/outspend/0")) return { spent: false };
        if (url.endsWith("/status")) return { confirmed: true, block_time: NOW + 1 }; // onchain right after the opening
        if (url === "/blocks/tip/hash") return "tip";
        if (url === "/block/tip") return { mediantime: now - 200 };
        throw new Error(`unexpected ${url}`);
      },
      requestSig: async () => assert.fail("no slot, so no signature"),
      requestExit: async (_pub, p) => {
        asked.push(Number(p.target_slot_epoch));
        throw new Error("offline");
      },
      getSpot: async () => 60_000,
    });
    await exits.tick();
    if (side === "long") {
      assert.ok(asked.length, "the LP is short: it may at once");
      continue;
    }
    assert.equal(asked.length, 0, "the LP is long: locked");
    now = c.endsAt + 60; // the term is over, the leaf's onchain delay from the coin's making nearly
    await exits.tick();
    assert.equal(asked.length, 0);
    now = c.endsAt + 2_000;
    await exits.tick();
    assert.ok(asked.length && asked.every((slot) => slot >= c.endsAt));
  }
});

test("the LP's watcher does not try a payout its own leaf cannot make yet", async () => {
  for (const side of ["short", "long"]) {
    const c = contract(side);
    const slot = NOW + DAY - ((NOW + DAY) % 600);
    const pos = atLp(c, {
      blindExitLock: { targetSlotEpoch: slot, lockedOracles: c.oracles.map((o) => o.pubHex), requester: c.user.pubHex, disputeMode: "ark" },
    });
    let proofs = 0;
    const watcher = createBlindExitWatcher({
      store: { read: () => ({ positions: { "pos-v9": pos } }), update: (f) => f({ positions: { "pos-v9": pos } }) },
      indexerProvider: { getVtxos: async () => ({ vtxos: [] }) },
      arkProvider: {}, lpKey: c.lp, serverXOnly: c.server.pubXOnly, checkpointTapscript: {},
      fetchExitRequests: async () => [], requestExit: async () => null, requestDisputeSig: async () => assert.fail("no prices, so no signature"),
      fetchSlotProofs: async () => (proofs++, { proofs: [], pricesByOracle: new Map() }),
      nowSecs: () => slot + 60, log: { log: () => {}, warn: () => {} },
    });
    const r = await watcher.checkPosition(pos);
    assert.equal(r?.status, side === "short" ? "locked" : "waiting_proofs", JSON.stringify(r));
    assert.equal(proofs, side === "short" ? 0 : 1);
  }
});

test("the app offers a locked long no way out, and the short every way", () => {
  for (const side of ["long", "short"]) {
    const c = contract(side);
    const pos = {
      positionId: "pos-v9", status: "open", side, userPubHex: c.user.pubHex, lpPubHex: c.lp.pubHex, vtxoTxid: "77".repeat(32),
      disputeManifest: c.manifest, disputeScriptHex: "aa", exitScriptHex: "aa", contractPkScriptHex: "aa", exitDelaySecs: EXIT,
      openedAt: NOW, termSecs: TERM, autoRoll: true,
    };
    const see = (tipMedianTime, extra = {}) => evaluatePositionExitPolicy({ pos, arkOnline: true, lpState: "offline", tipMedianTime, nowSecs: tipMedianTime, ...extra });
    const onchain = { pos: { ...pos, onchain: true }, csvReady: true };
    const during = [see(NOW + DAY), see(NOW + DAY, onchain)];
    const after = [see(c.endsAt + 1), see(c.endsAt + 1, onchain)];
    const free = side === "short";
    for (const p of during) {
      assert.equal(Boolean(p.canForceExitDlc), free, side);
      if (!free) assert.match(p.blockReason, /locked until/);
    }
    assert.equal(during[0].canForceExitDlcOnArk, free);
    assert.equal(during[1].canCoopCloseOnL1, free);
    assert.ok(after[0].canForceExitDlcOnArk && after[1].canForceExitDlc && after[1].canCoopCloseOnL1);
    assert.equal(lockedUntil(c.manifest, c.user.pubHex, NOW), free ? 0 : c.endsAt);
    // a new term locks a long again: never by itself
    assert.equal(isAutoRollDue(pos, c.endsAt), free);
  }
  assert.equal(longLockOf({ manifest_version: 8 }), null);
});
