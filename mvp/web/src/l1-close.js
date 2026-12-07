// Cooperative L1 Close (Fase 2): spends Leaf 1 (`CSV + user + LP`) on Bitcoin L1
// without Nostracles once an Arkade DLC contract has been unrolled to L1 and its CSV matured.
// Shared between LP (`mvp/src/lp.mjs`), Web Wallet (`mvp/web/src/wallet.js`), and Node tests.
import { VtxoScript, timelockToSequence } from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { payoutScriptHex } from "./contract-check.js";
import { checkClosePayout, checkSpotDrift } from "./settle-check.js";

export const L1_CLOSE_VBYTES = 185;
export const MIN_L1_CLOSE_FEE_SATS = 350;
export const MAX_L1_CLOSE_FEE_RATE_SAT_VB = 200;
export const MAX_L1_CLOSE_FEE_FRACTION = 0.05;
export const MAX_L1_CLOSE_FEE_FLOOR_SATS = 5_000;
export const DUST_SATS = 350;

const low = (v) => String(v ?? "").trim().toLowerCase();

function toXOnlyBytes(pub) {
  if (pub instanceof Uint8Array) {
    if (pub.length !== 32) throw new Error("Expected 32-byte x-only pubkey");
    return pub;
  }
  const b = hex.decode(low(pub));
  if (b.length !== 32) throw new Error("Expected 32-byte x-only pubkey hex");
  return b;
}

/** Compute bounded L1 miner fee (in sats) for a 1-in, 2-out Leaf 1 cooperative close. */
export function computeL1CloseFeeSats(feeRateSatVb = 2) {
  const rate = Math.min(MAX_L1_CLOSE_FEE_RATE_SAT_VB, Math.max(1, Number(feeRateSatVb) || 1));
  return Math.max(MIN_L1_CLOSE_FEE_SATS, Math.ceil(L1_CLOSE_VBYTES * rate));
}

/** Build the unsigned Leaf 1 (`CSV + user + LP`) L1 close transaction and its BIP-342 sighash. */
export function buildCooperativeL1CloseTx({
  vtxoTxid,
  vtxoVout = 0,
  totalCollateralSats,
  contractTapTreeHex,
  exitScriptHex,
  exitDelaySecs,
  userPubHex,
  lpPubHex,
  userPayoutSats,
  lpPayoutSats,
  minerFeeSats,
}) {
  const total = BigInt(totalCollateralSats);
  const userAmt = BigInt(userPayoutSats);
  const lpAmt = BigInt(lpPayoutSats);
  const feeAmt = BigInt(minerFeeSats);
  if (userAmt < BigInt(DUST_SATS) || lpAmt < BigInt(DUST_SATS)) {
    throw new Error(`Close payout below dust (${DUST_SATS} sats)`);
  }
  if (feeAmt < BigInt(MIN_L1_CLOSE_FEE_SATS)) {
    throw new Error(`Miner fee (${feeAmt} sats) below minimum (${MIN_L1_CLOSE_FEE_SATS} sats)`);
  }
  if (userAmt + lpAmt + feeAmt !== total) {
    throw new Error("Cooperative L1 close outputs + fee do not equal contract collateral");
  }

  const contractScript = VtxoScript.decode(hex.decode(low(contractTapTreeHex)));
  const exitHex = low(exitScriptHex);
  const [exitCtrlObj] = contractScript.findLeaf(exitHex);
  const exitControlBlock = btc.TaprootControlBlock.encode(exitCtrlObj);
  const exitScript = hex.decode(exitHex);
  const csvSequence = timelockToSequence({ type: "seconds", value: BigInt(exitDelaySecs) });

  const userPayoutScriptHex = payoutScriptHex(userPubHex);
  const lpPayoutScriptHex = payoutScriptHex(lpPubHex);

  const tx = new btc.Transaction({ version: 2, lockTime: 0 });
  tx.addInput({ txid: low(vtxoTxid), index: Number(vtxoVout || 0), sequence: csvSequence });
  tx.addOutput({ script: hex.decode(userPayoutScriptHex), amount: userAmt });
  tx.addOutput({ script: hex.decode(lpPayoutScriptHex), amount: lpAmt });

  const sighash = tx.preimageWitnessV1(
    0,
    [contractScript.pkScript],
    btc.SigHash.DEFAULT,
    [total],
    undefined,
    exitScript,
    0xc0
  );

  return {
    tx,
    txid: tx.id,
    rawUnsignedTxHex: hex.encode(tx.toBytes(true, false)),
    sighash,
    sighashHex: hex.encode(sighash),
    csvSequence,
    exitScript,
    exitScriptHex: exitHex,
    exitControlBlock,
    exitControlBlockHex: hex.encode(exitControlBlock),
    userPayoutScriptHex,
    lpPayoutScriptHex,
    userPayoutSats: Number(userAmt),
    lpPayoutSats: Number(lpAmt),
    minerFeeSats: Number(feeAmt),
  };
}

