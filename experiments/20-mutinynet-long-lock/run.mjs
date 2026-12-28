/**
 * Experiment 20: can the long side of a contract be locked until `endsAt`, with the short side
 * free to leave at any time? LIVE on https://mutinynet.arkade.sh.
 *
 * The contract (contract.mjs) has the leaves of a v8 contract with one change on the long's side:
 *   offchain: CLTVMultisig(endsAt; long, o_i, o_j, server)
 *   onchain : CSVMultisig(delay = endsAt - creation; long, o_i, o_j)
 * and, for an exact end date onchain, a "release" transaction that long and short sign at the open.
 *
 * Stages: fund, badleaf, offchain, renew, after, unroll, onchain (see README.md).
 * All keys are throwaway test keys in data/ (gitignored).
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  Wallet, SingleKey, Ramps, OnchainWallet, Unroll, ArkAddress, Transaction,
  RestArkProvider, RestIndexerProvider, EsploraProvider,
  InMemoryWalletRepository, InMemoryContractRepository,
  CSVMultisigTapscript, CLTVMultisigTapscript, buildOffchainTx, toXOnly, P2A,
} from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex, base64 } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
// the renewal goes through the app's own batch code (needs `npm ci` in mvp/web)
import {
  buildBatchIntent, followBatch, signScriptInputs, attachSigs, newTreeKey, psbtB64,
  estimateRenewIntentFeeSats,
} from "../../mvp/web/src/renew.js";
import { buildContract, csvDelayFor } from "./contract.mjs";

const ARK_URL = "https://mutinynet.arkade.sh";
const ESPLORA_URL = "https://mutinynet.com/api";
const DATA = path.join(import.meta.dirname, "data");
const STATE = path.join(DATA, "state.json");
const RESULTS = path.join(DATA, "results.jsonl");
const OFFCHAIN_LOCK_SECS = 8 * 60;
const ONCHAIN_LOCK_SECS = 75 * 60;
const FEE_RATE = 1.05; // sat/vB for the unroll; Mutinynet's own estimate is several times higher
/** A: refusals, renewal, then the long after the end date. B: the short. U: unrolled. */
const COINS = { A: 470, B: 330, U: 600 };
const L1_FEE = 250n;

fs.mkdirSync(DATA, { recursive: true });
// two stages may run side by side: every write re-reads the file and changes only its own keys
const load = () => (fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, "utf8")) : { keys: {} });
const save = (patch) => fs.writeFileSync(STATE, JSON.stringify(Object.assign(load(), patch), null, 2));
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (t) => new Date(t * 1000).toISOString().slice(11, 19);

function privOf(name) {
  const keys = load().keys;
  if (!keys[name]) {
    keys[name] = hex.encode(crypto.randomBytes(32));
    save({ keys });
  }
  return hex.decode(keys[name]);
}
const identity = (name) => SingleKey.fromPrivateKey(privOf(name));
const pubOf = (name) => toXOnly(schnorr.getPublicKey(privOf(name)));

const arkProvider = new RestArkProvider(ARK_URL);
const indexer = new RestIndexerProvider(ARK_URL);
const onchain = new EsploraProvider(ESPLORA_URL);
const info = await arkProvider.getInfo();
const serverXOnly = toXOnly(hex.decode(info.signerPubkey));
const exitDelay = BigInt(info.unilateralExitDelay);
const checkpointTapscript = CSVMultisigTapscript.decode(hex.decode(info.checkpointTapscript));

const esplora = async (p) => (await fetch(`${ESPLORA_URL}${p}`)).json();
const mtp = async () => (await esplora("/blocks"))[0].mediantime;

async function record(test, expected, outcome, detail = "") {
  const ok = expected === outcome;
  const row = { test, expected, outcome, ok, wall: iso(now()), mtp: iso(await mtp()), detail: String(detail) };
  fs.appendFileSync(RESULTS, JSON.stringify(row) + "\n");
  console.log(`${ok ? "PASS" : "FAIL"}  ${test}: expected ${expected}, got ${outcome} [wall ${row.wall}, mtp ${row.mtp}] ${row.detail.slice(0, 160)}`);
  return ok;
}

