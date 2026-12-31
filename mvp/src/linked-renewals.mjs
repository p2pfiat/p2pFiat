// A renewal in one transaction that the user left half done, seen from the LP.
//
// The LP gave its signatures first and the user signs last (see roll/finalize in lp.mjs). Until the
// user finishes, two coins are locked on Arkade: the contract and the coin the LP adds. Both can
// still get to Bitcoin, and there each has a "checkpoint": a transaction that moves it to an output
// which only the renewal may spend, and which the Arkade operator may take after about an hour.
//
//  - The user puts the contract's checkpoint there: the LP brings its own coin and the rest.
//  - The user puts only that of the LP's coin there: its signature shows the secret of the link, and
//    with that the LP has the user's signature too, and finishes the renewal.
//  - Nobody does anything: before its coin expires on Arkade, the LP takes it to Bitcoin.
//
// The position changes only when the renewal is in a block.
import { Transaction } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { adaptorComplete, adaptorSecret } from "../web/src/adaptor.js";
import { nonCommitmentTxids } from "../web/src/l1-exit.js";
import { secsLeft } from "../web/src/vtxo-refresh.js";

const HOUR = 3_600;
/** Neither checkpoint is sent when the other's time is up within this: that would lose both coins. */
export const LAST_STEPS_SECS = 20 * 60;
/** How often the LP looks at a coin of its own that is locked. */
const COIN_LOOK_SECS = 30 * 60;
/** What the SDK wants left over when it pays a fee (546 sats), and a little more. */
const FEE_REST_SATS = 600;
/** A coin that Arkade calls unspent again this long after the renewal is free. */
const RELEASED_AFTER_SECS = HOUR;

const low = (v) => String(v || "").toLowerCase();
const parse = (b64) =>
  Transaction.fromPSBT(base64.decode(b64), { allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true });
const inputOf = (ck) => ({ txid: hex.encode(ck.getInput(0).txid), vout: Number(ck.getInput(0).index) });

/** The coins and checkpoints of a stored half-done renewal. */
export function partsOf(cp) {
  const contractCk = parse(cp.ckUnsignedB64);
  const coinCk = parse(cp.lpCoinCkB64);
  return { contract: inputOf(contractCk), contractCk: contractCk.id, coin: inputOf(coinCk), coinCk: coinCk.id, coinSats: Number(coinCk.getInput(0).witnessUtxo.amount) };
}

/** The contract's checkpoint with every signature, from the witness of the LP's coin's; null when that has no secret. */
export function contractCkFrom(cp, witness) {
  for (const item of witness || []) {
    if (!/^[0-9a-f]{128}$/i.test(item)) continue;
    const secret = adaptorSecret(hex.decode(cp.lpCoinSigHex), hex.decode(item), cp.link.pointHex);
    if (secret === null) continue;
    const ck = parse(cp.serverCkB64);
    const leafHash = hex.decode(cp.settleLeafHashHex);
    const lpPub = hex.decode(cp.finalizeSpec.patch.disputeManifest.lp_pubkey_hex);
    ck.updateInput(0, {
      tapScriptSig: [
        ...(ck.getInput(0).tapScriptSig || []),
        [{ pubKey: hex.decode(cp.userPubHex), leafHash }, adaptorComplete(hex.decode(cp.link.sigHex), secret)],
        [{ pubKey: lpPub, leafHash }, hex.decode(cp.lpCkSigHex)],
      ],
    });
    return base64.encode(ck.toPSBT());
  }
  return null;
}

/**
 * Everything that must be on Bitcoin for the renewal, newest first as Arkade gives a chain: what the
 * two coins hang from, then their checkpoints, then the renewal itself. `chains`: an unroll cache for each coin.
 */
export function renewalChain(cp, parts, chains, signed) {
  const oldestFirst = [];
  const seen = new Set();
  const psbtsByTxid = {};
  const add = (tx) => !seen.has(tx.txid) && (seen.add(tx.txid), oldestFirst.push(tx));
  for (const c of chains) {
    [...c.chain].reverse().forEach(add);
    Object.assign(psbtsByTxid, c.psbtsByTxid);
  }
  add({ txid: parts.contractCk, type: "INDEXER_CHAINED_TX_TYPE_CHECKPOINT", expiresAt: 0, spends: [parts.contract.txid] });
  add({ txid: parts.coinCk, type: "INDEXER_CHAINED_TX_TYPE_CHECKPOINT", expiresAt: 0, spends: [parts.coin.txid] });
  add({ txid: cp.arkTxid, type: "INDEXER_CHAINED_TX_TYPE_ARK", expiresAt: 0, spends: [parts.contractCk, parts.coinCk] });
  Object.assign(psbtsByTxid, signed, { [cp.arkTxid]: cp.finalArkTxB64, [parts.coinCk]: cp.lpCoinCkB64 });
  return { txid: cp.arkTxid, vout: 0, chain: oldestFirst.reverse(), psbtsByTxid };
}

