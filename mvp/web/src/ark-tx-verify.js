// Cryptographic verification of Arkade server responses (`finalArkTx` and `signedCheckpointTxs`).
//
// Never trusts `witnessUtxo`, `tapLeafScript`, or scripts inside a PSBT returned by the server:
// always verifies BIP-342 Tapscript `SigHash.DEFAULT` (64-byte) Schnorr signatures against the
// caller's locally built `localArkTx`, `localCheckpoints`, and `localCk`.
// Pure and DOM-free (used by the web wallet, the LP daemon, the blind watcher, and Node tests).

import { MultisigTapscript, Transaction, toXOnly, verifyTapscriptSignatures } from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { base64, hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { adaptorComplete, adaptorVerify, secretOf } from "./adaptor.js";
import { tapLeafHashOf } from "./pending-recovery.js";

const PSBT_OPTS = { allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true };

function toXOnlyBytes(key, label = "public key") {
  if (key instanceof Uint8Array) return toXOnly(key, label);
  if (typeof key === "string") {
    const clean = key.trim();
    if (!/^[0-9a-f]{64}([0-9a-f]{2})?$/i.test(clean)) {
      throw new Error(`${label} is not a valid hex public key`);
    }
    return toXOnly(hex.decode(clean), label);
  }
  throw new Error(`${label} is missing`);
}

function toXOnlyHex(key, label = "public key") {
  return hex.encode(toXOnlyBytes(key, label));
}

function buildAllowedServerHexSet(serverXOnly, deprecatedServerPubkeys = []) {
  const keys = [serverXOnly, ...(deprecatedServerPubkeys || [])].filter(Boolean);
  if (keys.length === 0) throw new Error("Missing Arkade server public key for verification");
  return new Set(keys.map((k) => toXOnlyHex(k, "server key")));
}

function hasValidDefaultTapscriptSig(tapScriptSig, pubHex, leafHashHex, sighash, label) {
  const pubBytes = hex.decode(pubHex);
  for (const [key, sig] of tapScriptSig || []) {
    if (!key?.pubKey || !key?.leafHash) continue;
    if (hex.encode(key.pubKey) !== pubHex) continue;
    if (hex.encode(key.leafHash) !== leafHashHex) continue;
    if (!(sig instanceof Uint8Array) || sig.length !== 64) {
      throw new Error(`${label}: signature for ${pubHex.slice(0, 8)} must be 64-byte SigHash.DEFAULT`);
    }
    if (schnorr.verify(sig, sighash, pubBytes)) return sig;
  }
  return null;
}

/** Extract 32-byte x-only public keys for any `info.deprecatedSigners` advertised by `arkd`. */
export function deprecatedServerXOnlyKeys(info) {
  const out = [];
  for (const s of info?.deprecatedSigners || []) {
    if (!s?.pubkey) continue;
    out.push(toXOnlyBytes(String(s.pubkey), "deprecated signer key"));
  }
  return out;
}

/**
 * Verify that `finalArkTxB64` returned by `submitTx` matches `localArkTx.id`, spends the exact
 * locally built `localCheckpoints`, and carries valid 64-byte `SigHash.DEFAULT` BIP-342 Tapscript
 * signatures from every required signer AND the Arkade server (or a valid deprecated signer).
 */
export function verifyFinalArkTx({
  finalArkTxB64,
  reportedArkTxid = null,
  localArkTx,
  localCheckpoints,
  requiredSignersByInput = [],
  serverXOnly,
  deprecatedServerPubkeys = [],
}) {
  if (typeof finalArkTxB64 !== "string" || !finalArkTxB64.trim()) {
    throw new Error("submitTx returned no finalArkTx to verify");
  }
  if (!localArkTx) throw new Error("Missing localArkTx for verification");
  if (reportedArkTxid !== null && reportedArkTxid !== undefined && String(reportedArkTxid).toLowerCase() !== localArkTx.id) {
    throw new Error(`submitTx arkTxid ${reportedArkTxid} does not match expected ${localArkTx.id}`);
  }
  if (!Array.isArray(localCheckpoints) || localCheckpoints.length !== localArkTx.inputsLength) {
    throw new Error("localCheckpoints length does not match localArkTx inputs");
  }

  let finalArkTx;
  try {
    finalArkTx = Transaction.fromPSBT(base64.decode(finalArkTxB64.trim()), PSBT_OPTS);
  } catch (err) {
    throw new Error(`Invalid finalArkTx PSBT: ${err?.message || err}`);
  }

  if (finalArkTx.id !== localArkTx.id) {
    throw new Error(`finalArkTx txid ${finalArkTx.id} does not match expected ${localArkTx.id}`);
  }
  if (finalArkTx.inputsLength !== localArkTx.inputsLength) {
    throw new Error(`finalArkTx input count ${finalArkTx.inputsLength} != ${localArkTx.inputsLength}`);
  }

  const prevScripts = [];
  const prevAmounts = [];
  for (let i = 0; i < localCheckpoints.length; i++) {
    const out = localCheckpoints[i]?.getOutput?.(0);
    if (!out?.script || out.amount === undefined) {
      throw new Error(`Local checkpoint ${i} is missing output 0`);
    }
    prevScripts.push(out.script);
    prevAmounts.push(BigInt(out.amount));
  }

  const allowedServers = buildAllowedServerHexSet(serverXOnly, deprecatedServerPubkeys);

  for (let i = 0; i < localArkTx.inputsLength; i++) {
    const leaf = localArkTx.getInput(i)?.tapLeafScript?.[0]?.[1]?.subarray(0, -1);
    if (!leaf || leaf.length === 0) {
      throw new Error(`Local ark tx input ${i} is missing tapLeafScript`);
    }
    const leafHashHex = hex.encode(tapLeafHashOf(leaf));
    const sighash = localArkTx.preimageWitnessV1(
      i,
      prevScripts,
      btc.SigHash.DEFAULT,
      prevAmounts,
      -1,
      leaf,
      0xc0
    );
    const sigs = finalArkTx.getInput(i)?.tapScriptSig || [];

    for (const req of requiredSignersByInput[i] || []) {
      const reqHex = toXOnlyHex(req, `required signer on input ${i}`);
      if (!hasValidDefaultTapscriptSig(sigs, reqHex, leafHashHex, sighash, `finalArkTx input ${i}`)) {
        throw new Error(`finalArkTx input ${i} lacks valid signature from ${reqHex.slice(0, 8)}`);
      }
    }

    let serverSigned = false;
    for (const srvHex of allowedServers) {
      if (hasValidDefaultTapscriptSig(sigs, srvHex, leafHashHex, sighash, `finalArkTx input ${i}`)) {
        serverSigned = true;
        break;
      }
    }
    if (!serverSigned) {
      throw new Error(`finalArkTx input ${i} lacks valid Arkade server signature`);
    }
  }

  return { finalArkTx, finalArkTxB64: finalArkTxB64.trim() };
}

/**
 * The server's signed copy of `localCk` among `signedCheckpointTxs` from `submitTx`, matched by
 * txid: Arkade does not promise to return them in the order they were sent (the Arkade SDK
 * matches them by txid too). When none matches, the one at `index`, so the check below reports
 * the mismatch.
 */
export function serverCheckpointFor(signedCheckpointTxs, localCk, index = 0) {
  const list = Array.isArray(signedCheckpointTxs) ? signedCheckpointTxs : [];
  for (const b64 of list) {
    try {
      if (Transaction.fromPSBT(base64.decode(String(b64).trim()), PSBT_OPTS).id === localCk.id) return b64;
    } catch {}
  }
  return list[index];
}

/**
 * Verify that `serverCkB64` returned by `submitTx` matches `localCk.id` and carries a valid
 * 64-byte `SigHash.DEFAULT` BIP-342 Tapscript signature from the Arkade server computed over
 * `localCk`'s own `witnessUtxo` and leaf script.
 */
export function verifyServerSignedCheckpoint({
  serverCkB64,
  localCk,
  serverXOnly,
  deprecatedServerPubkeys = [],
}) {
  if (typeof serverCkB64 !== "string" || !serverCkB64.trim()) {
    throw new Error("submitTx returned missing server checkpoint PSBT");
  }
  if (!localCk) throw new Error("Missing localCk for verification");

  let serverCk;
  try {
    serverCk = Transaction.fromPSBT(base64.decode(serverCkB64.trim()), PSBT_OPTS);
  } catch (err) {
    throw new Error(`Invalid server checkpoint PSBT: ${err?.message || err}`);
  }

  if (serverCk.id !== localCk.id) {
    throw new Error(`Server checkpoint txid ${serverCk.id} does not match expected ${localCk.id}`);
  }
  if (serverCk.inputsLength !== 1) {
    throw new Error(`Server checkpoint input count ${serverCk.inputsLength} != 1`);
  }

  const localIn = localCk.getInput(0);
  const witness = localIn?.witnessUtxo;
  const leaf = localIn?.tapLeafScript?.[0]?.[1]?.subarray(0, -1);
  if (!witness?.script || witness.amount === undefined || !leaf || leaf.length === 0) {
    throw new Error("Local checkpoint input 0 lacks witnessUtxo or tapLeafScript");
  }

  const leafHashHex = hex.encode(tapLeafHashOf(leaf));
  const sighash = localCk.preimageWitnessV1(
    0,
    [witness.script],
    btc.SigHash.DEFAULT,
    [BigInt(witness.amount)],
    -1,
    leaf,
    0xc0
  );
  const sigs = serverCk.getInput(0)?.tapScriptSig || [];
  const allowedServers = buildAllowedServerHexSet(serverXOnly, deprecatedServerPubkeys);

  for (const srvHex of allowedServers) {
    const serverSig = hasValidDefaultTapscriptSig(sigs, srvHex, leafHashHex, sighash, "server checkpoint");
    if (serverSig) return { serverCk, serverCkB64: serverCkB64.trim(), serverPubHex: srvHex, serverSig };
  }
  throw new Error("Server checkpoint lacks valid Arkade server signature");
}

/** What the signers of a checkpoint sign: { hash, leafHash }, from its own coin and leaf. */
export function checkpointSighash(ck) {
  const { witnessUtxo, tapLeafScript } = ck.getInput(0);
  const leaf = tapLeafScript[0][1].subarray(0, -1);
  return {
    hash: ck.preimageWitnessV1(0, [witnessUtxo.script], btc.SigHash.DEFAULT, [BigInt(witnessUtxo.amount)], -1, leaf, 0xc0),
    leafHash: tapLeafHashOf(leaf),
  };
}

const leafOf = (tx, index) => tx.getInput(index)?.tapLeafScript?.[0]?.[1]?.subarray(0, -1);

/**
 * The coin that the LP adds must need the LP and Arkade and nobody else, in its checkpoint and in the
 * renewal (input 1): with a third key in it, the LP could keep that signature back at the end.
 */
export function checkLpCoinSigners({ lpCk, arkTx, lpPubHex, serverXOnly, deprecatedServerPubkeys = [] }) {
  const lpHex = toXOnlyHex(lpPubHex, "LP key");
  const servers = buildAllowedServerHexSet(serverXOnly, deprecatedServerPubkeys);
  for (const leaf of [leafOf(lpCk, 0), leafOf(arkTx, 1)]) {
    let keys = [];
    try {
      keys = MultisigTapscript.decode(leaf).params.pubkeys.map((k) => hex.encode(k));
    } catch {}
    if (keys.length !== 2 || !keys.includes(lpHex) || !keys.some((k) => k !== lpHex && servers.has(k))) {
      throw new Error("The coin that the LP adds needs other signatures than those of the LP and Arkade — refusing it");
    }
  }
}

/** `localCk` with these signatures and no others, each checked: [[key hex, signature], …]. */
function signedCheckpoint(localCk, leafHash, sigs) {
  const ck = Transaction.fromPSBT(localCk.toPSBT(), PSBT_OPTS);
  ck.updateInput(0, { tapScriptSig: undefined, tapKeySig: undefined, partialSig: undefined, finalScriptSig: undefined, finalScriptWitness: undefined });
  ck.updateInput(0, { tapScriptSig: sigs.map(([pubHex, sig]) => [{ pubKey: hex.decode(pubHex), leafHash }, sig]) });
  verifyTapscriptSignatures(ck, 0, sigs.map(([pubHex]) => pubHex));
  return base64.encode(ck.toPSBT());
}

/**
 * Renewal in one transaction, where the LP signs first and the user last: check the signatures of the
 * LP and Arkade on both checkpoints, then add the user's own. Returns both checkpoints, made from this
 * wallet's own copies, with exactly the signatures that were checked.
 * The user's own is the one that `link` promised the LP: whoever puts the LP's coin on Bitcoin shows
 * the secret of the link, and with it the LP can finish the transaction too.
 */
export function verifyLpSignedLast({
  step1, arkTx, localCk, ckHash, settleLeafHash, lpCk, userPubHex, lpPubHex, link, linkSecretHex, serverXOnly, deprecatedServerPubkeys = [],
}) {
  const lpHex = toXOnlyHex(lpPubHex, "LP key");
  const userHex = toXOnlyHex(userPubHex, "user key");
  const servers = { serverXOnly, deprecatedServerPubkeys };
  const bytes = (h) => (/^[0-9a-f]{128}$/i.test(String(h)) ? hex.decode(String(h)) : new Uint8Array(64));
  if (!link?.sigHex || !linkSecretHex) throw new Error("The link of this renewal is missing — not signing it");
  checkLpCoinSigners({ lpCk, arkTx, lpPubHex, ...servers });
  const onContract = verifyServerSignedCheckpoint({ serverCkB64: step1.serverCkB64, localCk, ...servers });
  const onCoin = verifyServerSignedCheckpoint({ serverCkB64: step1.lpCoinCkB64, localCk: lpCk, ...servers });
  const lpSig = bytes(step1.lpCkSigHex);
  if (!schnorr.verify(lpSig, ckHash, hex.decode(lpHex))) throw new Error("The LP did not sign the checkpoint of the contract first — not signing it");
  const coin = checkpointSighash(lpCk);
  const lpCoinSig = bytes(step1.lpCoinSigHex);
  if (!adaptorVerify(lpCoinSig, hex.decode(lpHex), coin.hash, link.pointHex)) throw new Error("The LP did not sign the checkpoint of its own coin first — not signing it");
  const secret = secretOf(linkSecretHex);
  return [
    signedCheckpoint(localCk, settleLeafHash, [
      [userHex, adaptorComplete(bytes(link.sigHex), secret)],
      [lpHex, lpSig],
      [onContract.serverPubHex, onContract.serverSig],
    ]),
    signedCheckpoint(lpCk, coin.leafHash, [
      [lpHex, adaptorComplete(lpCoinSig, secret)],
      [onCoin.serverPubHex, onCoin.serverSig],
    ]),
  ];
}
