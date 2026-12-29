/**
 * Experiment 21: contract v9 (the long is locked until the end of the term, the short is free),
 * spent LIVE on https://mutinynet.arkade.sh with the code of the app and the LP, and with the three
 * public Nostracles. MANIFEST_V9 may be switched on only after this passes.
 *
 * Stages: dry (no coins needed), fund, run (about 100 minutes), summary. See README.md.
 * All keys are throwaway test keys in data/ (gitignored).
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  Wallet, SingleKey, OnchainWallet, Unroll, ArkAddress,
  RestArkProvider, RestIndexerProvider, EsploraProvider,
  InMemoryWalletRepository, InMemoryContractRepository,
  CSVMultisigTapscript, toXOnly, P2A,
} from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
// everything about the contract is the real code of the LP and the app (needs `npm ci` in mvp and mvp/web)
import { keyFromHex, schnorrSign } from "../../mvp/src/crypto.mjs";
import { buildDefaultArkScript, buildDisputeManifest, buildDlcContractScript, defaultOraclePayoutScripts } from "../../mvp/src/contract.mjs";
import { createBlindExitWatcher } from "../../mvp/src/lp-blind-watch.mjs";
import { fetchSlotAttestationProofs } from "../../mvp/src/nostracle-client.mjs";
import { Nip17Peer } from "../../mvp/src/nip17.mjs";
import { DEFAULT_RELAYS } from "../../mvp/src/offerbook.mjs";
import { NOSTRACLE_POOL } from "../../mvp/web/src/offerbook.js";
import { checkManifest, watchtowerBountyTerms } from "../../mvp/web/src/contract-check.js";
import { DISPUTE_RPC_TIMEOUT_MS, buildDisputeTx, collectDisputeSigs, finalizeDisputeTx, requestBlindExit } from "../../mvp/web/src/dispute-exit.js";
import { computeBlindSlotPrice, computeDisputeManifestHash, disputeLeavesFromTapTree, nextBlindSlotEpoch } from "../../mvp/web/src/dispute-manifest.js";
import { checkRenewedDelay, csvSequenceOf, longExitDelaySecs, longPubHex, partyExitDelaySecs } from "../../mvp/web/src/long-lock.js";
import {
  attachSigs, buildBatchIntent, estimateRenewIntentFeeSats, followBatch, newTreeKey, psbtB64, signScriptInputs,
} from "../../mvp/web/src/renew.js";

const ARK_URL = "https://mutinynet.arkade.sh";
const ESPLORA_URL = "https://mutinynet.com/api";
const DATA = path.join(import.meta.dirname, "data");
const STATE = path.join(DATA, "state.json");
const RESULTS = path.join(DATA, "results.jsonl");

const COIN_SATS = 6_000; // one contract
const ASK_SATS = 50_000; // from the tester: six contracts, the rest for onchain fees
const ORACLE_FEE = 500;
const MINER_FEE = 450; // about 1 sat/vB for a payout with two oracle outputs
const FEE_RATE = 1.05; // sat/vB for the unroll; Mutinynet's own estimate is several times higher
const RENEW_LOCK_SECS = 75 * 60; // long enough for a renewal to need a shorter delay than the opening
const ONCHAIN_LOCK_SECS = 60 * 60;
const RENEW_AFTER_SECS = 11 * 60;

fs.mkdirSync(DATA, { recursive: true });
const load = () => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : { keys: {} });
const save = (patch) => fs.writeFileSync(STATE, JSON.stringify(Object.assign(load(), patch), null, 2));
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (t) => new Date(t * 1000).toISOString().slice(11, 19);
const say = (text) => console.log(`${iso(now())}  ${text}`);

/** A throwaway key by name, made at first use. */
function keyOf(name) {
  const keys = load().keys;
  if (!keys[name]) {
    keys[name] = hex.encode(crypto.randomBytes(32));
    save({ keys });
  }
  return keyFromHex(keys[name]);
}
const identity = (name) => SingleKey.fromPrivateKey(keyOf(name).privBytes);

const NETWORK = /fetch failed|network request failed|timed? ?out|ECONN|ENOTFOUND|EAI_AGAIN|socket|\b(429|502|503|504)\b/i;
/** For reads only. The default outlasts a network outage of about 15 minutes. */
async function retry(fn, times = 35) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= times) throw e;
      if (i === 5) say(`still trying: ${String(e?.message || e).slice(0, 160)}`);
      await sleep(Math.min(30_000, 3_000 * i));
    }
  }
}

const arkProvider = new RestArkProvider(ARK_URL);
const indexer = new RestIndexerProvider(ARK_URL);
const onchain = new EsploraProvider(ESPLORA_URL);
const info = await retry(() => arkProvider.getInfo());
const serverXOnly = toXOnly(hex.decode(info.signerPubkey));
const EXIT = Number(info.unilateralExitDelay);
const checkpointTapscript = CSVMultisigTapscript.decode(hex.decode(info.checkpointTapscript));