async function attempt(test, expected, fn) {
  try {
    const res = await fn();
    return record(test, expected, "accepted", res);
  } catch (e) {
    return record(test, expected, "rejected", e?.message || e);
  }
}

/** The contract with this run's keys. */
function contract({ endsAt, createdAt }, longL1 = "csv") {
  return buildContract({
    long: pubOf("long"), short: pubOf("short"), oracles: ["o1", "o2", "o3"].map(pubOf),
    serverXOnly, exitDelay, endsAt, longL1, createdAt,
  });
}

// test destination only: a bare key, not an address a wallet can spend offchain
const payTo = (name) => new ArkAddress(serverXOnly, pubOf(name), "tark").pkScript;

async function coinAt(pkHex, txid) {
  for (let i = 0; i < 30; i++) {
    const res = await indexer.getVtxos({ scripts: [pkHex], spendableOnly: true });
    const found = res.vtxos?.find((v) => !txid || v.txid === txid);
    if (found) return found;
    await sleep(2_000);
  }
  throw new Error(`no coin at ${pkHex}`);
}

async function sign(tx, names) {
  let t = tx;
  for (const n of names) t = await identity(n).sign(t, [0]);
  return t;
}

/**
 * Spend a contract coin offchain through one leaf. `fakeLockTime` puts another nLockTime in the
 * transaction than the leaf asks for, as a modified client would.
 */
async function spendArk(c, coin, leafName, signers, to, { fakeLockTime } = {}) {
  const original = CLTVMultisigTapscript.is;
  if (fakeLockTime !== undefined) {
    CLTVMultisigTapscript.is = (t) => {
      const yes = original(t);
      if (yes) t.params.absoluteTimelock = BigInt(fakeLockTime);
      return yes;
    };
  }
  let built;
  try {
    built = buildOffchainTx(
      [{ txid: coin.txid, vout: coin.vout, value: Number(coin.value), tapLeafScript: c.leaf(leafName), tapTree: c.vtxoScript.encode() }],
      [{ script: payTo(to), amount: BigInt(coin.value) }],
      checkpointTapscript
    );
  } finally {
    CLTVMultisigTapscript.is = original;
  }
  const arkTx = await sign(built.arkTx, signers);
  const sub = await arkProvider.submitTx(base64.encode(arkTx.toPSBT()), built.checkpoints.map((cp) => base64.encode(cp.toPSBT())));
  const signed = [];
  for (const cp of sub.signedCheckpointTxs) {
    const t = await sign(Transaction.fromPSBT(base64.decode(cp)), signers);
    signed.push(base64.encode(t.toPSBT()));
  }
  await arkProvider.finalizeTx(sub.arkTxid, signed);
  return sub.arkTxid;
}

function memoryStorage() {
  return { walletRepository: new InMemoryWalletRepository(), contractRepository: new InMemoryContractRepository() };
}

const funderWallet = () =>
  Wallet.create({ identity: identity("funder"), arkProvider, indexerProvider: indexer, onchainProvider: onchain, settlementConfig: false, storage: memoryStorage() });

const bumperWallet = () => OnchainWallet.create(identity("bumper"), "mutinynet", onchain);

async function newCoin(funder, value, lockSecs, longL1 = "csv") {
  const createdAt = now();
  const endsAt = createdAt + lockSecs;
  const c = contract({ endsAt, createdAt }, longL1);
  const txid = await funder.send({ address: c.address, amount: value });
  const coin = await coinAt(c.pkHex, txid);
  console.log(`coin ${coin.txid}:${coin.vout} (${coin.value} sats) locked until ${iso(endsAt)}`);
  return { txid: coin.txid, vout: coin.vout, value: Number(coin.value), endsAt, createdAt };
}