/**
 * `fetchCache(txid, vout)` reads what a coin hangs from, `finish(cpKey, cp, patch)` gives the position
 * its new contract, `harmedBy(pos, txids)` names other contracts that would lose their own exit, and
 * `checkpointDelaySecs` is how long the operator must wait. The others as in lp-exit.mjs.
 */
export function createLinkedRenewals({
  store, indexerProvider, onchainProvider, bumper, esplora, openUnroll, fetchCache, harmedBy, finish, say, nowSecs, stepVbytes, stepType,
  checkpointDelaySecs = 4_096, exitBeforeExpirySecs, maxCost,
}) {
  const known = new Map(); // arkTxid -> partsOf
  const looked = new Map(); // cpKey -> when its coin was looked at
  const parts = (cp) => {
    if (!known.has(cp.arkTxid)) known.set(cp.arkTxid, partsOf(cp));
    return known.get(cp.arkTxid);
  };
  const linked = (data) => Object.entries(data.pendingCheckpoints || {}).filter(([, cp]) => cp.link && cp.lpCoinCkB64);
  const patch = (key, fields) => store.update((d) => void (d.pendingCheckpoints?.[key] && Object.assign(d.pendingCheckpoints[key], fields)));
  const idOf = (cp) => cp.finalizeSpec.positionId;
  const drop = (key, cp, text) => {
    store.update((d) => void delete d.pendingCheckpoints?.[key]);
    say(idOf(cp), text);
  };
  const absent = (value) => (err) => {
    if (/not found|404/i.test(err.message)) return value;
    throw err; // unknown is not the same as not there
  };
  const spendOf = async ({ txid, vout }) => {
    const s = await esplora(`/tx/${txid}/outspend/${vout}`).catch(absent({ spent: false }));
    return { spent: Boolean(s?.spent), txid: low(s?.txid), confirmed: Boolean(s?.spent && s.status?.confirmed), at: Number(s?.status?.block_time || 0) };
  };
  const missingOf = async (chain) => {
    const found = await Promise.all(nonCommitmentTxids(chain).map(async (txid) => ((await inBlock(txid)) ? null : txid)));
    return found.filter(Boolean);
  };
  const inBlock = async (txid) => Boolean((await esplora(`/tx/${txid}/status`).catch(absent(null)))?.confirmed);

  /** What `key`'s coin hangs from, kept with the record: Arkade may be gone when it is needed. */
  async function coinCache(key, cp, p) {
    if (cp.lpCoinCache?.chain?.length) return cp.lpCoinCache;
    const cache = await fetchCache(p.coin.txid, p.coin.vout);
    if (cache) patch(key, { lpCoinCache: cache });
    return cache;
  }

  const costOf = async (steps) => Math.ceil(steps * stepVbytes * Math.max(1, Number(await onchainProvider.getFeeRate().catch(() => 1)) || 1));

  /** One transaction further: { state: "done" | "wait" | "sent" | "refused", txid }. */
  async function drive(cache) {
    // the SDK sends a transaction already in next(): what may not be sent must be known before it
    const step = await (await openUnroll({ txid: cache.txid, vout: cache.vout }, { unrollCache: cache })).next();
    if (step.type === stepType.DONE) return { state: "done" };
    if (step.type !== stepType.UNROLL) return { state: "wait" };
    const txid = step.tx.id;
    await step.do().catch(() => {}); // the SDK does not say when the network refuses it: look
    return { state: (await esplora(`/tx/${txid}`).then(Boolean, () => false)) ? "sent" : "refused", txid };
  }

  /** The renewal as the LP can finish it, or null when it cannot, or not without harm to others. */
  async function begin(key, cp, p, pos, contractSpend, coinSpend) {
    const id = idOf(cp);
    let cache = null;
    if (contractSpend.spent || coinSpend.spent) {
      const signed = {};
      if (coinSpend.spent) {
        const tx = await esplora(`/tx/${p.coinCk}`);
        const ck = contractCkFrom(cp, tx?.vin?.[0]?.witness);
        if (ck) signed[p.contractCk] = ck;
      }
      if (!contractSpend.spent && !signed[p.contractCk]) return say(id, "the checkpoint of the LP's coin is on Bitcoin, without the secret of the link"), null;
      const own = pos.unrollCache?.txid === p.contract.txid && pos.unrollCache.chain?.length ? pos.unrollCache : null;
      const chains = [own || (await fetchCache(p.contract.txid, p.contract.vout)), await coinCache(key, cp, p)];
      if (chains.some((c) => !c)) return say(id, "a half-done renewal is on Bitcoin, but Arkade does not give its transactions yet"), null;
      cache = renewalChain(cp, p, chains, signed);
    } else {
      // finished on Arkade, while one of the coins is on Bitcoin: there only its transactions count
      cache = await fetchCache(cp.arkTxid, 0);
      if (!cache) return null;
      cache.psbtsByTxid[cp.arkTxid] ||= cp.finalArkTxB64;
    }
    const missing = await missingOf(cache.chain);
    const { losesExit } = await harmedBy(pos, missing);
    if (losesExit.length) {
      return say(id, `a half-done renewal is on Bitcoin; not finished there, because ${losesExit.length} other contracts would lose their own exit`), null;
    }
    const cost = await costOf(missing.length);
    if (cost > Number(cp.finalizeSpec.patch.totalCollateralSats) * maxCost) {
      return say(id, `a half-done renewal is on Bitcoin; not finished there, because that costs about ${cost} sats`), null;
    }
    const late = { at: nowSecs(), cache };
    patch(key, { late });
    say(id, `a half-done renewal is on Bitcoin; the LP finishes it there, ${missing.length} transactions to go`);
    return late;
  }

  /** One record; true while the LP is busy putting it on Bitcoin. */
  async function follow(key, cp, data) {
    const id = idOf(cp);
    const pos = data.positions?.[id];
    const p = parts(cp);
    if (!pos || pos.vtxoTxid !== p.contract.txid) return false;
    const [contract, coin] = await Promise.all([spendOf(p.contract), spendOf(p.coin)]);
    const contractLeft = contract.spent && contract.txid === p.contractCk;
    const coinLeft = coin.spent && coin.txid === p.coinCk;
    const taken = async (ckTxid) => {
      const next = await spendOf({ txid: ckTxid, vout: 0 });
      return next.confirmed && next.txid !== cp.arkTxid ? next : null; // by the operator: nobody else can
    };
    const over = () => cp.late && patch(key, { late: null }); // and look after the LP's coin again
    const gone = contractLeft ? await taken(p.contractCk) : null;
    if (gone && pos.status === "open") {
      store.update((d) => {
        const q = d.positions[id];
        Object.assign(q, { status: "closed", closedAt: gone.at || nowSecs(), closeTxid: gone.txid, settledOnchain: true, takenByOperator: true, userPayoutSats: 0, lpPayoutSats: 0 });
        delete q.unrollCache;
        if (q.forcedExit) q.forcedExit.stage = "closed";
      });
      say(id, `the renewal did not get to Bitcoin in time and the Arkade operator took the contract (${gone.txid.slice(0, 14)}...)`);
    }
    // this renewal can no longer happen: only the LP's coin is left of it
    if (gone || (contract.spent && !contractLeft)) {
      over();
      if (coin.confirmed) drop(key, cp, coinLeft ? `the checkpoint of the LP's coin of ${p.coinSats} sats is on Bitcoin without its renewal: ask the Arkade operator for it` : "the LP has its coin of a half-done renewal back");
      return false;
    }
    if (coin.spent && !coinLeft) {
      if (coin.confirmed && !contractLeft) drop(key, cp, "the LP used its coin of a half-done renewal; that renewal is over");
      return false;
    }
    if (coinLeft && !contractLeft) {
      const by = await taken(p.coinCk);
      if (by) {
        drop(key, cp, `the renewal did not get to Bitcoin in time and the Arkade operator took the LP's coin (${by.txid.slice(0, 14)}...); the old contract goes on`);
        return false;
      }
    }
    if (cp.late?.stopped) return false;
    let late = cp.late;
    if (!late) {
      if (!contractLeft && !coinLeft) {
        if (!(await inBlock(p.contract.txid)) && !(await inBlock(p.coin.txid))) return false;
        const r = await indexerProvider.getVtxos({ outpoints: [{ txid: cp.arkTxid, vout: 0 }] });
        if (!(r?.vtxos || []).some((v) => v.txid === cp.arkTxid)) return false;
      }
      late = await begin(key, cp, p, pos, contract, coin);
      if (!late) return false;
    }
    // one checkpoint is there without the other, and the operator can take it before the renewal is in a block
    const tooOld = (spend) => spend.confirmed && nowSecs() - spend.at > checkpointDelaySecs - LAST_STEPS_SECS;
    if ((contractLeft && !coinLeft && tooOld(contract)) || (coinLeft && !contractLeft && tooOld(coin))) {
      patch(key, { late: { at: late.at, stopped: true } });
      say(id, "too late to finish the renewal on Bitcoin; the other coin stays where it is");
      return false;
    }
    if (!contractLeft || !coinLeft) {
      // a checkpoint without the fee for what follows it would give that coin to the operator
      const [left, funds] = await Promise.all([missingOf(late.cache.chain), bumper.getBalance()]);
      const need = (await costOf(left.length + 1)) + FEE_REST_SATS; // the last one is larger than the others
      if (funds < need) return say(id, `renewal on Bitcoin waits for fees: needs about ${need} sats within the hour, has ${funds}; fund ${bumper.address}`), true;
    }
    const { state, txid: step } = await drive(late.cache);
    if (state === "done") {
      finish(key, cp, { unrollCache: late.cache });
      say(id, `renewed on Bitcoin by ${cp.arkTxid.slice(0, 14)}...`);
      return false;
    }
    if (state !== "wait") say(id, `renewal on Bitcoin: ${step.slice(0, 14)}... ${state === "sent" ? "was sent" : "is not accepted yet; trying again"}`);
    return true;
  }

  /** The LP's own coin of a half-done renewal, before Arkade takes it at its expiry; true while busy. */
  async function saveCoin(key, cp) {
    const id = idOf(cp);
    const p = parts(cp);
    const stage = cp.coinExit?.stage;
    if (stage === "onchain" || cp.late) return false;
    if (stage !== "unrolling" && nowSecs() - (looked.get(key) ?? -Infinity) < COIN_LOOK_SECS) return false;
    looked.set(key, nowSecs());
    const found = (await indexerProvider.getVtxos({ outpoints: [p.coin] }))?.vtxos?.find((v) => v.txid === p.coin.txid);
    const cache = await coinCache(key, cp, p);
    if (!found || !cache) return false;
    if (stage !== "unrolling" && !found.isUnrolled) {
      const left = secsLeft(found, nowSecs());
      if (found.isSwept || (left !== null && left <= 0)) {
        drop(key, cp, `the LP's coin of ${p.coinSats} sats in a half-done renewal expired on Arkade: ask the operator for it`);
        return false;
      }
      if (!found.isSpent) {
        if (nowSecs() - cp.createdAt / 1000 > RELEASED_AFTER_SECS) drop(key, cp, "Arkade let go of a half-done renewal; the LP's coin is free again");
        return false;
      }
      if (left === null || left >= exitBeforeExpirySecs) return false;
      const cost = await costOf(nonCommitmentTxids(cache.chain).length);
      if (cost > p.coinSats * maxCost) return say(id, `the LP's coin of ${p.coinSats} sats expires in ${Math.round(left / HOUR)} h, but taking it to Bitcoin costs about ${cost} sats`), false;
      const funds = await bumper.getBalance();
      if (funds < cost) return say(id, `the LP's coin waits for fees: needs about ${cost} sats onchain, has ${funds}; fund ${bumper.address}`), false;
      patch(key, { coinExit: { stage: "unrolling", at: nowSecs() } });
      say(id, `the LP's coin of a half-done renewal expires in ${Math.round(left / HOUR)} h; taking it to Bitcoin for about ${cost} sats`);
    }
    if (found.isSwept && !found.isUnrolled) {
      drop(key, cp, `the LP's coin of ${p.coinSats} sats was swept by Arkade before it was on Bitcoin: ask the operator for it`);
      return false;
    }
    if (!found.isUnrolled && (await drive(cache)).state !== "done") return true;
    patch(key, { coinExit: { stage: "onchain", at: nowSecs() } });
    say(id, `the LP's coin of ${p.coinSats} sats is on Bitcoin; it can go back to Arkade when its delay is over`);
    return false;
  }

  let any = true; // whether the last look found a record: the store is megabytes
  /** `work` for every record; true when one of them is busy. Never throws. */
  async function each(work) {
    let busy = false;
    const data = store.read();
    const records = linked(data);
    any = records.length > 0;
    for (const [key, cp] of records) {
      try {
        if (await work(key, cp, data)) busy = true;
      } catch (err) {
        const fund = /insufficient funds/i.test(err?.message) ? `; fund ${bumper.address}` : "";
        say(idOf(cp), `half-done renewal: ${err?.message || err}${fund}`);
        if (cp.late && !cp.late.stopped) busy = true;
      }
    }
    return busy;
  }

  return {
    followAll: () => each(follow),
    saveCoins: async () => any && each(saveCoin),
    /** Positions whose renewal is being finished on Bitcoin: nothing else may take their contract. */
    lateIds: (data) => new Set(linked(data).filter(([, cp]) => cp.late && !cp.late.stopped).map(([, cp]) => idOf(cp))),
    /** Whether `txid`, which spent the contract of `pos`, is the checkpoint of its half-done renewal. */
    isStepOf: (pos, txid) => linked(store.read()).some(([, cp]) => idOf(cp) === pos.positionId && parts(cp).contractCk === low(txid)),
  };
}
