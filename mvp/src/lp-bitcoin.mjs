// The LP's own money on Bitcoin, and moving a chosen amount of it to its pool on Arkade.
//
// Two kinds of coins:
// - "pool": coins of the pool that came along when somebody took a contract to Bitcoin. The LP's
//   change sat in one of the same transactions. It can spend them after the exit delay.
// - "fees": what sits at the fee address: money for the fees of forced exits, and what those paid out.
//
// The operator chooses the amount. It goes to the LP's boarding address, from where the LP takes it
// into Arkade by itself; what is left of the coins used goes to the fee address.
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { SingleKey, Transaction, timelockToSequence } from "@arkade-os/sdk";
import { csvMaturityStatus, SPENDING_SWEEP_VBYTES_PER_IN } from "../web/src/l1-exit.js";

/** The LP takes what arrives at its boarding address into Arkade from this amount on. */
export const MIN_TO_ARKADE_SATS = 1_000;
const DUST = 546;
const VBYTES = { base: 11, out: 43, pool: SPENDING_SWEEP_VBYTES_PER_IN, fees: 58 };
const KEEP_MS = 60_000;
const SENT_MS = 10 * 60_000;

const sum = (coins) => coins.reduce((n, c) => n + c.value, 0);

/**
 * The coins to use, the fee and the change for `amountSats`, or for "max" of them; throws when it
 * cannot be done. Coins of the pool go first, so that the money for exit fees stays where it is.
 */
export function chooseBitcoinCoins(coins, amountSats, feeRate) {
  const max = amountSats === "max";
  if (!max && !(Number.isSafeInteger(amountSats) && amountSats >= MIN_TO_ARKADE_SATS)) {
    throw new Error(`the amount must be a whole number of at least ${MIN_TO_ARKADE_SATS} sats`);
  }
  const rate = Math.max(1, Number(feeRate) || 1);
  // A coin worth less than spending it costs only makes things dearer: it is left out.
  const ready = coins
    .filter((c) => c.ready && c.value > VBYTES[c.kind] * rate)
    .sort((a, b) => (a.kind === b.kind ? b.value - a.value : a.kind === "pool" ? -1 : 1));
  const feeOf = (used, outputs) => Math.ceil((VBYTES.base + outputs * VBYTES.out + used.reduce((n, c) => n + VBYTES[c.kind], 0)) * rate);
  if (max) {
    const feeSats = feeOf(ready, 1);
    const amount = sum(ready) - feeSats;
    if (amount < MIN_TO_ARKADE_SATS) throw new Error(`there is too little on Bitcoin to move: ${sum(ready)} sats, and the fee is ${feeSats}`);
    return { coins: ready, amountSats: amount, feeSats, changeSats: 0 };
  }
  const used = [];
  for (const c of ready) {
    used.push(c);
    const over = sum(used) - amountSats;
    if (over >= feeOf(used, 2) + DUST) return { coins: used, amountSats, feeSats: feeOf(used, 2), changeSats: over - feeOf(used, 2) };
    if (over >= feeOf(used, 1)) return { coins: used, amountSats, feeSats: over, changeSats: 0 }; // too little left for a coin of its own
  }
  throw new Error(`not enough on Bitcoin: ${sum(ready)} sats can be used, and ${amountSats} plus a fee of about ${feeOf(ready, 2)} is needed`);
}

/** The signed transaction that spends `coins`: each with its `script`, and in the pool its `leaf`. */
export async function buildToArkadeTx({ coins, amountSats, changeSats, lpKey, exitDelaySecs, boardingAddress, feeAddress, network }) {
  const sequence = timelockToSequence({ type: "seconds", value: BigInt(exitDelaySecs) });
  const tx = new Transaction({ version: 2 });
  for (const c of coins) {
    tx.addInput({
      txid: c.txid,
      index: c.vout,
      witnessUtxo: { script: c.script, amount: BigInt(c.value) },
      ...(c.kind === "pool" ? { sequence, tapLeafScript: [c.leaf] } : { tapInternalKey: lpKey.pubXOnly }),
    });
  }
  tx.addOutputAddress(boardingAddress, BigInt(amountSats), network);
  if (changeSats) tx.addOutputAddress(feeAddress, BigInt(changeSats), network);
  const signed = await SingleKey.fromHex(lpKey.privHex).sign(tx);
  signed.finalize();
  return { txid: signed.id, rawHex: signed.hex };
}

/**
 * `scripts` are the LP's own scripts on Arkade, one for each server key; `esplora(path, body?)`
 * reads the chain and sends; `feesInUse()` is true while a forced exit needs the fee address.
 */
