// Renewing a contract coin: the user and the LP take it together through an Arkade batch, into the
// same contract with the same collateral, as a new coin with a full batch life. Price, margin and
// term do not change. Shared by the wallet and the LP; everything that crosses between the two is
// plain data (hex, base64), never an object of this module.
//
// Who does what:
//   1. propose  both give a fresh signing key for the batch tree, so neither the other party nor
//               the Arkade operator can change the tree behind their back;
//   2. start    both sign the intent (contract coin in, same contract out); the LP registers it;
//   3. batch    each follows the batch itself and checks the tree. The new coin's id is known
//               here, so the LP now signs the dispute manifest and refund of the new coin;
//   4. forfeit  once the tree is fully signed and the manifest checked, the user signs away the old
//               coin, then the LP. That transaction is only valid together with this batch, so
//               either the new coin exists or the old one stays as it was.
//
// A coin the operator swept (after it expired, or because of someone else's exit) is recovered the
// same way, except that there is nothing left to sign away. Then both hold back their signatures on
// the batch tree until the manifest is signed by both.
//
// A swept coin whose contract Arkade cannot handle any more (the old dispute format) is paid out
// instead: one coin for the user and one for the LP, at the price of that moment (`outputs`).
import {
  Batch,
  CSVMultisigTapscript,
  CosignerPublicKey,
  Intent,
  Transaction,
  TreeSignerSession,
  VtxoScript,
  VtxoTaprootTree,
  assertValidBatchExpiry,
  buildForfeitTx,
  getArkPsbtFields,
  networks,
  resolveBatchExpiryPolicy,
  toXOnly,
  validateConnectorsTxGraph,
  validateVtxoTxGraph,
} from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { tapLeafHash } from "@scure/btc-signer/payment.js";
import { keyAggExport, keyAggregate, sortKeys } from "@scure/btc-signer/musig2.js";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex, base64 } from "@scure/base";
import { FREE_REFRESH_SECS, REFRESH_SECS, secsLeft } from "./vtxo-refresh.js";

/** The signed intent may be registered at most this long after the proposal. */
export const RENEW_INTENT_SECS = 600;
/** A batch that has not finished by then is given up. */
export const RENEW_TIMEOUT_MS = 180_000;
/**
 * Wait this long after a failed attempt. Arkade counts a batch that fails on a missing signature
 * against the contract's script, and refuses a script for a while after a few of those.
 */
export const RENEW_RETRY_MS = 30 * 60_000;
const OUTPOINT = /^[0-9a-f]{64}:0$/;

const low = (v) => String(v ?? "").toLowerCase();

/** Renew a contract as soon as it is free when its exit takes more steps than this. */
export const RENEW_STEPS = 4;

/**
 * True when the coin should be renewed now; never when it is too late or not free yet. Free is from
 * about a day old. Then a coin with a long exit (`steps`) is renewed at once: after that its exit is
 * one step, and it no longer hangs from a chain that someone else's exit can put onchain.
 */
export function renewDue(expiresAt, steps = 0, nowSecs = Date.now() / 1000) {
  const left = secsLeft({ expiresAt }, nowSecs);
  if (left === null || left <= 0 || left >= FREE_REFRESH_SECS) return false;
  return left < REFRESH_SECS || Number(steps) > RENEW_STEPS;
}

/** Why this contract coin (as the indexer reports it) cannot be renewed, or null. */
export function renewBlocked(coin, totalSats, nowSecs = Date.now() / 1000) {
  if (!coin) return "the contract coin is not on Arkade";
  if (coin.isSpent) return "the contract coin is already spent";
  if (coin.isUnrolled) return "the contract coin is already onchain";
  if (Number(coin.value) !== Number(totalSats)) return "the contract coin has another value than the position";
  const left = secsLeft(coin, nowSecs);
  if (coin.isSwept) return null; // recovered: free, and without signing the old coin away
  if (left !== null && left <= 0) return "the contract coin has expired; it can be recovered once the operator swept it";
  if (left !== null && left >= FREE_REFRESH_SECS) return "renewing is free only with less than 6 days left";
  return null;
}

/**
 * `tries` are the last failures, { [positionId]: { at, early } }. A failure in a batch holds back
 * every position: those with the same LP share a script, so they would add up. One from before the
 * batch (`early`: Arkade never saw it) holds back only its own position.
 */
export function mayRetryRenew(tries, positionId, nowMs = Date.now()) {
  return Object.entries(tries || {}).every(
    ([id, t]) => (t?.early && id !== positionId) || nowMs - Number(t?.at || 0) >= RENEW_RETRY_MS
  );
}