const esplora = (p) =>
  retry(async () => {
    const res = await fetch(`${ESPLORA_URL}${p}`);
    if (!res.ok) throw new Error(`esplora ${p}: ${res.status}`);
    return res.json();
  });
/** Median time of the chain: what Bitcoin and the Arkade server compare a time lock with. */
const mtp = async () => (await esplora("/blocks"))[0].mediantime;
const untilMtp = async (t) => {
  while ((await mtp()) <= t) await sleep(20_000);
};
const until = async (t) => {
  while (now() < t) await sleep(Math.min(15_000, (t - now()) * 1_000));
};
async function broadcast(txHex) {
  const res = await fetch(`${ESPLORA_URL}/tx`, { method: "POST", body: txHex });
  const body = await res.text();
  if (!res.ok) throw new Error(body);
  return body.trim();
}

// ---------------------------------------------------------------- results

async function record(test, ok, outcome, detail = "") {
  const row = { test, ok, outcome, wall: iso(now()), mtp: iso(await mtp()), detail: String(detail).replace(/\s+/g, " ") };
  fs.appendFileSync(RESULTS, JSON.stringify(row) + "\n");
  say(`${ok ? "PASS" : "FAIL"}  ${test}: ${outcome}  ${row.detail.slice(0, 220)}`);
  return ok;
}
async function accepted(test, fn) {
  try {
    return await record(test, true, "accepted", await fn());
  } catch (e) {
    return record(test, false, "refused", e?.message || e);
  }
}
/** Refused, and for the reason we want: a refusal for another reason proves nothing. */
async function refused(test, why, fn, tries = 6) {
  let res;
  try {
    res = await fn();
  } catch (e) {
    const msg = String(e?.message || e);
    if (!why.test(msg) && NETWORK.test(msg) && tries > 1) {
      await sleep(10_000);
      return refused(test, why, fn, tries - 1);
    }
    return record(test, why.test(msg), why.test(msg) ? "refused" : "refused for another reason", msg);
  }
  return record(test, false, "accepted", res);
}
const passed = (test) => fs.existsSync(RESULTS) && fs.readFileSync(RESULTS, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).some((r) => r.test === test && r.ok);
/** Runs a test once: a restarted run skips what already passed. */
const once = async (test, fn) => passed(test) || fn(test);

// ---------------------------------------------------------------- contracts

const OWN = { threshold: 2, oracles: ["oracle1", "oracle2", "oracle3"].map((n) => ({ name: n, pubkey: keyOf(n).pubHex })) };
const LIVE = { threshold: 2, oracles: NOSTRACLE_POOL.map(({ name, pubkey }) => ({ name, pubkey })) };
const arkScriptOf = (key) => hex.encode(buildDefaultArkScript(key.pubXOnly, serverXOnly, BigInt(EXIT)).pkScript);

/** The contract script of `t` (side, quorum, endsAt) for a coin made at `madeAt`. */
function scriptOf(t, delaySecs) {
  const [user, lp] = [keyOf("user"), keyOf("lp")];
  const longLock = { longPubHex: longPubHex({ side: t.side, userPubHex: user.pubHex, lpPubHex: lp.pubHex }), endsAt: t.endsAt, delaySecs };
  const quorum = t.live ? LIVE : OWN;
  const built = buildDlcContractScript(user.pubXOnly, lp.pubXOnly, serverXOnly, BigInt(EXIT), quorum, {
    offchainDisputeV5: true, blindOracleV6: true, manifestV7: true, longLock,
  });
  return { ...built, quorum, pkHex: hex.encode(built.vtxoScript.pkScript), tapTreeHex: hex.encode(built.vtxoScript.encode()) };
}

/** New terms, `lockSecs` from now or until `endsAt`. */
function terms(name, { side, live, lockSecs, endsAt, spot }) {
  const openedAt = now();
  const t = { name, side, live, openedAt, endsAt: endsAt ?? openedAt + lockSecs };
  t.delaySecs = longExitDelaySecs({ endsAt: t.endsAt, madeAt: openedAt, exitDelaySecs: EXIT });
  // half of the pool is the short's
  t.notional = Math.round(((COIN_SATS - 2 * 250) / 2 / 1e8) * spot * 100) / 100;
  return t;
}

