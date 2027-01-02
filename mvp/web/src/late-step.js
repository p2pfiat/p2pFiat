// A roll or close that the LP finishes on Bitcoin, after it was left half done.
//
// Once the LP has the user's last signature it can finish the step at any time, also when the user
// is already leaving with the old contract through Bitcoin: it then sends the contract's checkpoint,
// which takes the coin. The money is not gone: it is in the output of the ark tx, the new contract
// or the payout of the close, and this wallet has that transaction with all signatures. It must be
// in a block before the checkpoint's own delay ends (CHECKPOINT_DELAY_TEXT): then the operator alone
// can take the output of the checkpoint. Pure, so it can be unit-tested in Node.
import { Transaction } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";

export const CHECKPOINT_DELAY_TEXT = "about an hour";
/** The least that is a coin on Bitcoin; Arkade makes less an unspendable output. */
const DUST_SATS = 330;

const parse = (b64) =>
  Transaction.fromPSBT(base64.decode(String(b64)), { allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true });

/** A close that the other user of a P2P contract asked for (`peerClose`), as such a step. This wallet's payout is its second output. */
function peerStep(pos) {
  const c = pos?.peerClose;
  return c ? { kind: "close", arkTxid: c.arkTxid, ckB64: c.ckUnsignedB64, signedArkTxB64: c.signedArkTxB64, finalArkTxB64: c.finalArkTxB64, agreedSpot: c.closeSpotUsd, vout: 1 } : null;
}

/**
 * The half-done step of `pos` when `spendTxid`, which spent its contract, is the checkpoint of that
 * step; else null. `finalTxs`: the fully signed ark txs this wallet kept, for a record that does not
 * have its own. Returns { step, vout, kind, topUp, arkTxid, ckTxid, payoutSats, payoutScriptHex, chain, psbtsByTxid }.
 */
export function lateStep(pos, spendTxid, finalTxs = []) {
  return lateStepOf(pos, pos?.checkpointInFlight, spendTxid, finalTxs) || lateStepOf(pos, peerStep(pos), spendTxid, finalTxs);
}

function lateStepOf(pos, fl, spendTxid, finalTxs) {
  if (!fl?.arkTxid || !fl.ckB64 || (fl.kind === "roll" && !fl.rolled)) return null;
  try {
    const ckTxid = parse(fl.ckB64).id;
    if (ckTxid !== String(spendTxid || "").toLowerCase()) return null;
    const vout = fl.vout || 0;
    const out = parse(fl.signedArkTxB64).getOutput(vout);
    const psbtsByTxid = {};
    const signed = fl.finalArkTxB64 || (finalTxs || []).find((t) => t?.arkTxid === fl.arkTxid)?.finalArkTxB64;
    if (signed && parse(signed).id === fl.arkTxid) psbtsByTxid[fl.arkTxid] = signed;
    return {
      step: fl,
      vout,
      kind: fl.kind,
      topUp: Boolean(fl.lpCkB64),
      arkTxid: fl.arkTxid,
      ckTxid,
      payoutSats: Number(out.amount),
      payoutScriptHex: hex.encode(out.script),
      // newest first, as Arkade gives a chain; what is before the checkpoint is in a block already
      chain: [
        { txid: fl.arkTxid, type: "INDEXER_CHAINED_TX_TYPE_ARK", expiresAt: 0, spends: [ckTxid] },
        { txid: ckTxid, type: "INDEXER_CHAINED_TX_TYPE_CHECKPOINT", expiresAt: 0, spends: [pos.vtxoTxid] },
      ],
      psbtsByTxid,
    };
  } catch {
    return null;
  }
}

/** The position with the new contract, whose last transaction the app sends as its own exit. */
export function lateRolledPosition(rolled, late, nowMs = Date.now()) {
  return {
    ...rolled,
    l1Exit: { stage: "unrolling", stepsDone: 1, updatedAt: nowMs },
    autoExit: { coin: late.arkTxid, state: "unrolling", steps: 1, stepAt: nowMs, at: 0, late: late.topUp ? "renewal" : "roll", ckTxid: late.ckTxid },
  };
}

/** What a late close still has to bring to Bitcoin, or null when that is not a coin at one of `userScripts` (hex). */
export function latePayoutOf(late, userScripts) {
  if (!userScripts.includes(late.payoutScriptHex) || late.payoutSats < DUST_SATS) return null;
  return { outpoint: `${late.arkTxid}:${late.vout || 0}`, ckTxid: late.ckTxid, sats: late.payoutSats, state: "unrolling", at: 0 };
}

const LATE_DONE = ["onchain", "lost"];

/** Closed positions whose payout is still to be put on Bitcoin, the one waiting longest first. */
export function latePayoutsDue(positions) {
  return Object.values(positions || {})
    .filter((p) => p?.latePayout?.outpoint && !LATE_DONE.includes(p.latePayout.state))
    .sort((a, b) => Number(a.latePayout.at || 0) - Number(b.latePayout.at || 0));
}

const sats = (n) => Number(n || 0).toLocaleString();

/** The payout line of a position that was settled on Bitcoin. `claimed`: its late payout is in the Vault. */
export function settledOnBitcoinText(pos, { claimed = false } = {}) {
  const paid = Number(pos.userPayoutSats || 0);
  if (pos.latePayout && !claimed) return `User: ${sats(paid)} sats. ${lateExitText(pos.latePayout.state, pos.latePayout)}`;
  if (paid > 0 && paid < DUST_SATS) return `User: ${sats(paid)} sats, too small to be paid out on Bitcoin`;
  return `User: ${sats(paid)} sats, paid to the Bitcoin Vault`;
}

/** What the user reads about a roll or close that was finished on Bitcoin, or "". */
export function lateExitText(state, { late = "close", needSats = 0, address = "" } = {}) {
  const what = late === "close" ? "close" : late === "renewal" ? "renewal" : "roll";
  const made = late === "close" ? "your payout" : "the new contract";
  switch (state) {
    case "unrolling":
    case "retry":
      return late === "renewal" && state === "retry"
        ? "The LP finished the renewal on Bitcoin, but Bitcoin does not take its last transaction yet: that also needs the LP's own coin there. The app keeps trying. Keep the app open."
        : `The LP finished this ${what} on Bitcoin. The app sends its last transaction, which makes ${made}, within ${CHECKPOINT_DELAY_TEXT}. Keep the app open.`;
    case "funding":
      return `The LP finished this ${what} on Bitcoin, and its last transaction must follow within ${CHECKPOINT_DELAY_TEXT}. The app is moving sats from Spending to your Bitcoin Vault to pay the fee. Keep the app open.`;
    case "no_funds":
      return `The LP finished this ${what} on Bitcoin, and its last transaction must follow within ${CHECKPOINT_DELAY_TEXT}, but its fee cannot be paid from Spending. Send about ${sats(needSats)} sats onchain to your Bitcoin Vault now: ${address}`;
    case "onchain":
      return late === "close" ? "The payout is on Bitcoin. When its waiting time is over, claim it with ⛓ Exit Spending BTC to L1, under Settings." : "";
    case "lost":
      return `The last transaction of this ${what} did not reach Bitcoin in time, and the Arkade operator took the coin. Ask the operator for it.`;
    default:
      return "";
  }
}
