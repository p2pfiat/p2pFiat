// Renewing a contract coin: the real wallet code and the real LP against an Arkade operator that
// is simulated here, with real tree transactions, MuSig2 signatures and forfeit checks.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => mem.get(k) ?? null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

import * as sdk from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import * as musig2 from "@scure/btc-signer/musig2.js";
import { tapLeafHash } from "@scure/btc-signer/payment.js";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex, base64 } from "@scure/base";
import { keyFromHex, randomEvenKey, schnorrSign, attachTapscriptSig, tapscriptSighash } from "../src/crypto.mjs";
import { buildDlcContractScript, buildDisputeManifest, buildDefaultArkScript } from "../src/contract.mjs";
import { createLpServer } from "../src/lp.mjs";
import { watchtowerBountyTerms, manifestSigValid, payoutScriptHex } from "../web/src/contract-check.js";
import { bountyScriptOf } from "../web/src/watchtower-bounty.js";
import {
  autoRenewal,
  MAX_BATCH_AT_OPEN_FEE_BPS,
  RENEW_RETRY_MS,
  estimateRenewIntentFeeSats,
  leafHasPubkey,
  mayRetryRenew,
  renewBlocked,
  renewDue,
  validateRenewFeePayer,
} from "../web/src/renew.js";
import { recordPositions } from "../web/src/activity.js";
import { contractKeyState, setServerKeys } from "../web/src/server-key.js";
import { longLockOf } from "../web/src/long-lock.js";
import * as W from "../web/src/wallet.js";

const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);

test("when a contract coin is renewed", () => {
  const at = (days) => new Date((NOW + days * DAY) * 1000);
  assert.equal(renewDue(at(4.9), 0, NOW), true);
  assert.equal(renewDue(at(5.1), 0, NOW), false);
  assert.equal(renewDue(at(-0.1), 99, NOW), false);
  assert.equal(renewDue(undefined, 99, NOW), false);
  // a long exit: as soon as it is free, not before
  assert.equal(renewDue(at(5.9), 5, NOW), true);
  assert.equal(renewDue(at(5.9), 4, NOW), true);
  assert.equal(renewDue(at(5.9), 3, NOW), false, "the watchtower can do three steps");
  assert.equal(renewDue(at(6.1), 99, NOW), false);
  assert.equal(renewDue(at(5.9), undefined, NOW), false);
  const coin = { value: 5000, expiresAt: at(2) };
  assert.equal(renewBlocked(coin, 5000, NOW), null);
  assert.match(renewBlocked(null, 5000, NOW), /not on Arkade/);
  assert.match(renewBlocked({ ...coin, isSpent: true }, 5000, NOW), /spent/);
  assert.match(renewBlocked({ ...coin, isUnrolled: true }, 5000, NOW), /onchain/);
  assert.equal(renewBlocked({ ...coin, isSwept: true }, 5000, NOW), null, "recovered");
  assert.equal(renewBlocked({ ...coin, isSwept: true, expiresAt: at(-3) }, 5000, NOW), null);
  assert.equal(renewBlocked({ ...coin, isSwept: true, expiresAt: at(6.5) }, 5000, NOW), null, "free, however fresh");
  assert.match(renewBlocked({ ...coin, isSwept: true, isUnrolled: true }, 5000, NOW), /onchain/);
  assert.match(renewBlocked({ ...coin, isSwept: true, isSpent: true }, 5000, NOW), /spent/);
  assert.match(renewBlocked({ ...coin, isSwept: true }, 5001, NOW), /value/);
  assert.match(renewBlocked({ ...coin, expiresAt: at(-1) }, 5000, NOW), /expired/);
  assert.match(renewBlocked({ ...coin, expiresAt: at(6.5) }, 5000, NOW), /free/);
  assert.match(renewBlocked(coin, 5001, NOW), /value/);
  assert.equal(mayRetryRenew({}, "p"), true);
  const tries = { a: { at: 1 }, b: { at: 1000 } };
  assert.equal(mayRetryRenew(tries, "p", 1000 + RENEW_RETRY_MS - 1), false);
  assert.equal(mayRetryRenew(tries, "p", 1000 + RENEW_RETRY_MS), true);
  // a failure Arkade never saw holds back only its own position
  const early = { a: { at: 1000, early: true } };
  assert.equal(mayRetryRenew(early, "p", 1001), true);
  assert.equal(mayRetryRenew(early, "a", 1001), false);
  assert.equal(mayRetryRenew(early, "a", 1000 + RENEW_RETRY_MS), true);
});

test("a renewal is not logged as a lock or a roll", () => {
  const log = {};
  const p = { positionId: "p", status: "open", vtxoTxid: "aa".repeat(32), openedAt: NOW, openSpotUsd: 90_000 };
  recordPositions(log, { p });
  const q = { ...p, prevVtxoTxid: p.vtxoTxid, vtxoTxid: "bb".repeat(32), renewedTxid: "bb".repeat(32), renewedAt: NOW + 5 };
  recordPositions(log, { p: q });
  assert.equal(log["aa".repeat(32)].kind, "open");
  assert.equal(log["bb".repeat(32)].kind, "renew");
  recordPositions(log, { p: { ...q, prevVtxoTxid: q.vtxoTxid, vtxoTxid: "cc".repeat(32), rollCount: 1, lastRolledAt: NOW + 9 } });
  assert.equal(log["bb".repeat(32)].kind, "renew");
  assert.equal(log["cc".repeat(32)].kind, "roll");
});

// ---------------------------------------------------------------- the simulated operator
const server = randomEvenKey();
const oldServer = randomEvenKey(); // the key Arkade had before; it still signs for it
const sweeper = randomEvenKey();
const INFO = {
  version: "",
  signerPubkey: `02${server.pubHex}`,
  deprecatedSigners: [{ pubkey: `02${oldServer.pubHex}`, cutoffDate: "0" }],
  forfeitPubkey: `02${sweeper.pubHex}`,
  forfeitAddress: btc.p2wpkh(hex.decode(`02${sweeper.pubHex}`), btc.TEST_NETWORK).address,
  checkpointTapscript: hex.encode(
    sdk.CSVMultisigTapscript.encode({ timelock: { type: "seconds", value: 604_672n }, pubkeys: [sweeper.pubXOnly] }).script
  ),
  network: "mutinynet",
  unilateralExitDelay: "2048",
  boardingExitDelay: "604672",
  dust: "330",
  fees: { intentFee: {}, txFeeRate: "0" },
};
const low = (b) => hex.encode(b);
const decode = (b64) => sdk.Transaction.fromPSBT(base64.decode(b64));

