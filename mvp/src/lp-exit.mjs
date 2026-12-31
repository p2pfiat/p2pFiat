// The LP's forced exit. The safety net for a user who is gone: their contract coin would expire on
// Arkade, and renewing it needs both. The LP puts the coin onchain, has the oracles sign the payout
// at the live price, and broadcasts it. Never before the term ends; for v3 contracts the oracles
// enforce that.
//
// The operator starts one (src/lp-admin.mjs), and the LP starts one by itself for a coin that would
// otherwise expire: less than EXIT_BEFORE_EXPIRY_SECS left, so the user's app has not renewed it for
// days. One position at a time, in small steps: every stage is stored, so a restart continues.
//   requested -> unrolling -> waiting (for the contract's delay) -> signed -> closed
// An exit that can no longer get onchain is stopped, so it does not hold up the next one.
import { Transaction, Unroll, VtxoScript } from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { base64, hex } from "@scure/base";
import { secsLeft } from "../web/src/vtxo-refresh.js";
import { manifestSigValid, refundDelaySecs } from "../web/src/contract-check.js";
import { csvSequenceOf, lockedUntil, longLockOf, partyExitDelaySecs } from "../web/src/long-lock.js";
import { oraclesAnswering } from "../web/src/nostracle-client.js";
import { nonCommitmentTxids } from "../web/src/l1-exit.js";
import { finalizeRefundTx } from "../web/src/l1-close.js";
import { userEquitySats } from "../web/src/settle-check.js";
import { watchtowerBountyDue } from "../web/src/watchtower-bounty.js";
import {
  accrualEnd,
  computeBlindSlotPrice,
  DEFAULT_BLIND_SLOT_SECS,
  disputeLeavesFromTapTree,
  nextBlindSlotEpoch,
} from "../web/src/dispute-manifest.js";
import {
  buildDisputeTx,
  collectDisputeSigs,
  computeDisputeMinerFeeSats,
  keptDisputeMinerFeeSats,
  finalizeDisputeTx,
  oraclesSigned,
  requestBlindExit,
} from "../web/src/dispute-exit.js";
import { fetchSlotAttestationProofs } from "./nostracle-client.mjs";
import { boundTransactions, parseDisputeRecords } from "./dispute-record.mjs";
import { createLinkedRenewals } from "./linked-renewals.mjs";
import { STALE_FINISH_AFTER_MS } from "../web/src/stale-finish.js";

const HOUR = 3_600;
/** How long (chain time) the oracles must fail without a break before the LP falls back to the refund. */
export const ORACLE_GIVE_UP_SECS = 24 * HOUR;
/**
 * Exit when the coin has less than this left: a long chain takes hours to put onchain. The
 * watchtower puts the coin onchain at 36 h (`expiry_lead_secs`), which ends every offchain exit,
 * so the LP starts two hours before it.
 */
export const EXIT_BEFORE_EXPIRY_SECS = 38 * HOUR;
/** The user's time to come back after the term, before the LP exits a position for its own sake. */
export const EXIT_GRACE_SECS = 24 * HOUR;
/** ...which it does with a fiat position when its own share has grown to this. */
export const EXIT_SHARE = 0.55;
/** The exit may cost at most this part of the LP's share, unless the operator accepts more. */
export const EXIT_MAX_COST = 0.5;
/**
 * The LP settles a coin that someone put onchain this long before its refund opens. The refund pays
 * an old price and the user can send it, so the LP must be first; before this moment it leaves the
 * user time to settle.
 */
export const SETTLE_BEFORE_REFUND_SECS = 18 * HOUR;
/**
 * A coin somebody else put onchain is settled this long after it confirmed. A fixed moment: an LP
 * that could choose one within the refund's long wait would choose the price.
 */
export const SETTLE_ONCHAIN_AFTER_SECS = 24 * HOUR;
/** Rough size of one step: a tree or checkpoint transaction and the child that pays its fee. */
export const EXIT_STEP_VBYTES = 350;
/** An exit is stopped when no step reached the chain for this long. */
export const EXIT_STALL_SECS = HOUR;
/** After a blind exit request no oracle quorum answered, the LP asks again this much later. */
export const LOCK_RETRY_SECS = 30 * 60;
/** How often the LP looks at the contract coins: swept ones, and ones about to expire. */
export const EXPIRY_SCAN_SECS = 30 * 60;
/** A roll or close that locks a coin has this long to finish before the LP exits with the coin. */
export const LOCKED_EXIT_AFTER_SECS = STALE_FINISH_AFTER_MS / 1000;
/** While a renewal is being finished on Bitcoin, which has about an hour, the LP looks this often. */
const LATE_TICK_MS = 20_000;

/**
 * The state of a contract coin as the indexer reports it: "live", "swept" (the operator took the
 * batch it hangs from; Arkade still holds the value, and the user's app recovers it with the LP),
 * "spent", "onchain", or "unknown" when the indexer does not know it. "locked": Arkade calls it
 * spent, but by a transaction that was never finished (`lockedBy`, see lockOf).
 */
export function coinStateOf(coin) {
  if (!coin) return "unknown";
  if (coin.isUnrolled) return "onchain";
  if (coin.isSpent && !coin.lockedBy) return "spent";
  if (coin.isSwept) return "swept";
  if (coin.lockedBy) return "locked";
  return "live";
}

/**
 * The payouts of `pos` when `outputs` ([{ script, amount }], hex scripts) settle its contract
 * without the LP: the user's app with the oracles, or anyone else the contract allows. Every
 * output with value pays a party the signed manifest names, and the user or the LP gets
 * something; a roll or renewal (a new contract coin) or any other spend is null.
 */
export function offchainCloseOf(pos, outputs) {
  const m = pos?.disputeManifest;
  const low = (v) => String(v || "").toLowerCase();
  const userScript = low(m?.user_ark_script_hex);
  const lpScript = low(m?.lp_ark_script_hex);
  if (!m || !userScript || !lpScript || !Array.isArray(outputs)) return null;
  const others = new Set(
    [
      m.user_payout_script_hex,
      m.lp_payout_script_hex,
      m.watchtower_bounty_script_hex,
      m.watchtower_fee_script_hex,
      ...(m.oracle_payout_scripts || []).flatMap((o) => [o?.ark_script_hex, o?.l1_script_hex]),
    ]
      .map(low)
      .filter(Boolean)
  );
  let userPayoutSats = 0;
  let lpPayoutSats = 0;
  for (const o of outputs) {
    const amount = Number(o?.amount);
    if (!(amount > 0)) continue; // the anchor
    const script = low(o.script);
    if (script === userScript) userPayoutSats += amount;
    else if (script === lpScript) lpPayoutSats += amount;
    else if (!others.has(script)) return null;
  }
  if (userPayoutSats + lpPayoutSats <= 0 || userPayoutSats + lpPayoutSats > Number(pos.totalCollateralSats)) return null;
  return { userPayoutSats, lpPayoutSats };
}

/**
 * True when the LP's last look found the coin of this open position swept. The position stays
 * open: the contract still holds, and a recovery gives it a new coin, which ends this by itself.
 */
export function hasSweptCoin(pos) {
  return pos?.status === "open" && Boolean(pos.sweptCoin) && pos.sweptCoin === pos.vtxoTxid;
}
/** Extra wait on top of the contract's delay, which counts in median block time. */
const CSV_MARGIN_SECS = 600;

/**
 * Fetch and parse a coin's Arkade ancestor dependency chain and virtual PSBTs so an L1 unroll can
 * proceed later even if the Arkade server/indexer disappears.
 */