/** The position as the LP stores it, for the contract coin `txid:vout`: signed manifest and all. */
function positionOf(t, { txid, vout, value }) {
  const [user, lp] = [keyOf("user"), keyOf("lp")];
  const c = scriptOf(t, t.delaySecs);
  const oraclePubs = c.quorum.oracles.map((o) => o.pubkey);
  let manifest = buildDisputeManifest({
    contractId: `v9test-${t.name}`, txid, currency: "USD", side: t.side, totalSats: value, notional: t.notional,
    openedAt: t.openedAt, fundingBps: 3, userPubHex: user.pubHex, lpKey: lp,
    contractScript: c.vtxoScript, disputeClosure: c.disputeClosure, endsAt: t.endsAt,
    userArkScriptHex: arkScriptOf(user), lpArkScriptHex: arkScriptOf(lp), arkServerPubkeyHex: hex.encode(serverXOnly),
    openingFeeBps: 10, exitReserveSats: 250, oracleFeeSats: ORACLE_FEE,
    oraclePayoutScripts: defaultOraclePayoutScripts(oraclePubs, serverXOnly, BigInt(EXIT)),
    watchtowerBounty: watchtowerBountyTerms(null, value, 0), longExitDelaySecs: t.delaySecs,
  });
  // buildDisputeManifest names output 0; several test coins share one transaction
  manifest.vtxo_outpoint = `${txid}:${vout}`;
  manifest.lp_manifest_sig_hex = hex.encode(schnorrSign(lp, computeDisputeManifestHash(manifest)));
  if (!t.renewed) {
    // the app's own check of what the LP signed
    checkManifest(manifest, {
      contractId: manifest.contract_id, outpoint: manifest.vtxo_outpoint, currency: "USD", side: t.side, totalSats: value,
      notional: t.notional, fundingBps: 3, userPubHex: user.pubHex, lpPubHex: lp.pubHex, pkScriptHex: c.pkHex,
      leafHashesHex: c.disputeClosure.leafHashesHex, nowSecs: t.openedAt, termSecs: t.endsAt - t.openedAt, version: 9, exitDelaySecs: EXIT,
      userArkScriptHex: arkScriptOf(user), lpArkScriptHex: arkScriptOf(lp), arkServerPubkeyHex: hex.encode(serverXOnly),
      watchtowerPubHex: null, coinExpiresAt: t.openedAt + 7 * 86_400,
    });
  }
  manifest = { ...manifest, user_manifest_sig_hex: hex.encode(schnorrSign(user, computeDisputeManifestHash(manifest))) };
  return {
    positionId: manifest.contract_id, status: "open", side: t.side, disputeManifest: manifest, oracleQuorum: c.quorum,
    vtxoTxid: txid, vtxoVout: vout, contractTapTreeHex: c.tapTreeHex, contractPkScriptHex: c.pkHex, totalCollateralSats: value,
  };
}
const longOf = (pos) => (pos.side === "long" ? keyOf("user") : keyOf("lp"));
const shortOf = (pos) => (pos.side === "long" ? keyOf("lp") : keyOf("user"));

const coinsAt = async (pkHex) => (await indexer.getVtxos({ scripts: [pkHex], spendableOnly: true })).vtxos || [];
/** `taken`: outpoints that are already another contract; two with the same terms share a script. */
async function coinAt(pkHex, txid, taken = []) {
  for (let i = 0; i < 40; i++) {
    const found = (await coinsAt(pkHex).catch(() => [])).find((v) => (!txid || v.txid === txid) && !taken.includes(`${v.txid}:${v.vout}`));
    if (found) return found;
    await sleep(2_000);
  }
  throw new Error(`no coin at ${pkHex}`);
}

// ---------------------------------------------------------------- exits

const peers = new Map();
/** The Nostr channel of one party to the Nostracles. */
function peerOf(key) {
  if (!peers.has(key.pubHex)) peers.set(key.pubHex, new Nip17Peer(key, DEFAULT_RELAYS));
  return peers.get(key.pubHex);
}
const askLive = (key, method) => (pub, params) => peerOf(key).request(pub, method, params, DISPUTE_RPC_TIMEOUT_MS);

/** A test oracle signs whatever it is asked: only the lock in the contract is left to stop the long. */
async function askOwn(pub, params) {
  const key = ["oracle1", "oracle2", "oracle3"].map(keyOf).find((k) => k.pubHex === pub);
  const sign = (h) => hex.encode(schnorrSign(key, hex.decode(h)));
  return params.ark_sighash_hex
    ? { ark_signature_hex: sign(params.ark_sighash_hex), ck_signature_hex: sign(params.ck_sighash_hex) }
    : { signature_hex: sign(params.sighash_hex) };
}

const memoryStore = (pos) => {
  const d = { positions: { [pos.positionId]: structuredClone(pos) } };
  return { read: () => d, update: (fn) => fn(d) };
};

/** One round of the LP's own settling code, with `key` as the party that settles. */
function watcherOf(pos, key, overrides) {
  const store = memoryStore(pos);
  const watcher = createBlindExitWatcher({
    store, arkProvider, relays: DEFAULT_RELAYS, lpKey: key, serverXOnly, checkpointTapscript,
    deprecatedServerPubkeys: (info.deprecatedSigners || []).map((s) => s.pubkey),
    log: { log() {}, warn() {} }, ...overrides,
  });
  return () => watcher.checkPosition(store.read().positions[pos.positionId]);
}