/**
 * Independently verify an LP's `close_l1/propose` transaction against the position's immutable
 * contract scripts, spot price, accrued yield, payout addresses, and bounded miner fee.
 */
export function verifyCooperativeL1CloseProposal({
  pos,
  prop,
  liveSpot,
  nowSecs = Math.floor(Date.now() / 1000),
  userPubXOnly,
  lpPubXOnly,
  defaultExitDelaySecs = 512,
}) {
  if (!pos?.vtxoTxid || !pos?.contractPkScriptHex || !pos?.exitScriptHex) {
    throw new Error("Position lacks onchain contract scripts required for L1 close verification");
  }
  if (!prop?.rawUnsignedTxHex) throw new Error("LP proposal missing rawUnsignedTxHex");

  checkSpotDrift("L1 close", prop.closeSpotUsd, liveSpot);

  const tx = btc.Transaction.fromRaw(hex.decode(low(prop.rawUnsignedTxHex)), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
  });
  if (tx.inputsLength !== 1) throw new Error("L1 close proposal must have exactly 1 input");
  if (tx.outputsLength !== 2) throw new Error("L1 close proposal must have exactly 2 outputs");

  const inp = tx.getInput(0);
  if (hex.encode(inp.txid) !== low(pos.vtxoTxid) || Number(inp.index) !== Number(pos.vtxoVout || 0)) {
    throw new Error("L1 close proposal spends the wrong contract coin");
  }
  const delaySecs = BigInt(pos.exitDelaySecs || defaultExitDelaySecs);
  const expectedSeq = timelockToSequence({ type: "seconds", value: delaySecs });
  if (Number(inp.sequence) !== expectedSeq) {
    throw new Error(`L1 close proposal CSV sequence mismatch (got ${inp.sequence}, expected ${expectedSeq})`);
  }

  const out0 = tx.getOutput(0);
  const out1 = tx.getOutput(1);
  const expectedUserScript = payoutScriptHex(toXOnlyBytes(userPubXOnly));
  const expectedLpScript = payoutScriptHex(toXOnlyBytes(lpPubXOnly));
  if (hex.encode(out0.script) !== expectedUserScript) {
    throw new Error("LP close_l1 proposal output 0 does not pay User's Bitcoin Vault");
  }
  if (hex.encode(out1.script) !== expectedLpScript) {
    throw new Error("LP close_l1 proposal output 1 does not pay LP");
  }
  if (out0.amount < BigInt(DUST_SATS) || out1.amount < BigInt(DUST_SATS)) {
    throw new Error("L1 close proposal has dust output");
  }

  const total = BigInt(pos.totalCollateralSats);
  const minerFee = total - out0.amount - out1.amount;
  const maxFee = BigInt(
    Math.max(MAX_L1_CLOSE_FEE_FLOOR_SATS, Math.ceil(Number(total) * MAX_L1_CLOSE_FEE_FRACTION))
  );
  if (minerFee < BigInt(MIN_L1_CLOSE_FEE_SATS) || minerFee > maxFee) {
    throw new Error(
      `L1 close miner fee (${minerFee} sats) outside allowed bounds [${MIN_L1_CLOSE_FEE_SATS}, ${maxFee}]`
    );
  }

  checkClosePayout(
    { ...pos, totalCollateralSats: Number(total - minerFee) },
    { spot: prop.closeSpotUsd, payoutSats: Number(out0.amount), nowSecs }
  );

  const contractPkScript = hex.decode(low(pos.contractPkScriptHex));
  const exitScript = hex.decode(low(pos.exitScriptHex));
  const sighash = tx.preimageWitnessV1(
    0,
    [contractPkScript],
    btc.SigHash.DEFAULT,
    [total],
    undefined,
    exitScript,
    0xc0
  );

  return {
    tx,
    txid: tx.id,
    sighash,
    sighashHex: hex.encode(sighash),
    userPayoutSats: Number(out0.amount),
    lpPayoutSats: Number(out1.amount),
    minerFeeSats: Number(minerFee),
  };
}

/**
 * Cryptographically verify both BIP-340 Schnorr signatures and assemble the Leaf 1 witness stack
 * (`[lpSig, userSig, exitScript, exitControlBlock]`) for Bitcoin L1 broadcast.
 */
export function finalizeCooperativeL1CloseTx({
  rawUnsignedTxHex,
  lpSig,
  userSig,
  exitScript,
  exitControlBlock,
  userPubXOnly,
  lpPubXOnly,
  sighash,
}) {
  const uPub = toXOnlyBytes(userPubXOnly);
  const lPub = toXOnlyBytes(lpPubXOnly);
  const uSig = userSig instanceof Uint8Array ? userSig : hex.decode(low(userSig));
  const lSig = lpSig instanceof Uint8Array ? lpSig : hex.decode(low(lpSig));
  if (uSig.length !== 64 || !schnorr.verify(uSig, sighash, uPub)) {
    throw new Error("Invalid user BIP-340 signature for cooperative L1 close");
  }
  if (lSig.length !== 64 || !schnorr.verify(lSig, sighash, lPub)) {
    throw new Error("Invalid LP BIP-340 signature for cooperative L1 close");
  }

  const tx = btc.Transaction.fromRaw(hex.decode(low(rawUnsignedTxHex)), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
  });
  const scriptBytes = exitScript instanceof Uint8Array ? exitScript : hex.decode(low(exitScript));
  const ctrlBytes =
    exitControlBlock instanceof Uint8Array ? exitControlBlock : hex.decode(low(exitControlBlock));
  tx.updateInput(0, { finalScriptWitness: [lSig, uSig, scriptBytes, ctrlBytes] });

  return {
    rawSignedTxHex: hex.encode(tx.toBytes(true, true)),
    txid: tx.id,
  };
}