/**
 * True when a renewal failed before Arkade saw it solely because this device could not reach
 * any Nostr relay yet: retrying as soon as relays connect does not spend batch retries.
 */
export function isTransientRenewRelayError(err) {
  return err?.code === "NIP17_NO_RELAY" && Boolean(err?.beforeBatch);
}

const sameContract = (pos) => [{ scriptHex: low(pos.contractPkScriptHex), amount: Number(pos.totalCollateralSats) }];

/** The contract coin of a position as an input of the intent. */
function coinInput(pos) {
  const tapTree = hex.decode(pos.contractTapTreeHex);
  const script = VtxoScript.decode(tapTree);
  if (hex.encode(script.pkScript) !== low(pos.contractPkScriptHex)) {
    throw new Error("the contract script does not match the position");
  }
  return {
    txid: hex.decode(pos.vtxoTxid),
    index: Number(pos.vtxoVout || 0),
    witnessUtxo: { amount: BigInt(pos.totalCollateralSats), script: script.pkScript },
    tapLeafScript: [script.findLeaf(pos.settleScriptHex)],
    unknown: [VtxoTaprootTree.encode(tapTree)],
  };
}

/**
 * The unsigned intent (and the one to withdraw it) both sides build from their own record.
 * `cosigners` are the two tree keys, the user's first. `outputs` ([{ scriptHex, amount }]) is what
 * comes out: the same contract unless given.
 */
export function buildRenewIntent(pos, { cosigners, expireAt, outputs = null }) {
  const message = {
    type: "register",
    onchain_output_indexes: [],
    valid_at: 0,
    expire_at: Number(expireAt),
    cosigners_public_keys: cosigners.map(low),
  };
  const deleteMessage = { type: "delete", expire_at: 0 };
  const input = coinInput(pos);
  const out = (outputs || sameContract(pos)).map((o) => ({ script: hex.decode(o.scriptHex), amount: BigInt(o.amount) }));
  if (out.reduce((sum, o) => sum + o.amount, 0n) !== input.witnessUtxo.amount) throw new Error("the outputs do not add up");
  return {
    message,
    proof: Intent.create(message, [input], out),
    deleteMessage,
    deleteProof: Intent.create(deleteMessage, [input], []),
  };
}

const leafOf = (tx, i) => tx.getInput(i).tapLeafScript?.[0]?.[1].subarray(0, -1);

function inputSighash(tx, i, sighashType) {
  const prev = [];
  for (let j = 0; j < tx.inputsLength; j++) prev.push(tx.getInput(j).witnessUtxo);
  return tx.preimageWitnessV1(
    i,
    prev.map((p) => p.script),
    sighashType,
    prev.map((p) => p.amount),
    undefined,
    leafOf(tx, i),
    0xc0
  );
}

/** `key`'s signatures on every script-path input: [[input index, signature hex]]. */
export function signScriptInputs(tx, key) {
  const sigs = [];
  for (let i = 0; i < tx.inputsLength; i++) {
    if (!leafOf(tx, i)) continue; // the connector: the operator's
    const type = Number(tx.getInput(i).sighashType || 0);
    const sig = schnorr.sign(inputSighash(tx, i, type), hex.decode(key.privHex));
    sigs.push([i, hex.encode(type ? btc.utils.concatBytes(sig, new Uint8Array([type])) : sig)]);
  }
  return sigs;
}

/** Attach one party's signatures; throws unless all are there and valid. */
export function attachSigs(tx, pubXOnly, sigs, who) {
  const byInput = new Map((Array.isArray(sigs) ? sigs : []).map(([i, s]) => [Number(i), low(s)]));
  for (let i = 0; i < tx.inputsLength; i++) {
    const leaf = leafOf(tx, i);
    if (!leaf) continue;
    const type = Number(tx.getInput(i).sighashType || 0);
    let ok = false;
    let sig;
    try {
      sig = hex.decode(byInput.get(i));
      const typed = type ? sig.length === 65 && sig[64] === type : sig.length === 64;
      ok = typed && schnorr.verify(sig.subarray(0, 64), inputSighash(tx, i, type), pubXOnly);
    } catch {}
    if (!ok) throw new Error(`the signature of the ${who} is missing or invalid`);
    const entry = [{ pubKey: pubXOnly, leafHash: tapLeafHash(leaf) }, sig];
    tx.updateInput(i, { tapScriptSig: [...(tx.getInput(i).tapScriptSig || []), entry] });
  }
  return tx;
}