/** Settle offchain with the test oracles. The code is told the term is over, as a cheating client would do. */
async function settleOwn(pos, key, spot) {
  const slot = Math.ceil(Math.max(now(), pos.disputeManifest.ends_at) / 600) * 600;
  const pubs = OWN.oracles.map((o) => o.pubkey);
  const round = watcherOf(
    { ...pos, blindExitLock: { targetSlotEpoch: slot, requesterPubHex: key.pubHex, disputeMode: "ark", lockedOracles: pubs } },
    key,
    {
      nowSecs: () => slot, fetchExitRequests: async () => [], requestDisputeSig: askOwn,
      fetchSlotProofs: async () => ({ proofs: [], pricesByOracle: new Map(pubs.map((p) => [p, spot])) }),
    }
  );
  const res = await round();
  if (res?.status !== "settled") throw new Error(`not settled: ${JSON.stringify(res)}`);
  return res.closeTxid;
}

const requestSlot = (pos, key, targetSlotEpoch, disputeMode) =>
  requestBlindExit({
    manifest: pos.disputeManifest, requesterPubHex: key.pubHex, signExitRequest: (h) => schnorrSign(key, h),
    targetSlotEpoch, disputeMode, oracles: pos.oracleQuorum.oracles, request: askLive(key, "request_exit"),
  });

/** The live Nostracles lock the next price slot for `key`; throws with their answers otherwise. */
async function lockSlot(pos, key, disputeMode) {
  let res;
  for (let i = 0; i < 4; i++) {
    const slot = nextBlindSlotEpoch(now(), pos.disputeManifest.slot_interval_secs);
    res = await requestSlot(pos, key, slot, disputeMode);
    if (res.locks.length >= pos.oracleQuorum.threshold) return slot;
    if (!res.errors.some((e) => /timed out|timeout|not the next slot/i.test(e))) break;
  }
  throw new Error(`locked by ${res.locks.length}: ${res.errors.join("; ")}`);
}

/** All three live Nostracles must refuse the long a slot before the end of the term, and say why. */
const longAsksEarly = (test, pos, disputeMode) =>
  once(test, async () => {
    const slot = nextBlindSlotEpoch(now(), 600);
    if (slot >= pos.disputeManifest.ends_at) return record(test, false, "not run", "the next slot is after the end of the term");
    const res = await requestSlot(pos, longOf(pos), slot, disputeMode);
    const good = res.errors.filter((e) => /long side is locked until/.test(e)).length;
    return record(test, res.locks.length === 0 && good === 3, `refused by ${good} of 3`, `${res.locks.length} locks; ${res.errors.join("; ")}`);
  });

/** Request a slot from the live Nostracles, wait for its price, and settle offchain. */
async function settleLive(pos, key) {
  const slot = await lockSlot(pos, key, "ark");
  say(`${pos.positionId}: slot ${iso(slot)} locked, waiting for its price`);
  const round = watcherOf(pos, key, { requestExit: askLive(key, "request_exit"), requestDisputeSig: askLive(key, "sign_dispute") });
  await until(slot + 20);
  let last;
  for (let i = 0; i < 20; i++) {
    try {
      const res = await round();
      if (res?.status === "settled") return `${res.closeTxid}, slot ${iso(slot)} at ${res.spotPrice}`;
      last = `${res?.status} ${(res?.errors || []).join("; ")}`;
    } catch (e) {
      last = e?.message || e;
    }
    await sleep(30_000);
  }
  throw new Error(`not settled: ${last}`);
}

/** The signed onchain payout through a leaf of `key`. `delaySecs` other than the leaf's is a forgery. */
async function l1Payout(pos, key, { live, slot, spot, proofs, delaySecs }) {
  const manifest = pos.disputeManifest;
  const leaves = disputeLeavesFromTapTree({
    tapTreeHex: pos.contractTapTreeHex, pkScriptHex: pos.contractPkScriptHex, oracleQuorum: pos.oracleQuorum, serverPubHex: hex.encode(serverXOnly),
  });
  const csvSequence = csvSequenceOf(delaySecs ?? partyExitDelaySecs(manifest, key.pubHex, EXIT));
  const got = await collectDisputeSigs({
    manifest, leaves, oracles: pos.oracleQuorum.oracles, partyPubHex: key.pubHex, signParty: (h) => schnorrSign(key, h),
    request: live ? askLive(key, "sign_dispute") : askOwn,
    buildForLeaf: (leaf) =>
      buildDisputeTx(manifest, {
        disputeTimestamp: slot, targetSlotEpoch: slot, slotAttestations: proofs, spot, minerFeeSats: MINER_FEE,
        forcingParty: key.pubHex, csvSequence, leaf: { ...leaf, csvSequence: delaySecs ? csvSequence : leaf.csvSequence },
      }),
  });
  try {
    return finalizeDisputeTx(got.built, got.leaf, got.sigsByOracle);
  } catch (e) {
    throw new Error(`${e.message}; ${got.errors.join("; ")}`);
  }
}

