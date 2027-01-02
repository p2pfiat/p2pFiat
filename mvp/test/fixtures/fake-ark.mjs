// An Arkade operator simulated for the tests: real tree transactions, MuSig2 signatures and forfeit
// checks, and the faults a test asks for (`fault`). `parties` are the keys whose signatures it expects.
import assert from "node:assert/strict";
import * as sdk from "@arkade-os/sdk";
import { ArkError } from "../../web/node_modules/@arkade-os/sdk/dist/index.js"; // the copy that the app has
import * as btc from "@scure/btc-signer";
import * as musig2 from "@scure/btc-signer/musig2.js";
import { tapLeafHash } from "@scure/btc-signer/payment.js";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex, base64 } from "@scure/base";
import { attachTapscriptSig, randomEvenKey, schnorrSign, tapscriptSighash } from "../../src/crypto.mjs";
import { estimateRenewIntentFeeSats, leafHasPubkey } from "../../web/src/renew.js";

const DAY = 86_400;
export const server = randomEvenKey();
export const oldServer = randomEvenKey(); // the key Arkade had before; it still signs for it
export const sweeper = randomEvenKey();
export const INFO = {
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
export const low = (b) => hex.encode(b);
export const decode = (b64) => sdk.Transaction.fromPSBT(base64.decode(b64));

export class FakeArk {
  constructor() {
    this.info = INFO;
    this.streams = new Set();
    this.coins = new Map(); // "txid:vout" -> coin
    this.fault = {};
    this.calls = [];
    this.held = new Map();
    this.pending = new Map(); // submitted, not finalized: what getPendingTxs gives
    this.finalized = [];
    this.submits = 0;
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
    if (this.fault.submit) throw new ArkError(5, "refused", this.fault.submit === true ? "INVALID_ARK_TX" : this.fault.submit);
    const ark = decode(tx);
    this.submits++;
    if (this.fault.onceRefusesSpent && this.pending.has(ark.id)) throw new ArkError(5, "already spent", "VTXO_ALREADY_SPENT");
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
    const spent = cks.map((b64) => [...this.coins.values()].find((x) => x.txid === low(decode(b64).getInput(0).txid)));
    for (const c of spent) Object.assign(c, { isSpent: true, arkTxId: ark.id });
    const expiresAt = spent.map((c) => c.expiresAt).sort((x, y) => x - y)[0]; // with the first of them
    const made = { txid: ark.id, vout: 0, value: Number(ark.getOutput(0).amount), isSpent: false, expiresAt };
    // like Arkade: with holdUntilFinalize the new coin exists only once the tx is finalized
    if (this.fault.holdUntilFinalize) this.held.set(ark.id, made);
    else this.coins.set(`${ark.id}:0`, made);
    const reply = {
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
    this.pending.set(ark.id, reply);
    if (this.fault.submitReply) throw new TypeError("Failed to fetch"); // Arkade has it, the answer is lost
    return reply;
  };
  getPendingTxs = async (intent) => {
    if (this.fault.finalize) throw new Error("connection lost");
    // a question about a contract coin needs all its signatures, as an intent does
    const tx = intent?.proof ? decode(intent.proof) : null;
    for (let i = 0; i < (tx?.inputsLength || 0); i++) {
      sdk.verifyTapscriptSignatures(tx, i, this.expectedPubsForInput(tx, i), [], [btc.SigHash.ALL]);
    }
    return [...this.pending.values()];
  };
  finalizeTx = async (arkTxid, cks) => {
    if (this.fault.finalize) throw new Error("connection lost");
    for (const ck of (cks || []).map(decode)) {
      const leaf = ck.getInput(0).tapLeafScript[0][1].slice(0, -1);
      sdk.verifyTapscriptSignatures(ck, 0, [...this.expectedPubsForInput(ck, 0), this.signerFor(leaf).pubHex]);
    }
    this.pending.delete(arkTxid);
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