class FakeArk {
  constructor() {
    this.info = INFO;
    this.streams = new Set();
    this.coins = new Map(); // "txid:vout" -> coin
    this.fault = {};
    this.calls = [];
    this.held = new Map();
    this.finalized = [];
  }
  emit(...events) {
    for (const s of this.streams) for (const e of events) s.push(structuredClone(e));
  }
  getInfo = async () => this.info;
  expectedPubsForInput(tx, i) {
    const leaf = tx.getInput(i).tapLeafScript?.[0]?.[1]?.subarray(0, -1);
    return this.parties.filter((k) => leafHasPubkey(leaf, hex.decode(k.pubHex))).map((k) => k.pubHex);
  }
  /** Like arkd: a deprecated key signs until its cutoff, and never after it. */
  signerFor(leaf) {
    if (!leafHasPubkey(leaf, oldServer.pubXOnly)) return server;
    this.refusePastCutoff();
    return oldServer;
  }
  refusePastCutoff() {
    const cutoff = Number(this.info.deprecatedSigners[0].cutoffDate);
    if (cutoff && Date.now() / 1000 > cutoff) throw new Error("INVALID_VTXO_SCRIPT: deprecated key");
  }
  submitTx = async (tx, cks) => {
    const ark = decode(tx);
    for (let i = 0; i < ark.inputsLength; i++) {
      sdk.verifyTapscriptSignatures(ark, i, this.expectedPubsForInput(ark, i));
    }
    const prev = Array.from({ length: ark.inputsLength }, (_, i) => ark.getInput(i).witnessUtxo);
    const prevScripts = prev.map((w) => w.script);
    const prevAmounts = prev.map((w) => w.amount);
    for (let i = 0; i < ark.inputsLength; i++) {
      const leaf = ark.getInput(i).tapLeafScript[0][1].slice(0, -1);
      const sh = tapscriptSighash(ark, i, prevScripts, prevAmounts, leaf);
      const key = this.signerFor(leaf);
      attachTapscriptSig(ark, i, key.pubXOnly, tapLeafHash(leaf), schnorrSign(key, sh));
    }
    const coins = [...this.coins.values()].find((x) => x.txid === low(decode(cks[0]).getInput(0).txid));
    coins.isSpent = true;
    const made = { txid: ark.id, vout: 0, value: Number(ark.getOutput(0).amount), isSpent: false, expiresAt: coins.expiresAt };
    // like Arkade: with holdUntilFinalize the new coin exists only once the tx is finalized
    if (this.fault.holdUntilFinalize) this.held.set(ark.id, made);
    else this.coins.set(`${ark.id}:0`, made);
    return {
      arkTxid: ark.id,
      finalArkTx: base64.encode(ark.toPSBT()),
      signedCheckpointTxs: cks.map((b64) => {
        const ck = decode(b64);
        const [, leaf] = ck.getInput(0).tapLeafScript[0];
        const leafScript = leaf.slice(0, -1);
        const w = ck.getInput(0).witnessUtxo;
        const sh = tapscriptSighash(ck, 0, [w.script], [w.amount], leafScript);
        const key = this.signerFor(leafScript);
        attachTapscriptSig(ck, 0, key.pubXOnly, tapLeafHash(leafScript), schnorrSign(key, sh));
        return base64.encode(ck.toPSBT());
      }),
    };
  };
  finalizeTx = async (arkTxid) => {
    this.finalized.push(arkTxid);
    const made = this.held.get(arkTxid);
    if (made) {
      this.held.delete(arkTxid);
      this.coins.set(`${arkTxid}:0`, made);
    }
  };
  getEventStream = (signal) => {
    const queue = [];
    let wake = () => {};
    let closed = false;
    const s = { push: (e) => (queue.push(e), wake()) };
    this.streams.add(s);
    const self = this;
    const stop = () => ((closed = true), self.streams.delete(s), wake());
    signal.addEventListener("abort", stop);
    return (async function* () {
      try {
        while (!closed) {
          while (queue.length) yield queue.shift();
          if (!closed) await new Promise((r) => (wake = r));
        }
      } finally {
        stop();
      }
    })();
  };
  registerIntent = async ({ message, proof }) => {
    this.calls.push("register");
    if (this.fault.register) throw new Error("INVALID_INTENT_PROOF");
    const tx = decode(proof);
    // like arkd: message proof (input 0) and every coin input signed by all keys present in its leaf
    for (let i = 0; i < tx.inputsLength; i++) {
      sdk.verifyTapscriptSignatures(tx, i, this.expectedPubsForInput(tx, i), [], [btc.SigHash.ALL]);
    }
    this.intentInputs = [];
    let totalIn = 0n;
    const coinObjs = [];
    for (let i = 1; i < tx.inputsLength; i++) {
      const inp = tx.getInput(i);
      const outpoint = `${low(inp.txid)}:${inp.index}`;
      const coin = this.coins.get(outpoint);
      assert.ok(coin, `unknown intent input ${outpoint}`);
      const leaf = inp.tapLeafScript?.[0]?.[1]?.subarray(0, -1);
      if (!coin.isSwept && leaf && leafHasPubkey(leaf, oldServer.pubXOnly)) this.refusePastCutoff();
      assert.equal(coin.isSpent, false);
      this.intentInputs.push({ outpoint, value: inp.witnessUtxo.amount });
      coinObjs.push(coin);
      totalIn += inp.witnessUtxo.amount;
    }
    this.old = this.intentInputs[0].outpoint;
    const outs = Array.from({ length: tx.outputsLength }, (_, i) => tx.getOutput(i));
    const totalOut = outs.reduce((s, o) => s + o.amount, 0n);
    const expectedFee = estimateRenewIntentFeeSats(this.info, coinObjs[0], coinObjs.slice(1), outs);
    assert.ok(totalIn - totalOut >= BigInt(expectedFee), `insufficient intent fee: paid ${totalIn - totalOut}, expected >= ${expectedFee}`);
    this.intent = { id: `intent-${Math.random()}`, message, outputs: outs };
    if (!this.fault.noBatch) {
      setTimeout(() => {
        const hash = low(sha256(new TextEncoder().encode(this.intent.id)));
        this.emit({ type: "batch_started", id: "batch-1", intentIdHashes: [hash], batchExpiry: 604_672n });
      }, 10);
    }
    return this.intent.id;
  };
  deleteIntent = async ({ proof }) => {
    const tx = decode(proof);
    for (let i = 0; i < tx.inputsLength; i++) {
      sdk.verifyTapscriptSignatures(tx, i, this.expectedPubsForInput(tx, i), [], [btc.SigHash.ALL]);
    }
    this.calls.push("delete");
  };
  confirmRegistration = async (id) => {
    assert.equal(id, this.intent.id);
    setTimeout(() => this.buildBatch(), 10);
  };
  buildBatch() {
    const op = randomEvenKey();
    const stranger = randomEvenKey();
    const ours = this.intent.message.cosigners_public_keys.map((k) => hex.decode(k));
    const opPub = hex.decode(`02${op.pubHex}`);
    const strangerPub = hex.decode(`02${stranger.pubHex}`);
    const sweep = sdk.CSVMultisigTapscript.encode({ timelock: { type: "seconds", value: 604_672n }, pubkeys: [sweeper.pubXOnly] });
    this.root32 = tapLeafHash(sweep.script);
    const tweakOf = (keys) =>
      schnorr.utils.taggedHash("TapTweak", musig2.keyAggExport(musig2.keyAggregate(musig2.sortKeys([...keys]))), this.root32);
    const aggScript = (keys) =>
      btc.Script.encode(["OP_1", musig2.keyAggExport(musig2.keyAggregate(musig2.sortKeys([...keys]), [tweakOf(keys)], [true]))]);
    const leafKeys = this.fault.droppedCosigner ? [ours[0], opPub] : [...ours, opPub];
    const rootKeys = [...ours, opPub, strangerPub];
    const total = this.intent.outputs.reduce((sum, o) => sum + o.amount, 0n);
    const outs = this.intent.outputs.map((o, i) =>
      this.fault.stolenOutput && i === (this.fault.stolenIndex || 0) ? { amount: o.amount, script: btc.Script.encode(["OP_1", stranger.pubXOnly]) } : o
    );

    const commitment = new sdk.Transaction();
    commitment.addInput({ txid: "ee".repeat(32), index: 0, witnessUtxo: { amount: 1_000_000n, script: aggScript([opPub]) } });
    commitment.addOutput({ amount: total + 7_000n, script: aggScript(rootKeys) });
    commitment.addOutput({ amount: 330n, script: btc.Script.encode(["OP_1", sweeper.pubXOnly]) });
    this.commitment = commitment;
    const node = (txid, index, keys, outputs) => {
      const tx = new sdk.Transaction({ version: 3 });
      tx.addInput({ txid, index });
      keys.forEach((key, i) => sdk.setArkPsbtField(tx, 0, sdk.CosignerPublicKey, { index: i, key }));
      for (const o of outputs) tx.addOutput(o);
      tx.addOutput(sdk.P2A);
      return tx;
    };
    // like arkd: one leaf per intent holding all its outputs (or, as a fault, one leaf per output)
    const groups = this.fault.leafPerOutput ? outs.map((o) => [o]) : [this.fault.reversedLeaf ? [...outs].reverse() : outs];
    const root = node(commitment.id, 0, rootKeys, [
      ...groups.map((g) => ({ amount: g.reduce((sum, o) => sum + o.amount, 0n), script: aggScript(leafKeys) })),
      { amount: 7_000n, script: aggScript([strangerPub, opPub]) },
    ]);
    const leaves = groups.map((g, i) => node(root.id, i, leafKeys, g.map((o) => ({ amount: o.amount, script: o.script }))));
    this.leaves = leaves;
    this.leaf = leaves[0];
    // the intent's outputs in order, wherever they sit in the tree
    this.outRefs = leaves.flatMap((l) => Array.from({ length: l.outputsLength - 1 }, (_, vout) => ({ leaf: l, vout })));
    const chunk = (tx, children) => ({ txid: tx.id, tx: base64.encode(tx.toPSBT()), children });
    const chunks = [chunk(root, Object.fromEntries(leaves.map((l, i) => [i, l.id]))), ...leaves.map((l) => chunk(l, {}))];
    this.tree = sdk.TxTree.create(chunks);
    this.txs = [
      { tx: root, keys: rootKeys, prev: commitment.getOutput(0) },
      ...leaves.map((l, i) => ({ tx: l, keys: leafKeys, prev: root.getOutput(i) })),
    ];
    this.tweakOf = tweakOf;
    this.nonces = new Map(); // txid -> Map(xonly -> pubNonce)
    this.partials = new Map(); // txid -> Map(pub -> bytes)
    this.helpers = [op, stranger].map((k) => new sdk.TreeSignerSession(hex.decode(k.privHex)));
    this.helperKeys = [opPub, strangerPub];
    this.waiting = new Set(ours.map(low));
    this.emit(
      ...chunks.map((c) => ({ type: "tree_tx", id: "batch-1", topic: [], batchIndex: 0, chunk: c })),
      {
        type: "tree_signing_started",
        id: "batch-1",
        cosignersPublicKeys: [...ours, strangerPub].map(low),
        unsignedCommitmentTx: base64.encode(commitment.toPSBT()),
      }
    );
  }
  submitTreeNonces = async (_id, pub, nonces) => {
    for (const { tx } of this.txs) {
      if (!this.nonces.has(tx.id)) this.nonces.set(tx.id, new Map());
      this.nonces.get(tx.id).set(pub, nonces.get(tx.id).pubNonce);
    }
    this.waiting.delete(pub);
    if (this.waiting.size) return;
    for (const [i, h] of this.helpers.entries()) {
      await h.init(this.tree, this.root32, this.commitment.getOutput(0).amount);
      const n = await h.getNonces();
      for (const { tx, keys } of this.txs) {
        if (keys.some((k) => low(k) === low(this.helperKeys[i]))) this.nonces.get(tx.id).set(low(this.helperKeys[i]), n.get(tx.id).pubNonce);
      }
    }
    this.waiting = new Set(this.intent.message.cosigners_public_keys);
    this.emit(
      ...this.txs.map(({ tx }) => ({
        type: "tree_nonces",
        id: "batch-1",
        topic: [],
        txid: tx.id,
        nonces: new Map([...this.nonces.get(tx.id)].map(([k, v]) => [k.slice(2), { pubNonce: v }])),
      }))
    );
  };
  sessionOf({ tx, keys, prev }) {
    const sorted = musig2.sortKeys([...keys]);
    const agg = musig2.nonceAggregate(sorted.map((k) => this.nonces.get(tx.id).get(low(k))));
    const msg = tx.preimageWitnessV1(0, [prev.script], btc.SigHash.DEFAULT, [prev.amount]);
    return new musig2.Session(agg, sorted, msg, [this.tweakOf(keys)], [true]);
  }
  submitTreeSignatures = async (_id, pub, sigs) => {
    this.calls.push("tree");
    for (const { tx } of this.txs) {
      if (!this.partials.has(tx.id)) this.partials.set(tx.id, new Map());
      this.partials.get(tx.id).set(pub, sigs.get(tx.id).encode());
    }
    this.waiting.delete(pub);
    if (this.waiting.size) return;
    for (const [i, h] of this.helpers.entries()) {
      const me = low(this.helperKeys[i]);
      for (const t of this.txs) {
        const k = [...t.keys].some((x) => low(x) === me);
        if (!k) continue;
        const ctx = this.sessionOf(t);
        this.partials.get(t.tx.id).set(me, ctx.sign(h.myNonces.get(t.tx.id).secNonce, h.secretKey));
      }
    }
    const signed = this.txs.map((t) => {
      const parts = musig2.sortKeys([...t.keys]).map((k) => this.partials.get(t.tx.id).get(low(k)));
      return { type: "tree_signature", id: "batch-1", topic: [], batchIndex: 0, txid: t.tx.id, signature: low(this.sessionOf(t).partialSigAgg(parts)) };
    });
    if (this.fault.badTreeSignature) signed[1].signature = "11".repeat(64);
    if (this.fault.noTreeSignature) signed.pop();
    const connScript = btc.Script.encode(["OP_1", sweeper.pubXOnly]);
    const nInputs = this.intentInputs?.length || 1;
    let connChunks;
    if (nInputs === 1) {
      const c = new sdk.Transaction({ version: 3 });
      c.addInput({ txid: this.commitment.id, index: 1 });
      c.addOutput({ amount: 330n, script: connScript });
      c.addOutput(sdk.P2A);
      this.connector = c;
      this.connectors = [c];
      connChunks = [{ txid: c.id, tx: base64.encode(c.toPSBT()), children: {} }];
    } else {
      const connRoot = new sdk.Transaction({ version: 3 });
      connRoot.addInput({ txid: this.commitment.id, index: 1 });
      for (let i = 0; i < nInputs; i++) connRoot.addOutput({ amount: 330n, script: connScript });
      connRoot.addOutput(sdk.P2A);
      const leaves = [];
      for (let i = 0; i < nInputs; i++) {
        const leaf = new sdk.Transaction({ version: 3 });
        leaf.addInput({ txid: connRoot.id, index: i });
        leaf.addOutput({ amount: 330n, script: connScript });
        leaf.addOutput(sdk.P2A);
        leaves.push(leaf);
      }
      this.connector = leaves[0];
      this.connectors = leaves;
      connChunks = [
        { txid: connRoot.id, tx: base64.encode(connRoot.toPSBT()), children: Object.fromEntries(leaves.map((l, i) => [i, l.id])) },
        ...leaves.map((l) => ({ txid: l.id, tx: base64.encode(l.toPSBT()), children: {} })),
      ];
    }
    let final = this.commitment;
    if (this.fault.otherCommitment) {
      final = new sdk.Transaction();
      final.addInput({ txid: "dd".repeat(32), index: 0 });
      final.addOutput(this.commitment.getOutput(0));
      final.addOutput(this.commitment.getOutput(1));
    }
    if (this.coins.get(this.old).isSwept) {
      // no forfeit for a swept coin, so no connector either; the batch is final once the tree is signed
      this.emit(...signed, { type: "batch_finalization", id: "batch-1", commitmentTx: base64.encode(final.toPSBT()) });
      setTimeout(() => {
        if (this.fault.badTreeSignature || this.fault.noTreeSignature || this.fault.otherCommitment) return;
        const coin = this.coins.get(this.old);
        coin.isSpent = true;
        for (const { leaf: l, vout } of this.outRefs) {
          this.coins.set(`${l.id}:${vout}`, { ...coin, txid: l.id, vout, value: Number(l.getOutput(vout).amount), isSpent: false, isSwept: false, isPreconfirmed: false, expiresAt: new Date(Date.now() + 7 * DAY * 1000) });
        }
        if (this.fault.streamLost) {
          for (const s of [...this.streams]) s.push({ type: "batch_failed", id: "batch-1", reason: "connection lost" });
          return;
        }
        this.emit({ type: "batch_finalized", id: "batch-1", commitmentTxid: this.commitment.id });
      }, 50);
      return;
    }
    this.emit(
      ...signed,
      ...connChunks.map((chunk) => ({ type: "tree_tx", id: "batch-1", topic: [], batchIndex: 1, chunk })),
      { type: "batch_finalization", id: "batch-1", commitmentTx: base64.encode(final.toPSBT()) }
    );
  };
  submitSignedForfeitTxs = async (forfeits) => {
    this.calls.push("forfeit");
    const inputs = this.intentInputs || [{ outpoint: this.old }];
    assert.equal(forfeits.length, inputs.length, `expected ${inputs.length} forfeit tx(s), got ${forfeits.length}`);
    forfeits.forEach((b64, idx) => {
      const tx = decode(b64);
      assert.equal(`${low(tx.getInput(0).txid)}:${tx.getInput(0).index}`, inputs[idx].outpoint);
      assert.equal(low(tx.getInput(1).txid), this.connectors[idx].id);
      assert.deepEqual(tx.getOutput(0).script, btc.OutScript.encode(btc.Address(btc.TEST_NETWORK).decode(INFO.forfeitAddress)));
      sdk.verifyTapscriptSignatures(tx, 0, this.expectedPubsForInput(tx, 0), [], [btc.SigHash.DEFAULT]);
    });
    if (this.fault.failAfterForfeit) return this.emit({ type: "batch_failed", id: "batch-1", reason: "round failed" });
    for (const { outpoint } of inputs) {
      const c = this.coins.get(outpoint);
      if (c) c.isSpent = true;
    }
    const baseCoin = this.coins.get(this.old);
    for (const { leaf: l, vout } of this.outRefs) {
      this.coins.set(`${l.id}:${vout}`, {
        ...baseCoin,
        txid: l.id,
        vout,
        value: Number(l.getOutput(vout).amount),
        script: low(l.getOutput(vout).script),
        isSpent: false,
        isPreconfirmed: false,
        expiresAt: new Date(Date.now() + 7 * DAY * 1000),
      });
    }
    if (this.fault.streamLost) {
      for (const s of [...this.streams]) s.push({ type: "batch_failed", id: "batch-1", reason: "connection lost" });
      return;
    }
    this.emit({ type: "batch_finalized", id: "batch-1", commitmentTxid: this.commitment.id });
  };
  /** The i-th output of the intent, as it sits in the batch tree. */
  out(i) {
    const { leaf, vout } = this.outRefs[i];
    return leaf.getOutput(vout);
  }
  getVtxos = async ({ outpoints, scripts, pendingOnly } = {}) => {
    if (outpoints) return { vtxos: outpoints.map((o) => this.coins.get(`${o.txid}:${o.vout}`)).filter(Boolean) };
    if (scripts?.length) {
      return {
        vtxos: [...this.coins.values()].filter(
          (c) => !c.isSpent && c.script && scripts.includes(c.script) && (!pendingOnly || c.isPreconfirmed)
        ),
      };
    }
    return { vtxos: [] };
  };
}

const ark = new FakeArk();
// the LP's providers (the SDK copy of mvp/) and the network both answer from the simulation
for (const m of ["getInfo", "getEventStream", "registerIntent", "deleteIntent", "confirmRegistration", "submitTreeNonces", "submitTreeSignatures", "submitSignedForfeitTxs"]) {
  sdk.RestArkProvider.prototype[m] = (...a) => ark[m](...a);
}
sdk.RestIndexerProvider.prototype.getVtxos = (...a) => ark.getVtxos(...a);
const realFetch = globalThis.fetch;
globalThis.fetch = async () => new Response("{}", { status: 503 });