export const psbtB64 = (tx) => base64.encode(tx.toPSBT());

const cosignersOf = (tx) => getArkPsbtFields(tx, 0, CosignerPublicKey).map((k) => hex.encode(k.key));

/**
 * The leaves with what must come out, in that order. Positions of one user with one LP share a
 * script, so a leaf is also told by our two tree keys, which no other intent has.
 */
function findNewCoins(tree, outputs, cosigners) {
  const ours = tree.leaves().filter((leaf) => {
    const keys = cosignersOf(leaf);
    return cosigners.every((k) => keys.includes(low(k)));
  });
  return outputs.map(({ scriptHex, amount }) => {
    const hits = ours.filter((leaf) => {
      const o = leaf.getOutput(0);
      return hex.encode(o.script) === low(scriptHex) && BigInt(o.amount) === BigInt(amount);
    });
    const what = outputs.length > 1 ? "a payout" : "the contract";
    if (hits.length !== 1) throw new Error(`the batch holds ${what} ${hits.length} times, expected once`);
    return hits[0];
  });
}

/** The transactions from the batch output down to the new coin. */
function pathTo(tree, txid) {
  if (tree.txid === txid) return [tree];
  for (const child of tree.children.values()) {
    const rest = pathTo(child, txid);
    if (rest) return [tree, ...rest];
  }
  return null;
}

/** Throws unless every transaction from the batch output to the new coin is fully signed. */
export function checkTreeSigned(tree, txid, commitmentTx, sweepRoot) {
  let prev = commitmentTx.getOutput(0);
  let parent = null;
  for (const node of pathTo(tree, txid) || []) {
    if (parent) prev = parent.root.getOutput(node.root.getInput(0).index);
    const keys = getArkPsbtFields(node.root, 0, CosignerPublicKey).map((c) => c.key);
    const outputKey = keyAggExport(
      keyAggregate(sortKeys(keys), [schnorr.utils.taggedHash("TapTweak", untweakedKey(keys), sweepRoot)], [true])
    );
    const sig = node.root.getInput(0).tapKeySig;
    const sighash = node.root.preimageWitnessV1(0, [prev.script], btc.SigHash.DEFAULT, [prev.amount]);
    if (!sig || sig.length !== 64 || !schnorr.verify(sig, sighash, outputKey)) {
      throw new Error("the batch tree is not fully signed");
    }
    parent = node;
  }
  if (!parent) throw new Error("the new coin is not in the batch tree");
}

function untweakedKey(keys) {
  return keyAggExport(keyAggregate(sortKeys(keys)));
}

/** The transaction that gives the old coin to the operator, valid only with this batch. */
function buildForfeit(pos, connectorLeaf, forfeitScript) {
  const { unknown, tapLeafScript, ...input } = coinInput(pos);
  const c = connectorLeaf.getOutput(0);
  return buildForfeitTx(
    [
      { ...input, txid: pos.vtxoTxid, tapLeafScript, sighashType: btc.SigHash.DEFAULT },
      { txid: connectorLeaf.id, index: 0, witnessUtxo: { amount: c.amount, script: c.script } },
    ],
    forfeitScript
  );
}

/** A key for the batch tree. Use a new one for every attempt. */
export async function newTreeKey() {
  const session = TreeSignerSession.random();
  return { session, pubHex: hex.encode(await session.getPublicKey()) };
}

/**
 * Follow the batch. Open it before the intent is registered, then give `intentId` as a promise.
 *  - `confirm`: this side tells Arkade the intent is ready (one side does);
 *  - `onCoin(outpoint)`: the new coin is known; may be async, the tree is signed meanwhile;
 *  - `onForfeit(tx, outpoint)`: everything is checked; sign and hand over the forfeit;
 *  - `outputs`: as for `buildRenewIntent`; with more than one, `onCoin` gets all outpoints;
 *  - `recover`: the old coin was swept. There is no forfeit, and `onCoin` must be done, manifest
 *    signatures included, before this side signs the tree.
 * Resolves with { commitmentTxid, outpoint } when the batch is final.
 */