async function fund() {
  const funder = await funderWallet();
  const bumper = await bumperWallet();
  if (!load().onboarded) {
    const boarding = await funder.getBoardingAddress();
    console.log(`send Mutinynet signet sats to both:\n  ${boarding}  (at least 3000, for the coins)\n  ${bumper.address}  (at least 8000, for unroll fees: one step per transaction in the coin chain)`);
    while (!(await onchain.getCoins(boarding)).some((u) => u.status.confirmed)) await sleep(15_000);
    save({ onboarded: await new Ramps(funder).onboard(info.fees) });
    await sleep(3_000);
  }
  const coins = load().coins || {};
  for (const [name, value] of Object.entries(COINS)) {
    if (coins[name]) continue;
    coins[name] = await newCoin(funder, value, name === "U" ? ONCHAIN_LOCK_SECS : OFFCHAIN_LOCK_SECS);
    save({ coins });
  }
  if (!load().releaseTx) {
    // signed by long and short at the open: the coin may leave the lock at exactly endsAt, also onchain
    const u = coins.U;
    save({ releaseTx: l1Spend(contract(u), u, "exit", ["long", "short"], { lockTime: u.endsAt }).hex });
  }
}

/** A leaf the server does not accept (a timelock inside a condition) locks the whole coin offchain. */
async function badleaf() {
  let { bad } = load();
  if (!bad) {
    bad = await newCoin(await funderWallet(), 330, OFFCHAIN_LOCK_SECS, "cond-drop");
    save({ bad });
  }
  const c = contract(bad, "cond-drop");
  await attempt("bad leaf: long and short together cannot spend offchain either", "rejected", () => spendArk(c, bad, "settle", ["long", "short"], "short"));
}

async function offchain() {
  const { A, B } = load().coins;
  const c = contract(A);
  const longSigners = ["long", "o1", "o2"];
  if (now() > A.endsAt - 90) return console.log("too late for the tests before the end date");
  await attempt("offchain: long before end date, honest nLockTime", "rejected", () => spendArk(c, A, "longArk", longSigners, "long"));
  await attempt("offchain: long before end date, forged nLockTime in the past", "rejected", () => spendArk(c, A, "longArk", longSigners, "long", { fakeLockTime: now() - 3600 }));
  await attempt("offchain: long before end date, forged nLockTime zero", "rejected", () => spendArk(c, A, "longArk", longSigners, "long", { fakeLockTime: 0 }));
  await attempt("offchain: long alone on the settle leaf (no short signature)", "rejected", () => spendArk(c, A, "settle", ["long"], "long"));
  await attempt("offchain: short with 2 oracles before end date", "accepted", () => spendArk(contract(B), B, "shortArk", ["short", "o1", "o2"], "short"));
}