const user = randomEvenKey();
const lpKey = randomEvenKey();
ark.parties = [user, lpKey];
let lp;
let restarts = 0;
test("start the LP", async () => {
  lp = await createLpServer({
    enableHttp: false,
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "lp-renew-")),
    lpName: "test",
    lpKeyHex: lpKey.privHex,
    relays: [],
    manifestV8: true,
    manifestV9: true,
    batchAtOpen: true, // opt-in (LP_BATCH_AT_OPEN=1): the batch-at-open tests need it
    onServerKeyChange: () => (restarts += 1),
  });
});
test.after(async () => {
  globalThis.fetch = realFetch;
  await lp?.close?.();
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

let n = 0;
/** An open position that both sides know, with its coin on the simulated Arkade. */
function openPosition(extra = {}, coin = {}) {
  const exitDelay = BigInt(INFO.unilateralExitDelay);
  const quorum = { threshold: 2, oracles: [1, 2, 3].map((i) => ({ pubkey: keyFromHex(String(i).repeat(64)).pubHex })) };
  const v7 = Number(extra.disputeManifest?.manifest_version) >= 7;
  const { vtxoScript, settleClosure, exitClosure, disputeClosure } = buildDlcContractScript(
    user.pubXOnly, lpKey.pubXOnly, server.pubXOnly, exitDelay, quorum,
    {
      partyLeaves: Number(extra.disputeManifest?.manifest_version) >= 4,
      ...(v7 ? { offchainDisputeV5: true, blindOracleV6: true, manifestV7: true } : {}),
    }
  );
  const vtxoTxid = String(++n).padStart(64, "0");
  const pos = {
    positionId: `pos-${n}`, status: "open", side: "short", currency: "USD", notional: 10, notionalUsd: 10, openedAt: NOW - 2 * DAY,
    vtxoTxid, vtxoVout: 0, openSpotUsd: 90_000, openSpotPrice: 90_000, termSecs: DAY, fundingRateBpsPerDay: 3, oracleQuorum: quorum,
    carriedInterestUsd: 0.02, totalCollateralSats: 22_222, userPubHex: user.pubHex, lpPubHex: lpKey.pubHex, lpPubkey: lpKey.pubHex,
    contractPkScriptHex: hex.encode(vtxoScript.pkScript), contractTapTreeHex: hex.encode(vtxoScript.encode()),
    settleScriptHex: hex.encode(settleClosure.script), exitScriptHex: hex.encode(exitClosure.script),
    disputeScriptHex: disputeClosure.scriptHex, disputeCsvSequence: disputeClosure.csvSequence, exitDelaySecs: Number(exitDelay),
    disputeControlBlockHex: "00", lpTransport: "nostr-nip17", lpUrl: "", exitSuite: { refund: { tx_hex: "00" } }, ...extra,
  };
  ark.coins.set(`${vtxoTxid}:0`, { txid: vtxoTxid, vout: 0, value: pos.totalCollateralSats, isSpent: false, expiresAt: new Date(Date.now() + 2 * DAY * 1000), ...coin });
  lp.store.update((d) => void (d.positions[pos.positionId] = structuredClone(pos)));
  const map = JSON.parse(mem.get("p2pfiat_user_positions") || "{}");
  map[pos.positionId] = pos;
  mem.set("p2pfiat_user_positions", JSON.stringify(map));
  return pos;
}
const mine = (id) => JSON.parse(mem.get("p2pfiat_user_positions"))[id];
const atLp = (id) => lp.store.read().positions[id];

let tamper = (_m, r) => r;
let sent = [];
const registered = [];
const wallet = Object.create(W.BrowserP2pFiatWallet.prototype);
Object.assign(wallet, {
  userKey: W.keyFromHex(user.privHex), serverXOnly: server.pubXOnly, exitDelaySecs: BigInt(INFO.unilateralExitDelay), info: INFO,
  userArkScript: buildDefaultArkScript(user.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay)),
  arkProvider: ark, indexerProvider: ark,
  callLp: async (_t, method, params) => {
    sent.push(method);
    const r = JSON.parse(JSON.stringify(await lp.handleRpc(method, JSON.parse(JSON.stringify(params)))));
    return tamper(method, r);
  },
  registerWithWatchtower: async (id) => void registered.push([id, mine(id).vtxoTxid]),
});
async function renew(pos, { fault = {}, change, allowPaid = false } = {}) {
  ark.fault = fault;
  ark.calls = [];
  sent = [];
  tamper = change || ((_m, r) => r);
  try {
    return await wallet.renewPosition(pos.positionId, { allowPaid });
  } finally {
    ark.fault = {};
    tamper = (_m, r) => r;
    await new Promise((r) => setTimeout(r, 30));
  }
}
const unchanged = (pos) => {
  assert.equal(mine(pos.positionId).vtxoTxid, pos.vtxoTxid);
  assert.equal(atLp(pos.positionId).vtxoTxid, pos.vtxoTxid);
  assert.equal(ark.coins.get(`${pos.vtxoTxid}:0`).isSpent, false);
};

test("a renewal gives both the same new coin, with the terms unchanged", async () => {
  const pos = openPosition();
  const r = await renew(pos);
  const rec = atLp(pos.positionId);
  assert.notEqual(r.vtxoTxid, pos.vtxoTxid);
  assert.equal(r.vtxoTxid, ark.leaf.id);
  assert.deepEqual(registered.at(-1), [pos.positionId, r.vtxoTxid]);
  assert.ok(ark.coins.get(`${r.vtxoTxid}:0`).expiresAt - Date.now() > 6.9 * DAY * 1000);
  for (const k of ["vtxoTxid", "prevVtxoTxid", "renewCount", "renewedTxid"]) assert.equal(rec[k], r[k], k);
  for (const k of ["notional", "openedAt", "totalCollateralSats", "fundingRateBpsPerDay", "carriedInterestUsd", "openSpotUsd", "termSecs"]) {
    assert.equal(r[k], pos[k], k);
    assert.equal(rec[k], pos[k], k);
  }
  for (const m of [r.disputeManifest, rec.disputeManifest]) {
    assert.equal(m.vtxo_outpoint, `${r.vtxoTxid}:0`);
    assert.equal(m.notional_fiat, 10.02);
    assert.equal(m.opened_at, pos.openedAt);
    assert.ok(manifestSigValid(m, m.user_manifest_sig_hex, user.pubHex));
    assert.ok(manifestSigValid(m, m.lp_manifest_sig_hex, lpKey.pubHex));
  }
  assert.ok(r.exitSuite.refund.user_sig && r.exitSuite.refund.tx_hex);
  assert.equal(rec.exitSuite.refund.user_sig, r.exitSuite.refund.user_sig);
  assert.equal(r.pendingRenew, undefined);
  assert.equal(Object.keys(lp.store.read().pendingFinalizes || {}).length, 0);
  assert.equal(ark.streams.size, 0, "event streams closed");
});

test("a renewed coin can be renewed again", async () => {
  const pos = openPosition();
  const first = await renew(pos);
  ark.coins.get(`${first.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 3 * DAY * 1000);
  const second = await renew(pos);
  assert.equal(second.renewCount, 2);
  assert.equal(second.prevVtxoTxid, first.vtxoTxid);
  assert.equal(atLp(pos.positionId).vtxoTxid, second.vtxoTxid);
});

test("a long renews too", async () => {
  const pos = openPosition({ side: "long", fundingRateBpsPerDay: -3, carriedInterestUsd: -0.01 });
  const r = await renew(pos);
  assert.equal(r.disputeManifest.side, "long");
});

test("a batch that steals or cheats gets no forfeit, and the old coin stays", async () => {
  for (const [fault, why] of [
    [{ stolenOutput: true }, /holds the contract 0 times/],
    [{ droppedCosigner: true }, /holds the contract 0 times/],
    [{ badTreeSignature: true }, /not fully signed/],
    [{ noTreeSignature: true }, /not fully signed/],
    [{ otherCommitment: true }, /changed after it was checked/],
  ]) {
    const pos = openPosition();
    await assert.rejects(renew(pos, { fault }), why);
    assert.ok(!ark.calls.includes("forfeit"), JSON.stringify(fault));
    assert.ok(ark.calls.includes("delete"), "the intent is withdrawn");
    unchanged(pos);
  }
});

test("a dishonest LP gets no forfeit signature", async () => {
  const attacks = {
    "user payout address": (m) => (m.user_payout_script_hex = m.lp_payout_script_hex),
    notional: (m) => (m.notional_fiat = 5),
    "opening time": (m) => (m.opened_at += 2 * DAY),
    coin: (m) => (m.vtxo_outpoint = `${"77".repeat(32)}:0`),
  };
  for (const [what, change] of Object.entries(attacks)) {
    const pos = openPosition();
    await assert.rejects(
      renew(pos, {
        change: (m, r) => {
          if (m !== "renew/coin") return r;
          const { lp_manifest_sig_hex, ...fields } = r.disputeManifest;
          change(fields);
          return { ...r, disputeManifest: { ...fields, lp_manifest_sig_hex } };
        },
      }),
      new RegExp(`wrong ${what}`)
    );
    assert.ok(!sent.includes("renew/forfeit"), what);
    unchanged(pos);
  }
  const pos = openPosition();
  await assert.rejects(renew(pos, { change: (m, r) => (m === "renew/coin" ? { ...r, exitSuite: null } : r) }), /no refund/);
  unchanged(pos);
  const pos2 = openPosition();
  await assert.rejects(renew(pos2, { change: (m, r) => (m === "renew/propose" ? { ...r, lpTreeKeyHex: "zz" } : r) }), /bad batch key/);
  unchanged(pos2);
});

test("the LP refuses forged or missing signatures", async () => {
  const pos = openPosition();
  const userTreeKeyHex = `02${randomEvenKey().pubHex}`;
  const propose = () => lp.handleRpc("renew/propose", { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex });
  const p = await propose();
  await assert.rejects(lp.handleRpc("renew/start", { renewId: p.renewId }), /signature of the user/);
  const forged = [[0, "11".repeat(64) + "01"], [1, "11".repeat(64) + "01"]];
  await assert.rejects(lp.handleRpc("renew/start", { renewId: p.renewId, userProofSigs: forged, userDeleteSigs: forged }), /signature of the user/);
  await assert.rejects(lp.handleRpc("renew/propose", { positionId: pos.positionId, vtxoTxid: "ff".repeat(32), userTreeKeyHex }), /another one/);
  await assert.rejects(lp.handleRpc("renew/propose", { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: "02" }), /compressed key/);
  // a proposal alone locks nothing
  await propose();
  unchanged(pos);
});

test("refused by Arkade, no batch, or a failed batch: the old coin stays and can be renewed later", async () => {
  const pos = openPosition();
  await assert.rejects(renew(pos, { fault: { register: true } }), (e) => /INVALID_INTENT_PROOF/.test(e.message) && e.beforeBatch === false);
  unchanged(pos);
  // the batch fails after the forfeit was handed over: only Arkade knows, so the record says so
  await assert.rejects(renew(pos, { fault: { failAfterForfeit: true } }), /round failed/);
  unchanged(pos);
  assert.ok(mine(pos.positionId).pendingRenew);
  await assert.rejects(wallet.renewPosition(pos.positionId), /still being checked/);
  // 15 minutes later it is clear that it did not happen
  const map = JSON.parse(mem.get("p2pfiat_user_positions"));
  map[pos.positionId].pendingRenew.at -= 1000;
  mem.set("p2pfiat_user_positions", JSON.stringify(map));
  const r = await renew(pos);
  assert.equal(atLp(pos.positionId).vtxoTxid, r.vtxoTxid);
});

test("a lost connection after the forfeit: both find the new coin", async () => {
  const pos = openPosition();
  const r = await renew(pos, { fault: { streamLost: true } });
  assert.equal(r.vtxoTxid, ark.leaf.id);
  assert.equal(mine(pos.positionId).pendingRenew, undefined);
  assert.equal(Object.values(lp.store.read().pendingFinalizes).length >= 1, true);
});

test("a tab closed after the forfeit: the next start finds the new coin, keeping later settings", async () => {
  const pos = openPosition();
  const r = await renew(pos);
  const { pendingRenew, ...now } = mine(pos.positionId);
  const map = JSON.parse(mem.get("p2pfiat_user_positions"));
  map[pos.positionId] = { ...pos, autoRoll: true, pendingRenew: { at: NOW, coin: { ...now, autoRoll: undefined } } };
  mem.set("p2pfiat_user_positions", JSON.stringify(map));
  assert.equal(await wallet.settleRenewals(), 1);
  assert.equal(mine(pos.positionId).vtxoTxid, r.vtxoTxid);
});

test("what the app does by itself with a contract coin", () => {
  const open = { status: "open" };
  const at = (days) => new Date((NOW + days * DAY) * 1000);
  const swept = { expiresAt: at(-3), swept: true, steps: 0 };
  // a swept coin is recovered without the user, unless only a payout can save it
  assert.equal(autoRenewal(open, swept, { nowSecs: NOW }), "recover");
  assert.equal(autoRenewal(open, swept, { payoutOnly: true, nowSecs: NOW }), null, "a payout closes the position: the user's choice");
  assert.equal(autoRenewal(open, swept, { legacy: true, nowSecs: NOW }), "recover", "payoutOnly decides for a swept coin");
  for (const pos of [{ status: "closed" }, { ...open, pendingDispute: {} }, { ...open, onchain: true }, null]) {
    assert.equal(autoRenewal(pos, swept, { nowSecs: NOW }), null);
  }
  assert.equal(autoRenewal(open, undefined, { nowSecs: NOW }), null, "a coin not known yet");
  // a live coin: renewed when due, never one of the old format
  assert.equal(autoRenewal(open, { expiresAt: at(4), steps: 1 }, { nowSecs: NOW }), "renew");
  assert.equal(autoRenewal(open, { expiresAt: at(4), steps: 1 }, { legacy: true, nowSecs: NOW }), null);
  assert.equal(autoRenewal(open, { expiresAt: at(6.5), steps: 1 }, { nowSecs: NOW }), null);
  assert.equal(autoRenewal(open, { expiresAt: at(6.5), steps: 1 }, { anchored: true, nowSecs: NOW }), "renew");
  assert.equal(autoRenewal(open, { expiresAt: at(-0.1), steps: 1 }, { nowSecs: NOW }), null, "expired, not swept yet");
});

test("a swept contract is recovered: no forfeit, and both manifest signatures before the tree", async () => {
  const pos = openPosition({}, { isSwept: true, expiresAt: new Date(Date.now() - DAY * 1000) });
  const order = [];
  const push = ark.calls.push;
  const r = await renew(pos, { change: (m, x) => (order.push(m, [...ark.calls].filter((y) => y === "tree").length), x) });
  assert.equal(ark.calls.push, push);
  const rec = atLp(pos.positionId);
  assert.equal(r.vtxoTxid, ark.leaf.id);
  for (const k of ["vtxoTxid", "prevVtxoTxid", "renewCount"]) assert.equal(rec[k], r[k], k);
  for (const k of ["notional", "openedAt", "totalCollateralSats", "carriedInterestUsd"]) assert.equal(r[k], pos[k], k);
  for (const m of [r.disputeManifest, rec.disputeManifest]) {
    assert.equal(m.vtxo_outpoint, `${r.vtxoTxid}:0`);
    assert.ok(manifestSigValid(m, m.user_manifest_sig_hex, user.pubHex) && manifestSigValid(m, m.lp_manifest_sig_hex, lpKey.pubHex));
  }
  assert.ok(!ark.calls.includes("forfeit"));
  assert.equal(r.pendingRenew, undefined);
  // the LP had signed nothing of the tree when it got the user's signature
  assert.deepEqual(order.slice(order.indexOf("renew/forfeit")), ["renew/forfeit", 0]);
});

test("a recovery that cheats is not signed, by either side", async () => {
  for (const [fault, why] of [[{ stolenOutput: true }, /holds the contract 0 times/], [{ droppedCosigner: true }, /holds the contract 0 times/]]) {
    const pos = openPosition({}, { isSwept: true });
    await assert.rejects(renew(pos, { fault }), why);
    assert.ok(!ark.calls.includes("tree"), JSON.stringify(fault));
    unchanged(pos);
  }
  // a manifest with other terms: the user signs no tree, so there is no batch
  const pos = openPosition({}, { isSwept: true });
  await assert.rejects(
    renew(pos, { change: (m, x) => (m === "renew/coin" ? { ...x, disputeManifest: { ...x.disputeManifest, notional_fiat: 1 } } : x) }),
    /wrong notional/
  );
  assert.ok(!ark.calls.includes("tree"));
  unchanged(pos);
  // the LP signs no tree without the user's manifest signature
  const pos2 = openPosition({}, { isSwept: true });
  const call = wallet.callLp;
  wallet.callLp = (t, m, p) => call(t, m, m === "renew/forfeit" ? { ...p, userManifestSigHex: "11".repeat(64) } : p);
  try {
    await assert.rejects(renew(pos2), /manifest signature is invalid/);
  } finally {
    wallet.callLp = call;
  }
  assert.ok(!ark.calls.includes("tree"));
  assert.equal(atLp(pos2.positionId).vtxoTxid, pos2.vtxoTxid);
});

/** A contract of the old dispute format (OP_CHECKSIGADD), which Arkade cannot handle. */
function legacyPosition(extra = {}, coin = { isSwept: true }) {
  const pos = openPosition(extra, coin);
  const keys = pos.oracleQuorum.oracles.map((o) => o.pubkey);
  const leaf = hex.decode(`03040040b27520${keys[0]}ac20${keys[1]}ba20${keys[2]}ba52a2`);
  const script = new sdk.VtxoScript([hex.decode(pos.settleScriptHex), hex.decode(pos.exitScriptHex), leaf]);
  const legacy = { disputeScriptHex: hex.encode(leaf), contractPkScriptHex: hex.encode(script.pkScript), contractTapTreeHex: hex.encode(script.encode()) };
  lp.store.update((d) => void Object.assign(d.positions[pos.positionId], legacy));
  const map = JSON.parse(mem.get("p2pfiat_user_positions"));
  Object.assign(map[pos.positionId], legacy);
  mem.set("p2pfiat_user_positions", JSON.stringify(map));
  return { ...pos, ...legacy };
}
async function payOut(pos, { fault = {}, change, spot = 60_000 } = {}) {
  ark.fault = fault;
  ark.calls = [];
  sent = [];
  tamper = change || ((_m, r) => r);
  wallet._independentSpot = async () => spot;
  try {
    return await wallet.recoverPayout(pos.positionId);
  } finally {
    ark.fault = {};
    tamper = (_m, r) => r;
    await new Promise((r) => setTimeout(r, 80));
  }
}
const PRICE = 60_000;
const priceFeeds = async (u) => {
  const n = PRICE;
  const url = String(u);
  if (/coinbase/.test(url)) return new Response(JSON.stringify({ data: { amount: String(n) } }));
  if (/kraken/.test(url)) return new Response(JSON.stringify({ result: { XXBTZUSD: { c: [String(n)] } } }));
  return new Response(JSON.stringify({ last: String(n), price: String(n), Price: n, data: { amount: String(n) } }));
};

test("a swept contract of the old format is paid out to both", async () => {
  globalThis.fetch = priceFeeds;
  try {
    const pos = legacyPosition();
    assert.equal(wallet.needsPayout(mine(pos.positionId)), true);
    await assert.rejects(renew(pos), /old dispute-script format/);
    const r = await payOut(pos);
    const rec = atLp(pos.positionId);
    assert.equal(r.status, "closed");
    assert.equal(rec.status, "closed");
    const due = Math.round((10.026 / PRICE) * 1e8);
    assert.ok(Math.abs(r.userPayoutSats - due) <= 20, `${r.userPayoutSats} ${due}`);
    assert.equal(r.userPayoutSats + r.lpPayoutSats, pos.totalCollateralSats);
    for (const k of ["userPayoutSats", "lpPayoutSats", "closeSpotUsd", "closeTxid", "recovered"]) assert.equal(rec[k], r[k], k);
    assert.equal(r.closeTxid, ark.outRefs[0].leaf.id);
    assert.deepEqual([0, 1].map((i) => Number(ark.out(i).amount)), [r.userPayoutSats, r.lpPayoutSats]);
    assert.equal(hex.encode(ark.out(0).script), hex.encode(wallet.userArkScript.pkScript));
    assert.ok(!ark.calls.includes("forfeit"));
    assert.equal(r.pendingPayout, undefined);
    assert.equal(Object.keys(lp.store.read().pendingFinalizes || {}).filter((k) => ark.leaves.some((l) => l.id === k)).length, 0);
    await assert.rejects(lp.handleRpc("recover/propose", { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${user.pubHex}` }), /closed/);
  } finally {
    globalThis.fetch = async () => new Response("{}", { status: 503 });
  }
});