/**
 * Put a cooperative L1 close on the network from the user's side, instead of taking the LP's word
 * that it did. The LP holds both signatures once the user has signed: an LP that answers "done"
 * but keeps the transaction could send it later, when the price has moved its way.
 *
 * `rawSignedTxHex` must be the very transaction the user signed (same txid, a witness on its
 * input). The user broadcasts it; "already known" from the explorer is fine. It counts as closed
 * only when the explorer shows the contract coin spent by this transaction, or the transaction
 * itself in the mempool or a block. Otherwise this throws and the position stays open.
 * `esplora(path, body?)` returns the response text or JSON and throws on an HTTP error.
 */
export async function publishL1Close({ rawSignedTxHex, expectedTxid, vtxoTxid, vtxoVout = 0, esplora }) {
  const want = low(expectedTxid);
  let tx;
  try {
    tx = btc.Transaction.fromRaw(hex.decode(low(rawSignedTxHex)), {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
    });
  } catch {
    throw new Error("The LP's signed L1 close is not a valid transaction");
  }
  if (tx.id !== want) throw new Error("The LP's signed L1 close is not the transaction you signed");
  if (!tx.getInput(0)?.finalScriptWitness?.length) {
    throw new Error("The LP's signed L1 close has no signatures");
  }

  let broadcastError = null;
  try {
    await esplora("/tx", low(rawSignedTxHex));
  } catch (err) {
    broadcastError = err?.message || String(err);
  }

  const spend = await esplora(`/tx/${low(vtxoTxid)}/outspend/${Number(vtxoVout || 0)}`).catch(() => null);
  if (spend?.spent && low(spend.txid) === want) return { txid: want, confirmed: Boolean(spend.status?.confirmed) };
  if (spend?.spent) {
    throw new Error(`The contract coin was spent by another transaction (${String(spend.txid).slice(0, 12)}…), not by this close`);
  }
  const st = await esplora(`/tx/${want}/status`).catch(() => null);
  if (st && typeof st === "object") return { txid: want, confirmed: Boolean(st.confirmed) };
  throw new Error(`The L1 close is not on the network${broadcastError ? `: ${broadcastError}` : ""}`);
}

/**
 * Cryptographically verify both BIP-340 Schnorr signatures on a pre-signed Leaf 1 refund
 * transaction and assemble its witness stack `[lpSig, userSig, exitScript, exitControlBlock]`.
 */
export function finalizeRefundTx({
  refund,
  totalCollateralSats,
  contractPkScriptHex,
  contractTapTreeHex = "",
  exitScriptHex,
  exitControlBlockHex = "",
  userPubHex,
  lpPubHex,
}) {
  if (!refund?.tx_hex) throw new Error("Missing refund transaction");
  if (!refund?.user_sig || !refund?.lp_sig) {
    throw new Error("Refund transaction requires both user and LP signatures");
  }
  const tx = btc.Transaction.fromRaw(hex.decode(low(refund.tx_hex)), {
    allowUnknownInputs: true,
    allowUnknownOutputs: true,
  });
  const total = BigInt(totalCollateralSats);
  const exitScript = hex.decode(low(exitScriptHex));
  const pkScript = hex.decode(low(contractPkScriptHex));
  const sighash = tx.preimageWitnessV1(0, [pkScript], btc.SigHash.DEFAULT, [total], -1, exitScript, 0xc0);
  let exitControlBlock = exitControlBlockHex ? hex.decode(low(exitControlBlockHex)) : null;
  if (!exitControlBlock && contractTapTreeHex) {
    const contractScript = VtxoScript.decode(hex.decode(low(contractTapTreeHex)));
    const [ctrlObj] = contractScript.findLeaf(low(exitScriptHex));
    exitControlBlock = btc.TaprootControlBlock.encode(ctrlObj);
  }
  if (!exitControlBlock) throw new Error("Missing Leaf 1 exit control block for refund");

  const finalized = finalizeCooperativeL1CloseTx({
    rawUnsignedTxHex: refund.tx_hex,
    lpSig: refund.lp_sig,
    userSig: refund.user_sig,
    exitScript,
    exitControlBlock,
    userPubXOnly: userPubHex,
    lpPubXOnly: lpPubHex,
    sighash,
  });
  return { ...finalized, lockTime: Number(tx.lockTime || refund.refund_height || 0) };
}