/** A batch renewal of the contract coin, long and short both signing, into the same contract. */
async function renew() {
  const { A } = load().coins;
  const c = contract(A);
  let { renewed } = load();
  if (!renewed) {
    const coin = await coinAt(c.pkHex, A.txid);
    const scriptHex = c.pkHex;
    const input = {
      txid: A.txid, vout: A.vout, value: A.value,
      tapTreeHex: hex.encode(c.vtxoScript.encode()),
      leafScriptHex: hex.encode(c.leaves.settle.script),
    };
    const fee = estimateRenewIntentFeeSats(info, coin, [], [{ scriptHex, amount: A.value }]);
    const outputs = [{ scriptHex, amount: A.value - fee }];
    const treeKey = await newTreeKey();
    const cosigners = [treeKey.pubHex];
    const intent = buildBatchIntent({ inputs: [input], outputs, cosigners, expireAt: now() + 600, feeSats: fee });
    const keys = ["long", "short"].map((n) => ({ privHex: hex.encode(privOf(n)), pubXOnly: pubOf(n) }));
    for (const k of keys) attachSigs(intent.proof, k.pubXOnly, signScriptInputs(intent.proof, k), "signer");
    let resolveId, rejectId;
    const intentId = new Promise((res, rej) => ((resolveId = res), (rejectId = rej)));
    let outpoint;
    const done = followBatch({
      arkProvider, info, inputs: [input], outputs, treeKey, cosigners, intentId, confirm: true,
      onCoin: async (op) => { outpoint = op; },
      onForfeit: async ([forfeit]) => {
        for (const k of keys) attachSigs(forfeit, k.pubXOnly, signScriptInputs(forfeit, k), "signer");
        await arkProvider.submitSignedForfeitTxs([psbtB64(forfeit)]);
      },
    });
    try {
      resolveId(await arkProvider.registerIntent({ message: intent.message, proof: psbtB64(intent.proof) }));
    } catch (e) {
      rejectId(e);
      throw e;
    }
    const { commitmentTxid } = await done;
    const [txid, vout] = outpoint.split(":");
    renewed = { txid, vout: Number(vout || 0), value: A.value - fee, endsAt: A.endsAt, createdAt: A.createdAt, commitment: commitmentTxid };
    save({ renewed });
    await sleep(3_000);
    await coinAt(c.pkHex, txid);
    await record("renewal: a batch accepts the contract with the new leaves", "accepted", "accepted", `batch ${commitmentTxid}, new coin ${txid}, fee ${fee}`);
  }
  if (now() < renewed.endsAt - 30) {
    await attempt("renewed coin: long before end date", "rejected", () => spendArk(c, renewed, "longArk", ["long", "o1", "o2"], "long"));
  }
}

async function after() {
  const { renewed, coins } = load();
  const coin = renewed || coins.A;
  const c = contract(coin);
  while (now() < coin.endsAt + 5) await sleep(5_000);
  // the chain's median time lags the wall clock: try until accepted and record when
  for (let i = 0; i < 40; i++) {
    try {
      const txid = await spendArk(c, coin, "longArk", ["long", "o1", "o2"], "long");
      return record("offchain: long after end date", "accepted", "accepted", `${txid}; accepted ${now() - coin.endsAt}s after the end date`);
    } catch (e) {
      if (i === 0) await record("offchain: long right after end date, median time still behind", "rejected", "rejected", e?.message || e);
      await sleep(20_000);
    }
  }
  return record("offchain: long after end date", "accepted", "rejected", "still rejected after 13 minutes");
}

/**
 * Fee child for one unroll step. The SDK's own bumper pays the chain's fee estimate and keeps
 * 546 sats of change; this one pays FEE_RATE and makes do with taproot dust, or none at all.
 */
function thriftyBumper(wallet) {
  return {
    async bumpP2A(parent) {
      const coins = (await onchain.getCoins(wallet.address)).filter((c) => c.status.confirmed).sort((a, b) => b.value - a.value);
      const index = [...Array(parent.outputsLength).keys()].find((i) => hex.encode(parent.getOutput(i).script) === hex.encode(P2A.script));
      const used = [];
      let total = 0;
      let fee;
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
      const key = privOf("bumper");
      for (let i = 1; i <= used.length; i++) {
        child.signIdx(key, i);
        child.finalizeIdx(i);
      }
      await onchain.broadcastTransaction(parent.hex, child.hex);
      return [parent.hex, child.hex];
    },
  };
}

async function unroll() {
  const bumper = thriftyBumper(await bumperWallet());
  const { coins, bad } = load();
  // the bad coin proves that a coin refused offchain still leaves through the short's onchain leaf
  for (const [name, coin] of Object.entries({ U: coins.U, bad })) {
    if (load().unrolled?.[name]) continue;
    const session = await Unroll.Session.create({ txid: coin.txid, vout: coin.vout }, bumper, onchain, indexer);
    for await (const step of session) {
      console.log(`unroll ${name}: step ${step.type} ${step.txid || step.vtxoTxid || step.tx?.id || ""}`);
      await step.do();
    }
    let st;
    while (!(st = await esplora(`/tx/${coin.txid}/status`)).confirmed) await sleep(10_000);
    save({ unrolled: { ...load().unrolled, [name]: { height: st.block_height, time: st.block_time } } });
    await record(`unroll ${name}: coin onchain without a signature of long or short`, "accepted", "accepted", `${coin.txid} at height ${st.block_height}`);
  }
}