test("a payout that cheats is not signed", async () => {
  globalThis.fetch = priceFeeds;
  try {
    const edit = (f) => (m, x) => (m === "recover/propose" ? { ...x, ...f(x) } : x);
    for (const [opts, why] of [
      [{ change: edit((x) => ({ userPayoutSats: x.userPayoutSats - 500 })) }, /close pays/],
      [{ change: edit(() => ({ userPayoutSats: 22_222 })) }, /bad payout/],
      [{ change: edit(() => ({ closeSpotUsd: 63_000 })) }, /deviates/],
      [{ spot: 0 }, /No independent/],
      [{ change: edit(() => ({ lpScriptHex: "00" })) }, /bad address/],
      [{ change: edit(() => ({ lpTreeKeyHex: "02" })) }, /bad batch key/],
      // the LP's own intent then differs from what the user signed
      [{ change: edit((x) => ({ userPayoutSats: x.userPayoutSats + 1 })) }, /signature of the user/],
      [{ fault: { stolenOutput: true, stolenIndex: 0 } }, /holds a payout 0 times/],
      [{ fault: { stolenOutput: true, stolenIndex: 1 } }, /holds a payout 0 times/],
      [{ fault: { droppedCosigner: true } }, /holds a payout 0 times/],
    ]) {
      const pos = legacyPosition();
      await assert.rejects(payOut(pos, opts), why);
      assert.ok(!ark.calls.includes("tree"), String(why));
      assert.equal(mine(pos.positionId).status, "open");
      assert.equal(atLp(pos.positionId).status, "open");
    }
  } finally {
    globalThis.fetch = async () => new Response("{}", { status: 503 });
  }
});

test("only a swept contract is paid out this way; a lost connection is found back", async () => {
  globalThis.fetch = priceFeeds;
  try {
    const live = legacyPosition({}, {});
    await assert.rejects(payOut(live), /not swept/);
    await assert.rejects(lp.handleRpc("recover/propose", { positionId: live.positionId, vtxoTxid: live.vtxoTxid, userTreeKeyHex: `02${user.pubHex}` }), /not swept/);
    const pos = legacyPosition();
    const r = await payOut(pos, { fault: { streamLost: true } });
    assert.equal(r.status, "closed");
    assert.equal(Object.values(lp.store.read().pendingFinalizes).some((x) => x.positionId === pos.positionId), true, "the LP finds out on its own");
    // a tab closed after signing
    const pos2 = legacyPosition();
    await payOut(pos2);
    const map = JSON.parse(mem.get("p2pfiat_user_positions"));
    const { closeTxid } = map[pos2.positionId];
    map[pos2.positionId] = { ...pos2, pendingPayout: { at: NOW, txid: closeTxid, closed: { status: "closed", closeTxid } } };
    mem.set("p2pfiat_user_positions", JSON.stringify(map));
    await wallet.settleRenewals();
    assert.equal(mine(pos2.positionId).status, "closed");
  } finally {
    globalThis.fetch = async () => new Response("{}", { status: 503 });
  }
});

test("an LP that cannot recover, or sees the coin otherwise, is not used", async () => {
  const swept = openPosition({}, { isSwept: true });
  await assert.rejects(renew(swept, { change: (m, x) => (m === "renew/propose" ? { ...x, recover: undefined } : x) }), /cannot recover/);
  const live = openPosition();
  await assert.rejects(renew(live, { change: (m, x) => (m === "renew/propose" ? { ...x, recover: true } : x) }), /another state/);
  unchanged(swept);
  unchanged(live);
});

test("the contract coins: expiry, swept, and the exit steps of every live coin, asked once", async () => {
  mem.set("p2pfiat_user_positions", "{}");
  const deep = openPosition({}, { expiresAt: new Date(Date.now() + 5.5 * DAY * 1000) });
  const fresh = openPosition({}, { expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) });
  const swept = openPosition({}, { isSwept: true });
  const silent = openPosition();
  const asked = [];
  ark.getVtxoChain = async ({ txid }) => {
    asked.push(txid);
    if (txid === silent.vtxoTxid) throw new Error("no answer");
    return { chain: ["a", "b", "a", "c", "d", "e"].map((t) => ({ txid: t, type: "ARK" })) };
  };
  const first = await wallet.contractCoins();
  assert.equal(first[deep.vtxoTxid].steps, 5);
  assert.deepEqual([first[fresh.vtxoTxid].steps, first[swept.vtxoTxid].swept, first[silent.vtxoTxid].steps], [5, true, 0]);
  assert.deepEqual(asked.sort(), [deep.vtxoTxid, fresh.vtxoTxid, silent.vtxoTxid].sort());
  await wallet.contractCoins();
  assert.equal(asked.filter((t) => t === deep.vtxoTxid).length, 1);
  assert.equal(asked.filter((t) => t === silent.vtxoTxid).length, 2, "no answer is asked again");
  assert.equal(renewDue(first[deep.vtxoTxid].expiresAt, first[deep.vtxoTxid].steps), true);
});