/** An onchain exit with the live Nostracles, from the request of a slot to the broadcast. */
async function exitLive(pos, key) {
  const id = `slot-${pos.positionId}`;
  if (!load()[id]) save({ [id]: await lockSlot(pos, key, "l1") });
  const slot = load()[id];
  say(`${pos.positionId}: onchain slot ${iso(slot)} locked, waiting for its price`);
  await until(slot + 20);
  let last;
  for (let i = 0; i < 15; i++) {
    try {
      let bound = load()[`bound-${pos.positionId}`];
      if (!bound) {
        const { proofs, pricesByOracle } = await fetchSlotAttestationProofs({
          oraclePubsHex: pos.disputeManifest.oracle_pubkeys_hex, currency: "USD", slotEpoch: slot, relays: DEFAULT_RELAYS,
        });
        if (pricesByOracle.size < 2) throw new Error(`only ${pricesByOracle.size} prices for slot ${slot}`);
        // an oracle signs one payout per coin: a retry must ask for the same one
        bound = { proofs, spot: computeBlindSlotPrice([...pricesByOracle.values()]) };
        save({ [`bound-${pos.positionId}`]: bound });
      }
      const txid = await broadcast(await l1Payout(pos, key, { live: true, slot, ...bound }));
      return `${txid}, slot ${iso(slot)} at ${bound.spot}`;
    } catch (e) {
      last = e?.message || e;
      say(`${pos.positionId}: ${String(last).slice(0, 200)}`);
      await sleep(30_000);
    }
  }
  throw new Error(`no payout: ${last}`);
}

// ---------------------------------------------------------------- renewal

/** Both parties put the contract coin in a new batch; the script gets the delay of today. */
async function renewContract(t, pos) {
  const madeAt = now();
  const delaySecs = longExitDelaySecs({ endsAt: t.endsAt, madeAt, exitDelaySecs: EXIT });
  checkRenewedDelay(delaySecs, { endsAt: t.endsAt, exitDelaySecs: EXIT, nowSecs: madeAt });
  const next = { ...t, renewed: true, delaySecs };
  const script = scriptOf(next, delaySecs);
  const value = pos.totalCollateralSats;
  const old = scriptOf(t, t.delaySecs);
  const input = { txid: pos.vtxoTxid, vout: pos.vtxoVout, value, tapTreeHex: old.tapTreeHex, leafScriptHex: hex.encode(old.settleClosure.script) };
  const coin = await coinAt(old.pkHex, pos.vtxoTxid);
  const fee = estimateRenewIntentFeeSats(info, coin, [], [{ scriptHex: script.pkHex, amount: value }]);
  const outputs = [{ scriptHex: script.pkHex, amount: value - fee }];
  const treeKey = await newTreeKey();
  const cosigners = [treeKey.pubHex];
  const parties = [keyOf("user"), keyOf("lp")];
  const signAll = (tx) => {
    for (const k of parties) attachSigs(tx, k.pubXOnly, signScriptInputs(tx, k), "signer");
    return psbtB64(tx);
  };
  const intent = buildBatchIntent({ inputs: [input], outputs, cosigners, expireAt: now() + 600, feeSats: fee });
  const proof = signAll(intent.proof);
  let started, failed;
  const intentId = new Promise((res, rej) => ((started = res), (failed = rej)));
  let outpoint;
  const done = followBatch({
    arkProvider, info, inputs: [input], outputs, treeKey, cosigners, intentId, confirm: true,
    onCoin: async (op) => {
      outpoint = op;
      // kept before the old coin is given up: a crash here must not lose the new one
      save({ renewedR: { ...next, value: value - fee, outpoint: op } });
    },
    onForfeit: async ([forfeit]) => arkProvider.submitSignedForfeitTxs([signAll(forfeit)]),
  });
  done.catch(() => {});
  try {
    started(await arkProvider.registerIntent({ message: intent.message, proof }));
  } catch (e) {
    failed(e);
    throw e;
  }
  const { commitmentTxid } = await done;
  await coinAt(script.pkHex, outpoint.split(":")[0]);
  save({ renewDone: true });
  return `batch ${commitmentTxid}, new coin ${outpoint}, fee ${fee}; delay ${t.delaySecs} -> ${delaySecs} s, ${old.pkHex === script.pkHex ? "SAME" : "new"} script`;
}

// ---------------------------------------------------------------- wallets

const memoryStorage = () => ({ walletRepository: new InMemoryWalletRepository(), contractRepository: new InMemoryContractRepository() });
const walletOf = (name) =>
  Wallet.create({ identity: identity(name), arkProvider, indexerProvider: indexer, onchainProvider: onchain, settlementConfig: false, storage: memoryStorage() });
const feeWallet = () => OnchainWallet.create(identity("fees"), "mutinynet", onchain);
const confirmed = async (address) => (await retry(() => onchain.getCoins(address))).filter((c) => c.status.confirmed);
const spotPrice = () =>
  retry(async () => {
    const usd = Number((await (await fetch("https://api.coinbase.com/v2/prices/BTC-USD/spot")).json()).data.amount);
    if (!(usd > 0)) throw new Error("no price");
    return usd;
  });