/** A script-path spend of an unrolled coin, to the first signer's key. */
function l1Spend(c, coin, leafName, signers, { lockTime = 0, delaySecs = exitDelay } = {}) {
  const [controlBlock, scriptWithVersion] = c.leaf(leafName);
  const script = scriptWithVersion.subarray(0, -1);
  const tx = new btc.Transaction({ version: 2, lockTime, allowUnknownOutputs: true, disableScriptCheck: true });
  const sequence = 0x00400000 | Number(BigInt(delaySecs) / 512n);
  tx.addInput({ txid: coin.txid, index: coin.vout, sequence, witnessUtxo: { script: c.vtxoScript.pkScript, amount: BigInt(coin.value) } });
  tx.addOutput({ script: btc.p2tr(pubOf(signers[0]), undefined, btc.TEST_NETWORK).script, amount: BigInt(coin.value) - L1_FEE });
  const msg = tx.preimageWitnessV1(0, [c.vtxoScript.pkScript], btc.SigHash.DEFAULT, [BigInt(coin.value)], -1, script, 0xc0);
  // <pk1> CHECKSIGVERIFY ... <pkN> CHECKSIG: the last key's signature goes first in the witness
  const sigs = signers.map((n) => schnorr.sign(msg, privOf(n))).reverse();
  tx.updateInput(0, { finalScriptWitness: [...sigs, script, btc.TaprootControlBlock.encode(controlBlock)] }, true);
  return tx;
}

async function broadcast(txHex) {
  const res = await fetch(`${ESPLORA_URL}/tx`, { method: "POST", body: txHex });
  const body = await res.text();
  if (!res.ok) throw new Error(body);
  return body.trim();
}

async function onchainStage() {
  const { coins: { U }, bad, unrolled, releaseTx } = load();
  const signers = ["long", "o1", "o2"];
  const longDelay = csvDelayFor(U.endsAt - U.createdAt, exitDelay);
  const cu = contract(U);
  const spendU = (delaySecs) => () => broadcast(l1Spend(cu, U, "longL1", signers, { delaySecs }).hex);
  const release = () => broadcast(releaseTx);
  const until = async (t) => {
    while ((await mtp()) <= t) await sleep(30_000);
  };

  if ((await mtp()) < U.endsAt - 60) {
    await attempt("onchain: long right after the unroll, before end date", "rejected", spendU(longDelay));
    await attempt("onchain: release transaction before end date", "rejected", release);
  } else {
    console.log("unrolled after the end date: the tests before the end date did not run");
  }

  if (!load().badSpent) {
    await until(unrolled.bad.time + Number(exitDelay) + 120);
    await attempt("onchain: short with 2 oracles after the exit delay (coin refused offchain)", "accepted", () => broadcast(l1Spend(contract(bad, "cond-drop"), bad, "shortL1", ["short", "o1", "o2"]).hex));
    save({ badSpent: true });
  }

  // the exit delay has passed for every leaf; the long's own delay has not
  await until(Math.max(unrolled.U.time + Number(exitDelay) + 120, U.endsAt + 30));
  if ((await mtp()) < unrolled.U.time + Number(longDelay) - 120) {
    await attempt("onchain: long after the end date, within its own delay", "rejected", spendU(longDelay));
    await attempt("onchain: long with a forged shorter sequence", "rejected", spendU(exitDelay));
  }
  await attempt("onchain: release transaction after end date", "accepted", release);
}

const stages = { fund, badleaf, offchain, renew, after, unroll, onchain: onchainStage };
const wanted = process.argv.slice(2);
if (!wanted.length || wanted.some((s) => !stages[s])) {
  console.error(`usage: node run.mjs ${Object.keys(stages).join(" | ")}`);
  process.exit(1);
}
for (const s of wanted) {
  console.log(`== ${s} (${iso(now())})`);
  await stages[s]();
}
process.exit(0);