export async function fetchUnrollCacheEntry(
  indexerProvider,
  txid,
  vout = 0,
  { retries = 3, retryDelayMs = 1_000 } = {}
) {
  if (typeof indexerProvider?.getVtxoChain !== "function" || !txid) return null;
  let chain = [];
  for (let i = 0; i <= retries; i++) {
    const r = await indexerProvider.getVtxoChain({ txid, vout: Number(vout || 0) }).catch(() => null);
    const list = r?.txs?.length ? r.txs : r?.chain || [];
    if (list.length > 0) {
      chain = list;
      break;
    }
    if (i < retries && retryDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
  }
  if (!chain.length) return null;
  const ids = nonCommitmentTxids(chain);
  const psbtsByTxid = {};
  if (ids.length > 0 && typeof indexerProvider.getVirtualTxs === "function") {
    const vtxResp = await indexerProvider.getVirtualTxs(ids);
    const txs = vtxResp?.txs || [];
    for (let i = 0; i < txs.length; i++) {
      const psbtB64 = txs[i];
      if (!psbtB64) continue;
      try {
        const parsed = Transaction.fromPSBT(base64.decode(psbtB64), {
          allowUnknownInputs: true,
          allowUnknownOutputs: true,
        });
        psbtsByTxid[parsed.id] = psbtB64;
      } catch {
        if (ids[i]) psbtsByTxid[ids[i]] = psbtB64;
      }
    }
  }
  return {
    outpoint: `${txid}:${Number(vout || 0)}`,
    txid,
    vout: Number(vout || 0),
    chain,
    psbtsByTxid,
    cachedAt: Math.floor(Date.now() / 1000),
  };
}

/** Expose an `@arkade-os/sdk` `VirtualTxRepository` backed by an LP position's local `unrollCache`. */
export function createCachedUnrollRepo(unrollCache) {
  return {
    version: 1,
    async getVirtualTx(txid) {
      const psbt = unrollCache?.psbtsByTxid?.[txid] || null;
      return psbt ? { txid, psbt, expiresAt: null, type: 0, spends: [] } : null;
    },
    async upsertVirtualTxs(txs) {
      if (!unrollCache || !Array.isArray(txs)) return;
      if (!unrollCache.psbtsByTxid) unrollCache.psbtsByTxid = {};
      for (const t of txs) {
        if (t?.txid && t?.psbt) unrollCache.psbtsByTxid[t.txid] = t.psbt;
      }
    },
    async clear() {},
    async setBranch() {},
    async getBranch() {
      return [];
    },
    async hasBranch() {
      return false;
    },
    async pruneForSpentVtxo() {},
    async [Symbol.asyncDispose]() {},
  };
}

/**
 * The open position the operator means: its id, or the first 8 or more characters of its contract
 * coin's txid. Throws when there is none or more than one.
 */
export function findPosition(positions, id) {
  const x = String(id || "").trim();
  const open = Object.values(positions || {}).filter((p) => p.status === "open");
  const hits = open.filter(
    (p) => p.positionId === x || (/^[0-9a-f]{8,64}$/i.test(x) && String(p.vtxoTxid).startsWith(x.toLowerCase()))
  );
  if (hits.length !== 1) throw new Error(hits.length ? `"${x}" means more than one position` : `no open position "${x}"`);
  return hits[0];
}

/**
 * The manifest of `pos` with the user's signature, from manifests kept elsewhere (a watchtower's
 * list), or null. Contracts from before the LP kept that signature need it. Only a manifest the LP
 * signed itself, for exactly this coin, with a valid signature of the user.
 */
export function findSignedManifest(pos, manifests, lpPubHex) {
  const low = (v) => String(v || "").toLowerCase();
  for (const m of Array.isArray(manifests) ? manifests : []) {
    if (!m || m.vtxo_outpoint !== `${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`) continue;
    if (m.contract_id !== pos.positionId || Number(m.total_collateral_sats) !== Number(pos.totalCollateralSats)) continue;
    if (low(m.lp_pubkey_hex) !== low(lpPubHex) || low(m.user_pubkey_hex) !== low(pos.userPubHex)) continue;
    if (low(m.vtxo_pk_script_hex) !== low(pos.contractPkScriptHex)) continue;
    if (manifestSigValid(m, m.lp_manifest_sig_hex, lpPubHex) && manifestSigValid(m, m.user_manifest_sig_hex, pos.userPubHex)) return m;
  }
  return null;
}

/** When the term of a position ends. */
export function termEnd(pos) {
  const end = accrualEnd(pos.disputeManifest);
  return Number.isFinite(end) ? end : Number(pos.lastRolledAt || pos.openedAt) + Number(pos.termSecs || 86_400);
}

/** What the LP would get of the collateral now. */
export function lpShareSats(pos, spot, nowSecs) {
  return Number(pos.totalCollateralSats) - userEquitySats(pos, spot, nowSecs);
}

/**
 * Whether the LP should exit this position now: { exit, why }. `coin` is the contract coin as the
 * indexer reports it, `spot` the live price, `cost` the estimated fees, `asked` that the operator
 * asked for it: then no other reason is needed, `maxCost` the fees in sats the operator accepts.
 */
export function exitDecision(pos, { coin, spot, cost, asked = false, maxCost = 0, nowSecs = Math.floor(Date.now() / 1000) }) {
  const no = (why) => ({ exit: false, why });
  const m = pos.disputeManifest;
  if (pos.status !== "open") return no("not open");
  if (!coin || (coin.isSpent && !coin.lockedBy)) return no("the contract coin is not there");
  if (coin.lockedBy && !coin.isUnrolled && nowSecs - coin.lockedSince < LOCKED_EXIT_AFTER_SECS) return no("a roll or close of it is being finished");
  const left = secsLeft(coin, nowSecs);
  if (!coin.isUnrolled && (coin.isSwept || (left !== null && left <= 0))) return no("the coin has expired");
  const isV6 = Number(m?.manifest_version) >= 6;
  const lpIsShort = String(m?.side || pos.side || "short").toLowerCase() === "long";
  const nearExpiry24h = left !== null && left < 24 * HOUR;
  if (nowSecs < termEnd(pos) && !(isV6 && (lpIsShort || nearExpiry24h))) {
    return no("the term has not ended");
  }
  if (!m || m.vtxo_outpoint !== `${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`) return no("no manifest for this coin");
  if (!manifestSigValid(m, m.user_manifest_sig_hex, m.user_pubkey_hex) || !manifestSigValid(m, m.lp_manifest_sig_hex, m.lp_pubkey_hex)) {
    return no("the manifest lacks a signature");
  }
  if (!(Number(spot) > 0)) return no("no price");
  const share = lpShareSats(pos, spot, nowSecs);
  const expiring = left !== null && left < EXIT_BEFORE_EXPIRY_SECS;
  const overdue = nowSecs >= termEnd(pos) + EXIT_GRACE_SECS;
  const wantsOut = pos.side === "long" || share >= Number(pos.totalCollateralSats) * EXIT_SHARE;
  if (!asked && !coin.isUnrolled && !expiring && !(overdue && wantsOut)) return no("no reason");
  if (!(cost <= Math.max(share * EXIT_MAX_COST, asked ? Number(maxCost) || 0 : 0))) {
    return no(`an exit costs about ${cost} sats of a ${share} sat share`);
  }
  if (coin.isUnrolled) return { exit: true, why: "the coin is already onchain" };
  if (asked) return { exit: true, why: "asked for by the operator" };
  return {
    exit: true,
    why: expiring ? `the coin expires in ${Math.max(0, left / HOUR).toFixed(0)} h` : "the term ended over a day ago",
  };
}

/** The amounts a settling transaction pays to the manifest's addresses. */
export function settledAmounts(tx, manifest) {
  const paid = (script) =>
    (tx.vout || [])
      .filter((o) => String(o.scriptpubkey).toLowerCase() === String(script).toLowerCase())
      .reduce((sum, o) => sum + Number(o.value), 0);
  return {
    userPayoutSats: paid(manifest.user_payout_script_hex),
    lpPayoutSats: paid(manifest.lp_payout_script_hex),
  };
}

/**
 * `esplora(path, body?)` reads the chain (throws on errors; { status } on it), `bumper` pays the
 * fees of the unroll steps, `requestSig(oraclePubHex, params)` asks an oracle,
 * `getSpot(currency)` is the live price, `records(outpoint, oraclePubs)` reads the signatures the
 * oracles published for a coin, `signAsLp(sighash)` is the LP's own signature on a payout (v4).
 * `finishRenewal(cpKey, cp, patch)` gives a position the contract of a renewal that got to Bitcoin,
 * `checkpointDelaySecs` is how long the operator waits there (see linked-renewals.mjs).
 */
export function createForcedExits({
  store,
  indexerProvider,
  onchainProvider,
  bumper,
  esplora,
  requestSig,
  requestExit = null,
  fetchSlotProofs = null,
  relays = [],
  getSpot,
  records = async () => [],
  liveOracles = (oraclePubsHex) => oraclesAnswering({ oraclePubsHex, relays }),
  lpPubHex = "",
  signAsLp = null,
  finishRenewal = () => {},
  checkpointDelaySecs,
  log = console,
  nowSecs = () => Math.floor(Date.now() / 1000),
  openUnroll = (outpoint, pos) => {
    if (
      pos?.unrollCache?.txid === outpoint.txid &&
      Array.isArray(pos.unrollCache.chain) &&
      pos.unrollCache.chain.length > 0 &&
      pos.unrollCache.psbtsByTxid &&
      Object.keys(pos.unrollCache.psbtsByTxid).length > 0
    ) {
      return new Unroll.Session(
        { txid: outpoint.txid, vout: Number(outpoint.vout || 0), chain: pos.unrollCache.chain },
        bumper,
        onchainProvider,
        indexerProvider,
        createCachedUnrollRepo(pos.unrollCache)
      );
    }
    return Unroll.Session.create(outpoint, bumper, onchainProvider, indexerProvider);
  },
}) {
  const said = new Map(); // positionId -> last message, so the log is not repeated every few minutes
  const say = (id, text) => {
    if (said.get(id) === text) return;
    said.set(id, text);
    log.log(`  LP exit        : ${id} ${text}`);
  };
  const patch = (id, fields) =>
    store.update((d) => {
      const p = d.positions[id];
      if (p) Object.assign(p, typeof fields === "function" ? fields(p) : fields);
      return p;
    });
  const setExit = (id, fields) => patch(id, (p) => ({ forcedExit: { ...p.forcedExit, ...fields } }));
  const locks = new Map(); // the transaction that locks a coin -> when the LP first saw that
  /**
   * What holds a coin that Arkade calls spent: { lockedBy, lockedSince } when that transaction was
   * submitted and never finished, so the contract is still this coin; {} when it is really spent.
   */
  async function lockOf(coin) {
    const by = String(coin.arkTxId || coin.arkTxid || "").toLowerCase();
    if (!coin.isSpent || coin.isUnrolled || coin.settledBy || !/^[0-9a-f]{64}$/.test(by)) return {};
    const data = store.read();
    if (data.pendingFinalizes?.[by]) return {}; // the LP has every signature and finishes it itself
    const made = await indexerProvider.getVtxos({ outpoints: [0, 1].map((vout) => ({ txid: by, vout })) });
    if ((made?.vtxos || []).some((v) => v.txid === by)) return {};
    const step = Object.values(data.pendingCheckpoints || {}).find((c) => c.arkTxid === by);
    if (locks.size > 2_000) locks.clear();
    if (!locks.has(by)) locks.set(by, step ? Math.floor(step.createdAt / 1000) : nowSecs());
    return { lockedBy: by, lockedSince: locks.get(by) };
  }
  const coinOf = async (pos) => {
    const vout = Number(pos.vtxoVout || 0);
    const coin = await Promise.resolve()
      .then(() => indexerProvider.getVtxos({ outpoints: [{ txid: pos.vtxoTxid, vout }] }))
      .then((r) => r?.vtxos?.[0], () => null);
    if (coin) return { ...coin, ...(await lockOf(coin)) };
    if (pos.unrollCache?.txid === pos.vtxoTxid && pos.unrollCache?.chain?.length) {
      const st = await esplora(`/tx/${pos.vtxoTxid}/status`).catch(() => null);
      const spend = await esplora(`/tx/${pos.vtxoTxid}/outspend/${vout}`).catch(() => null);
      return {
        txid: pos.vtxoTxid,
        vout,
        value: Number(pos.totalCollateralSats || 0),
        isUnrolled: Boolean(st?.confirmed),
        isSpent: Boolean(spend?.spent),
        isSwept: false,
        offlineFallback: true,
      };
    }
    return undefined;
  };

  /** Every transaction that must be onchain before the contract coin is; it never changes. */
  const chains = new Map();
  async function chainTxids(pos) {
    if (pos.unrollCache?.txid === pos.vtxoTxid && Array.isArray(pos.unrollCache.chain) && pos.unrollCache.chain.length > 0) {
      return nonCommitmentTxids(pos.unrollCache.chain);
    }
    const key = `${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`;
    if (!chains.has(key)) {
      const r = await indexerProvider.getVtxoChain({ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) });
      const list = r?.txs?.length ? r.txs : r?.chain || [];
      const ids = nonCommitmentTxids(list);
      if (ids.length === 0) return ids;
      if (chains.size > 2_000) chains.clear();
      chains.set(key, ids);
    }
    return chains.get(key);
  }

  /**
   * Other open contracts that hang from a transaction of this exit. Such a transaction has spent
   * outputs; once it is onchain the operator claims those (about 68 minutes later), and everything
   * made from them can no longer be exited. Seen on 2026-11-30: one exit did that to four others.
   */
  async function harmedBy(pos, txids) {
    const steps = new Set(txids);
    const others = Object.values(store.read().positions || {}).filter(
      (p) => p.status === "open" && p.positionId !== pos.positionId && !steps.has(p.vtxoTxid)
    );
    const out = [];
    let unknown = 0;
    for (let i = 0; i < others.length; i += 6) {
      await Promise.all(
        others.slice(i, i + 6).map(async (p) => {
          const chain = await chainTxids(p).catch(() => []);
          if (chain.length === 0) unknown++;
          else if (chain.some((t) => steps.has(t))) out.push({ positionId: p.positionId, coinTxid: p.vtxoTxid, collateralSats: Number(p.totalCollateralSats) });
        })
      );
    }
    return { losesExit: out, lossUnknown: unknown };
  }

  const renewals = createLinkedRenewals({
    store, indexerProvider, onchainProvider, bumper, esplora, openUnroll, harmedBy, say, nowSecs, checkpointDelaySecs,
    fetchCache: (txid, vout) => fetchUnrollCacheEntry(indexerProvider, txid, vout),
    shareOf: async (pos) => lpShareSats(pos, await getSpot(String(pos.currency || "USD").toUpperCase()), nowSecs()),
    finish: finishRenewal,
    stepVbytes: EXIT_STEP_VBYTES,
    stepType: Unroll.StepType,
    exitBeforeExpirySecs: EXIT_BEFORE_EXPIRY_SECS,
    maxCost: EXIT_MAX_COST,
  });

  /** What an exit of `pos` would come down to now. */
  async function plan(pos, { asked = true, spot, withHarm = false, maxCost = pos.forcedExit?.maxCost } = {}) {
    const coin = await coinOf(pos);
    const cur = String(pos.currency || "USD").toUpperCase();
    const price = spot ?? (await getSpot(cur).catch(() => 0));
    const txids = coin?.isUnrolled ? [] : await chainTxids(pos).catch(() => null);
    const rate = Math.max(1, Number(await onchainProvider.getFeeRate().catch(() => 1)) || 1);
    const cost = txids ? Math.ceil(txids.length * EXIT_STEP_VBYTES * rate) : NaN;
    const decision = exitDecision(pos, { coin, spot: price, cost, asked, maxCost, nowSecs: nowSecs() });
    const user = price > 0 ? userEquitySats(pos, price, nowSecs()) : null;
    return {
      positionId: pos.positionId,
      coinTxid: pos.vtxoTxid,
      side: pos.side === "long" ? "long" : "short",
      currency: cur,
      notional: Number(pos.notional ?? pos.notionalUsd),
      collateralSats: Number(pos.totalCollateralSats),
      termEnd: termEnd(pos),
      expiresAt: coin ? Math.round(nowSecs() + (secsLeft(coin, nowSecs()) ?? 0)) : null,
      coinState: coinStateOf(coin),
      hasUserSignature: Boolean(pos.disputeManifest?.user_manifest_sig_hex),
      spot: price || null,
      userSats: user,
      lpSats: user === null ? null : Number(pos.totalCollateralSats) - user,
      steps: txids ? txids.length : null,
      costSats: Number.isFinite(cost) ? cost : null,
      possible: decision.exit,
      why: decision.why,
      // open contracts whose own coin is on the way: they go onchain too
      alsoOnchain: Object.values(store.read().positions || {})
        .filter((p) => p.status === "open" && p.positionId !== pos.positionId && (txids || []).includes(p.vtxoTxid))
        .map((p) => ({ positionId: p.positionId, coinTxid: p.vtxoTxid, collateralSats: Number(p.totalCollateralSats) })),
      ...(withHarm ? await harmedBy(pos, txids || []) : {}),
      stage: pos.forcedExit?.stage || null,
    };
  }

  /** The contract coin was spent onchain: by this exit, the user's, or a watchtower's. */
  async function closeIfSpent(pos) {
    const spend = await esplora(`/tx/${pos.vtxoTxid}/outspend/${Number(pos.vtxoVout || 0)}`);
    if (!spend?.spent) return false;
    if (!spend.status?.confirmed) return true; // wait for it
    if (renewals.isStepOf(pos, spend.txid)) return true; // not settled: renewed, or on its way there
    const tx = await esplora(`/tx/${spend.txid}`);
    const amounts = settledAmounts(tx, pos.disputeManifest);
    patch(pos.positionId, (p) => ({
      status: "closed",
      closedAt: Number(spend.status.block_time) || nowSecs(),
      closeTxid: spend.txid,
      settledOnchain: true,
      unrollCache: undefined,
      ...(p.forcedExit?.spot ? { closeSpotUsd: p.forcedExit.spot } : {}),
      ...amounts,
      forcedExit: { ...p.forcedExit, stage: "closed" },
    }));
    say(pos.positionId, `settled onchain by ${spend.txid.slice(0, 14)}...: user ${amounts.userPayoutSats}, LP ${amounts.lpPayoutSats} sats`);
    return true;
  }

  /** An exit that cannot get onchain any more. The coins that pay its fees are free again. */
  function stop(id, why) {
    setExit(id, { stage: "stopped", stoppedAt: nowSecs(), why });
    say(id, `exit stopped: ${why}`);
  }

  async function unroll(pos) {
    const id = pos.positionId;
    const coin = await coinOf(pos);
    if (coin?.isSpent && !coin.isUnrolled && !coin.lockedBy) {
      // closed offchain after all: the cheap way out
      patch(id, (p) => ({ forcedExit: { ...p.forcedExit, stage: "dropped" } }));
      return say(id, "was settled offchain meanwhile; exit dropped");
    }
    if (coin?.isSwept && !coin.isUnrolled) {
      // the operator took the batch it hangs from: its steps can no longer confirm
      return stop(id, "the coin expired on Arkade and was swept before it was onchain");
    }
    const session = await openUnroll({ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }, pos);
    const step = await session.next();
    if (step.type === Unroll.StepType.DONE) {
      if (typeof step.do === "function") await step.do().catch(() => {});
      setExit(id, { stage: "waiting", onchainAt: nowSecs() });
      return say(id, "is onchain; waiting for the contract's delay");
    }
    if (step.type !== Unroll.StepType.UNROLL) return; // a step in the mempool: wait for its block
    if (typeof step.do === "function") await step.do().catch(() => {});
    // The bumper broadcasts the step with its fee child, but does not say when that fails: look
    const txid = step.tx?.id;
    const landed = txid ? await esplora(`/tx/${txid}`).then(Boolean, () => false) : false;
    const { steps = 0, lastStepAt, at } = pos.forcedExit;
    if (landed) {
      setExit(id, { steps: steps + 1, lastStepAt: nowSecs(), failedTries: 0 });
      return say(id, `exit step ${steps + 1} broadcast`);
    }
    const since = Number(lastStepAt || pos.forcedExit.startedAt || at || nowSecs());
    if (nowSecs() - since >= EXIT_STALL_SECS) {
      return stop(id, `no step reached the chain for ${Math.round((nowSecs() - since) / 60)} minutes (step ${txid?.slice(0, 14) || "?"}...)`);
    }
    setExit(id, { failedTries: Number(pos.forcedExit.failedTries || 0) + 1 });
    say(id, `exit step ${steps + 1} not accepted by the network yet; trying again`);
  }

  /**
   * Broadcast the co-signed last-price refund, but only once the oracles have failed without a
   * break for ORACLE_GIVE_UP_SECS (chain time) and the refund lock time has passed. The refund
   * pays at the open or last-roll price, so one failed attempt (a relay timeout, an oracle that
   * restarts) must not settle the contract at a stale price.
   */
  async function tryRefundFallback(pos, tipMediantime, coinTime, reason) {
    const ref = pos.exitSuite?.refund;
    if (!ref?.tx_hex || !ref.user_sig || !ref.lp_sig || !(coinTime > 0)) return false;
    const tipTime = Number(tipMediantime);
    const since = Number(pos.forcedExit?.oraclesFailingSince || 0);
    const failingSince = since > 0 ? since : tipTime;
    if (!(since > 0)) setExit(pos.positionId, { oraclesFailingSince: failingSince });
    const giveUpAt = failingSince + ORACLE_GIVE_UP_SECS;
    const refundHeight = Math.max(Number(ref.refund_height || 0), coinTime + refundDelaySecs(ref.tx_hex) + CSV_MARGIN_SECS);
    if (!(tipTime > refundHeight) || tipTime < giveUpAt) {
      say(
        pos.positionId,
        `${reason}; last-price refund only after ${Math.max(refundHeight + 1, giveUpAt)} if the oracles keep failing`
      );
      return true;
    }
    // the refund is for when too few oracles are left; not being able to look counts as that
    const up = await Promise.resolve(liveOracles((pos.oracleQuorum?.oracles || []).map((o) => o.pubkey))).catch(() => []);
    if (up.length >= Number(pos.oracleQuorum?.threshold || 2)) {
      say(pos.positionId, `${reason}; no refund, because ${up.length} oracles still sign prices`);
      return true;
    }
    let finalized;
    try {
      finalized = finalizeRefundTx({
        refund: ref,
        totalCollateralSats: pos.totalCollateralSats,
        contractPkScriptHex: pos.contractPkScriptHex,
        contractTapTreeHex: pos.contractTapTreeHex,
        exitScriptHex: pos.exitScriptHex,
        exitControlBlockHex: pos.exitSuite?.exit_control_block || "",
        userPubHex: pos.userPubHex,
        lpPubHex: pos.lpPubHex || lpPubHex,
      });
    } catch {
      return false;
    }
    setExit(pos.positionId, { stage: "signed", isRefund: true, txHex: finalized.rawSignedTxHex });
    say(pos.positionId, `${reason}; broadcasting co-signed last-price refund`);
    await broadcast({
      ...pos,
      forcedExit: { ...pos.forcedExit, stage: "signed", isRefund: true, txHex: finalized.rawSignedTxHex },
    });
    return true;
  }

  /** The slot `locks` agree on: at least `threshold` oracles, locked for the same party. */
  function agreedSlot(locks, threshold) {
    const byRequester = new Map();
    for (const { lock } of locks) {
      const requester = String(lock.requester_pubkey_hex || lpPubHex).toLowerCase();
      byRequester.set(requester, (byRequester.get(requester) || 0) + 1);
    }
    const [requester, count] = [...byRequester].sort((a, b) => b[1] - a[1])[0] || [];
    return count >= threshold ? requester : null;
  }

  /**
   * Phase 1 of a blind exit: { slot, requester }, or { errors, healthy } when too few oracles locked
   * one. A coin can be locked already, for the user or by this LP before a restart. An oracle then
   * names that slot, and gives the lock when asked for that same slot. `healthy`: enough oracles
   * answered, so they are not gone.
   */
  async function lockSlot(manifest, oracles, threshold) {
    const ask = (targetSlotEpoch) =>
      requestBlindExit({ manifest, requesterPubHex: lpPubHex, signExitRequest: signAsLp, targetSlotEpoch, disputeMode: "l1", oracles, request: requestExit });
    const slot = nextBlindSlotEpoch(nowSecs(), manifest.slot_interval_secs || DEFAULT_BLIND_SLOT_SECS);
    const first = await ask(slot);
    let requester = agreedSlot(first.locks, threshold);
    if (requester) return { slot, requester };
    const taken = first.errors.map((e) => Number(/already locked to exit slot (\d+)/.exec(e)?.[1])).filter(Boolean);
    for (const other of new Set(taken)) {
      requester = agreedSlot((await ask(other)).locks, threshold);
      if (requester) return { slot: other, requester };
    }
    return { errors: first.errors, locked: first.locks.length, healthy: first.locks.length + taken.length >= threshold };
  }

  /**
   * An oracle that signed a payout of this coin signs no other one. When the user started one and
   * left, its miner fee and its choice of slot prices must be used again: { minerFeeSats, spot,
   * proofs }, or null when nothing was signed yet.
   */
  async function boundPayout(pos, fetched, threshold, options) {
    const manifest = pos.disputeManifest;
    const outpoint = `${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`;
    const oracles = pos.oracleQuorum.oracles;
    const events = await records(outpoint, oracles.map((o) => o.pubkey.toLowerCase())).catch(() => []);
    const signed = boundTransactions(manifest, parseDisputeRecords(events, outpoint, oracles), requestSig);
    const prices = [...fetched.pricesByOracle.values()];
    for (const { built } of signed) {
      const minerFeeSats = built.params.miner_fee_sats;
      for (let mask = 2 ** prices.length - 1; mask > 0; mask--) {
        const chosen = prices.map((_, i) => i).filter((i) => mask & (1 << i));
        if (chosen.length < threshold) continue;
        try {
          const spot = computeBlindSlotPrice(chosen.map((i) => prices[i]));
          const mine = buildDisputeTx(manifest, { ...options, spot, minerFeeSats });
          if (mine.userSats !== built.userSats || mine.lpSats !== built.lpSats) continue;
          return { minerFeeSats, spot, proofs: chosen.map((i) => fetched.proofs[i]) };
        } catch {
          // these prices do not agree with each other
        }
      }
    }
    return null;
  }

  /** The input sequence of a payout through one of the LP's own leaves; v9 has its own when it is long. */
  const ownSequence = (pos) =>
    longLockOf(pos.disputeManifest)
      ? csvSequenceOf(partyExitDelaySecs(pos.disputeManifest, lpPubHex, pos.exitDelaySecs))
      : Number(pos.disputeCsvSequence);

  async function sign(pos) {
    const id = pos.positionId;
    if (await closeIfSpent(pos)) return;
    const st = await esplora(`/tx/${pos.vtxoTxid}/status`);
    if (!st?.confirmed) return;
    const tip = await esplora(`/block/${await esplora("/blocks/tip/hash")}`);
    const tipMediantime = Number(tip.mediantime);
    const refundInstead = (why) => tryRefundFallback(pos, tipMediantime, Number(st.block_time), why);
    // v9: a long LP cannot settle before the end of the term, and not before its own leaves open
    const delaySecs = partyExitDelaySecs(pos.disputeManifest, lpPubHex, pos.exitDelaySecs);
    if (tipMediantime < Number(st.block_time) + delaySecs + CSV_MARGIN_SECS || lockedUntil(pos.disputeManifest, lpPubHex, nowSecs())) return;

    // the first attempt's time, price and fee are kept: an oracle that signed is bound to that tx
    const manifest = pos.disputeManifest;
    const prevExit = pos.forcedExit;
    let { disputeTimestamp, spot, targetSlotEpoch, minerFeeSats } = pos.forcedExit;
    let slotAttestations = null;
    if (Number(manifest?.manifest_version) >= 6) {
      if (!targetSlotEpoch) {
        if (typeof requestExit !== "function" || typeof signAsLp !== "function") {
          if (await refundInstead("blind exit hooks unavailable")) return;
          return say(id, "blind oracle v6 exit requires requestExit and signAsLp hooks");
        }
        // oracles that did not answer are asked again only after LOCK_RETRY_SECS: each ask waits
        // minutes for them, and every other exit and check waits with it
        const { lockRetryAt, lockFailure } = pos.forcedExit;
        if (Number(lockRetryAt) > nowSecs()) {
          if (lockFailure && !lockFailure.healthy && (await refundInstead(lockFailure.msg))) return;
          return;
        }
        const locked = await lockSlot(manifest, pos.oracleQuorum.oracles, Number(pos.oracleQuorum?.threshold || 2));
        if (!locked.slot) {
          const msg = `blind exit request locked only ${locked.locked} oracles (${locked.errors.join("; ")}); asking again in ${Math.round(LOCK_RETRY_SECS / 60)} min`;
          setExit(id, { lockRetryAt: nowSecs() + LOCK_RETRY_SECS, lockFailure: { msg, healthy: Boolean(locked.healthy) } });
          // oracles that answer are not gone: no refund at an old price for that
          if (!locked.healthy && (await refundInstead(msg))) return;
          return say(id, msg);
        }
        setExit(id, { targetSlotEpoch: locked.slot, slotRequester: locked.requester, lockRetryAt: null, lockFailure: null });
        return say(
          id,
          `blind exit slot ${locked.slot} ${locked.requester === lpPubHex.toLowerCase() ? "requested" : "was requested by the user"}; waiting for slot attestation`
        );
      }
      if (nowSecs() < Number(targetSlotEpoch)) {
        return; // wait for future slot epoch to mature
      }
      const needOracles = Number(pos.oracleQuorum?.threshold || manifest.oracle_quorum_threshold || 2);
      let fetched;
      try {
        fetched = await (fetchSlotProofs || fetchSlotAttestationProofs)({
          oraclePubsHex: manifest.oracle_pubkeys_hex || pos.oracleQuorum.oracles.map((o) => o.pubkey),
          currency: manifest.currency,
          slotEpoch: Number(targetSlotEpoch),
          relays,
        });
      } catch (err) {
        const msg = `failed fetching slot attestations (${err?.message || err})`;
        if (await refundInstead(msg)) return;
        return say(id, msg);
      }
      if ((fetched?.pricesByOracle?.size || 0) < needOracles || (fetched?.proofs?.length || 0) < needOracles) {
        const msg = `slot ${targetSlotEpoch} has only ${fetched?.pricesByOracle?.size || 0}/${needOracles} oracle attestations`;
        // a slot that got no price never will: the oracles let it be replaced one interval later
        if (nowSecs() >= Number(targetSlotEpoch) + Number(manifest.slot_interval_secs || DEFAULT_BLIND_SLOT_SECS)) {
          setExit(id, { targetSlotEpoch: null, slotRequester: null });
        }
        if (await refundInstead(msg)) return;
        return say(id, msg);
      }
      slotAttestations = fetched.proofs;
      disputeTimestamp = Number(targetSlotEpoch);
      const bound = await boundPayout(pos, fetched, needOracles, {
        disputeTimestamp,
        csvSequence: ownSequence(pos),
        forcingParty: pos.forcedExit.slotRequester || lpPubHex,
        payBounty: await watchtowerBountyDue(manifest, esplora),
      });
      if (bound) {
        spot = bound.spot;
        slotAttestations = bound.proofs;
        minerFeeSats = bound.minerFeeSats;
      } else {
        try {
          spot = computeBlindSlotPrice([...fetched.pricesByOracle.values()]);
        } catch (err) {
          if (await refundInstead(err.message)) return;
          return say(id, err.message);
        }
      }
      if (pos.forcedExit.spot !== spot || pos.forcedExit.disputeTimestamp !== disputeTimestamp || (bound && pos.forcedExit.minerFeeSats !== minerFeeSats)) {
        setExit(id, { disputeTimestamp, spot, ...(bound ? { minerFeeSats } : {}) });
      }
    } else if (!disputeTimestamp) {
      spot = await getSpot(String(manifest.currency).toUpperCase());
      disputeTimestamp = nowSecs();
      minerFeeSats = Number(
        computeDisputeMinerFeeSats(
          await onchainProvider.getFeeRate().catch(() => 2),
          manifest.total_collateral_sats
        )
      );
      setExit(id, { disputeTimestamp, spot, minerFeeSats });
    }
    if (minerFeeSats === undefined || minerFeeSats === null) {
      // kept across attempts: oracles that signed an earlier attempt are locked to that exact tx
      minerFeeSats = keptDisputeMinerFeeSats(prevExit, {
        feeRateSatVb: prevExit?.disputeTimestamp ? null : await onchainProvider.getFeeRate().catch(() => 2),
        totalCollateralSats: manifest.total_collateral_sats,
      });
      setExit(id, { minerFeeSats });
    }
    // v8: the watchtower is paid when it put the coin onchain; the oracles check the same
    const payBounty = await watchtowerBountyDue(manifest, esplora);
    // the fees follow from who requested the slot, which may be the user
    const forcingParty = pos.forcedExit.slotRequester || lpPubHex;
    const built = buildDisputeTx(manifest, {
      disputeTimestamp,
      spot,
      csvSequence: ownSequence(pos),
      minerFeeSats,
      forcingParty,
      payBounty,
      ...(targetSlotEpoch ? { targetSlotEpoch: Number(targetSlotEpoch), slotAttestations } : {}),
    });
    const quorum = pos.oracleQuorum;
    const ask = {
      manifest: pos.disputeManifest,
      leaves: disputeLeavesFromTapTree({
        tapTreeHex: pos.contractTapTreeHex,
        pkScriptHex: pos.contractPkScriptHex,
        oracleQuorum: quorum,
      }),
      controlBlockHex:
        pos.disputeControlBlockHex ||
        hex.encode(
          btc.TaprootControlBlock.encode(
            VtxoScript.decode(hex.decode(pos.contractTapTreeHex)).findLeaf(pos.disputeManifest.dispute_script_hex)[0]
          )
        ),
      oracles: quorum.oracles,
    };
    const asLp = { partyPubHex: lpPubHex, signParty: signAsLp };
    const usePerLeaf = Number(manifest?.manifest_version) >= 7 && Number(manifest?.oracle_fee_sats || 0) > 0;
    const res = await collectDisputeSigs({
      ...ask,
      ...asLp,
      built,
      ...(usePerLeaf
        ? {
            buildForLeaf: (leafObj) =>
              buildDisputeTx(manifest, {
                disputeTimestamp,
                spot,
                csvSequence: ownSequence(pos),
                minerFeeSats,
                leaf: leafObj,
                forcingParty,
                payBounty,
                ...(targetSlotEpoch ? { targetSlotEpoch: Number(targetSlotEpoch), slotAttestations } : {}),
              }),
          }
        : {}),
      request: requestSig,
      oneByOne: true,
    });
    const chosenBuilt = res.built || built;
    if (!res.signedAny) {
      setExit(id, { disputeTimestamp: null, spot: null, minerFeeSats: null });
      if (res.lockedElsewhere && (await finishTheirs(pos, ask))) return;
      if (!res.lockedElsewhere) {
        const msg = `no oracle signed (${res.errors.join("; ")})`;
        if (await refundInstead(msg)) return;
      }
      return say(
        id,
        res.lockedElsewhere
          ? "is being settled by someone else; waiting for that"
          : `no oracle signed (${res.errors.join("; ")})`
      );
    }
    let txHex;
    try {
      const signed = oraclesSigned(res);
      if (signed < Number(quorum.threshold)) throw new Error(`only ${signed}/${quorum.threshold} signed`);
      txHex = finalizeDisputeTx(chosenBuilt, res.leaf, res.sigsByOracle);
    } catch (err) {
      const msg = `waiting for more oracles: ${err.message} (${res.errors.join("; ")})`;
      if (await refundInstead(msg)) return;
      return say(id, msg);
    }
    setExit(id, { stage: "signed", txHex });
    say(id, `payout signed at ${spot}: user ${chosenBuilt.userSats}, LP ${chosenBuilt.lpSats} sats`);
    await broadcast({ ...pos, forcedExit: { ...pos.forcedExit, txHex } });
  }

  /** Someone else had the payout signed: finish it with the signatures the oracles published. */
  async function finishTheirs(pos, ask) {
    const outpoint = `${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`;
    const oracles = pos.oracleQuorum.oracles;
    const events = await records(outpoint, oracles.map((o) => o.pubkey.toLowerCase())).catch(() => []);
    // v4: with the signature the user published, or else the LP's own for the same transaction
    const tries = boundTransactions(ask.manifest, parseDisputeRecords(events, outpoint, oracles), requestSig).flatMap((b) => [
      { ...b, partyPubHex: ask.manifest.user_pubkey_hex, signParty: b.partySig },
      // v9: the user's transaction waits for another time than the LP's leaves
      ...(longLockOf(ask.manifest) && b.built.tx.getInput(0).sequence !== ownSequence(pos)
        ? []
        : [{ ...b, partyPubHex: lpPubHex, signParty: signAsLp }]),
    ]);
    for (const { built, ...by } of tries) {
      let txHex;
      try {
        const res = await collectDisputeSigs({ ...ask, ...by, built });
        txHex = finalizeDisputeTx(built, res.leaf, res.sigsByOracle);
      } catch {
        continue; // not enough signatures for this one
      }
      setExit(pos.positionId, { stage: "signed", txHex });
      say(pos.positionId, `finishing the payout someone else had signed: user ${built.userSats}, LP ${built.lpSats} sats`);
      await broadcast({ ...pos, forcedExit: { ...pos.forcedExit, txHex } });
      return true;
    }
    return false;
  }

  async function broadcast(pos) {
    if (await closeIfSpent(pos)) return;
    try {
      await esplora("/tx", pos.forcedExit.txHex);
      say(pos.positionId, "payout broadcast");
    } catch (err) {
      say(pos.positionId, `payout not accepted yet: ${err.message}`);
    }
  }

  /**
   * Someone else put this coin onchain and nobody settled it: settle it at the oracle price a day
   * later, and before the refund opens (in older contracts that is sooner). Never before 6 h after
   * the term, so every contract version allows it.
   */
  async function settleBeforeRefund(pos) {
    const ref = pos.exitSuite?.refund;
    if (!ref?.tx_hex || !ref.user_sig || !ref.lp_sig || !pos.disputeManifest) return;
    if (pos.forcedExit?.stage === "requested") return; // that exit finds the coin onchain by itself
    if (nowSecs() < Number(ref.refund_height) - SETTLE_BEFORE_REFUND_SECS) return;
    const st = await esplora(`/tx/${pos.vtxoTxid}/status`).catch(() => null);
    if (!st?.confirmed) return;
    const opens = Math.max(Number(ref.refund_height), Number(st.block_time) + refundDelaySecs(ref.tx_hex));
    if (nowSecs() < Math.min(Number(st.block_time) + SETTLE_ONCHAIN_AFTER_SECS, opens - SETTLE_BEFORE_REFUND_SECS)) return;
    if (await closeIfSpent(pos)) return;
    patch(pos.positionId, { forcedExit: { stage: "waiting", auto: true, at: nowSecs(), onchainAt: Number(st.block_time) } });
    say(pos.positionId, "is onchain and nobody settled it; settling it at the oracle price");
  }

  const active = (p) => p.status === "open" && ["unrolling", "waiting", "signed"].includes(p.forcedExit?.stage);
  let busy = false;

  /**
   * Whether the LP may still start an exit of this coin by itself: not while one is requested or
   * running, once per coin, and never for a coin whose exit the operator cancelled.
   */
  const mayRequest = (p) => {
    const fe = p.forcedExit;
    if (!fe) return true;
    if (fe.stage === "requested" || active(p)) return false;
    if (fe.coin) return fe.coin !== p.vtxoTxid;
    return fe.stage !== "cancelled";
  };

  /**
   * Every EXPIRY_SCAN_SECS, the coins of all open positions:
   *  - a swept coin is marked on its position (`sweptCoin`), so the operator sees which open
   *    positions wait for their user's app to recover them;
   *  - a coin that expires within EXIT_BEFORE_EXPIRY_SECS is exited: the user's app renews it five
   *    days before, so its user is gone, and the operator sweeps the coin at expiry. Other contracts
   *    that hang from the same batch tree expire at the same moment, so they lose nothing they keep.
   */
  /**
   * Coins spent offchain while the LP still holds their position open, and the LP has nothing of
   * its own in flight for it: the user's app settled the contract with the oracles (or the LP's
   * reply was lost). When the spending Arkade transaction pays exactly the parties of the signed
   * manifest, the position is closed with what each got.
   */
  async function closeSpentWithoutLp(open, coins) {
    const data = store.read();
    const inFlight = JSON.stringify([data.pendingFinalizes || {}, data.pendingCheckpoints || {}]);
    const spentBy = new Map();
    const spent = open.filter((pos) => {
      const coin = coins.get(`${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`);
      const by = String(coin?.arkTxId || coin?.arkTxid || "").toLowerCase();
      if (coinStateOf(coin) !== "spent" || !/^[0-9a-f]{64}$/.test(by) || active(pos)) return false;
      if (inFlight.includes(pos.positionId) || inFlight.includes(pos.vtxoTxid)) return false;
      spentBy.set(pos.positionId, by);
      return true;
    });
    const todo = [];
    for (const pos of spent) {
      const { lockedBy } = await lockOf(coins.get(`${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`));
      if (!lockedBy) todo.push(pos); // else: submitted, but never finished
    }
    if (!todo.length || typeof indexerProvider.getVirtualTxs !== "function") return;
    const ids = [...new Set(todo.map((pos) => spentBy.get(pos.positionId)))];
    const res = await indexerProvider.getVirtualTxs(ids);
    const byId = new Map();
    for (const b64 of res?.txs || []) {
      try {
        const tx = Transaction.fromPSBT(base64.decode(b64), { allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true });
        const outputs = [];
        for (let i = 0; i < tx.outputsLength; i++) {
          const o = tx.getOutput(i);
          outputs.push({ script: hex.encode(o.script), amount: Number(o.amount) });
        }
        byId.set(tx.id, outputs);
      } catch {}
    }
    for (const pos of todo) {
      const by = spentBy.get(pos.positionId);
      const outputs = byId.get(by);
      const paid = outputs && offchainCloseOf(pos, outputs);
      if (!paid) {
        say(pos.positionId, `its coin was spent by ${by.slice(0, 14)}..., which is not a payout of this contract; left open`);
        continue;
      }
      patch(pos.positionId, (p) =>
        p.status === "open" && p.vtxoTxid === pos.vtxoTxid
          ? { status: "closed", closedAt: nowSecs(), closeTxid: by, closedWithoutLp: true, unrollCache: undefined, ...paid }
          : {}
      );
      say(pos.positionId, `was settled offchain without the LP by ${by.slice(0, 14)}...: user ${paid.userPayoutSats}, LP ${paid.lpPayoutSats} sats; closed`);
    }
  }

  let lastExpiryScan = -Infinity;
  async function requestExpiring(open) {
    if (nowSecs() - lastExpiryScan < EXPIRY_SCAN_SECS) return;
    lastExpiryScan = nowSecs();
    const todo = open.filter(mayRequest);
    const coins = new Map();
    for (let i = 0; i < open.length; i += 100) {
      const outpoints = open.slice(i, i + 100).map((p) => ({ txid: p.vtxoTxid, vout: Number(p.vtxoVout || 0) }));
      const found = await Promise.resolve()
        .then(() => indexerProvider.getVtxos({ outpoints }))
        .catch(() => null);
      for (const c of found?.vtxos || []) coins.set(`${c.txid}:${Number(c.vout || 0)}`, c);
    }
    await closeSpentWithoutLp(open, coins).catch((err) => log.log(`  LP exit        : offchain close check failed: ${err?.message || err}`));
    for (const pos of open) {
      const coin = coins.get(`${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`);
      if (!coin?.isSwept || pos.sweptCoin === pos.vtxoTxid) continue;
      const lock = coin.isSpent ? await lockOf(coin).catch(() => ({})) : {}; // locked, then swept
      if (coinStateOf({ ...coin, ...lock }) !== "swept") continue;
      patch(pos.positionId, (p) => (p.vtxoTxid === pos.vtxoTxid ? { sweptCoin: pos.vtxoTxid, sweptSeenAt: nowSecs() } : {}));
      say(pos.positionId, "its coin was swept by the operator; it stays open until the user's app recovers it");
    }
    for (const pos of todo) {
      const coin = coins.get(`${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`);
      const left = coin ? secsLeft(coin, nowSecs()) : null;
      if (left === null || left <= 0 || left >= EXIT_BEFORE_EXPIRY_SECS || coin.isSwept || coin.isUnrolled) continue;
      try {
        if (coin.isSpent && !(await lockOf(coin)).lockedBy) continue;
        const p = await plan(pos, { asked: false });
        if (!p.possible) {
          say(pos.positionId, `expires in ${Math.round(left / HOUR)} h, but no exit: ${p.why}`);
          continue;
        }
        let applied = false;
        patch(pos.positionId, (p) => {
          if (p.status !== "open" || p.vtxoTxid !== pos.vtxoTxid || !mayRequest(p)) return {};
          applied = true;
          return { forcedExit: { stage: "requested", reason: "expiry", coin: pos.vtxoTxid, at: nowSecs() } };
        });
        if (!applied) continue;
        said.delete(pos.positionId);
        say(pos.positionId, `exit requested by the LP: ${p.why}`);
      } catch (err) {
        say(pos.positionId, `expiry check failed: ${err?.message || err}`);
      }
    }
  }

  let feeQueue = Promise.resolve();
  /** `work` alone with the coins of the fee address: two at once would spend the same ones. */
  const withFees = (work) => {
    const run = feeQueue.then(work);
    feeQueue = run.catch(() => {});
    return run;
  };

  let lateBusy = false;
  let lateTimer = null;
  let ended = false;
  /** Renewals on Bitcoin, again and again until none is left: a round of tick() can wait minutes for oracles. */
  async function lateRound() {
    if (lateBusy || ended) return;
    lateBusy = true;
    try {
      const late = await withFees(renewals.followAll);
      clearTimeout(lateTimer);
      if (late && !ended) (lateTimer = setTimeout(() => lateRound().catch(() => {}), LATE_TICK_MS)).unref?.();
    } finally {
      lateBusy = false;
    }
  }

  /** Start one of the exits that were asked for. */
  async function startRequested() {
    const requested = Object.values(store.read().positions || {}).filter((p) => p.status === "open" && p.forcedExit?.stage === "requested");
    for (const pos of requested) {
      try {
        const byLp = pos.forcedExit.reason === "expiry";
        if (byLp && pos.forcedExit.coin !== pos.vtxoTxid) {
          stop(pos.positionId, "the position has another coin now");
          continue;
        }
        const p = await plan(pos, { asked: !byLp });
        if (byLp && !p.possible && /expired|not there|not open/.test(p.why)) {
          stop(pos.positionId, p.why);
          continue;
        }
        if (!p.possible) {
          say(pos.positionId, `waits: ${p.why}`);
          continue;
        }
        const funds = p.costSats > 0 ? await bumper.getBalance() : 0;
        if (funds < p.costSats) {
          say(pos.positionId, `waits for fees: needs about ${p.costSats} sats onchain, has ${funds}; fund ${bumper.address}`);
          continue;
        }
        setExit(pos.positionId, { stage: "unrolling", estimatedCostSats: p.costSats, startedAt: nowSecs() });
        say(pos.positionId, `exit started, about ${p.costSats} sats in fees`);
        return;
      } catch (err) {
        say(pos.positionId, `check failed: ${err?.message || err}`);
      }
    }
  }

  /** One round; never throws. */
  async function tick() {
    if (busy || ended) return;
    busy = true;
    try {
      // first what has the least time: a renewal that is on Bitcoin with one of its two coins
      await lateRound();
      const data = store.read();
      const lateIds = renewals.lateIds(data);
      const open = Object.values(data.positions || {}).filter((p) => p.status === "open" && !lateIds.has(p.positionId));
      // the coin scan does not wait for the exits below, which may wait minutes for oracles
      const scan = requestExpiring(open).catch((err) => log.log(`  LP exit        : expiry check failed: ${err?.message || err}`));
      let running = renewals.isPaying(data);
      for (const pos of open.filter(active)) {
        // An automatic one has its coin onchain: no fees to share. So does one that waits for the end
        // of the term of a long LP (v9), which can take weeks.
        const waitsLong =
          pos.forcedExit.stage === "waiting" && partyExitDelaySecs(pos.disputeManifest, lpPubHex, pos.exitDelaySecs) > Number(pos.exitDelaySecs);
        if (!pos.forcedExit.auto && !waitsLong) running = true;
        try {
          // not while a renewal needs the coins that pay the fees
          if (pos.forcedExit.stage === "unrolling") await withFees(() => (renewals.isPaying(store.read()) ? null : unroll(pos)));
          else if (pos.forcedExit.stage === "waiting") await sign(pos);
          else await broadcast(pos);
        } catch (err) {
          say(pos.positionId, `${pos.forcedExit.stage}: ${err?.message || err}`);
        }
      }
      for (const pos of open.filter((p) => !active(p))) {
        await settleBeforeRefund(pos).catch((err) => say(pos.positionId, `onchain check failed: ${err?.message || err}`));
      }
      await scan;
      if (!running) await startRequested(); // one at a time: they share the coins that pay the fees
      await withFees(() => {
        const now = store.read();
        const unrolling = Object.values(now.positions || {}).some((p) => active(p) && p.forcedExit.stage === "unrolling");
        return renewals.saveCoins({ mayPay: !unrolling && !renewals.isPaying(now) });
      });
    } finally {
      busy = false;
    }
  }

  async function whenIdle() {
    while (busy || lateBusy) await new Promise((r) => setTimeout(r, 200));
  }
  const find = (id) => findPosition(store.read().positions, id);

  /** What the operator can ask; each throws with a reason when it cannot be done. */
  const commands = {
    /** All open positions. Positions whose term has not ended are listed too. */
    list: async () => {
      const open = Object.values(store.read().positions || {}).filter((p) => p.status === "open");
      const spots = {};
      const out = [];
      for (const cur of new Set(open.map((p) => String(p.currency || "USD").toUpperCase()))) {
        spots[cur] = await getSpot(cur).catch(() => 0);
      }
      for (let i = 0; i < open.length; i += 6) {
        const part = open.slice(i, i + 6);
        out.push(...(await Promise.all(part.map((p) => plan(p, { spot: spots[String(p.currency || "USD").toUpperCase()] })))));
      }
      return { positions: out.sort((x, y) => (x.expiresAt || 0) - (y.expiresAt || 0)), ...(await fees()) };
    },
    plan: async ({ id, maxCost }) => ({ ...(await plan(find(id), { maxCost, withHarm: true })), ...(await fees()) }),
    /**
     * `seen` is the coin the operator confirmed: another one since then needs another look.
     * `acceptLoss` is how many other contracts the operator accepts to lose their own exit.
     */
    exit: async ({ id, seen, maxCost, acceptLoss = 0 }) => {
      await whenIdle();
      const pos = find(id);
      if (seen && seen !== pos.vtxoTxid) throw new Error("the position has another coin now; look again");
      if (active(pos)) throw new Error(`this position is being exited already (${pos.forcedExit.stage})`);
      const p = await plan(pos, { maxCost, withHarm: true });
      if (!p.possible) throw new Error(`not possible: ${p.why}`);
      const loss = p.losesExit.length + p.lossUnknown;
      if (loss > Number(acceptLoss)) {
        throw new Error(`${loss} other contracts would lose, or may lose, their own exit; that was not accepted`);
      }
      patch(pos.positionId, { forcedExit: { stage: "requested", coin: pos.vtxoTxid, at: nowSecs(), ...(Number(maxCost) > 0 ? { maxCost: Number(maxCost) } : {}) } });
      said.delete(pos.positionId);
      say(pos.positionId, "exit requested by the operator");
      setTimeout(() => tick().catch(() => {}), 0);
      return { ...p, stage: "requested", ...(await fees()) };
    },
    cancel: async ({ id }) => {
      await whenIdle();
      const pos = find(id);
      const { stage, steps } = pos.forcedExit || {};
      if (stage !== "requested" && !(stage === "unrolling" && !steps)) {
        throw new Error(stage && active(pos) ? "too late: the exit is onchain already" : "no exit was requested");
      }
      setExit(pos.positionId, { stage: "cancelled", coin: pos.vtxoTxid });
      say(pos.positionId, "exit cancelled by the operator");
      return { positionId: pos.positionId, stage: "cancelled" };
    },
    /** Requested, running and finished exits. */
    status: async () => ({
      exits: Object.values(store.read().positions || {})
        .filter((p) => p.forcedExit)
        .map((p) => ({
          positionId: p.positionId,
          coinTxid: p.vtxoTxid,
          status: p.status,
          stage: p.forcedExit.stage,
          steps: p.forcedExit.steps || 0,
          message: said.get(p.positionId) || p.forcedExit.why || null,
          closeTxid: p.closeTxid || null,
          userPayoutSats: p.userPayoutSats ?? null,
          lpPayoutSats: p.lpPayoutSats ?? null,
        })),
      ...(await fees()),
    }),
    /** User signatures from elsewhere, for contracts from before the LP kept them. */
    import: async ({ manifests }) => {
      const imported = [];
      for (const pos of Object.values(store.read().positions || {})) {
        if (pos.status !== "open" || pos.disputeManifest?.user_manifest_sig_hex) continue;
        const found = findSignedManifest(pos, manifests, lpPubHex);
        if (!found) continue;
        patch(pos.positionId, { disputeManifest: found });
        say(pos.positionId, "user's signature added");
        imported.push({ positionId: pos.positionId, coinTxid: pos.vtxoTxid });
      }
      return { imported };
    },
  };
  const fees = async () => ({ feeAddress: bumper.address, feeSats: await bumper.getBalance().catch(() => null) });

  return {
    tick,
    commands,
    whenIdle,
    withFees,
    /** Whether an exit or a renewal on Bitcoin needs the coins of the fee address. */
    feesInUse: () => {
      const data = store.read();
      return renewals.needsFees(data) || Object.values(data.positions || {}).some((p) => active(p) || (p.status === "open" && p.forcedExit?.stage === "requested"));
    },
    isExiting: (pos) => active(pos),
    /** No more rounds; `whenIdle` tells when the last one is over. */
    stop: () => {
      ended = true;
      clearTimeout(lateTimer);
    },
  };
}