/**
 * Fee child for one unroll step. The SDK's own bumper pays the chain's fee estimate and keeps
 * 546 sats of change; this one pays FEE_RATE and makes do with taproot dust, or none at all.
 */
function thriftyBumper(wallet) {
  return {
    async bumpP2A(parent) {
      let coins = [];
      for (let i = 0; i < 40 && !coins.length; i++) {
        coins = (await confirmed(wallet.address)).sort((a, b) => b.value - a.value);
        if (!coins.length) await sleep(10_000); // the change of the previous step
      }
      const index = [...Array(parent.outputsLength).keys()].find((i) => hex.encode(parent.getOutput(i).script) === hex.encode(P2A.script));
      const used = [];
      let total = 0;
      let fee = Infinity;
      for (const coin of coins) {
        used.push(coin);
        total += coin.value;
        fee = Math.ceil(FEE_RATE * (parent.vsize + 95 + 58 * used.length));
        if (total >= fee + 330) break;
      }
      if (total < fee) throw new Error(`fee wallet ${wallet.address} is short: ${total} < ${fee}`);
      const child = new btc.Transaction({ version: 3, allowUnknownOutputs: true, allowUnknownInputs: true, allowLegacyWitnessUtxo: true });
      child.addInput({ txid: parent.id, index, witnessUtxo: { script: P2A.script, amount: parent.getOutput(index).amount } });
      const { script, tapInternalKey } = wallet.onchainP2TR;
      for (const c of used) child.addInput({ txid: c.txid, index: c.vout, witnessUtxo: { script, amount: BigInt(c.value) }, tapInternalKey });
      if (total - fee >= 330) child.addOutputAddress(wallet.address, BigInt(total - fee), btc.TEST_NETWORK);
      else child.addOutput({ script: btc.Script.encode(["RETURN"]), amount: 0n });
      for (let i = 1; i <= used.length; i++) {
        child.signIdx(keyOf("fees").privBytes, i);
        child.finalizeIdx(i);
      }
      await onchain.broadcastTransaction(parent.hex, child.hex);
      return [parent.hex, child.hex];
    },
  };
}

// ---------------------------------------------------------------- stages

/** What can be checked without coins: the contracts, and that the server and the Nostracles answer. */
async function dry() {
  const spot = await spotPrice();
  for (const side of ["long", "short"]) {
    for (const live of [true, false]) {
      const t = terms(`dry-${side}`, { side, live, lockSecs: ONCHAIN_LOCK_SECS, spot });
      const pos = positionOf(t, { txid: hex.encode(crypto.randomBytes(32)), vout: 0, value: COIN_SATS });
      say(`contract with a ${side} user and ${live ? "live" : "test"} oracles: manifest v${pos.disputeManifest.manifest_version} passes the app's check, long waits ${t.delaySecs} s`);
      if (live) {
        // the coin does not exist: the Nostracles must answer, and refuse for that reason
        const res = await requestSlot(pos, shortOf(pos), nextBlindSlotEpoch(now(), 600), "ark");
        say(`  the Nostracles: ${res.locks.length} locks; ${res.errors.join("; ")}`);
      } else {
        for (const key of [longOf(pos), shortOf(pos)]) {
          const role = key.pubHex === longOf(pos).pubHex ? "long" : "short";
          const err = await settleOwn(pos, key, spot).then(() => "accepted?!", (e) => e.message);
          say(`  offchain by the ${role}: the server says: ${String(err).slice(0, 160)}`);
          const tx = await l1Payout(pos, key, { slot: now(), spot, proofs: [] });
          const raw = btc.Transaction.fromRaw(hex.decode(tx), { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });
          const sent = await broadcast(tx).then(() => "accepted?!", (e) => e.message);
          say(`  onchain by the ${role}: ${raw.vsize} vB, sequence ${raw.getInput(0).sequence}, the chain says: ${String(sent).slice(0, 120)}`);
        }
      }
    }
  }
}

async function fund() {
  const fees = await feeWallet();
  const [offchain, unrolled] = [await walletOf("offchain"), await walletOf("unrolled")];
  const [forOffchain, forUnrolled] = [3 * COIN_SATS, 3 * COIN_SATS];
  if (!load().boarded) {
    say(`send ${ASK_SATS} Mutinynet sats to  ${fees.address}`);
    while ((await confirmed(fees.address)).reduce((s, c) => s + c.value, 0) < ASK_SATS - 2_000) await sleep(15_000);
    save({ boarded: await fees.send({ address: await offchain.getBoardingAddress(), amount: forOffchain + forUnrolled, feeRate: 1.1 }) });
    say(`boarding with ${load().boarded}`);
  }
  if (!load().settled) {
    const mine = async () => (await retry(() => offchain.getBoardingUtxos())).filter((u) => u.txid === load().boarded && u.status.confirmed);
    let inputs;
    while (!(inputs = await mine()).length) await sleep(10_000);
    // two coins of their own, so that the unroll does not touch the coins that stay offchain
    const outputs = [
      { address: await offchain.getAddress(), amount: BigInt(forOffchain) },
      { address: await unrolled.getAddress(), amount: BigInt(forUnrolled) },
    ];
    save({ settled: await offchain.settle({ inputs, outputs }) });
  }
  say(`funded: batch ${load().settled}`);
}