test("a position is not rolled or closed while it is renewed", async () => {
  const pos = openPosition();
  let seen = [];
  await renew(pos, {
    change: (m, r) => {
      if (m === "renew/start") {
        for (const x of ["roll/propose", "roll/finalize", "close/propose", "close/finalize"]) {
          seen.push(lp.handleRpc(x, { positionId: pos.positionId, signedArkTxB64: "", manifestVersion: 4 }).catch((e) => e.status));
        }
        seen.push(
          lp
            .handleRpc("renew/propose", { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${user.pubHex}` })
            .catch((e) => e.status)
        );
      }
      return r;
    },
  });
  assert.deepEqual(await Promise.all(seen), [409, 409, 409, 409, 409]);
});

test("coins that are too fresh or gone are not renewed", async () => {
  const fresh = openPosition({}, { expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) });
  await assert.rejects(renew(fresh), /less than 6 days/);
  const gone = openPosition({}, { expiresAt: new Date(Date.now() - 1000) });
  await assert.rejects(renew(gone), (e) => /expired/.test(e.message) && e.beforeBatch === true);
  const exiting = openPosition({ disputeBroadcastTxid: "aa".repeat(32) });
  await assert.rejects(renew(exiting), /forced exit/);
});

const partiesPerPath = (treeHex, oracles) =>
  sdk.VtxoScript.decode(hex.decode(treeHex)).scripts.map((x) => {
    const keys = btc.Script.decode(x).filter((k) => k instanceof Uint8Array && k.length === 32).map(low);
    return [keys.includes(user.pubHex), keys.includes(lpKey.pubHex), keys.some((k) => oracles.includes(k))].filter(Boolean).length;
  });

test("a contract of two out of three parties renews into itself", async () => {
  const ends_at = NOW - DAY;
  const pos = openPosition({ disputeManifest: { manifest_version: 4, ends_at } });
  const r = await renew(pos);
  assert.equal(r.contractPkScriptHex, pos.contractPkScriptHex);
  assert.equal(r.disputeManifest.manifest_version, 4);
  assert.equal(r.disputeManifest.ends_at, ends_at);
  assert.equal(r.disputeManifest.dispute_leaf_hashes_hex.length, 6);
  assert.ok(manifestSigValid(atLp(pos.positionId).disputeManifest, r.disputeManifest.user_manifest_sig_hex, user.pubHex));
});

test("an LP that offers the manifest of the old contracts for it is refused", async () => {
  const pos = openPosition({ disputeManifest: { manifest_version: 4, ends_at: NOW - DAY } });
  const down = (m, r) => (r.disputeManifest ? { ...r, disputeManifest: { ...r.disputeManifest, manifest_version: 3 } } : r);
  await assert.rejects(renew(pos, { change: down }), /wrong version/);
  unchanged(pos);
});

sdk.RestArkProvider.prototype.submitTx = (tx, cks) => ark.submitTx(tx, cks);
sdk.RestArkProvider.prototype.finalizeTx = (id, cks) => ark.finalizeTx(id, cks);
async function roll(pos, change) {
  const { fetch } = globalThis;
  globalThis.fetch = priceFeeds;
  sent = [];
  tamper = change || ((_m, r) => r);
  try {
    return await wallet.rollPosition(pos.positionId, { expectedSpot: PRICE });
  } finally {
    globalThis.fetch = fetch;
    tamper = (_m, r) => r;
  }
}
const FAR = { expiresAt: new Date(Date.now() + 6 * DAY * 1000) };
const priced = { openSpotUsd: PRICE, openSpotPrice: PRICE, totalCollateralSats: 33_400, carriedInterestUsd: 0 };

test("a roll moves an older contract to two out of three parties, the same on both sides", async () => {
  const pos = openPosition({ ...priced, disputeManifest: { manifest_version: 3, ends_at: NOW - DAY } }, FAR);
  const oracles = pos.oracleQuorum.oracles.map((o) => o.pubkey);
  assert.ok(partiesPerPath(pos.contractTapTreeHex, oracles).includes(1), "the old one: oracles alone");
  const r = await roll(pos);
  const rec = atLp(pos.positionId);
  assert.notEqual(r.contractPkScriptHex, pos.contractPkScriptHex);
  assert.ok(partiesPerPath(r.contractTapTreeHex, oracles).every((n) => n >= 2));
  for (const k of ["vtxoTxid", "contractPkScriptHex", "contractTapTreeHex", "settleScriptHex", "exitScriptHex", "disputeScriptHex", "disputeControlBlockHex", "disputeCsvSequence", "totalCollateralSats"]) {
    assert.deepEqual(rec[k], r[k], k);
  }
  assert.equal(r.disputeManifest.manifest_version, 4);
  assert.equal(r.disputeManifest.vtxo_pk_script_hex, r.contractPkScriptHex);
  assert.ok(manifestSigValid(rec.disputeManifest, rec.disputeManifest.user_manifest_sig_hex, user.pubHex));
  // the refund of the new coin is signed for the new contract
  const leaf = hex.decode(r.exitScriptHex);
  const tx = btc.Transaction.fromRaw(hex.decode(r.exitSuite.refund.tx_hex), { allowUnknownOutputs: true });
  const hash = tx.preimageWitnessV1(0, [hex.decode(r.contractPkScriptHex)], 0, [BigInt(r.totalCollateralSats)], undefined, leaf, 0xc0);
  assert.ok(schnorr.verify(hex.decode(r.exitSuite.refund.user_sig), hash, user.pubXOnly));
  assert.ok(schnorr.verify(hex.decode(r.exitSuite.refund.lp_sig), hash, lpKey.pubXOnly));
  assert.equal(rec.exitSuite.refund.user_sig, r.exitSuite.refund.user_sig);
  assert.equal(rec.exitSuite.refund.lp_sig, r.exitSuite.refund.lp_sig);
  // and rolls, renews and closes on from there
  const again = await roll(mine(pos.positionId));
  assert.equal(again.contractPkScriptHex, r.contractPkScriptHex);
  assert.equal(again.rollCount, 2);
  const renewed = await renew(mine(pos.positionId));
  assert.equal(renewed.disputeManifest.manifest_version, 4);
  assert.equal(atLp(pos.positionId).exitSuite.refund.user_sig, renewed.exitSuite.refund.user_sig);
});

// The reply to step 1 of a two-step roll is lost after the LP submitted it (Dec 2026 bug reports:
// the contract coin then stayed locked in a pending tx, and every later roll, renew, close and
// exit failed). The wallet asks again with the same signed tx and the LP answers from its store.
const lostReply = (times) => {
  let left = times;
  return (m, r) => {
    if (m === "roll/finalize" && r?.step === "checkpoint" && left > 0) {
      left--;
      throw new Error("NIP-17 RPC timeout for roll/finalize");
    }
    return r;
  };
};

test("a roll whose step-1 reply is lost is asked again and finished", async () => {
  const pos = openPosition({ ...priced, disputeManifest: { manifest_version: 3, ends_at: NOW - DAY } }, FAR);
  ark.fault = { holdUntilFinalize: true };
  wallet.checkpointStepRetryMs = [10, 10];
  try {
    const r = await roll(pos, lostReply(1));
    assert.deepEqual(sent, ["roll/propose", "roll/finalize", "roll/finalize", "roll/finalize"]);
    assert.equal(r.vtxoTxid, atLp(pos.positionId).vtxoTxid);
    assert.notEqual(r.vtxoTxid, pos.vtxoTxid);
    assert.ok(ark.finalized.includes(r.vtxoTxid), "finalized on Arkade");
    assert.equal(mine(pos.positionId).checkpointInFlight, undefined);
    assert.equal(mine(pos.positionId).rollCount, 1);
  } finally {
    ark.fault = {};
    delete wallet.checkpointStepRetryMs;
  }
});

test("a roll left half done is finished later from what the wallet saved", async () => {
  const pos = openPosition({ ...priced, disputeManifest: { manifest_version: 3, ends_at: NOW - DAY } }, FAR);
  ark.fault = { holdUntilFinalize: true };
  wallet.checkpointStepRetryMs = [10, 10];
  try {
    // every step-1 reply is lost: the roll reached Arkade, its last step did not
    await assert.rejects(roll(pos, lostReply(99)), /has not happened: the LP did not finish it/);
    const half = mine(pos.positionId);
    assert.equal(half.vtxoTxid, pos.vtxoTxid, "the old record stays until it is final");
    assert.equal(half.checkpointInFlight.kind, "roll");
    assert.ok(ark.coins.get(`${pos.vtxoTxid}:0`).isSpent, "the contract coin is locked");
    assert.equal(atLp(pos.positionId).vtxoTxid, pos.vtxoTxid);

    // a new roll or close meanwhile is refused and leaves the saved record as it was
    await assert.rejects(roll(half), (e) => e.code === "CHECKPOINT_IN_FLIGHT");
    assert.deepEqual(sent, [], "the LP is not asked for a new roll");
    await assert.rejects(wallet.closePosition(pos.positionId), (e) => e.code === "CHECKPOINT_IN_FLIGHT");
    assert.deepEqual(sent, [], "nor for a close");
    assert.deepEqual(mine(pos.positionId).checkpointInFlight, half.checkpointInFlight);

    // later, with the LP reachable again. Past the normal step 2 the wallet checks the price:
    // this short user loses when it fell, by more than its limit here, so it does not sign
    sent = [];
    const late = Date.now() + 20 * 60_000;
    await assert.rejects(
      wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: 59_000, nowMs: late }),
      (e) => e.code === "STALE_FINISH_REFUSED" && /1\.67% against you/.test(e.message)
    );
    await assert.rejects(wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: null, nowMs: late }), /no usable price/);
    assert.deepEqual(sent, [], "nothing is sent when it refuses");
    assert.ok(mine(pos.positionId).checkpointInFlight, "the record stays for a later try");
    // a rise costs this user nothing: it finishes
    assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId, { nowSpot: 61_000, nowMs: late }), "finished");
    assert.deepEqual(sent, ["roll/finalize", "roll/finalize"]);
    const done = mine(pos.positionId);
    assert.equal(done.vtxoTxid, half.checkpointInFlight.arkTxid);
    assert.equal(done.vtxoTxid, atLp(pos.positionId).vtxoTxid);
    assert.equal(done.rollCount, 1);
    assert.equal(done.checkpointInFlight, undefined);
    assert.ok(ark.finalized.includes(done.vtxoTxid));
    assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId), null, "nothing left to do");
  } finally {
    ark.fault = {};
    delete wallet.checkpointStepRetryMs;
  }
});

test("a saved two-step whose coin is still free never reached Arkade and is dropped", async () => {
  const pos = openPosition({ ...priced }, FAR);
  const m = JSON.parse(mem.get("p2pfiat_user_positions"));
  m[pos.positionId].checkpointInFlight = { kind: "roll", arkTxid: "ee".repeat(32), startedAt: NOW - 600 };
  mem.set("p2pfiat_user_positions", JSON.stringify(m));
  sent = [];
  assert.equal(await wallet.resumeCheckpointInFlight(pos.positionId), "cleared");
  assert.deepEqual(sent, [], "the LP is not asked");
  assert.equal(mine(pos.positionId).checkpointInFlight, undefined);
  assert.equal(mine(pos.positionId).vtxoTxid, pos.vtxoTxid);
});

test("a roll into the old contract, or another, is refused", async () => {
  const pos = openPosition({ ...priced, disputeManifest: { manifest_version: 3, ends_at: NOW - DAY } }, FAR);
  const before = pos.vtxoTxid;
  const outputTo = (scriptHex) => (m, r) => {
    if (m !== "roll/propose") return r;
    const tx = decode(r.arkTxB64);
    tx.updateOutput(0, { script: hex.decode(scriptHex) }, true);
    return { ...r, arkTxB64: base64.encode(tx.toPSBT()) };
  };
  await assert.rejects(roll(pos, outputTo(pos.contractPkScriptHex)), /output 0 mismatch/);
  await assert.rejects(roll(pos, outputTo(`5120${lpKey.pubHex}`)), /output 0 mismatch/);
  await assert.rejects(roll(pos, (m, r) => (r.disputeManifest ? { ...r, disputeManifest: { ...r.disputeManifest, manifest_version: 3 } } : r)), /wrong version/);
  assert.equal(mine(pos.positionId).vtxoTxid, before);
});

test("the LP opens and rolls nothing that the oracles alone could spend", async () => {
  const pos = openPosition({}, FAR);
  for (const manifestVersion of [undefined, 2, 3]) {
    for (const m of ["open/propose", "roll/propose"]) {
      await assert.rejects(lp.handleRpc(m, { positionId: pos.positionId, quoteId: "q", manifestVersion }), /refresh the app/);
    }
  }
});

test("batch-at-open: preconfirmed renewDue and intent fee estimation", () => {
  const at = (days) => new Date((NOW + days * DAY) * 1000);
  // Preconfirmed coins are due immediately even with 6.9 days remaining
  assert.equal(renewDue(at(6.9), 0, NOW), false);
  assert.equal(renewDue(at(6.9), 0, NOW, { isPreconfirmed: true }), true);
  assert.equal(renewDue(at(-0.1), 0, NOW, { isPreconfirmed: true }), false);
  // Preconfirmed coin with 0 server fee is unblocked even without allowPaid
  const fresh = { value: 22_222, expiresAt: at(6.9), isPreconfirmed: true };
  assert.equal(renewBlocked(fresh, 22_222, NOW, { feeSats: 0 }), null);
  assert.match(renewBlocked(fresh, 22_222, NOW, { feeSats: 45 }), /free only/);
  assert.equal(renewBlocked(fresh, 22_222, NOW, { allowPaid: true, feeSats: 45 }), null);

  const feeInfo = {
    fees: {
      intentFee: {
        offchainInput: "expiry - now() > 518400.0 ? 0.002 * amount : 0.0",
        offchainOutput: "",
      },
    },
  };
  assert.equal(estimateRenewIntentFeeSats(INFO, fresh), 0);
  assert.equal(estimateRenewIntentFeeSats(feeInfo, { ...fresh, expiresAt: at(5.5) }), 0);
  assert.equal(estimateRenewIntentFeeSats(feeInfo, fresh), Math.ceil(0.002 * 22_222)); // 45 sats
});

test("batch-at-open: anchors fresh preconfirmed contract with 0 fee", async () => {
  const pos = openPosition(
    { disputeManifest: { manifest_version: 4, ends_at: NOW - DAY } },
    { isPreconfirmed: true, expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) }
  );
  const res = await renew(pos, { allowPaid: true });
  assert.notEqual(res.vtxoTxid, pos.vtxoTxid);
  assert.equal(res.totalCollateralSats, pos.totalCollateralSats);
  assert.equal(ark.coins.get(`${pos.vtxoTxid}:0`).isSpent, true);
  const newCoin = ark.coins.get(`${res.vtxoTxid}:0`);
  assert.equal(newCoin.isSpent, false);
  assert.equal(newCoin.isPreconfirmed, false);
  assert.equal(newCoin.value, pos.totalCollateralSats);
});

test("batch-at-open: LP sponsors 0.2% Arkade fresh-coin fee without deducting contract collateral", async () => {
  const lpArkScript = buildDefaultArkScript(lpKey.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay));
  const lpScriptHex = low(lpArkScript.pkScript);
  const lpCoinTxid = "bb".repeat(32);
  ark.coins.set(`${lpCoinTxid}:0`, {
    txid: lpCoinTxid,
    vout: 0,
    value: 10_000,
    script: lpScriptHex,
    isSpent: false,
    isPreconfirmed: false,
    isSwept: false,
    isUnrolled: false,
    virtualStatus: { state: "settled", expiry: Math.floor(Date.now() / 1000) + 2 * DAY },
    status: { confirmed: true },
    createdAt: new Date(Date.now() - 5 * DAY * 1000),
    expiresAt: new Date(Date.now() + 2 * DAY * 1000),
  });
  ark.info = {
    ...INFO,
    fees: {
      ...INFO.fees,
      intentFee: {
        offchainInput: "expiry - now() > 518400.0 ? 0.002 * amount : 0.0",
        offchainOutput: "",
      },
    },
  };
  try {
    const pos = openPosition(
      { disputeManifest: { manifest_version: 4, ends_at: NOW - DAY } },
      { isPreconfirmed: true, expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) }
    );
    const res = await renew(pos, { allowPaid: true });
    assert.notEqual(res.vtxoTxid, pos.vtxoTxid);
    // User contract collateral stays 100% intact
    assert.equal(res.totalCollateralSats, pos.totalCollateralSats);
    const newContract = ark.coins.get(`${res.vtxoTxid}:0`);
    assert.equal(newContract.value, pos.totalCollateralSats);
    assert.equal(newContract.isPreconfirmed, false);
    // Both contract coin and LP fee coin are spent; LP receives change output
    assert.equal(ark.coins.get(`${pos.vtxoTxid}:0`).isSpent, true);
    assert.equal(ark.coins.get(`${lpCoinTxid}:0`).isSpent, true);
    const lpChange = ark.out(1);
    assert.ok(lpChange, "expected LP change in batch");
    assert.equal(Number(lpChange.amount), 10_000 - Math.ceil(0.002 * pos.totalCollateralSats));
    assert.equal(low(lpChange.script), lpScriptHex);
  } finally {
    ark.info = INFO;
  }
});

test("batch-at-open: validateRenewFeePayer rejects tampered LP fee proposals before signing", () => {
  const pos = openPosition({}, { isPreconfirmed: true, expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) });
  const oldCoin = ark.coins.get(`${pos.vtxoTxid}:0`);
  const lpScript = buildDefaultArkScript(lpKey.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay));
  const userTrapScript = buildDefaultArkScript(user.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay));
  const feeInfo = {
    ...INFO,
    fees: {
      intentFee: {
        offchainInput: "expiry - now() > 518400.0 ? 0.002 * amount : 0.0",
        offchainOutput: "",
      },
    },
  };
  const validFeePayer = {
    feeSats: 45,
    feeInput: {
      txid: "cc".repeat(32),
      vout: 0,
      value: 10_000,
      tapTreeHex: low(lpScript.encode()),
      leafScriptHex: low(lpScript.forfeit()[1].subarray(0, -1)),
    },
    lpChangeScriptHex: low(lpScript.pkScript),
    lpChangeSats: 9_955,
  };
  const verified = validateRenewFeePayer(pos, feeInfo, oldCoin, validFeePayer, user.pubXOnly, { allowPaid: true });
  assert.equal(verified.feeSats, 45);
  assert.equal(verified.outputs[0].amount, pos.totalCollateralSats);

  // Missing feePayer when server charges > 0 fee
  assert.throws(
    () => validateRenewFeePayer(pos, feeInfo, oldCoin, null, user.pubXOnly, { allowPaid: true }),
    /did not sponsor/
  );
  // Malicious feeInput containing user's pubkey (tries to trick user into signing away their own coin!)
  assert.throws(
    () =>
      validateRenewFeePayer(
        pos,
        feeInfo,
        oldCoin,
        {
          ...validFeePayer,
          feeInput: {
            ...validFeePayer.feeInput,
            tapTreeHex: low(userTrapScript.encode()),
            leafScriptHex: low(userTrapScript.forfeit()[1].subarray(0, -1)),
          },
        },
        user.pubXOnly,
        { allowPaid: true }
      ),
    /references user key/
  );
  // Tampered feeSats != feeInput.value - lpChangeSats
  assert.throws(
    () => validateRenewFeePayer(pos, feeInfo, oldCoin, { ...validFeePayer, lpChangeSats: 9_900 }, user.pubXOnly, { allowPaid: true }),
    /do not match feeSats/
  );
  // Fee above safety cap (> 0.30%)
  const excessiveFee = Math.max(5_000, Math.ceil(((pos.totalCollateralSats + 10_000) * MAX_BATCH_AT_OPEN_FEE_BPS) / 10_000) + 1_000) + 1;
  assert.throws(
    () =>
      validateRenewFeePayer(
        pos,
        feeInfo,
        oldCoin,
        {
          ...validFeePayer,
          feeSats: excessiveFee,
          feeInput: { ...validFeePayer.feeInput, value: 10_000 + excessiveFee },
          lpChangeSats: 10_000,
        },
        user.pubXOnly,
        { allowPaid: true }
      ),
    /outside allowed bounds/
  );
  // Re-using contract's own vtxoTxid as feeInput
  assert.throws(
    () =>
      validateRenewFeePayer(
        pos,
        feeInfo,
        oldCoin,
        { ...validFeePayer, feeInput: { ...validFeePayer.feeInput, txid: pos.vtxoTxid } },
        user.pubXOnly,
        { allowPaid: true }
      ),
    /invalid fee input txid/
  );
});

// ---------------------------------------------------------------- open modes (strict, next batch)
const FEE_INFO = {
  ...INFO,
  fees: { ...INFO.fees, intentFee: { offchainInput: "expiry - now() > 518400.0 ? 0.002 * amount : 0.0", offchainOutput: "" } },
};
let coinN = 0;
/** A plain Arkade coin of `who` on the simulated operator. */
function plainCoin(who, value, { days = 6.9, preconfirmed = false } = {}) {
  const script = buildDefaultArkScript(who.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay));
  const txid = `c${String(++coinN).padStart(63, "0")}`;
  const coin = {
    txid, vout: 0, value, script: low(script.pkScript), isSpent: false, isPreconfirmed: preconfirmed, isSwept: false, isUnrolled: false,
    virtualStatus: { state: preconfirmed ? "preconfirmed" : "settled" }, status: { confirmed: true },
    createdAt: new Date(Date.now() - DAY * 1000), expiresAt: new Date(Date.now() + days * DAY * 1000),
  };
  ark.coins.set(`${txid}:0`, coin);
  return coin;
}
const QUORUM = { threshold: 2, oracles: [1, 2, 3].map((i) => ({ pubkey: keyFromHex(String(i).repeat(64)).pubHex })) };
function strictQuote(extra = {}) {
  const quoteId = `q-strict-${++coinN}`;
  const q = {
    quoteId, side: "short", currency: "USD", pair: "BTC-USD", notional: 10, notionalUsd: 10, spotPrice: 90_000, spotUsd: 90_000,
    termSecs: DAY, fundingRateBpsPerDay: 3, oracleQuorum: QUORUM, userCollateralSats: 11_111, lpCollateralSats: 11_111,
    totalCollateralSats: 22_222, expiresAt: NOW + 600, lpPubkey: lpKey.pubHex, ...extra,
  };
  lp.store.update((d) => void (d.quotes[quoteId] = structuredClone(q)));
  return q;
}
/** The wallet's strict open against the LP and the simulated operator. */
async function openStrict(q, userCoin, { change } = {}) {
  sent = [];
  ark.calls = [];
  tamper = change || ((_m, r) => r);
  const w = Object.create(wallet);
  w.wallet = { getVtxos: async () => [userCoin] };
  w._coins = { isReserved: () => false, reserve: () => {}, release: () => {} };
  w._pickOpenCoin = async () => userCoin;
  try {
    return await w._openStrict([], {
      getQ: () => q, getQuote: async () => {}, t: { pubkey: lpKey.pubHex, preferNip17: true }, lpName: "test",
      cur: "USD", posSide: "short", opts: {}, status: () => {},
    });
  } finally {
    tamper = (_m, r) => r;
    await new Promise((r) => setTimeout(r, 30));
  }
}

test("a strict open puts both coins in one batch and both sides keep the same position", async () => {
  ark.info = FEE_INFO;
  try {
    const userCoin = plainCoin(user, 30_000); // fresh: the user pays 0.2% of it
    const lpCoin = plainCoin(lpKey, 50_000, { days: 3 }); // free for the LP
    const q = strictQuote();
    const pos = await openStrict(q, userCoin);
    assert.equal(pos.status, "open");
    assert.equal(pos.openMode, "strict");
    assert.equal(pos.vtxoTxid, ark.leaf.id);
    assert.ok(ark.calls.includes("forfeit"));
    assert.equal(ark.coins.get(`${userCoin.txid}:0`).isSpent, true);
    assert.equal(ark.coins.get(`${lpCoin.txid}:0`).isSpent, true);
    const contract = ark.coins.get(`${pos.vtxoTxid}:0`);
    assert.equal(contract.value, 22_222);
    assert.equal(contract.isPreconfirmed, false);
    // the user's change: its coin less its collateral and the fee on its coin and on the LP's part
    const userFee = Math.ceil(0.002 * 30_000) + 0; // the LP coin is free, so its part costs nothing
    assert.equal(Number(ark.out(1).amount), 30_000 - 11_111 - userFee);
    assert.equal(Number(ark.out(2).amount), 50_000 - 11_111);
    const rec = atLp(pos.positionId);
    assert.equal(rec.vtxoTxid, pos.vtxoTxid);
    for (const m of [pos.disputeManifest, rec.disputeManifest]) {
      assert.equal(m.vtxo_outpoint, `${pos.vtxoTxid}:0`);
      assert.ok(manifestSigValid(m, m.user_manifest_sig_hex, user.pubHex));
      assert.ok(manifestSigValid(m, m.lp_manifest_sig_hex, lpKey.pubHex));
    }
    assert.ok(pos.exitSuite.refund.user_sig);
    assert.equal(rec.exitSuite.refund.user_sig, pos.exitSuite.refund.user_sig);
    assert.equal(ark.streams.size, 0, "event streams closed");
  } finally {
    ark.info = INFO;
  }
});

test("a strict open works with a leaf per intent (arkd) and a leaf per output", async () => {
  ark.info = FEE_INFO;
  try {
    for (const fault of [{}, { leafPerOutput: true }]) {
      const userCoin = plainCoin(user, 30_000);
      plainCoin(lpKey, 50_000, { days: 3 });
      ark.fault = fault;
      const pos = await openStrict(strictQuote(), userCoin);
      assert.equal(pos.vtxoTxid, ark.leaf.id, JSON.stringify(fault));
      assert.equal(ark.coins.get(`${pos.vtxoTxid}:0`).value, 22_222);
      assert.equal(ark.leaves.length, fault.leafPerOutput ? 3 : 1);
    }
  } finally {
    ark.fault = {};
    ark.info = INFO;
  }
});

test("a batch that puts the contract at another output than the first gets no forfeit", async () => {
  ark.info = FEE_INFO;
  try {
    const userCoin = plainCoin(user, 30_000);
    plainCoin(lpKey, 50_000, { days: 3 });
    ark.fault = { reversedLeaf: true };
    await assert.rejects(openStrict(strictQuote(), userCoin), /another output than the first/);
    assert.ok(!ark.calls.includes("forfeit"));
    assert.equal(ark.coins.get(`${userCoin.txid}:0`).isSpent, false);
  } finally {
    ark.fault = {};
    ark.info = INFO;
  }
});

test("a strict open is refused before signing when the LP cheats", async () => {
  ark.info = FEE_INFO;
  try {
    const cases = [
      ["outputs", (m, r) => (m === "open/strict/propose" ? { ...r, outputs: r.outputs.map((o, i) => (i === 1 ? { ...o, amount: o.amount - 50 } : o)) } : r), /other batch outputs/],
      ["fee", (m, r) => (m === "open/strict/propose" ? { ...r, feeSats: r.feeSats + 50 } : r), /other batch outputs/],
      ["coin", (m, r) => (m === "open/strict/propose" ? { ...r, lpInput: { ...r.lpInput, value: r.lpInput.value + 1 } } : r), /not a live coin/],
      ["contract", (m, r) => (m === "open/strict/propose" ? { ...r, contractPkScriptHex: r.contractPkScriptHex.slice(0, -2) + (r.contractPkScriptHex.endsWith("00") ? "01" : "00") } : r), /wrong contract/],
      ["notional", (m, r) => {
        if (m !== "open/strict/coin") return r;
        const { lp_manifest_sig_hex, ...f } = r.disputeManifest;
        return { ...r, disputeManifest: { ...f, notional_fiat: 5, lp_manifest_sig_hex } };
      }, /notional/],
      ["manifest version", (m, r) => {
        if (m !== "open/strict/coin") return r;
        const { lp_manifest_sig_hex, ...f } = r.disputeManifest;
        return { ...r, disputeManifest: { ...f, manifest_version: 5, lp_manifest_sig_hex } };
      }, /another version/],
      ["LP change script", (m, r) => {
        if (m !== "open/strict/propose") return r;
        return { ...r, lpChangeScriptHex: "", outputs: r.outputs.map((o, i) => (i === 2 ? { ...o, scriptHex: "" } : o)) };
      }, /not a taproot/],
    ];
    for (const [what, change, why] of cases) {
      const userCoin = plainCoin(user, 30_000);
      plainCoin(lpKey, 50_000, { days: 3 });
      await assert.rejects(openStrict(strictQuote(), userCoin, { change }), why, what);
      assert.ok(!sent.includes("open/strict/forfeit"), what);
      assert.equal(ark.coins.get(`${userCoin.txid}:0`).isSpent, false, what);
    }
    // the LP names the user's own coin as its input
    const userCoin = plainCoin(user, 30_000);
    plainCoin(lpKey, 50_000, { days: 3 });
    await assert.rejects(
      openStrict(strictQuote(), userCoin, {
        change: (m, r) => (m === "open/strict/propose" ? { ...r, lpInput: { ...r.lpInput, txid: userCoin.txid, vout: 0 } } : r),
      }),
      /your own coin/
    );
  } finally {
    ark.info = INFO;
  }
});

test("the LP refuses a strict open with a user coin that is swept, or not the one it says", async () => {
  const userScript = buildDefaultArkScript(user.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay));
  plainCoin(lpKey, 50_000, { days: 3 });
  const rec = (c, value = c.value) => ({ txid: c.txid, vout: 0, value, tapTreeHex: low(userScript.encode()), leafScriptHex: low(userScript.forfeit()[1].subarray(0, -1)) });
  const propose = (userInput) =>
    lp.handleRpc("open/strict/propose", {
      quoteId: strictQuote().quoteId, userPubHex: user.pubHex, manifestVersion: 4, userTreeKeyHex: `02${randomEvenKey().pubHex}`,
      userInput, userChangeScriptHex: low(userScript.pkScript),
    });
  const swept = plainCoin(user, 30_000);
  swept.isSwept = true;
  await assert.rejects(propose(rec(swept)), /not a live coin/);
  const c = plainCoin(user, 30_000);
  await assert.rejects(propose(rec(c, 29_000)), /not a live coin/);
  await assert.rejects(propose({ ...rec(c), vout: -1 }), /bad userInput/);
  c.script = "5120" + "11".repeat(32);
  await assert.rejects(propose(rec(c)), /not a live coin/);
});

test("the LP refuses a strict open with a user coin that names the LP's key", async () => {
  const lpScript = buildDefaultArkScript(lpKey.pubXOnly, server.pubXOnly, BigInt(INFO.unilateralExitDelay));
  const c = plainCoin(lpKey, 30_000);
  const q = strictQuote();
  await assert.rejects(
    lp.handleRpc("open/strict/propose", {
      quoteId: q.quoteId, userPubHex: user.pubHex, manifestVersion: 4, userTreeKeyHex: `02${randomEvenKey().pubHex}`,
      userInput: { txid: c.txid, vout: 0, value: 30_000, tapTreeHex: low(lpScript.encode()), leafScriptHex: low(lpScript.forfeit()[1].subarray(0, -1)) },
      userChangeScriptHex: c.script,
    }),
    /LP's key/
  );
});

test("a paid batch only anchors a coin that is not in a batch yet", async () => {
  ark.info = FEE_INFO;
  try {
    // a fresh coin that is already in a batch (a strict open's): neither side pays to batch it again
    const pos = openPosition({}, { isPreconfirmed: false, expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) });
    await assert.rejects(
      lp.handleRpc("renew/propose", { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${randomEvenKey().pubHex}`, allowPaid: true }),
      /free/
    );
    unchanged(pos);
  } finally {
    ark.info = INFO;
  }
});

test("next batch: the user pays the anchoring fee with a coin of its own", async () => {
  ark.info = FEE_INFO;
  try {
    const pos = openPosition({}, { isPreconfirmed: true, expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) });
    const feeCoin = plainCoin(user, 2_000, { days: 3 }); // free itself
    const w = Object.create(wallet);
    w._coins = { isReserved: () => false, reserve: () => {}, release: () => {} };
    w.wallet = { getVtxos: async () => [feeCoin] };
    ark.fault = {};
    const r = await w.renewPosition(pos.positionId, { allowPaid: true, userPays: true });
    await new Promise((res) => setTimeout(res, 30));
    assert.equal(r.totalCollateralSats, pos.totalCollateralSats);
    assert.equal(ark.coins.get(`${r.vtxoTxid}:0`).value, pos.totalCollateralSats);
    assert.equal(ark.coins.get(`${feeCoin.txid}:0`).isSpent, true);
    assert.equal(Number(ark.out(1).amount), 2_000 - Math.ceil(0.002 * pos.totalCollateralSats));
    assert.equal(low(ark.out(1).script), feeCoin.script);
  } finally {
    ark.info = INFO;
  }
});

test("a v8 contract renews into v8; its watchtower may start near the end of the new batch", async () => {
  const before = W.getWatchtowerPubkey();
  try {
    for (const pub of [randomEvenKey().pubHex, ""]) {
      W.setWatchtowerPubkey(pub);
      const oracles = [1, 2, 3].map((i) => keyFromHex(String(i).repeat(64)).pubHex);
      const pos = openPosition({
        totalCollateralSats: 33_400,
        disputeManifest: {
          manifest_version: 8, ends_at: NOW - DAY, slot_interval_secs: 600, oracle_quorum_threshold: 2, oracle_pubkeys_hex: oracles,
          early_exit_fee_bps: 0, opening_fee_bps: 10, fee_payer_role: "user", exit_reserve_sats: 660, oracle_fee_sats: 0, wipeout_threshold_bps: 1_000,
        },
      });
      const renewed = await renew(pos);
      const m = renewed.disputeManifest;
      const refund = btc.Transaction.fromRaw(hex.decode(renewed.exitSuite.refund.tx_hex), { allowUnknownOutputs: true });
      assert.equal(refund.lockTime, pub ? m.watchtower_start_at : m.ends_at + DAY);
      assert.equal(m.manifest_version, 8);
      const want = watchtowerBountyTerms(pub || null, 33_400, pub ? m.watchtower_start_at : 0);
      assert.equal(want.watchtower_bounty_sats > 0, Boolean(pub));
      if (pub) assert.ok(Math.abs(m.watchtower_start_at - (Date.now() / 1000 + 604_672 - 1.5 * DAY)) < 60, `${m.watchtower_start_at}`);
      for (const k of Object.keys(want)) assert.equal(m[k], want[k], k);
      assert.ok(manifestSigValid(atLp(pos.positionId).disputeManifest, m.user_manifest_sig_hex, user.pubHex));
    }
  } finally {
    W.setWatchtowerPubkey(before);
  }
});

test("the wallet opens a v8 contract, offchain and in a batch, only with the right start for its watchtower", async () => {
  const before = W.getWatchtowerPubkey();
  const realCoins = lp.wallet.getVtxos;
  const tower = randomEvenKey().pubHex;
  W.setWatchtowerPubkey(tower);
  const quoted = () => strictQuote({ manifestV7: true, openingFeeBps: 10, feePayerRole: "user", exitReserveSats: 400, oracleFeeSats: 0, wipeoutThresholdBps: 1_000 });
  const openFast = async (userCoin, change) => {
    const q = quoted();
    sent = [];
    tamper = change || ((_m, r) => r);
    const w = Object.create(wallet);
    Object.assign(w, {
      wallet: { getVtxos: async () => [userCoin] },
      _coins: { isReserved: () => false, reserve: () => {}, release: () => {}, pick: ([c]) => c },
      _pickOpenCoin: async () => userCoin,
      checkedQuote: async () => q,
    });
    try {
      return await w.openPosition(10, { pubkey: lpKey.pubHex, preferNip17: true }, "test", "USD", "short", { openMode: "fast" });
    } finally {
      tamper = (_m, r) => r;
    }
  };
  // the refund, which always pays the watchtower, is not valid before its start either
  const refundAt = (p) => btc.Transaction.fromRaw(hex.decode(p.exitSuite.refund.tx_hex), { allowUnknownOutputs: true }).lockTime;
  const refundWaits = (p) => assert.equal(refundAt(p), p.disputeManifest.watchtower_start_at);
  const early = (method) => (m, r) => {
    if (m !== method) return r;
    const tx = hex.decode(r.exitSuite.refund.tx_hex);
    new DataView(tx.buffer, tx.byteOffset).setUint32(tx.length - 4, Math.floor(Date.now() / 1000) + 2 * DAY, true);
    return { ...r, exitSuite: { ...r.exitSuite, refund: { ...r.exitSuite.refund, tx_hex: hex.encode(tx) } } };
  };
  const near = (m, at) => assert.ok(Math.abs(m.watchtower_start_at - at) < 60, `${m.watchtower_start_at} is not about ${at}`);
  const later = (method) => (m, r) =>
    m === method ? { ...r, disputeManifest: { ...r.disputeManifest, watchtower_start_at: r.disputeManifest.watchtower_start_at - 3 * DAY } } : r;
  try {
    const now = Date.now() / 1000;
    let lpCoin = plainCoin(lpKey, 50_000, { days: 5 });
    lp.wallet.getVtxos = async () => [lpCoin];
    // the LP's coin is the first to expire
    const fast = await openFast(plainCoin(user, 30_000, { days: 6 }));
    assert.equal(fast.disputeManifest.manifest_version, 8);
    assert.deepEqual(fast.disputeManifest, atLp(fast.positionId).disputeManifest);
    near(fast.disputeManifest, now + 3.5 * DAY);
    refundWaits(fast);

    lpCoin.isSpent = false;
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), later("open/propose")), /watchtower start/);
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), early("open/propose")), /refund.*(lock|early|time)/i);
    const hidden = (m, r) => (m === "open/propose" ? { ...r, lpCkB64: undefined } : r);
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), hidden), /which coin it uses/);
    const swapped = (m, r) => (m === "open/propose" ? { ...r, lpCkB64: r.userCkB64 } : r);
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), swapped), /checkpoint it sent/);
    // another coin of the LP next to the ones it shows, which may expire sooner
    const extra = (field) => (m, r) => {
      if (m !== "open/propose") return r;
      const tx = btc.Transaction.fromPSBT(base64.decode(r[field]), { allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true });
      tx.addInput({ txid: "cc".repeat(32), index: 0, witnessUtxo: { script: tx.getOutput(0).script, amount: 1_000n } });
      return { ...r, [field]: base64.encode(tx.toPSBT()) };
    };
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), extra("arkTxB64")), /3 coins instead of 2/);
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), extra("lpCkB64")), /checkpoint/);
    assert.ok(!sent.includes("open/finalize"));

    lpCoin = plainCoin(lpKey, 50_000, { days: 5 }); // the other one is still promised
    // a fresh batch gives the whole 7 days, whatever the coins had left
    const strict = await openStrict(quoted(), plainCoin(user, 30_000, { days: 3 }));
    assert.equal(strict.disputeManifest.manifest_version, 8);
    near(strict.disputeManifest, now + 604_672 - 1.5 * DAY);
    refundWaits(strict);
    // a roll keeps the batch, and so the start, whatever the LP says
    await assert.rejects(roll(mine(strict.positionId), later("roll/propose")), /watchtower start/);
    const rolled = await roll(mine(strict.positionId));
    assert.equal(rolled.disputeManifest.manifest_version, 8);
    refundWaits(rolled);
    near(rolled.disputeManifest, ark.coins.get(`${strict.vtxoTxid}:0`).expiresAt / 1000 - 1.5 * DAY);
    lpCoin = plainCoin(lpKey, 50_000, { days: 5 });
    await assert.rejects(openStrict(quoted(), plainCoin(user, 30_000, { days: 3 }), { change: later("open/strict/coin") }), /watchtower start/);
  } finally {
    lp.wallet.getVtxos = realCoins;
    W.setWatchtowerPubkey(before);
  }
});

