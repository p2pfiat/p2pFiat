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
import { autoExitBegun, exitUnderway } from "./auto-unroll.js";
import { WATCHTOWER_MAX_STEPS } from "./watchtower-bounty.js";
import {
  Batch,
  CSVMultisigTapscript,
  CosignerPublicKey,
  Estimator,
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
const OUTPOINT = /^[0-9a-f]{64}:[0-9]+$/;

const low = (v) => String(v ?? "").toLowerCase();

/** Renew a contract as soon as it is free when its exit takes more steps than this. */
export const RENEW_STEPS = WATCHTOWER_MAX_STEPS;
/** Safety cap on LP-sponsored batch-at-open Arkade intent fees (0.30%, above 0.20% default). */
export const MAX_BATCH_AT_OPEN_FEE_BPS = 30;
const DUST_SATS = 330;

function toDate(v) {
  if (!v) return undefined;
  if (v instanceof Date) return v;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return new Date(n < 1e12 ? n * 1000 : n);
}

/**
 * Estimate the Arkade intent fee (in sats) for renewing `coin` alongside optional `extraInputs`
 * and `outputs` under the server's `info.fees.intentFee` CEL rules.
 */
export function estimateRenewIntentFeeSats(info, coin, extraInputs = [], outputs = []) {
  const cfg = info?.fees?.intentFee;
  if (!cfg || (!cfg.offchainInput && !cfg.offchainOutput)) return 0;
  const toIn = (c) => ({
    amount: BigInt(c.value ?? c.amount ?? 0),
    type: c.isSwept ? "recoverable" : "vtxo",
    weight: Number(c.weight || 0),
    birth: toDate(c.createdAt ?? c.birth),
    expiry: toDate(c.expiresAt ?? c.virtualStatus?.batchExpiry ?? c.expiry),
  });
  const toOut = (o) => ({
    amount: BigInt(o.amount ?? 0),
    script:
      typeof o.scriptHex === "string"
        ? low(o.scriptHex)
        : typeof o.script === "string"
          ? low(o.script)
          : hex.encode(o.script || new Uint8Array()),
  });
  const ins = [coin, ...extraInputs].filter(Boolean).map(toIn);
  const outs = (outputs || []).filter(Boolean).map(toOut);
  return new Estimator(cfg).evaluate(ins, [], outs, []).satoshis;
}

/**
 * True when the coin should be renewed now; never when it is too late or not free yet (unless
 * `isPreconfirmed` is true, in which case we anchor it in an Arkade batch right after opening).
 */
export function renewDue(expiresAt, steps = 0, nowSecs = Date.now() / 1000, { isPreconfirmed = false } = {}) {
  const left = secsLeft({ expiresAt }, nowSecs);
  if (isPreconfirmed) return left === null || left > 0;
  if (left === null || left <= 0 || left >= FREE_REFRESH_SECS) return false;
  return left < REFRESH_SECS || Number(steps) > RENEW_STEPS;
}

/**
 * True when a still-preconfirmed contract coin should be anchored in a batch now ("batch at open"):
 * only the coin of a fresh open, never one that a roll or a renewal made, and only when its LP
 * offers to pay the Arkade fee for it (`lpSponsors`, the LP's health `batchAtOpen`). Arkade charges
 * 0.2% of a fresh coin, so batching after every roll would cost the LP far more than it earns.
 */
export function batchAtOpenDue(pos, coin, { lpSponsors = false } = {}) {
  if (!lpSponsors || !coin?.isPreconfirmed) return false;
  if (pos?.lastRolledAt || Number(pos?.rollCount || 0) > 0) return false;
  if (pos?.renewedAt || Number(pos?.renewCount || 0) > 0) return false;
  return true;
}

/**
 * What the app does by itself, while it is open, with the contract coin of `pos` (`coin` as in the
 * app's coin list: { expiresAt, swept, steps }): "recover" a coin the operator swept, "renew" one
 * that is due, or nothing (null). Recovering is free and keeps the position as it is, so it needs
 * no one; a swept contract that can only be paid out (`payoutOnly`, the old dispute format) closes
 * the position at the price of now, which stays the user's choice. `anchored`: the coin is to be
 * anchored in a batch now (see open-modes.js). `keyState`: see server-key.js; a contract with an old
 * server key moves to the new one as soon as renewing costs nothing (`free`). `wanted`: the other side
 * of a P2P position asks for it, so any time in the last days will do; the user's own exit goes first.
 */
export function autoRenewal(pos, coin, { payoutOnly = false, legacy = false, anchored = false, keyState = "current", free = false, wanted = false, nowSecs = Date.now() / 1000 } = {}) {
  if (!pos || pos.status !== "open" || pos.pendingDispute || pos.onchain || !coin) return null;
  if ((wanted ? exitUnderway(pos) : autoExitBegun(pos)) && !coin.swept) return null; // on its way to Bitcoin
  if (coin.swept) return payoutOnly ? null : "recover";
  if (legacy || keyState === "closed") return null;
  const left = secsLeft(coin, nowSecs);
  if ((wanted || keyState === "old") && left > 0 && left < FREE_REFRESH_SECS) return "renew";
  if (keyState === "old" && left > 0 && free) return "renew";
  return anchored || renewDue(coin.expiresAt, coin.steps, nowSecs) ? "renew" : null;
}

/**
 * Why this contract coin (as the indexer reports it) cannot be renewed, or null. `moving`: to
 * Arkade's new key, which need not wait for the last days as long as it is free.
 */
export function renewBlocked(coin, totalSats, nowSecs = Date.now() / 1000, { allowPaid = false, feeSats = 0, moving = false } = {}) {
  if (!coin) return "the contract coin is not on Arkade";
  if (coin.isSpent) return "the contract coin is already spent";
  if (coin.isUnrolled) return "the contract coin is already onchain";
  if (Number(coin.value) !== Number(totalSats)) return "the contract coin has another value than the position";
  const left = secsLeft(coin, nowSecs);
  if (coin.isSwept) return null; // recovered: free, and without signing the old coin away
  if (left !== null && left <= 0) return "the contract coin has expired; it can be recovered once the operator swept it";
  if (left !== null && left >= FREE_REFRESH_SECS && !(allowPaid || ((coin.isPreconfirmed || moving) && Number(feeSats) === 0))) {
    return "renewing is free only with less than 6 days left";
  }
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

/** Check whether a decoded tapscript leaf pushes `pubXOnly` (32-byte x-only key). */
export function leafHasPubkey(leaf, pubXOnly) {
  if (!leaf || !pubXOnly || pubXOnly.length !== 32) return false;
  const targetHex = hex.encode(pubXOnly);
  try {
    return btc.Script.decode(leaf).some((op) => op instanceof Uint8Array && op.length === 32 && hex.encode(op) === targetHex);
  } catch {
    return false;
  }
}

/** Encode an LP fee input as an Arkade intent input. */
export function extraCoinInput(inp) {
  const tapTree = hex.decode(inp.tapTreeHex);
  const script = VtxoScript.decode(tapTree);
  return {
    txid: hex.decode(inp.txid),
    index: Number(inp.vout || 0),
    witnessUtxo: { amount: BigInt(inp.value), script: script.pkScript },
    tapLeafScript: [script.findLeaf(inp.leafScriptHex)],
    unknown: [VtxoTaprootTree.encode(tapTree)],
  };
}

/**
 * Verify LP-proposed `feePayer` when anchoring a fresh contract coin in a batch:
 * preserves full `totalCollateralSats`, rejects user-key references in `feeInput`, and caps fees.
 */
export function validateRenewFeePayer(pos, info, oldCoin, feePayer, userPubXOnly, { allowPaid = false, recover = false, contractScriptHex = null } = {}) {
  const baseOut = { scriptHex: low(contractScriptHex || pos.contractPkScriptHex), amount: Number(pos.totalCollateralSats) };
  const baseFee = recover ? 0 : estimateRenewIntentFeeSats(info, oldCoin, [], [baseOut]);
  if (!feePayer) {
    if (!recover && baseFee > 0) {
      throw new Error("LP did not sponsor the batch intent fee for this fresh contract");
    }
    // v9: the new coin's contract differs from the old one
    return { outputs: baseOut.scriptHex === low(pos.contractPkScriptHex) ? null : [baseOut], extraInputs: [], feeSats: 0 };
  }
  if (recover || !allowPaid) {
    throw new Error("unexpected fee payer in renewal proposal");
  }
  const feeSats = Number(feePayer.feeSats);
  if (!Number.isInteger(feeSats) || feeSats <= 0) {
    throw new Error("LP sent an invalid fee amount in renewal proposal");
  }
  const fi = feePayer.feeInput;
  if (!fi || !/^[0-9a-f]{64}$/i.test(String(fi.txid || "")) || low(fi.txid) === low(pos.vtxoTxid)) {
    throw new Error("LP sent an invalid fee input txid");
  }
  if (!Number.isInteger(Number(fi.vout)) || Number(fi.vout) < 0 || !Number.isInteger(Number(fi.value)) || Number(fi.value) <= 0) {
    throw new Error("LP sent an invalid fee input value or vout");
  }
  let encoded;
  try {
    encoded = extraCoinInput(fi);
  } catch {
    throw new Error("LP fee input tapscript failed verification");
  }
  const leaf = encoded.tapLeafScript?.[0]?.[1]?.subarray(0, -1);
  if (leafHasPubkey(leaf, userPubXOnly)) {
    throw new Error("LP fee input references user key — refusing to sign");
  }
  const lpChangeSats = Number(feePayer.lpChangeSats || 0);
  if (!Number.isInteger(lpChangeSats) || lpChangeSats < 0) {
    throw new Error("LP sent an invalid fee change amount");
  }
  if (BigInt(fi.value) - BigInt(lpChangeSats) !== BigInt(feeSats)) {
    throw new Error("LP fee input and change amounts do not match feeSats");
  }
  if (lpChangeSats > 0) {
    if (lpChangeSats < DUST_SATS) throw new Error("LP fee change output is below dust");
    const changeHex = low(feePayer.lpChangeScriptHex);
    if (!changeHex || !/^[0-9a-f]+$/.test(changeHex) || changeHex.length % 2 !== 0) {
      throw new Error("LP sent an invalid fee change script");
    }
  }
  const outputs = [
    baseOut,
    ...(lpChangeSats > 0 ? [{ scriptHex: low(feePayer.lpChangeScriptHex), amount: lpChangeSats }] : []),
  ];
  const maxFee = Math.max(
    5_000,
    Math.ceil(((Number(pos.totalCollateralSats) + Number(fi.value)) * MAX_BATCH_AT_OPEN_FEE_BPS) / 10_000) + 1_000
  );
  if (feeSats < baseFee || feeSats > maxFee) {
    throw new Error(`LP fee (${feeSats} sats) is outside allowed bounds [${baseFee}, ${maxFee}]`);
  }
  return { outputs, extraInputs: [fi], feeSats };
}

/**
 * The unsigned intent (and the one to withdraw it) both sides build from their own record.
 * `cosigners` are the two tree keys, the user's first. `outputs` ([{ scriptHex, amount }]) is what
 * comes out: the same contract unless given. Optional `extraInputs` (LP fee coin) and `feeSats`
 * fund Arkade intent fees when renewing/anchoring before the free window.
 */
export function buildRenewIntent(pos, { cosigners, expireAt, outputs = null, extraInputs = [], feeSats = 0 }) {
  coinInput(pos); // throws when the contract script does not match the position
  return buildBatchIntent({
    inputs: [coinRecord(pos), ...(extraInputs || [])],
    outputs: outputs || sameContract(pos),
    cosigners,
    expireAt,
    feeSats,
  });
}

/**
 * The unsigned question to Arkade which unfinished transaction holds the contract coin. Arkade answers only
 * to who can spend it, so to both sides together; it gives nobody a right to the coin.
 */
export function buildPendingLookup(pos) {
  const message = { type: "get-pending-tx", expire_at: 0 };
  return { message, proof: Intent.create(message, [coinInput(pos)], []) };
}

/** The contract coin of a position as an input record ({ txid, vout, value, tapTreeHex, leafScriptHex }). */
export function coinRecord(pos) {
  return {
    txid: low(pos.vtxoTxid),
    vout: Number(pos.vtxoVout || 0),
    value: Number(pos.totalCollateralSats),
    tapTreeHex: low(pos.contractTapTreeHex),
    leafScriptHex: low(pos.settleScriptHex),
  };
}

/**
 * The unsigned intent (and the one to withdraw it) for any set of coins: `inputs` are records
 * ({ txid, vout, value, tapTreeHex, leafScriptHex }), possibly of different owners, `outputs`
 * ([{ scriptHex, amount }]) what comes out. The inputs minus the outputs must be `feeSats`.
 */
export function buildBatchIntent({ inputs: records, outputs, cosigners, expireAt, feeSats = 0 }) {
  const message = {
    type: "register",
    onchain_output_indexes: [],
    valid_at: 0,
    expire_at: Number(expireAt),
    cosigners_public_keys: cosigners.map(low),
  };
  const deleteMessage = { type: "delete", expire_at: 0 };
  const inputs = records.map(extraCoinInput);
  const out = outputs.map((o) => ({ script: hex.decode(o.scriptHex), amount: BigInt(o.amount) }));
  const totalIn = inputs.reduce((sum, inp) => sum + inp.witnessUtxo.amount, 0n);
  const totalOut = out.reduce((sum, o) => sum + o.amount, 0n);
  const fee = BigInt(feeSats || 0);
  if (fee < 0n || totalIn - totalOut !== fee) throw new Error("the outputs do not add up");
  return {
    message,
    proof: Intent.create(message, inputs, out),
    deleteMessage,
    deleteProof: Intent.create(deleteMessage, inputs, []),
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

/** `key`'s signatures on every script-path input whose leaf references `key`: [[input index, signature hex]]. */
export function signScriptInputs(tx, key) {
  const sigs = [];
  const priv = hex.decode(key.privHex);
  const pubXOnly = key.pubXOnly || schnorr.getPublicKey(priv);
  for (let i = 0; i < tx.inputsLength; i++) {
    const leaf = leafOf(tx, i);
    if (!leaf || !leafHasPubkey(leaf, pubXOnly)) continue; // connector or another party's fee coin
    const type = Number(tx.getInput(i).sighashType || 0);
    const sig = schnorr.sign(inputSighash(tx, i, type), priv);
    sigs.push([i, hex.encode(type ? btc.utils.concatBytes(sig, new Uint8Array([type])) : sig)]);
  }
  return sigs;
}

/** Attach one party's signatures; throws unless all inputs referencing `pubXOnly` are signed and valid. */
export function attachSigs(tx, pubXOnly, sigs, who) {
  const byInput = new Map((Array.isArray(sigs) ? sigs : []).map(([i, s]) => [Number(i), low(s)]));
  let matched = 0;
  for (let i = 0; i < tx.inputsLength; i++) {
    const leaf = leafOf(tx, i);
    if (!leaf || !leafHasPubkey(leaf, pubXOnly)) continue;
    matched++;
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
  if (matched === 0) throw new Error(`no script input expects a signature from the ${who}`);
  return tx;
}

export const psbtB64 = (tx) => base64.encode(tx.toPSBT());

const cosignersOf = (tx) => getArkPsbtFields(tx, 0, CosignerPublicKey).map((k) => hex.encode(k.key));

/**
 * Where each output that must come out sits in the batch tree, in that order: { leaf, vout }.
 * arkd puts all outputs of one intent in one leaf transaction (vout 0, 1, ...), but a leaf per
 * output is accepted too. Positions of one user with one LP share a script, so a leaf is also
 * told by our two tree keys, which no other intent has. The first output (the contract, or the
 * user's payout) must be output 0 of its leaf: a position's coin is always `${txid}:0`.
 */
export function findNewCoins(tree, outputs, cosigners) {
  const ours = tree.leaves().filter((leaf) => {
    const keys = cosignersOf(leaf);
    return cosigners.every((k) => keys.includes(low(k)));
  });
  const found = outputs.map(({ scriptHex, amount }) => {
    const hits = [];
    for (const leaf of ours) {
      for (let vout = 0; vout < leaf.outputsLength; vout++) {
        const o = leaf.getOutput(vout);
        if (o?.script && hex.encode(o.script) === low(scriptHex) && BigInt(o.amount) === BigInt(amount)) {
          hits.push({ leaf, vout });
        }
      }
    }
    const what = outputs.length > 1 ? "a payout" : "the contract";
    if (hits.length !== 1) throw new Error(`the batch holds ${what} ${hits.length} times, expected once`);
    return hits[0];
  });
  if (found[0].vout !== 0) throw new Error("the batch puts the new coin at another output than the first");
  return found;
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

/** The transaction that gives one input coin to the operator, valid only with this batch. */
function buildExtraForfeit(inp, connectorLeaf, forfeitScript) {
  const { unknown, tapLeafScript, ...input } = extraCoinInput(inp);
  const c = connectorLeaf.getOutput(0);
  return buildForfeitTx(
    [
      { ...input, txid: low(inp.txid), tapLeafScript, sighashType: btc.SigHash.DEFAULT },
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
 *  - `confirm`: this side tells Arkade the intent is ready (one side does), after `beforeConfirm()`:
 *    when that throws, the contract stays out of the batch, which costs nothing;
 *  - `onCoin(outpoint)`: the new coin is known; may be async, the tree is signed meanwhile;
 *  - `onForfeit(tx, outpoint, extraForfeits)`: everything is checked; sign and hand over the forfeit(s);
 *  - `outputs`: as for `buildRenewIntent`; with more than one, `onCoin` gets all outpoints; its
 *    third argument is when the new batch expires (unix seconds, to within a minute or so), or null;
 *  - `extraInputs`: optional LP fee coins included in the same intent;
 *  - `recover`: the old coin was swept. There is no forfeit, and `onCoin` must be done, manifest
 *    signatures included, before this side signs the tree.
 * Resolves with { commitmentTxid, outpoint } when the batch is final.
 */
export async function followRenewBatch({ pos, outputs, extraInputs = [], onForfeit, ...rest }) {
  coinInput(pos); // throws when the contract script does not match the position
  return followBatch({
    ...rest,
    inputs: [coinRecord(pos), ...(extraInputs || [])],
    outputs: outputs || sameContract(pos),
    onForfeit: (forfeits, outpoints) => onForfeit(forfeits[0], outpoints[0], forfeits.slice(1)),
  });
}

/**
 * Follow a batch for an intent of any coins (see `buildBatchIntent`). As `followRenewBatch`, but
 * `onForfeit(forfeits, outpoints)` gets one forfeit per input, in the order of `inputs`; each
 * owner signs the forfeit of its own coin. With `recover` there is no forfeit.
 */
export async function followBatch({
  arkProvider,
  info,
  inputs,
  treeKey,
  cosigners,
  intentId,
  confirm = false,
  beforeConfirm = null,
  recover = false,
  outputs,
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
  let lifeSecs = null; // how long the batch lives, when it says so in seconds

  const handler = {
    onBatchStarted: async (event) => {
      const id = await intentId;
      if (!event.intentIdHashes.includes(hex.encode(sha256(new TextEncoder().encode(id))))) return { skip: true };
      const timelock = assertValidBatchExpiry(
        event.batchExpiry,
        resolveBatchExpiryPolicy(network, { advertisedVtxoTreeExpiry: info.vtxoTreeExpiry })
      );
      if (confirm) {
        await beforeConfirm?.();
        await arkProvider.confirmRegistration(id);
      }
      lifeSecs = timelock.type === "seconds" ? Number(timelock.value) : null;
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
      const found = findNewCoins(tree, outputs, cosigners);
      for (const { leaf } of found) {
        for (const node of pathTo(tree, leaf.id)) {
          const keys = cosignersOf(node.root);
          if (!cosigners.every((c) => keys.includes(low(c)))) throw new Error("a tree transaction lacks one of our keys");
        }
      }
      commitmentTxid = commitmentTx.id;
      outpoints = found.map(({ leaf, vout }) => `${leaf.id}:${vout}`);
      if (!outpoints.every((o) => OUTPOINT.test(o)) || new Set(outpoints).size !== outpoints.length) throw new Error("bad batch leaf");
      const expiresAt = lifeSecs ? Math.floor(Date.now() / 1000) + lifeSecs : null;
      coinReady = Promise.resolve(onCoin?.(outpoints[0], outpoints, expiresAt));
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
      const connLeaves = connectors.leaves();
      if (connLeaves.length < inputs.length) throw new Error("the batch has too few connectors for the inputs");
      const forfeits = inputs.map((inp, idx) => buildExtraForfeit(inp, connLeaves[idx], forfeitScript));
      await onForfeit(forfeits, outpoints);
    },
  };

  const topics = [treeKey.pubHex, ...inputs.map((e) => `${low(e.txid)}:${Number(e.vout || 0)}`)];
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