/** Pay a set of contracts in one transaction, from a wallet that holds exactly their sum. */
async function openAll(walletName, stateKey, list) {
  if (load()[stateKey]) return load()[stateKey];
  // saved before the payment: with the terms, a run that stopped right after it finds its coins again
  const before = load()[`${stateKey}-planned`];
  const paid = before && (await coinsAt(scriptOf(before[0], before[0].delaySecs).pkHex))[0];
  const planned = paid ? before : list;
  save({ [`${stateKey}-planned`]: planned });
  const scripts = planned.map((t) => scriptOf(t, t.delaySecs));
  let txid = paid?.txid;
  if (!txid) {
    const wallet = await walletOf(walletName);
    for (let i = 0; (await wallet.getSpendableVtxos()).length === 0; i++) {
      if (i > 40) throw new Error(`the ${walletName} wallet has no coin: run "fund" first`);
      await sleep(3_000);
    }
    const address = (c) => new ArkAddress(serverXOnly, c.vtxoScript.tweakedPublicKey, "tark").encode();
    txid = await wallet.send(...scripts.map((c) => ({ address: address(c), amount: COIN_SATS })));
  }
  const coins = {};
  for (const [i, t] of planned.entries()) {
    const coin = await coinAt(scripts[i].pkHex, txid, Object.values(coins).map((p) => p.disputeManifest.vtxo_outpoint));
    coins[t.name] = positionOf(t, { txid, vout: coin.vout, value: Number(coin.value) });
    say(`contract ${t.name}: ${txid}:${coin.vout}, ${t.side} user, ${t.live ? "live" : "test"} oracles, locked until ${iso(t.endsAt)}, onchain delay ${t.delaySecs} s`);
  }
  save({ [stateKey]: { terms: Object.fromEntries(planned.map((t) => [t.name, t])), pos: coins } });
  return load()[stateKey];
}

/** B: the user is long and the LP short, live Nostracles. The long is refused, the short leaves. */
async function flowB({ pos: { B } }) {
  await longAsksEarly("B1 live Nostracles refuse the long (the user) a slot before the end", B, "ark");
  await once("B2 the short (the LP) leaves offchain before the end, live Nostracles", (t) => accepted(t, () => settleLive(B, shortOf(B))));
}

/** C: the LP is long, live Nostracles. Refused before the end, settled after it. */
async function flowC({ pos: { C } }) {
  await longAsksEarly("C1 live Nostracles refuse the long (the LP) a slot before the end", C, "ark");
  await once("C2 the long (the LP) leaves offchain after the end, live Nostracles", async (t) => {
    await until(C.disputeManifest.ends_at + 5);
    return accepted(t, () => settleLive(C, longOf(C)));
  });
}

/** R: test oracles that sign everything, so only the Arkade server can stop the long. With a renewal. */
async function flowR({ terms: { R: t }, pos: { R } }, spot) {
  const LOCKED = /FORFEIT_CLOSURE_LOCKED|closure is locked|locked/i;
  if (!load().renewDone) {
    await once("R1 the server refuses the long before the end, though two oracles signed", (name) => refused(name, LOCKED, () => settleOwn(R, longOf(R), spot)));
    await until(t.openedAt + RENEW_AFTER_SECS);
    await once("R2 a batch renews the locked coin into the script with the shorter delay", (name) => accepted(name, () => renewContract(t, R)));
  }
  const next = load().renewedR;
  if (!load().renewDone || !next) return say("R: no renewed coin, the tests on it did not run");
  const [txid, vout] = next.outpoint.split(":");
  const pos = positionOf(next, { txid, vout: Number(vout), value: next.value });
  if (now() < t.endsAt - 60) {
    await once("R3 the server refuses the long on the renewed coin too", (name) => refused(name, LOCKED, () => settleOwn(pos, longOf(pos), spot)));
  }
  await once("R4 the long leaves the renewed coin after the end", async (name) => {
    await untilMtp(t.endsAt + 5);
    return accepted(name, () => retry(() => settleOwn(pos, longOf(pos), spot), 4));
  });
}