test("the bounty names the backup watchtowers, in the refund and the v8 manifest, and the LP cannot change them", async () => {
  const before = W.getWatchtowerPubkey();
  const realCoins = lp.wallet.getVtxos;
  const [tower, b1, b2, b3] = [0, 1, 2, 3].map(() => randomEvenKey().pubHex);
  W.setWatchtowerPubkey(tower);
  W.setDiscoveredWatchtowers([tower, b1, b2, b3].map((pubkey) => ({ pubkey })));
  const openFast = async (userCoin, change) => {
    const q = strictQuote({ manifestV7: true, openingFeeBps: 10, feePayerRole: "user", exitReserveSats: 400, oracleFeeSats: 0, wipeoutThresholdBps: 1_000 });
    sent = [];
    tamper = change || ((_m, r) => r);
    const w = Object.create(wallet);
    Object.assign(w, {
      wallet: { getVtxos: async () => [userCoin] },
      _coins: { isReserved: () => false, reserve: () => {}, release: () => {}, pick: ([c]) => c },
      _pickOpenCoin: async () => userCoin,
      checkedQuote: async () => q,
    });
    try {
      return await w.openPosition(10, { pubkey: lpKey.pubHex, preferNip17: true }, "test", "USD", "short", { openMode: "fast" });
    } finally {
      tamper = (_m, r) => r;
    }
  };
  try {
    assert.deepEqual(W.getWatchtowerBackups(), [b1, b2], "the first two others of the list");
    lp.wallet.getVtxos = async () => [plainCoin(lpKey, 50_000, { days: 5 })];
    const pos = await openFast(plainCoin(user, 30_000, { days: 6 }));
    const spec = pos.exitSuite.bounty;
    assert.deepEqual([spec.primary_pubkey, ...spec.backup_pubkeys], [tower, b1, b2]);
    const script = bountyScriptOf(spec).pkScriptHex;
    const refund = btc.Transaction.fromRaw(hex.decode(pos.exitSuite.refund.tx_hex), { allowUnknownOutputs: true });
    assert.equal(hex.encode(refund.getOutput(2).script), script);
    assert.equal(pos.disputeManifest.manifest_version, 8);
    assert.equal(pos.disputeManifest.watchtower_bounty_script_hex, script);
    assert.equal(pos.disputeManifest.watchtower_fee_script_hex, payoutScriptHex(tower), "only the primary's fee wallet");
    assert.deepEqual(pos.disputeManifest, atLp(pos.positionId).disputeManifest);

    // a spec that does not describe the refund, which the watchtowers would refuse
    const otherSpec = (m, r) =>
      m === "open/propose" ? { ...r, exitSuite: { ...r.exitSuite, bounty: { ...r.exitSuite.bounty, backup_pubkeys: [b3] } } } : r;
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), otherSpec), /does not match its refund/);
    // a refund whose bounty a watchtower of the LP's choice may also sweep
    const lpBackup = (m, r) => {
      if (m !== "open/propose") return r;
      const tx = btc.Transaction.fromRaw(hex.decode(r.exitSuite.refund.tx_hex), { allowUnknownOutputs: true });
      const theirs = { primary_pubkey: tower, backup_pubkeys: [lpKey.pubHex], backup_csv: 4 };
      tx.updateOutput(2, { script: bountyScriptOf(theirs).pkScript });
      return { ...r, exitSuite: { ...r.exitSuite, refund: { ...r.exitSuite.refund, tx_hex: hex.encode(tx.unsignedTx) } } };
    };
    await assert.rejects(openFast(plainCoin(user, 30_000, { days: 6 }), lpBackup), /did not choose/);
  } finally {
    lp.wallet.getVtxos = realCoins;
    W.setDiscoveredWatchtowers([]);
    W.setWatchtowerPubkey(before);
  }
});