export async function followRenewBatch({
  arkProvider,
  info,
  pos,
  treeKey,
  cosigners,
  intentId,
  confirm = false,
  recover = false,
  outputs = sameContract(pos),
  onCoin,
  onForfeit,
  abort = new AbortController(),
  timeoutMs = RENEW_TIMEOUT_MS,
}) {
  const network = networks[info.network] || networks.bitcoin;
  const forfeitScript = btc.OutScript.encode(btc.Address(network).decode(info.forfeitAddress));
  const sweepKey = toXOnly(hex.decode(info.forfeitPubkey));
  let sweepRoot;
  let batchId;
  let commitmentTxid;
  let outpoints = [];
  let coinReady;

  const handler = {
    onBatchStarted: async (event) => {
      const id = await intentId;
      if (!event.intentIdHashes.includes(hex.encode(sha256(new TextEncoder().encode(id))))) return { skip: true };
      const timelock = assertValidBatchExpiry(
        event.batchExpiry,
        resolveBatchExpiryPolicy(network, { advertisedVtxoTreeExpiry: info.vtxoTreeExpiry })
      );
      if (confirm) await arkProvider.confirmRegistration(id);
      sweepRoot = tapLeafHash(CSVMultisigTapscript.encode({ timelock, pubkeys: [sweepKey] }).script);
      batchId = event.id;
      return { skip: false };
    },
    onTreeSigningStarted: async (event, tree) => {
      const listed = event.cosignersPublicKeys.map(low);
      if (!cosigners.every((c) => listed.includes(low(c)))) {
        throw new Error("the batch was built without this renewal");
      }
      const commitmentTx = Transaction.fromPSBT(base64.decode(event.unsignedCommitmentTx));
      validateVtxoTxGraph(tree, commitmentTx, sweepRoot);
      const leaves = findNewCoins(tree, outputs, cosigners);
      for (const leaf of leaves) {
        for (const node of pathTo(tree, leaf.id)) {
          const keys = cosignersOf(node.root);
          if (!cosigners.every((c) => keys.includes(low(c)))) throw new Error("a tree transaction lacks one of our keys");
        }
      }
      commitmentTxid = commitmentTx.id;
      outpoints = leaves.map((leaf) => `${leaf.id}:0`);
      if (!outpoints.every((o) => OUTPOINT.test(o)) || new Set(outpoints).size !== outpoints.length) throw new Error("bad batch leaf");
      coinReady = Promise.resolve(onCoin?.(outpoints[0], outpoints));
      coinReady.catch(() => {}); // thrown where it is awaited
      await treeKey.session.init(tree, sweepRoot, commitmentTx.getOutput(0).amount);
      await arkProvider.submitTreeNonces(batchId, treeKey.pubHex, await treeKey.session.getNonces());
      return { skip: false };
    },
    onTreeNonces: async (event) => {
      const { hasAllNonces } = await treeKey.session.aggregatedNonces(event.txid, event.nonces);
      if (!hasAllNonces) return { fullySigned: false };
      if (recover) await coinReady;
      await arkProvider.submitTreeSignatures(batchId, treeKey.pubHex, await treeKey.session.sign());
      return { fullySigned: true };
    },
    onBatchFinalization: async (event, tree, connectors) => {
      const commitmentTx = Transaction.fromPSBT(base64.decode(event.commitmentTx));
      if (!commitmentTxid || commitmentTx.id !== commitmentTxid) throw new Error("the batch changed after it was checked");
      for (const o of outpoints) checkTreeSigned(tree, o.split(":")[0], commitmentTx, sweepRoot);
      await coinReady;
      if (recover) return;
      if (!connectors) throw new Error("the batch has no connector for the old coin");
      validateConnectorsTxGraph(event.commitmentTx, connectors);
      await onForfeit(buildForfeit(pos, connectors.leaves()[0], forfeitScript), outpoints[0]);
    },
  };

  const topics = [treeKey.pubHex, `${low(pos.vtxoTxid)}:${Number(pos.vtxoVout || 0)}`];
  const stream = arkProvider.getEventStream(abort.signal, topics);
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("no batch finished in time")), timeoutMs);
  });
  const joined = Batch.join(Batch.prime(stream), handler, { abortController: abort });
  joined.catch(() => {});
  try {
    const finalTxid = await Promise.race([joined, timeout]);
    return { commitmentTxid: finalTxid, outpoint: outpoints[0], outpoints };
  } finally {
    clearTimeout(timer);
    abort.abort();
    Promise.resolve(stream.return?.()).catch(() => {});
  }
}

/** Withdraw a registered intent, so the coin can be used again. Best effort. */
export async function withdrawIntent(arkProvider, intent) {
  try {
    await arkProvider.deleteIntent({ message: intent.deleteMessage, proof: psbtB64(intent.deleteProof) });
    return true;
  } catch {
    return false;
  }
}