/** U, V, W: three outputs of one transaction, so one unroll puts them all onchain. */
async function flowOnchain({ pos: { U, V, W } }, spot) {
  await once("U1 the coins go onchain without a signature of long or short", (t) =>
    accepted(t, async () => {
      const bumper = thriftyBumper(await feeWallet());
      for (let i = 0; ; i++) {
        try {
          const session = await Unroll.Session.create({ txid: U.vtxoTxid, vout: U.vtxoVout }, bumper, onchain, indexer);
          for await (const step of session) {
            say(`unroll: ${step.type} ${step.txid || step.vtxoTxid || step.tx?.id || ""}`);
            await step.do();
          }
          break;
        } catch (e) {
          if (i >= 5) throw e;
          say(`unroll: ${String(e?.message || e).slice(0, 200)}; again in 30 s`);
          await sleep(30_000);
        }
      }
      return U.vtxoTxid;
    })
  );
  if (!passed("U1 the coins go onchain without a signature of long or short")) return say("not onchain: the onchain tests did not run");
  let st;
  while (!(st = await esplora(`/tx/${U.vtxoTxid}/status`)).confirmed) await sleep(10_000);
  const made = st.block_time;
  const [long, own] = [longOf(U), U.disputeManifest.long_exit_delay_secs];
  const longSpend = (delaySecs) => async () => broadcast(await l1Payout(U, long, { slot: now(), spot, proofs: [], delaySecs }));
  say(`onchain since ${iso(made)}: the short can leave from ${iso(made + EXIT)}, the long from ${iso(made + own)} (chain time)`);

  // only now: for a coin that is not onchain they refuse any onchain exit
  await longAsksEarly("W1 live Nostracles refuse the long an onchain slot before the end", W, "l1");
  const early = async () => (await mtp()) < made + own - 60;
  if (await early()) await once("U2 Bitcoin refuses the long right after the unroll, though two oracles signed", (t) => refused(t, /non-BIP68-final/, longSpend()));
  await untilMtp(made + EXIT + 60);
  if (await early()) {
    await once("U3 Bitcoin refuses the long when the short's delay has passed but not its own", (t) => refused(t, /non-BIP68-final/, longSpend()));
    await once("U4 Bitcoin refuses the long with the short's delay in the transaction", (t) => refused(t, /Locktime requirement not satisfied/i, longSpend(EXIT)));
  }
  await Promise.all([
    once("V1 the short (the LP) leaves onchain before the long can, live Nostracles", (t) => accepted(t, () => exitLive(V, shortOf(V)))),
    (async () => {
      await untilMtp(Math.max(made + own, U.disputeManifest.ends_at) + 60);
      await once("U5 the long leaves onchain after its own delay", (t) => accepted(t, longSpend()));
      await once("W2 the long leaves onchain after its own delay, live Nostracles", (t) => accepted(t, () => exitLive(W, longOf(W))));
    })(),
  ]);
}

async function run() {
  const spot = await spotPrice();
  // C ends just after a price slot that the long can still ask for: that slot must be refused, the next one not
  const slot = nextBlindSlotEpoch(now(), 600, 180);
  const [off, on] = await Promise.all([
    openAll("offchain", "offchainCoins", [
      terms("B", { side: "long", live: true, lockSecs: RENEW_LOCK_SECS, spot }),
      terms("C", { side: "short", live: true, endsAt: slot + 60, spot }),
      terms("R", { side: "long", live: false, lockSecs: RENEW_LOCK_SECS, spot }),
    ]),
    openAll("unrolled", "unrolledCoins", [
      terms("U", { side: "long", live: false, lockSecs: ONCHAIN_LOCK_SECS, spot }),
      terms("V", { side: "long", live: true, lockSecs: ONCHAIN_LOCK_SECS, spot }),
      terms("W", { side: "long", live: true, lockSecs: ONCHAIN_LOCK_SECS, spot }),
    ]),
  ]);
  const flows = { B: flowB(off), C: flowC(off), R: flowR(off, spot), onchain: flowOnchain(on, spot) };
  for (const [name, flow] of Object.entries(flows)) flow.catch((e) => say(`flow ${name} stopped: ${e?.stack || e}`));
  await Promise.allSettled(Object.values(flows));
  summary();
}

const TESTS = ["B1", "B2", "C1", "C2", "R1", "R2", "R3", "R4", "U1", "U2", "U3", "U4", "U5", "V1", "W1", "W2"];
function summary() {
  const rows = fs.existsSync(RESULTS) ? fs.readFileSync(RESULTS, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  let good = 0;
  for (const id of TESTS) {
    const mine = rows.filter((r) => r.test.startsWith(`${id} `));
    const best = mine.find((r) => r.ok) || mine.at(-1);
    if (best?.ok) good++;
    console.log(`${best ? (best.ok ? "PASS" : "FAIL") : "----"}  ${best ? `${best.test}: ${best.outcome}` : `${id} did not run`}`);
  }
  console.log(`${good} of ${TESTS.length} passed${good === TESTS.length ? "" : ": do NOT switch MANIFEST_V9 on"}`);
}

const stages = { dry, fund, run, summary };
const wanted = process.argv.slice(2);
if (!wanted.length || wanted.some((s) => !stages[s])) {
  console.error(`usage: node run.mjs ${Object.keys(stages).join(" | ")}`);
  process.exit(1);
}
for (const s of wanted) await stages[s]();
for (const p of peers.values()) p.close();
await sleep(1_000); // let the sockets close: Node on Windows aborts otherwise
process.exit(0);