// ---- v9: the long side is locked for the term

const LOCK_TERM = 28 * DAY;
/** Open a v9 contract through the real wallet and LP, offchain. */
async function openLocked(side, { change, quote = {}, days = 6.5, lpDays = days } = {}) {
  const long = side === "long";
  const q = strictQuote({
    side, termSecs: LOCK_TERM, longLock: true, manifestV7: true, openingFeeBps: 10, feePayerRole: "user", exitReserveSats: 400, oracleFeeSats: 0,
    wipeoutThresholdBps: 1_000, fundingRateBpsPerDay: long ? -3 : 3, ...quote,
  });
  const userCoin = plainCoin(user, 30_000, { days });
  sent = [];
  tamper = change || ((_m, r) => r);
  const w = Object.create(wallet);
  Object.assign(w, {
    wallet: { getVtxos: async () => [userCoin] },
    _coins: { isReserved: () => false, reserve: () => {}, release: () => {}, pick: ([c]) => c },
    _pickOpenCoin: async () => userCoin,
    checkedQuote: async () => q,
  });
  const realCoins = lp.wallet.getVtxos;
  lp.wallet.getVtxos = async () => [plainCoin(lpKey, 50_000, { days: lpDays })];
  try {
    return await w.openPosition(10, { pubkey: lpKey.pubHex, preferNip17: true, longLock: true }, "test", "USD", side, { openMode: "fast" });
  } finally {
    lp.wallet.getVtxos = realCoins;
    tamper = (_m, r) => r;
  }
}
const sameScripts = (id) => {
  for (const k of ["vtxoTxid", "contractPkScriptHex", "contractTapTreeHex", "settleScriptHex", "exitScriptHex", "disputeScriptHex", "disputeControlBlockHex", "disputeCsvSequence"]) {
    assert.deepEqual(atLp(id)[k], mine(id)[k], k);
  }
  assert.equal(hex.encode(sdk.VtxoScript.decode(hex.decode(mine(id).contractTapTreeHex)).pkScript), mine(id).contractPkScriptHex);
  assert.equal(mine(id).disputeManifest.vtxo_pk_script_hex, mine(id).contractPkScriptHex);
  assert.deepEqual(atLp(id).disputeManifest, mine(id).disputeManifest);
};
const at = async (secs, f) => {
  const real = Date.now;
  Date.now = () => real() + secs * 1000;
  try {
    return await f();
  } finally {
    Date.now = real;
  }
};

