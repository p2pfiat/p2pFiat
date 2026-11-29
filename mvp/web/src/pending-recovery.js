// Recovering an Arkade offchain tx that was submitted but never finalized.
//
// A p2pFiat open/roll/close is one Ark tx with one checkpoint per party. submitTx locks the
// inputs; finalizeTx needs every checkpoint signed by its owner (and the server). If finalize
// failed and the signed checkpoints were lost, the coins stay locked. Arkade still holds the
// pending tx: each party fetches it (getPendingTxs, with a proof over its own locked coin), signs
// only its own checkpoint, and the last one calls finalizeTx with all of them.
//
// Pure and DOM-free (used by the web wallet and the LP daemon, and tested in Node).
import * as btc from "@scure/btc-signer";
import { hex, base64 } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";

/** BIP-341 leaf hash for a tapscript leaf (version 0xc0). */
export function tapLeafHashOf(leafScript) {
  const tag = sha256(new TextEncoder().encode("TapLeaf"));
  const len = leafScript.length;
  const varLen = len < 0xfd ? [len] : [0xfd, len & 0xff, (len >> 8) & 0xff];
  return sha256(new Uint8Array([...tag, ...tag, 0xc0, ...varLen, ...leafScript]));
}

const parsePsbt = (b64) =>
  btc.Transaction.fromPSBT(base64.decode(b64), {
    allowUnknown: true,
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
  });

/**
 * Parse and check a pending tx from Arkade: the final ark tx must have id `arkTxid`, and every
 * checkpoint must be one the ark tx spends. Returns { arkTx, checkpoints } (scure Transactions).
 */
export function parsePendingTx({ arkTxid, finalArkTxB64, checkpointsB64 }) {
  const arkTx = parsePsbt(finalArkTxB64);
  if (arkTx.id !== String(arkTxid).toLowerCase()) {
    throw new Error(`pending tx is ${arkTx.id}, expected ${arkTxid}`);
  }
  const spent = new Set();
  for (let i = 0; i < arkTx.inputsLength; i++) spent.add(hex.encode(arkTx.getInput(i).txid));
  const checkpoints = (checkpointsB64 || []).map(parsePsbt);
  if (checkpoints.length === 0) throw new Error("pending tx has no checkpoints");
  for (const ck of checkpoints) {
    if (!spent.has(ck.id)) throw new Error(`checkpoint ${ck.id} is not spent by ark tx ${arkTxid}`);
  }
  return { arkTx, checkpoints };
}

/** Index of the checkpoint that spends a coin locked to `ownPkScriptHex`, or -1. */
export function ownCheckpointIndex(checkpoints, ownPkScriptHex) {
  const own = String(ownPkScriptHex).toLowerCase();
  return checkpoints.findIndex((ck) => {
    const prev = ck.getInput(0)?.witnessUtxo?.script;
    return prev && hex.encode(prev) === own;
  });
}

/**
 * Sign input 0 of a checkpoint through the owner's collaborative leaf (`leafScript`, without the
 * 0xc0 version byte), keeping the server's signature already on it. Returns the PSBT as base64.
 */
export function signCheckpoint(checkpoint, { privHex, leafScript }) {
  const ck = parsePsbt(base64.encode(checkpoint.toPSBT()));
  const inp = ck.getInput(0);
  const prevScript = inp.witnessUtxo?.script;
  const amount = inp.witnessUtxo?.amount;
  if (!prevScript || amount === undefined) throw new Error("checkpoint input has no witnessUtxo");
  const priv = hex.decode(privHex);
  const sighash = ck.preimageWitnessV1(0, [prevScript], btc.SigHash.DEFAULT, [amount], -1, leafScript, 0xc0);
  const sig = schnorr.sign(sighash, priv);
  const leafHash = tapLeafHashOf(leafScript);
  const pubKey = schnorr.getPublicKey(priv);
  const existing = inp.tapScriptSig || [];
  const alreadySigned = existing.some(
    ([k]) => hex.encode(k.pubKey) === hex.encode(pubKey) && hex.encode(k.leafHash) === hex.encode(leafHash)
  );
  if (alreadySigned) return base64.encode(ck.toPSBT());
  ck.updateInput(0, { tapScriptSig: [...existing, [{ pubKey, leafHash }, sig]] });
  return base64.encode(ck.toPSBT());
}

/**
 * True when some input of `tx` carries a tapscript signature by `pubXOnly` that verifies
 * against that input's sighash (all prevouts from the inputs' witnessUtxo). Proves the key's
 * owner already signed exactly this transaction.
 */
export function hasValidSignatureFrom(tx, pubXOnly) {
  const pk = hex.encode(pubXOnly);
  const prevScripts = [];
  const prevAmounts = [];
  for (let i = 0; i < tx.inputsLength; i++) {
    const w = tx.getInput(i).witnessUtxo;
    if (!w) return false;
    prevScripts.push(w.script);
    prevAmounts.push(w.amount);
  }
  for (let i = 0; i < tx.inputsLength; i++) {
    const inp = tx.getInput(i);
    for (const [key, sig] of inp.tapScriptSig || []) {
      if (hex.encode(key.pubKey) !== pk) continue;
      const leafEntry = (inp.tapLeafScript || []).find(([, scriptWithVersion]) => {
        const leaf = scriptWithVersion.slice(0, -1);
        return hex.encode(tapLeafHashOf(leaf)) === hex.encode(key.leafHash);
      });
      if (!leafEntry) continue;
      const leafScript = leafEntry[1].slice(0, -1);
      const sighash = tx.preimageWitnessV1(i, prevScripts, btc.SigHash.DEFAULT, prevAmounts, -1, leafScript, 0xc0);
      if (schnorr.verify(sig, sighash, pubXOnly)) return true;
    }
  }
  return false;
}

/**
 * The owner's x-only key of a checkpoint: the first 32-byte push of the leaf its input spends
 * (`<owner> CHECKSIGVERIFY <server> CHECKSIG`). Null when it cannot be read.
 */
export function checkpointOwnerKey(checkpoint) {
  const leaf = checkpoint.getInput(0)?.tapLeafScript?.[0]?.[1];
  if (!leaf) return null;
  try {
    const ops = btc.Script.decode(leaf.slice(0, -1));
    const push = ops.find((op) => op instanceof Uint8Array && op.length === 32);
    return push ? hex.encode(push) : null;
  } catch {
    return null;
  }
}

/**
 * What one party put into a contract created by `arkTx`: the amounts of the coins it spent
 * (the inputs of its checkpoints, found by `ownPkScriptHex`) minus the change the ark tx pays
 * back to that script.
 */
export function contributionOf({ arkTx, checkpoints, ownPkScriptHex }) {
  const own = String(ownPkScriptHex).toLowerCase();
  let paidIn = 0n;
  for (const ck of checkpoints) {
    const w = ck.getInput(0)?.witnessUtxo;
    if (w && hex.encode(w.script) === own) paidIn += BigInt(w.amount);
  }
  let paidBack = 0n;
  for (let i = 0; i < arkTx.outputsLength; i++) {
    const o = arkTx.getOutput(i);
    if (o.script && hex.encode(o.script) === own) paidBack += BigInt(o.amount);
  }
  return paidIn - paidBack;
}