export function createLpBitcoin({ scripts: allScripts, exitDelaySecs, lpKey, feeAddress, getBoardingAddress, network, esplora, indexerProvider, getFeeRate, feesInUse = () => false, now = Date.now }) {
  // one for each script: the server may name a key twice, and a coin counts once
  const scripts = [...new Map(allScripts.map((s) => [hex.encode(s.pkScript), s])).values()];
  const sent = new Map(); // coins used a moment ago; the explorer may still show them
  const feeScript = btc.OutScript.encode(btc.Address(network).decode(feeAddress));

  async function poolCoins() {
    const found = [];
    for (const s of scripts) {
      const address = btc.Address(network).encode(btc.OutScript.decode(s.pkScript));
      for (const u of await esplora(`/address/${address}/utxo`)) found.push({ ...u, script: s.pkScript, leaf: s.exit() });
    }
    if (found.length === 0) return [];
    // Only what Arkade still counts as the LP's. One the LP paid with on Arkade can be here too:
    // it is somebody else's by then, and taking it back would break what it paid for.
    const known = [];
    for (let i = 0; i < found.length; i += 20) {
      known.push(...((await indexerProvider.getVtxos({ outpoints: found.slice(i, i + 20).map(({ txid, vout }) => ({ txid, vout })) }))?.vtxos || []));
    }
    const own = new Set(known.filter((v) => v.isUnrolled && !v.isSpent && !v.spentBy && !v.settledBy && !v.arkTxId).map((v) => `${v.txid}:${v.vout}`));
    const coins = found.filter((u) => own.has(`${u.txid}:${u.vout}`));
    if (coins.length === 0) return [];
    const { mediantime } = await esplora(`/block/${await esplora("/blocks/tip/hash")}`);
    return coins.map((u) => {
      const csv = csvMaturityStatus({ confirmed: u.status?.confirmed, blockTime: u.status?.block_time, tipMedianTime: mediantime, exitDelaySecs });
      return { kind: "pool", txid: u.txid, vout: u.vout, value: Number(u.value), script: u.script, leaf: u.leaf, ready: csv.ready, readyAt: csv.unlockAt };
    });
  }

  async function coins() {
    for (const [id, at] of sent) if (now() - at >= SENT_MS) sent.delete(id);
    const [pool, fees] = await Promise.all([poolCoins(), esplora(`/address/${feeAddress}/utxo`)]);
    const busy = feesInUse();
    return [
      ...pool,
      ...fees.map((u) => ({ kind: "fees", txid: u.txid, vout: u.vout, value: Number(u.value), script: feeScript, ready: Boolean(u.status?.confirmed) && !busy, readyAt: null })),
    ].filter((c) => !sent.has(`${c.txid}:${c.vout}`));
  }

  async function plan({ amountSats }, allowFees = true) {
    const [all, feeRate] = await Promise.all([coins(), getFeeRate().catch(() => 2)]);
    const p = chooseBitcoinCoins(allowFees ? all : all.filter((c) => c.kind !== "fees"), amountSats, feeRate);
    const usedForFees = sum(p.coins.filter((c) => c.kind === "fees"));
    return { ...p, feeRate, usesFees: usedForFees > 0, leftForFeesSats: sum(all.filter((c) => c.kind === "fees")) - usedForFees + p.changeSats };
  }
  const shown = ({ coins: used, ...p }) => ({ ...p, coins: used.map(({ kind, txid, vout, value }) => ({ kind, txid, vout, value })) });

  let kept = null;
  return {
    /** What a console shows; asked from the chain at most once a minute. */
    async summary() {
      if (kept && now() - kept.at < KEEP_MS) return kept.value;
      const [all, boarding] = await Promise.all([coins(), getBoardingAddress().then((a) => esplora(`/address/${a}/utxo`))]);
      const pool = all.filter((c) => c.kind === "pool");
      const waiting = pool.filter((c) => !c.ready);
      const value = {
        readySats: sum(all.filter((c) => c.ready)),
        poolSats: sum(pool),
        waitingSats: sum(waiting),
        waitingUntil: waiting.length ? Math.max(...waiting.map((c) => c.readyAt || 0)) || null : null,
        feeSats: sum(all.filter((c) => c.kind === "fees")),
        feesInUse: feesInUse(),
        boardingSats: sum(boarding), // on its way to Arkade
        minSats: MIN_TO_ARKADE_SATS,
      };
      kept = { at: now(), value };
      return value;
    },
    /** What moving `amountSats` (or "max") would use and cost. Signs nothing. */
    plan: async (params) => shown(await plan(params)),
    /**
     * Do it, unless it costs more than `maxFee` sats by now. The fee address is only used with
     * `allowFees: true`: when the plan the operator agreed to used it too (`usesFees`).
     */
    async move({ amountSats, maxFee, allowFees = false }) {
      const p = await plan({ amountSats }, allowFees === true);
      if (!(p.feeSats <= Number(maxFee))) throw new Error(`the fee is ${p.feeSats} sats now, more than the ${maxFee} allowed`);
      const boardingAddress = await getBoardingAddress();
      const { txid, rawHex } = await buildToArkadeTx({ ...p, lpKey, exitDelaySecs, boardingAddress, feeAddress, network });
      if (p.usesFees && feesInUse()) throw new Error("an exit has started and needs the fee address; try again when it is done");
      await esplora("/tx", rawHex);
      for (const c of p.coins) sent.set(`${c.txid}:${c.vout}`, now());
      kept = null;
      return { ...shown(p), txid };
    },
  };
}