test("v9: a locked position opens, renews with a shorter wait, and stays locked", async () => {
  for (const side of ["long", "short"]) {
    const pos = await openLocked(side);
    const m = pos.disputeManifest;
    assert.equal(m.manifest_version, 9);
    assert.equal(m.ends_at - m.opened_at, LOCK_TERM);
    assert.ok(m.long_exit_delay_secs >= LOCK_TERM && m.long_exit_delay_secs < LOCK_TERM + 512);
    sameScripts(pos.positionId);

    // ten days later the coin is renewed: the new one waits for the 18 days that are left
    const renewed = await at(10 * DAY, () => {
      ark.coins.get(`${pos.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 2 * DAY * 1000);
      return renew(pos);
    });
    assert.notEqual(renewed.contractPkScriptHex, pos.contractPkScriptHex);
    assert.equal(renewed.disputeManifest.ends_at, m.ends_at);
    const left = renewed.disputeManifest.long_exit_delay_secs;
    assert.ok(Math.abs(left - 18 * DAY) <= 1_024, `${left}`);
    sameScripts(pos.positionId);

    // and after the term it is an ordinary contract
    const over = await at(LOCK_TERM + DAY, () => {
      ark.coins.get(`${renewed.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 2 * DAY * 1000);
      return renew(renewed);
    });
    assert.equal(over.disputeManifest.long_exit_delay_secs, Number(INFO.unilateralExitDelay));
    sameScripts(pos.positionId);
  }
});

test("v9: a term of weeks lives on coins of a week, with a watchtower for the day the LP does not renew", async () => {
  for (const side of ["long", "short"]) {
    // a coin too short to renew in time is refused: by the LP...
    await assert.rejects(openLocked(side, { lpDays: 2.5 }), /renewing its coins/);
    assert.ok(!sent.includes("open/finalize"));
    // ...and by the app, whatever the LP says
    const real = wallet._expiryOf;
    wallet._expiryOf = async () => Math.floor(Date.now() / 1000) + 2.5 * DAY;
    try {
      await assert.rejects(openLocked(side), /expires on Arkade too soon for this term/);
    } finally {
      delete wallet._expiryOf;
      assert.equal(wallet._expiryOf, real);
    }
    assert.ok(!sent.includes("open/finalize"));

    let pos = await openLocked(side);
    const { ends_at, opened_at } = pos.disputeManifest;
    for (let week = 0; ; week++) {
      const expires = Math.floor(new Date(ark.coins.get(`${pos.vtxoTxid}:0`).expiresAt).getTime() / 1000);
      const m = pos.disputeManifest;
      // each coin on its own can be put onchain, paid, before it expires and long before the term ends
      assert.ok(m.watchtower_bounty_sats > 0);
      assert.ok(Math.abs(expires - m.watchtower_start_at - 22 * 3_600) < 300, `${side} ${expires - m.watchtower_start_at}`);
      assert.deepEqual([m.ends_at, m.opened_at, m.funding_rate_bps_per_day], [ends_at, opened_at, pos.fundingRateBpsPerDay]);
      sameScripts(pos.positionId);
      if (expires > ends_at) {
        assert.ok(week >= 4, `${week}`);
        break;
      }
      assert.ok(m.watchtower_start_at < ends_at);
      // the app renews by itself with five days left
      const before = { expiresAt: expires * 1_000, swept: false, steps: 0 };
      assert.equal(autoRenewal(pos, before, { nowSecs: expires - 5 * DAY - 60 }), null);
      assert.equal(autoRenewal(pos, before, { nowSecs: expires - 5 * DAY + 60 }), "renew");
      const prev = pos;
      pos = await at(expires - 1.5 * DAY - Date.now() / 1_000, () => renew(prev));
    }
  }
});

test("v9: no term of weeks without the user's own watchtower", async () => {
  const before = W.getWatchtowerPubkey();
  W.setWatchtowerPubkey("");
  try {
    for (const side of ["long", "short"]) {
      await assert.rejects(openLocked(side), /needs a watchtower: set one/);
      assert.ok(!sent.includes("open/finalize"));
    }
  } finally {
    W.setWatchtowerPubkey(before);
  }
  await assert.rejects(
    openLocked("short", { change: (m, r) => (m === "open/propose" ? { ...r, disputeManifest: { ...r.disputeManifest, watchtower_bounty_sats: 0 } } : r) }),
    /pays no watchtower/
  );
  assert.ok(!sent.includes("open/finalize"));
});

test("v9: an LP that changes the lock gets no signature, at the opening and at a renewal", async () => {
  const lockOf = (method, f) => (m, r) => (m === method ? f(structuredClone(r)) : r);
  const manifest = (edit) => lockOf("open/propose", (r) => (edit(r.disputeManifest), r));
  for (const side of ["long", "short"]) {
    await assert.rejects(openLocked(side, { change: manifest((m) => (m.long_exit_delay_secs += 512)) }), /wrong|refus/i);
    await assert.rejects(openLocked(side, { change: manifest((m) => (m.long_exit_delay_secs = 2_048)) }), /wrong|refus/i);
    await assert.rejects(openLocked(side, { change: manifest((m) => (m.ends_at += DAY)) }), /wrong|refus/i);
    await assert.rejects(openLocked(side, { change: manifest((m) => (m.manifest_version = 8)) }), /does not lock/);
    assert.ok(!sent.includes("open/finalize"));

    const pos = await openLocked(side);
    ark.coins.get(`${pos.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 2 * DAY * 1000);
    for (const longExitDelaySecs of [2_048, LOCK_TERM - 10 * DAY, LOCK_TERM + 10 * DAY, undefined]) {
      const change = lockOf("renew/propose", (r) => ({ ...r, longExitDelaySecs }));
      await assert.rejects(renew(pos, { change }), /refusing to sign/, `${side} ${longExitDelaySecs}`);
      unchanged(pos);
    }
  }
});

test("v9: the LP quotes a lock only for a term it offers and can lock, and only when it is switched on", async () => {
  const start = (manifestV9) =>
    createLpServer({
      enableHttp: false, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "lp-v9-quote-")), lpName: "v9-quote", lpKeyHex: lpKey.privHex,
      relays: [], manifestV7: true, manifestV8: true, manifestV9, offerTiers: [28, 300, 340].map((d) => ({ termSecs: d * DAY, fundingRateBpsPerDay: 1, spreadBps: 5 })),
    });
  const ask = (server, days, extra = {}) =>
    server.handleRpc("quote", { notional: 10, currency: "USD", side: "short", termSecs: days * DAY, longLock: true, maxManifestVersion: 9, ...extra });
  const mocked = globalThis.fetch;
  globalThis.fetch = async (u, o) => {
    const url = String(u?.url || u);
    if (/coinbase\.com/.test(url)) return Response.json({ data: { amount: "60000" } });
    if (/bitstamp/.test(url)) return Response.json({ last: "60000" });
    return mocked(u, o);
  };
  const on = await start(true);
  const off = await start(false);
  try {
    assert.equal((await ask(on, 28)).longLock, true);
    assert.equal((await ask(on, 300)).longLock, true);
    assert.equal((await ask(on, 28, { longLock: undefined })).longLock, undefined, "never unasked");
    await assert.rejects(ask(on, 27), /does not offer this term/);
    await assert.rejects(ask(on, 340), /too long to lock/);
    await ask(on, 340, { longLock: undefined });
    await assert.rejects(ask(on, 28, { maxManifestVersion: 8 }), /no terms that lock/);
    await assert.rejects(ask(off, 28), /no terms that lock/);
  } finally {
    globalThis.fetch = mocked;
    await on.close?.();
    await off.close?.();
  }
});

test("v9: the LP lets a locked long not out, and a short at any time", async () => {
  const long = await openLocked("long");
  const id = long.positionId;
  const ask = (method, positionId) => lp.handleRpc(method, { positionId, vtxoTxid: atLp(positionId).vtxoTxid, userPubHex: user.pubHex, manifestVersion: 4, maxManifestVersion: 9 });
  for (const method of ["close/propose", "close_l1/propose"]) await assert.rejects(ask(method, id), /this long is locked until/, method);
  await assert.rejects(wallet.forceOffchainDisputeExit(id, 90_000), /locked until/);
  await assert.rejects(wallet.forceDisputeExit(id, 90_000), /locked until/);
  // the end of the term: nothing about the lock is left
  // (whether the LP has a price at that moment depends on the tests before this one)
  const free = (method, positionId) => ask(method, positionId).catch((e) => assert.doesNotMatch(e.message, /locked/, method));
  await at(LOCK_TERM + 60, () => free("close/propose", id));

  const short = await openLocked("short");
  for (const method of ["close/propose", "close_l1/propose"]) {
    await free(method, short.positionId);
  }
});

test("v9: a roll keeps the lock, only on the user's own tap when it is long", async () => {
  const at90 = { spotPrice: PRICE, spotUsd: PRICE, userCollateralSats: 16_700, lpCollateralSats: 16_700, totalCollateralSats: 33_400, termSecs: DAY };
  const { fetch } = globalThis;
  for (const side of ["long", "short"]) {
    const pos = await openLocked(side, { quote: at90 });
    globalThis.fetch = priceFeeds;
    try {
      if (side === "long") await assert.rejects(wallet.prepareRoll(pos.positionId, { auto: true, expectedSpot: PRICE }), /locks this long again/);
      // an app that does not know v9 cannot roll it into a contract without the lock
      const old = { positionId: pos.positionId, manifestVersion: 4, maxManifestVersion: 8, termSecs: DAY };
      await assert.rejects(lp.handleRpc("roll/propose", old), /refresh the app/);
      // nor can the LP
      const drop = (m, r) => (m === "roll/propose" ? { ...r, disputeManifest: { ...r.disputeManifest, manifest_version: 8 } } : r);
      await assert.rejects(roll(pos, drop), /refus|wrong/i);
      const shorter = (m, r) => (m === "roll/propose" ? { ...r, disputeManifest: { ...r.disputeManifest, long_exit_delay_secs: 2_048 } } : r);
      await assert.rejects(roll(pos, shorter), /refus|wrong/i);
      // a new term of weeks needs the watchtower as the first one did
      const unpaid = (m, r) => (m === "roll/propose" ? { ...r, disputeManifest: { ...r.disputeManifest, watchtower_bounty_sats: 0 } } : r);
      await assert.rejects(roll(pos, unpaid), /pays no watchtower/);
      const watchtower = W.getWatchtowerPubkey();
      W.setWatchtowerPubkey("");
      try {
        await assert.rejects(roll(pos, unpaid), /needs a watchtower: set one/);
        await assert.rejects(roll(pos), /watchtower/i);
      } finally {
        W.setWatchtowerPubkey(watchtower);
      }
      assert.ok(!sent.includes("roll/finalize"));
    } finally {
      globalThis.fetch = fetch;
    }
    const rolled = await at(3_600, () => roll(pos));
    assert.equal(rolled.disputeManifest.manifest_version, 9);
    assert.ok(rolled.disputeManifest.ends_at > pos.disputeManifest.ends_at);
    assert.ok(rolled.disputeManifest.long_exit_delay_secs >= DAY);
    sameScripts(pos.positionId);
  }
});

test("v9: the wallet opens no lock that it did not ask for", async () => {
  const q = strictQuote({ manifestV7: true, openingFeeBps: 10, feePayerRole: "user", exitReserveSats: 400, oracleFeeSats: 0, wipeoutThresholdBps: 1_000, longLock: true });
  assert.throws(() => wallet._checkLockAgreed({ ...q, longLock: undefined }, { manifest_version: 9 }), /locks the long side/);
  assert.throws(() => wallet._checkLockAgreed(q, { manifest_version: 8 }), /does not lock/);
  const locked = await openStrict(q, plainCoin(user, 30_000, { days: 3 }), {}).catch((e) => e);
  // a strict open makes the same contract as an instant one
  assert.equal(locked.disputeManifest?.manifest_version, 9, locked.message);
  sameScripts(locked.positionId);
});

// ---- A coin renewed where this browser did not see it (another device, a lost reply)

/** Renew `pos`, then make this browser forget it: its record holds the old, spent coin again. */
async function renewedElsewhere(pos) {
  const r = await renew(pos);
  const map = JSON.parse(mem.get("p2pfiat_user_positions"));
  map[pos.positionId] = structuredClone(pos);
  mem.set("p2pfiat_user_positions", JSON.stringify(map));
  assert.equal(ark.coins.get(`${pos.vtxoTxid}:0`).isSpent, true);
  return r;
}

test("a coin renewed elsewhere: the app takes the LP's coin over and renews it again", async () => {
  const pos = openPosition();
  const r = await renewedElsewhere(pos);
  // what the user saw: every renewal failed on the spent coin
  await assert.rejects(renew(pos), /already spent/);
  const adopted = await wallet.adoptLpCoin(pos.positionId);
  assert.equal(adopted.vtxoTxid, r.vtxoTxid);
  assert.equal(mine(pos.positionId).prevVtxoTxid, pos.vtxoTxid);
  assert.deepEqual(mine(pos.positionId).disputeManifest, atLp(pos.positionId).disputeManifest);
  assert.deepEqual(registered.at(-1), [pos.positionId, r.vtxoTxid], "the watchtower gets the live coin");
  for (const k of ["notional", "openedAt", "totalCollateralSats", "fundingRateBpsPerDay"]) assert.equal(mine(pos.positionId)[k], pos[k], k);
  ark.coins.get(`${r.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 3 * DAY * 1000);
  const again = await renew(mine(pos.positionId));
  assert.notEqual(again.vtxoTxid, r.vtxoTxid);
  assert.equal(atLp(pos.positionId).vtxoTxid, again.vtxoTxid);
});

test("the app's sync with the LP finds a coin renewed elsewhere before a renewal fails", async () => {
  const pos = openPosition();
  const r = await renewedElsewhere(pos);
  const res = await wallet.syncPositionsFromLp({ pubkey: lpKey.pubHex, preferNip17: true });
  assert.deepEqual(res.adoptedIds, [pos.positionId]);
  assert.equal(mine(pos.positionId).vtxoTxid, r.vtxoTxid);
});

test("the LP's coin is not taken over on the LP's word alone", async () => {
  const pos = openPosition();
  await renewedElsewhere(pos);
  const lpSays = (edit) => (m, res) =>
    m === "positions" ? { ...res, positions: res.positions.map((p) => (p.positionId === pos.positionId ? edit(structuredClone(p)) : p)) } : res;
  const cases = {
    "a manifest this wallet did not sign": (p) => ((p.disputeManifest.user_manifest_sig_hex = "00".repeat(64)), p),
    "a manifest for another coin": (p) => ((p.vtxoTxid = "ef".repeat(32)), p),
    "another amount than the manifest": (p) => ((p.totalCollateralSats += 1), p),
    "a coin Arkade does not have": (p) => {
      p.vtxoTxid = "ef".repeat(32);
      p.disputeManifest.vtxo_outpoint = `${p.vtxoTxid}:0`;
      return p;
    },
  };
  for (const [name, edit] of Object.entries(cases)) {
    tamper = lpSays(edit);
    try {
      assert.equal(await wallet.adoptLpCoin(pos.positionId), null, name);
    } finally {
      tamper = (_m, x) => x;
    }
    assert.equal(mine(pos.positionId).vtxoTxid, pos.vtxoTxid, name);
  }
  // the local coin is not spent: nothing to take over, whatever the LP says
  const fresh = openPosition();
  tamper = lpSays(() => ({ ...atLp(pos.positionId), positionId: fresh.positionId }));
  try {
    assert.equal(await wallet.adoptLpCoin(fresh.positionId), null);
  } finally {
    tamper = (_m, x) => x;
  }
  assert.equal(mine(fresh.positionId).vtxoTxid, fresh.vtxoTxid);
});

// ---- Arkade has a new key: contracts move from the old one

/** The same position with the contract as it was made under Arkade's former key, on both sides. */
function madeUnderOldKey(pos) {
  const m = pos.disputeManifest;
  const quorum = pos.oracleQuorum;
  const { vtxoScript, settleClosure, exitClosure, disputeClosure } = buildDlcContractScript(
    user.pubXOnly, lpKey.pubXOnly, oldServer.pubXOnly, BigInt(INFO.unilateralExitDelay), quorum,
    {
      partyLeaves: true, offchainDisputeV5: true, blindOracleV6: true, manifestV7: true,
      ...(m.manifest_version >= 9 ? { longLock: longLockOf(m) } : {}),
    }
  );
  const delay = BigInt(INFO.unilateralExitDelay);
  const arkOf = (pub) => hex.encode(buildDefaultArkScript(pub, oldServer.pubXOnly, delay).pkScript);
  const vtxoTxid = String(++n).padStart(64, "0");
  const old = {
    ...pos,
    vtxoTxid,
    contractPkScriptHex: hex.encode(vtxoScript.pkScript),
    contractTapTreeHex: hex.encode(vtxoScript.encode()),
    settleScriptHex: hex.encode(settleClosure.script),
    exitScriptHex: hex.encode(exitClosure.script),
    disputeScriptHex: disputeClosure.scriptHex,
    disputeManifest: {
      ...m,
      vtxo_outpoint: `${vtxoTxid}:0`,
      vtxo_pk_script_hex: hex.encode(vtxoScript.pkScript),
      ark_server_pubkey_hex: oldServer.pubHex,
      user_ark_script_hex: arkOf(user.pubXOnly),
      lp_ark_script_hex: arkOf(lpKey.pubXOnly),
      dispute_leaf_hashes_hex: disputeClosure.leafHashesHex,
      oracle_payout_scripts: (m.oracle_payout_scripts || []).map((s) => ({ ...s, ark_script_hex: arkOf(hex.decode(s.pubkey_hex)) })),
    },
  };
  const coin = ark.coins.get(`${pos.vtxoTxid}:0`);
  ark.coins.set(`${vtxoTxid}:0`, { ...coin, txid: vtxoTxid });
  lp.store.update((d) => void (d.positions[pos.positionId] = structuredClone(old)));
  const map = JSON.parse(mem.get("p2pfiat_user_positions"));
  map[pos.positionId] = old;
  mem.set("p2pfiat_user_positions", JSON.stringify(map));
  return old;
}
/** Arkade announces a last day for the old key (seconds from now; 0 for none), or forgets it. */
async function withCutoff(secs, f) {
  const deprecatedSigners = secs === null ? [] : [{ ...INFO.deprecatedSigners[0], cutoffDate: String(secs ? Math.floor(Date.now() / 1000) + secs : 0) }];
  ark.info = { ...INFO, deprecatedSigners: secs === null ? [{ pubkey: `02${sweeper.pubHex}`, cutoffDate: "0" }] : deprecatedSigners };
  setServerKeys(ark.info);
  try {
    return await f();
  } finally {
    ark.info = INFO;
    wallet._useServerInfo(INFO);
  }
}
const onNewKey = (id) => {
  const p = mine(id);
  sameScripts(id);
  const m = p.disputeManifest;
  assert.equal(m.ark_server_pubkey_hex, server.pubHex);
  assert.equal(contractKeyState(p), "current");
  const arkOf = (pub) => hex.encode(buildDefaultArkScript(pub, server.pubXOnly, BigInt(INFO.unilateralExitDelay)).pkScript);
  assert.equal(m.user_ark_script_hex, arkOf(user.pubXOnly));
  assert.equal(m.lp_ark_script_hex, arkOf(lpKey.pubXOnly));
  for (const s of m.oracle_payout_scripts || []) assert.equal(s.ark_script_hex, arkOf(hex.decode(s.pubkey_hex)));
  const tree = sdk.VtxoScript.decode(hex.decode(p.contractTapTreeHex)).scripts;
  assert.ok(tree.some((x) => leafHasPubkey(x, server.pubXOnly)));
  assert.ok(!tree.some((x) => leafHasPubkey(x, oldServer.pubXOnly)), "nothing left of the old key");
  assert.ok(manifestSigValid(m, atLp(id).disputeManifest.user_manifest_sig_hex, user.pubHex));
  // every forced exit is still there, in the app too
  assert.equal(wallet._disputeLeavesOf(p).length, m.dispute_leaf_hashes_hex.length);
};
const KEPT = ["contract_id", "currency", "side", "total_collateral_sats", "notional_fiat", "opened_at", "funding_rate_bps_per_day", "ends_at", "oracle_pubkeys_hex", "oracle_quorum_threshold", "oracle_fee_sats", "opening_fee_bps", "exit_reserve_sats"];

test("new Arkade key: a renewal moves the contract to it, with the same terms", async () => {
  for (const side of ["long", "short"]) {
    for (const quote of [{}, { oracleFeeSats: 400 }]) {
      const pos = madeUnderOldKey(await openLocked(side, { quote }));
      assert.equal(contractKeyState(pos), "old");
      // the forced exit of the old contract still works: the app finds all its leaves
      assert.equal(wallet._disputeLeavesOf(pos).length, pos.disputeManifest.dispute_leaf_hashes_hex.length);
      // long before its last days: the coin has more than six left
      const r = await renew(pos);
      assert.notEqual(r.contractPkScriptHex, pos.contractPkScriptHex);
      for (const k of KEPT) assert.deepEqual(r.disputeManifest[k], pos.disputeManifest[k], `${side} ${k}`);
      onNewKey(pos.positionId);
      // from there it is a contract like any other
      ark.coins.get(`${r.vtxoTxid}:0`).expiresAt = new Date(Date.now() + 2 * DAY * 1000);
      await renew(mine(pos.positionId));
      onNewKey(pos.positionId);
    }
  }
});

/** A v8 contract, without a lock, under the old key. */
const oldV8 = (extra = {}, coin = {}) =>
  madeUnderOldKey(
    openPosition(
      {
        ...priced,
        disputeManifest: {
          manifest_version: 8, ends_at: NOW + DAY, slot_interval_secs: 600, oracle_quorum_threshold: 2, oracle_pubkeys_hex: [1, 2, 3].map((i) => keyFromHex(String(i).repeat(64)).pubHex),
          early_exit_fee_bps: 0, opening_fee_bps: 10, fee_payer_role: "user", exit_reserve_sats: 660, oracle_fee_sats: 0, wipeout_threshold_bps: 1_000,
        },
        ...extra,
      },
      coin
    )
  );

test("new Arkade key: a contract without a lock moves too, at a renewal and at a roll", async () => {
  const pos = oldV8({}, FAR);
  const r = await renew(pos);
  assert.equal(r.disputeManifest.manifest_version, 8);
  onNewKey(pos.positionId);

  const rolled = oldV8({}, FAR);
  await roll(rolled);
  onNewKey(rolled.positionId);
});

test("new Arkade key: a roll of a locked contract with oracle fees moves it", async () => {
  const at90 = { spotPrice: PRICE, spotUsd: PRICE, userCollateralSats: 16_700, lpCollateralSats: 16_700, totalCollateralSats: 33_400, termSecs: DAY, oracleFeeSats: 400 };
  for (const side of ["long", "short"]) {
    const pos = madeUnderOldKey(await openLocked(side, { quote: at90 }));
    await at(3_600, () => roll(pos));
    onNewKey(pos.positionId);
    assert.equal(mine(pos.positionId).disputeManifest.oracle_fee_sats, 400);
  }
});

test("new Arkade key: the app takes the key from its own Arkade server, not from the LP", async () => {
  const papers = (edit, pos) => (m, r) => {
    if (!r.disputeManifest) return r;
    const c = structuredClone(r);
    edit(c.disputeManifest, pos);
    return c;
  };
  const cases = {
    "the old key": (m) => (m.ark_server_pubkey_hex = oldServer.pubHex),
    "a key of the LP": (m) => (m.ark_server_pubkey_hex = lpKey.pubHex),
    "the old contract": (m, pos) => (m.vtxo_pk_script_hex = pos.contractPkScriptHex),
    "the user's old address": (m, pos) => (m.user_ark_script_hex = pos.disputeManifest.user_ark_script_hex),
    "an oracle paid elsewhere": (m) => (m.oracle_payout_scripts[0].ark_script_hex = m.lp_ark_script_hex),
    "another rate": (m) => (m.funding_rate_bps_per_day -= 1),
    "a longer term": (m) => (m.ends_at += DAY),
  };
  for (const [name, edit] of Object.entries(cases)) {
    const pos = madeUnderOldKey(await openLocked("long", { quote: { oracleFeeSats: 400 } }));
    await assert.rejects(renew(pos, { change: papers(edit, pos) }), /refusing to sign/, name);
    unchanged(pos);
    assert.ok(!ark.calls.includes("forfeit"), name);
  }
});

test("new Arkade key: both sides must know it, or nothing is signed", async () => {
  const pos = oldV8({}, FAR);
  const ask = (extra) =>
    lp.handleRpc("renew/propose", { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${user.pubHex}`, ...extra });
  await assert.rejects(ask({}), /refresh the app/);
  await assert.rejects(ask({ serverKeyHex: oldServer.pubHex }), /try again in a few minutes/);
  unchanged(pos);
  // a contract from before the server's key was in its manifest renews as it did
  const older = openPosition({ disputeManifest: { manifest_version: 4, ends_at: NOW - DAY } });
  assert.equal(contractKeyState(older), "current");
  await renew(older);
});

test("new Arkade key: after the last day of the old one nothing is asked of Arkade, except a recovery", async () => {
  const pos = oldV8();
  await withCutoff(-60, async () => {
    assert.equal(contractKeyState(pos), "closed");
    for (const f of [renew, roll]) {
      await assert.rejects(f(pos), /only be closed through Bitcoin/);
      assert.deepEqual(sent, [], "the LP is not asked");
    }
    // the LP refuses it by itself too
    const body = { positionId: pos.positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${user.pubHex}`, serverKeyHex: server.pubHex, manifestVersion: 4, maxManifestVersion: 8 };
    for (const method of ["renew/propose", "roll/propose", "close/propose"]) {
      await assert.rejects(lp.handleRpc(method, body), /only be closed through Bitcoin/, method);
    }
    unchanged(pos);
    // Arkade takes a swept coin with any old key
    ark.coins.get(`${pos.vtxoTxid}:0`).isSwept = true;
    await renew(pos);
    onNewKey(pos.positionId);
  });
  // with a last day still ahead it moves
  const other = oldV8({}, FAR);
  await withCutoff(3 * DAY, () => renew(other));
  onNewKey(other.positionId);
});

test("new Arkade key: the LP moves its own coins, and asks for a restart once nothing is half done", async () => {
  const under = (key, value) => ({ ...plainCoin(lpKey, value), script: hex.encode(buildDefaultArkScript(lpKey.pubXOnly, key.pubXOnly, BigInt(INFO.unilateralExitDelay)).pkScript) });
  const later = (f) => at(60 * DAY, f); // what the tests above left behind counts as under way for some minutes, also from their moved clocks
  const { getVtxos, getVtxoManager } = lp.wallet;
  let coins = [under(oldServer, 50_000), under(server, 40_000)];
  let moved = 0;
  lp.wallet.getVtxos = async () => coins;
  lp.wallet.getVtxoManager = async () => ({
    migrateDeprecatedSignerVtxos: async () => ((moved += 1), (coins = [under(server, 50_000), under(server, 40_000)]), { vtxos: { migrated: [{ value: 50_000 }] } }),
    renewVtxos: async () => "batch",
  });
  try {
    await later(() => lp.compactLpVtxos());
    await later(() => lp.compactLpVtxos());
    assert.equal(moved, 1);
  } finally {
    Object.assign(lp.wallet, { getVtxos, getVtxoManager });
  }

  assert.equal(await later(() => lp.checkServerKey()), false);
  assert.equal(restarts, 0);
  const pos = openPosition();
  const checks = [];
  try {
    const real = ark.registerIntent;
    ark.registerIntent = async (x) => {
      ark.info = { ...INFO, signerPubkey: `02${oldServer.pubHex}` };
      checks.push(await later(() => lp.checkServerKey()));
      ark.info = INFO;
      return real(x);
    };
    try {
      await renew(pos);
    } finally {
      ark.registerIntent = real;
    }
    assert.equal(checks[0], false, "a renewal is under way");
    assert.equal(restarts, 0);
    ark.info = { ...INFO, signerPubkey: `02${oldServer.pubHex}` };
    assert.equal(await later(() => lp.checkServerKey()), true);
    assert.equal(restarts, 1);
  } finally {
    ark.info = INFO;
  }
});
