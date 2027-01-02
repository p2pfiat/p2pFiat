/**
 * p2pFiat M4/M5 LP Service (HTTP + Serverless NIP-17 P2P) on live Arkade Mutinynet.
 *
 * Transports:
 *   - HTTP (optional, disable with `LP_NO_HTTP=1` or `enableHttp: false`)
 *   - NIP-17 encrypted Gift-Wrapped Nostr DMs (`kind: 1059`) over Nostr relays
 *
 * RPC Methods (identical over HTTP and NIP-17):
 *   health          (GET  /health)
 *   quote           (POST /quote)
 *   open/propose    (POST /open/propose)
 *   open/finalize   (POST /open/finalize)
 *   renew/*         (POST /renew/propose, start, coin, forfeit): renew the contract coin in a batch
 *   close/propose   (POST /close/propose)
 *   close/finalize  (POST /close/finalize)
 *   positions       (GET  /positions)
 *   offer           (GET  /offer)
 */

import http from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import path from "node:path";
import crypto from "node:crypto";
import {
  Wallet,
  SingleKey,
  OnchainWallet,
  Ramps,
  RestArkProvider,
  RestIndexerProvider,
  InMemoryWalletRepository,
  InMemoryContractRepository,
  VtxoScript,
  CSVMultisigTapscript,
  MultisigTapscript,
  buildOffchainTx,
  combineTapscriptSigs,
  Transaction,
  toXOnly,
  verifyTapscriptSignatures,
} from "@arkade-os/sdk";
import { hex, base64 } from "@scure/base";
import {
  keyFromHex,
  randomEvenKey,
  schnorrSign,
  tapLeafHash,
  tapscriptSighash,
  attachTapscriptSig,
  fetchBtcSpot,
  fetchBtcUsdSpot,
  computeFiatPayoutSats,
  computeUsdPayoutSats,
} from "./crypto.mjs";
import { adaptorSign, adaptorVerify } from "../web/src/adaptor.js";
import {
  buildDlcContractScript,
  buildDefaultArkScript,
  buildLpExitSuite,
  buildDisputeManifest,
  buildDisputeSpec,
  defaultOraclePayoutScripts,
} from "./contract.mjs";
import * as btc from "@scure/btc-signer";
import { JsonStore } from "./store.mjs";
import { timeArkadeCalls } from "./arkade-timing.mjs";
import {
  DEFAULT_RELAYS,
  DEFAULT_NOSTRACLE_QUORUM,
  pubkeyHexToNpub,
  npubToPubkeyHex,
  createSignedOfferEvent,
  createSignedStatusNote,
  publishOfferToRelays,
  publishEventsToRelays,
} from "./offerbook.mjs";
import { Nip17Peer } from "./nip17.mjs";
import { startIrohServer } from "./iroh-lp.mjs";
import { createRelayPool } from "../web/src/relay-pool.js";
import { checkOpenProposal, checkUserOpenSigs, createProposals, OPEN_TTL_MS, QUOTE_TTL_SECS } from "./proposals.mjs";
import { createForcedExits, fetchUnrollCacheEntry, hasSweptCoin } from "./lp-exit.mjs";
import { partsOf, takeOverRenewal } from "./linked-renewals.mjs";
import { checkpointDelayOf, exitOnlyUntilArkade, saveArkInfo } from "./lp-exit-only.mjs";
import { createBlindExitWatcher } from "./lp-blind-watch.mjs";
import { fetchDisputeRecords } from "./dispute-record.mjs";
import { serveAdmin } from "./lp-admin-channel.mjs";
import { buildOverview } from "./lp-overview.mjs";
import { createLpBitcoin } from "./lp-bitcoin.mjs";
import { createOracleWatch, fetchNewestByAuthor, ORACLE_WATCH_MS } from "./oracle-watch.mjs";
import { chooseCoin, chooseStrictCoin, chooseTopUpCoin, LP_MAX_STEPS, renewFee, renewSplit } from "./lp-coins.mjs";
import { OPEN_MODES, openChange, planStrictOpen, planUserPaidAnchor } from "../web/src/open-modes.js";
import { results } from "./lp-result.mjs";
import { applySettings, checkOffer } from "./lp-settings.mjs";
import { createLockedOffers } from "./lp-locked-offers.mjs";
import { createOrderMarket } from "./lp-order-market.mjs";
import { MAX_ORDERS, hasEnded, isOff, leftOf, lockedId, newOrder, offeredOrder, offeredTerm, orderNow, switchOffer, tierId } from "./lp-orders.mjs";
import { buildOrdersEvent, orderIdOf } from "../web/src/offerbook.js";
import { offerFeeBps } from "../web/src/p2p-close.js";
import { LOCKED_TERM_DAYS, lockedQuoteFields, priceLockedP2pQuote } from "../web/src/p2p-open.js";
import { ExitEsploraProvider } from "../web/src/exit-esplora.js";
import { DISPUTE_RPC_TIMEOUT_MS } from "../web/src/dispute-exit.js";
import { KEY_CLOSED_TEXT, contractKeyState, movedSats, onScript, onServerKey, setServerKeys } from "../web/src/server-key.js";
import { FREE_REFRESH_SECS, chainHops, coinTermSecs, outlivesTerm, refreshPlan, secsLeft } from "../web/src/vtxo-refresh.js";
import { lowestPart } from "../web/src/order-parts.js";
import { batchExpiresAt, firstExpiry, setBountyNetwork } from "../web/src/watchtower-bounty.js";
import { LOCKED_NO_ROLL_TEXT, lastDisputeDelaySecs, lockedUntil, longExitDelaySecs, longLockOf, longPubHex } from "../web/src/long-lock.js";
import {
  computeRefundLockTime,
  manifestNotional,
  refundSequence,
} from "../web/src/contract-check.js";
import {
  CONTRACT_FIELDS,
  bountyTermsOf,
  renewedContract as nextContract,
  renewedPapers as nextPapers,
  withUserRefundSig as attachUserRefundSig,
  withUserSig as attachUserSig,
} from "../web/src/contract-papers.js";
import {
  DEFAULT_WIPEOUT_THRESHOLD_BPS,
  MAX_EXIT_RESERVE_BPS,
  MAX_OPENING_FEE_BPS,
  MAX_ORACLE_FEE_SATS,
  MAX_WIPEOUT_THRESHOLD_BPS,
  MIN_ORACLE_FEE_SATS,
  accrualEnd,
  computeMinNotionalFiat,
  computeOpenCollateralSplit,
} from "../web/src/dispute-manifest.js";
import { accruedFiat, topUpSats, userEquitySats } from "../web/src/settle-check.js";
import { STALE_FINISH_AFTER_MS, normalizeStaleFinishBps, staleFinishRefusal } from "../web/src/stale-finish.js";
import {
  MAX_BATCH_AT_OPEN_FEE_BPS,
  RENEW_INTENT_SECS,
  attachSigs,
  buildBatchIntent,
  buildRenewIntent,
  extraCoinInput,
  followBatch,
  leafHasPubkey,
  estimateRenewIntentFeeSats,
  followRenewBatch,
  newTreeKey,
  psbtB64,
  renewBlocked,
  signScriptInputs,
  withdrawIntent,
} from "../web/src/renew.js";
import {
  parsePendingTx,
  ownCheckpointIndex,
  signCheckpoint,
  hasValidSignatureFrom,
  contributionOf,
} from "../web/src/pending-recovery.js";
import { fetchLatestNostracleAnnouncement } from "./nostracle-client.mjs";
import { createWarmCache, createDemandWarmer, spotHasPrice } from "../web/src/lp-health-cache.js";
import {
  buildCooperativeL1CloseTx,
  computeL1CloseFeeSats,
  finalizeCooperativeL1CloseTx,
} from "../web/src/l1-close.js";
import { csvMaturityStatus } from "../web/src/l1-exit.js";
import { createNetMonitor, DEFAULT_SAMPLE_MS } from "./net-monitor.mjs";
import { createTrafficLedger } from "./traffic-ledger.mjs";
import { BUG_POLL_MS, createBugInbox, loadOrCreateBugKey } from "./bug-inbox.mjs";
import { splitClosePayout } from "./close-split.mjs";
import {
  verifyFinalArkTx,
  verifyServerSignedCheckpoint,
  serverCheckpointFor,
  deprecatedServerXOnlyKeys,
} from "../web/src/ark-tx-verify.js";

const ARK_URL = process.env.ARK_URL || "https://mutinynet.arkade.sh";
const ESPLORA_URL = process.env.ESPLORA_URL || "https://mutinynet.com/api";
/** How long an Arkade batch lives, until the batch itself says so. */
const BATCH_LIFE_SECS = 7 * 86_400;
const ENABLE_MANIFEST_V7 = process.env.MANIFEST_V7 === "1";
const ENABLE_BLIND_ORACLE_V6 = process.env.BLIND_ORACLE_V6 === "1" || ENABLE_MANIFEST_V7;
const ENABLE_OFFCHAIN_DISPUTE_V5 = process.env.OFFCHAIN_DISPUTE_V5 === "1" || ENABLE_BLIND_ORACLE_V6;
const EARLY_EXIT_FEE_BPS = Math.min(100, Math.max(0, Math.round(Number(process.env.LP_EARLY_EXIT_FEE_BPS || 0))));
const DEFAULT_OPENING_FEE_BPS = Math.min(
  MAX_OPENING_FEE_BPS,
  Math.max(0, Math.round(Number(process.env.LP_OPENING_FEE_BPS ?? (ENABLE_MANIFEST_V7 ? 10 : 0))))
);
const DEFAULT_EXIT_RESERVE_BPS = Math.min(
  MAX_EXIT_RESERVE_BPS,
  Math.max(0, Math.round(Number(process.env.LP_EXIT_RESERVE_BPS ?? (ENABLE_MANIFEST_V7 ? 200 : 0))))
);
const RAW_ORACLE_FEE = Math.round(Number(process.env.LP_ORACLE_FEE_SATS || 0));
const DEFAULT_ORACLE_FEE_SATS =
  RAW_ORACLE_FEE > 0 ? Math.min(MAX_ORACLE_FEE_SATS, Math.max(MIN_ORACLE_FEE_SATS, RAW_ORACLE_FEE)) : 0;
const DEFAULT_WIPEOUT_BPS = Math.min(
  MAX_WIPEOUT_THRESHOLD_BPS,
  Math.max(0, Math.round(Number(process.env.LP_WIPEOUT_THRESHOLD_BPS ?? DEFAULT_WIPEOUT_THRESHOLD_BPS)))
);
const DUST = 350n;
const DEFAULT_DATA_DIR = path.resolve(import.meta.dirname, "../data");

async function esploraFetch(url, body) {
  const r = await fetch(`${ESPLORA_URL}${url}`, {
    ...(body ? { method: "POST", body } : {}),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${url.split("/")[1]}: ${text.slice(0, 200) || r.status}`);
  try {
    return JSON.parse(text);
  } catch {
    return text.trim();
  }
}
// The LP prices nothing with fewer sources than this: fetchBtcSpot then returns a fallback price.
const MIN_SPOT_SOURCES = 2;
/** While users are active, how often the LP checks whether its cached BTC prices need a refresh. */
// A close may be priced with the last good price up to this old (quotes and rolls: 30 s).
export const CLOSE_SPOT_MAX_AGE_MS = 120_000;
const SPOT_WARM_CHECK_MS = 5_000;
/** How long after the last user request the LP keeps its prices warm. */
const SPOT_WARM_IDLE_MS = 10 * 60_000;
const hasPrice = (spot) => spotHasPrice(spot, MIN_SPOT_SOURCES);

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let buf = "";
    req.on("data", (chunk) => (buf += chunk));
    req.on("end", () => {
      try {
        resolve(buf ? JSON.parse(buf) : {});
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
  });
  res.end(body);
}

class RpcError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/** For how long a position has accrued funding: until now, or until its term ended. */
function fundedSecs(pos) {
  const until = Math.min(Math.floor(Date.now() / 1000), accrualEnd(pos.disputeManifest));
  return Math.max(0, until - Number(pos.lastRolledAt || pos.openedAt || 0));
}

/** Wallets that know contracts which the oracles alone cannot spend ask for manifest v4. */
function requireV4(body) {
  if (!(Number(body?.manifestVersion) >= 4)) {
    throw new RpcError(426, "this LP makes only contracts that need two of three parties; refresh the app");
  }
}

/** What a shared helper refuses is the caller's mistake: an answer with status 400. */
function orRefuse(make) {
  try {
    return make();
  } catch (err) {
    throw new RpcError(400, err?.message || String(err));
  }
}
const withUserSig = (...args) => orRefuse(() => attachUserSig(...args));
const withUserRefundSig = (...args) => orRefuse(() => attachUserRefundSig(...args));

function parseNostracleQuorumEnv() {
  const raw = process.env.NOSTRACLE_NPUBS;
  if (!raw) return DEFAULT_NOSTRACLE_QUORUM;
  const items = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (items.length === 0) return DEFAULT_NOSTRACLE_QUORUM;
  const oracles = items.map((item, idx) => {
    const pubkey = item.startsWith("npub1") ? npubToPubkeyHex(item) : item;
    const npub = item.startsWith("npub1") ? item : pubkeyHexToNpub(item);
    return { name: `Nostracle-${idx + 1}`, pubkey, npub };
  });
  return { threshold: Math.min(2, oracles.length), oracles };
}

/**
 * Parse optional extra LP offer tiers (`LP_EXTRA_OFFERS`), comma-separated as
 * `<termSecs>:<fundingRateBpsPerDay>[:<spreadBps>]` (e.g. `3600:0.27` for a 1h ~1% APR tier).
 * Always starts with the primary tier and deduplicates by `termSecs`.
 */
export function parseOfferTiers(
  raw,
  { termSecs = 86_400, fundingRateBpsPerDay = 3, spreadBps = 1 } = {}
) {
  const primary = {
    termSecs: Math.max(60, Math.round(Number(termSecs) || 86_400)),
    fundingRateBpsPerDay: Number(fundingRateBpsPerDay),
    spreadBps: Math.max(0, Number(spreadBps)),
  };
  const tiers = [primary];
  const seenTerms = new Set([primary.termSecs]);
  const text = String(raw || "").trim();
  if (!text) return tiers;
  for (const part of text.split(",")) {
    const item = part.trim();
    if (!item) continue;
    const [tStr, fStr, sStr] = item.split(":").map((s) => s.trim());
    const t = Math.round(Number(tStr));
    const f = Number(fStr);
    const s = sStr !== undefined && sStr !== "" ? Number(sStr) : primary.spreadBps;
    if (!Number.isFinite(t) || t < 60) continue;
    if (!Number.isFinite(f)) continue;
    if (!Number.isFinite(s) || s < 0) continue;
    if (seenTerms.has(t)) continue;
    seenTerms.add(t);
    tiers.push({ termSecs: t, fundingRateBpsPerDay: f, spreadBps: s });
  }
  return tiers;
}

/**
 * The offer tiers an LP serves: `offerTiers` when given, else a primary tier built from the
 * `termSecs`, `fundingRateBpsPerDay` and `spreadBps` options plus any `LP_EXTRA_OFFERS`.
 */
export function resolveOfferTiers(
  { offerTiers = null, termSecs, fundingRateBpsPerDay, spreadBps } = {},
  extraOffers = process.env.LP_EXTRA_OFFERS
) {
  if (Array.isArray(offerTiers) && offerTiers.length > 0) return [...offerTiers];
  return parseOfferTiers(extraOffers, { termSecs, fundingRateBpsPerDay, spreadBps });
}

/**
 * Filter stored LP positions for the `positions` RPC so NIP-17 callers can query
 * only their own positions (staying well within NIP-44's 65 KB plaintext limit).
 */
export function filterPositionsQuery(positions, query = {}) {
  let list = Array.isArray(positions) ? [...positions] : [];
  const reqUser = String(query?.userPubHex || "").trim().toLowerCase();
  const reqId = String(query?.positionId || "").trim();
  const reqTxid = String(query?.vtxoTxid || "").trim().toLowerCase();
  const reqStatus = String(query?.status || "").trim().toLowerCase();
  if (reqUser) {
    list = list.filter((p) => String(p?.userPubHex || "").toLowerCase() === reqUser);
  }
  if (reqId) {
    list = list.filter((p) => p?.positionId === reqId);
  }
  if (reqTxid) {
    list = list.filter(
      (p) =>
        String(p?.vtxoTxid || "").toLowerCase() === reqTxid ||
        String(p?.prevVtxoTxid || "").toLowerCase() === reqTxid
    );
  }
  if (reqStatus) {
    list = list.filter((p) => String(p?.status || "").toLowerCase() === reqStatus);
  }
  list.sort((a, b) => Number(b?.openedAt || 0) - Number(a?.openedAt || 0));
  const limit = Number(query?.limit || 0);
  if (Number.isInteger(limit) && limit > 0) {
    list = list.slice(0, limit);
  }
  return list;
}

/** A position without what only this LP uses: the transactions it needs to exit on its own. */
function withoutLpCache(p) {
  if (!p || typeof p !== "object" || !("unrollCache" in p)) return p;
  const { unrollCache: _own, ...rest } = p;
  return rest;
}

/**
 * An RPC result as it is sent. The LP's exit cache of a position (tens of KB, growing with every
 * offchain step) is left out: no caller uses it, and with it one position is already too large
 * for a NIP-17 message, so the caller would get an error instead of the reply.
 */
export function rpcResultToSend(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const out = withoutLpCache(result);
  return Array.isArray(out.positions) ? { ...out, positions: out.positions.map(withoutLpCache) } : out;
}

// NIP-44 encrypts at most 65,535 bytes per layer. A NIP-17 reply is encrypted twice (the rumor
// inside a seal inside the gift wrap); the inner layer grows by about a third through base64 and
// JSON escaping. A 48 KB result already overflows the outer layer, so pages stay at ~30 KB.
export const POSITIONS_PAGE_MAX_BYTES = 30_000;

/**
 * One page of `list` starting at `offset`, as many positions as fit in `maxBytes` of JSON
 * (always at least one). Returns { positions, total, nextOffset } with nextOffset null at the end.
 */
export function pagePositions(list, { offset = 0, maxBytes = POSITIONS_PAGE_MAX_BYTES } = {}) {
  const all = (Array.isArray(list) ? list : []).map(withoutLpCache); // measured as it is sent
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  const positions = [];
  let bytes = 2;
  let i = start;
  for (; i < all.length; i++) {
    const size = JSON.stringify(all[i]).length + 1;
    if (positions.length > 0 && bytes + size > maxBytes) break;
    positions.push(all[i]);
    bytes += size;
  }
  return { positions, total: all.length, nextOffset: i < all.length ? i : null };
}

/**
 * Sum spendable offchain Arkade VTXOs directly (without hitting L1 Esplora / mutinynet.com),
 * so LP offers, health checks, and faucets stay 100% online even when Esplora flakes or rate-limits.
 */
export function sumSpendableVtxos(vtxos) {
  let settled = 0;
  let preconfirmed = 0;
  for (const v of Array.isArray(vtxos) ? vtxos : []) {
    if (v?.isSpent || v?.isSwept || v?.isUnrolled) continue;
    const state = String(v?.virtualStatus?.state || "").toLowerCase(); // older SDKs
    if (state === "swept" || state === "spent") continue;
    const val = Number(v?.value || 0);
    if (!Number.isFinite(val) || val <= 0) continue;
    if (v?.isPreconfirmed || state === "preconfirmed") preconfirmed += val;
    else settled += val;
  }
  return { available: settled + preconfirmed, settled, preconfirmed };
}

/**
 * The LP's HTTP routes: "VERB /path" -> RPC method. The app calls every RPC at `${url}/${method}`
 * (GET for health, offer and positions; POST for the rest), so each RPC it calls needs one here.
 */
export const LP_HTTP_ROUTES = Object.freeze({
  "GET /health": "health",
  "GET /offer": "offer",
  "GET /positions": "positions",
  "POST /quote": "quote",
  "POST /open/propose": "open/propose",
  "POST /open/finalize": "open/finalize",
  "POST /roll/propose": "roll/propose",
  "POST /roll/finalize": "roll/finalize",
  "POST /renew/propose": "renew/propose",
  "POST /recover/propose": "recover/propose",
  "POST /renew/start": "renew/start",
  "POST /renew/coin": "renew/coin",
  "POST /renew/forfeit": "renew/forfeit",
  "POST /close/propose": "close/propose",
  "POST /close/finalize": "close/finalize",
  "POST /close_l1/propose": "close_l1/propose",
  "POST /close_l1/finalize": "close_l1/finalize",
  "POST /open/strict/propose": "open/strict/propose",
  "POST /open/strict/start": "open/strict/start",
  "POST /open/strict/coin": "open/strict/coin",
  "POST /open/strict/forfeit": "open/strict/forfeit",
  "POST /finalize/recover": "finalize/recover",
  "POST /refund/propose": "refund/propose",
  "POST /refund/finalize": "refund/finalize",
});

/**
 * Record a submitted Arkade tx whose finalize may still fail: its signed checkpoints and the
 * position change to apply once it is final (`data` is the LP store document).
 */
export function queuePendingFinalize(data, arkTxid, { kind, positionId, checkpoints, patch }, nowSecs = Math.floor(Date.now() / 1000)) {
  data.pendingFinalizes = data.pendingFinalizes || {};
  data.pendingFinalizes[arkTxid] = { kind, positionId, checkpoints, patch, at: nowSecs, attempts: 0 };
}

/** Forget a renewal that did not happen. */
export function dropPendingFinalize(data, txid) {
  if (data.pendingFinalizes) delete data.pendingFinalizes[txid];
}

/** The tx is final: apply its position change once and drop the record. Returns the position. */
export function applyPendingFinalize(data, arkTxid) {
  const rec = data.pendingFinalizes?.[arkTxid];
  if (!rec) return null;
  const p = data.positions?.[rec.positionId];
  if (p) Object.assign(p, rec.patch);
  // a closed position needs no exit (`undefined` in the patch does not survive the JSON store)
  if (p?.status === "closed") delete p.unrollCache;
  delete data.pendingFinalizes[arkTxid];
  return p || null;
}

/** An unanswered open is submitted again (after a restart) only this long: its price is old then. */
export const OPEN_RESUBMIT_SECS = 120;
/** How long an open that Arkade holds as pending is kept while its transaction cannot be fetched. */
export const OPEN_PENDING_KEEP_SECS = 7 * 86_400;

/**
 * The contract of an open written down before submitTx (`pendingOpens`) is final, e.g. finished by
 * the user's app through `finalize/recover`: keep it as an open position. Returns it, or null.
 */
export function adoptPendingOpen(data, arkTxid) {
  const found = Object.entries(data.pendingOpens || {}).find(([, r]) => r.arkTxid === arkTxid);
  if (!found) return null;
  const [positionId, rec] = found;
  data.positions[positionId] = { ...rec.position, status: "open" };
  delete data.pendingOpens[positionId];
  return data.positions[positionId];
}

/** Submitted positions whose tx is no longer queued in `pendingFinalizes` (e.g. legacy/crash gap). */
export function findOrphanSubmittedPositions(data) {
  const queuedIds = new Set(Object.values(data?.pendingFinalizes || {}).map((r) => r?.positionId).filter(Boolean));
  return Object.values(data?.positions || {}).filter(
    (p) =>
      p?.status === "submitted" &&
      p?.vtxoTxid &&
      !queuedIds.has(p.positionId) &&
      !data?.pendingFinalizes?.[p.vtxoTxid] &&
      !data?.pendingFinalizes?.[String(p.vtxoTxid).toLowerCase()]
  );
}

/**
 * Set a submitted position open, if its contract coin (as the indexer reports it) is still there.
 * A spent coin was refunded or closed meanwhile, and one put onchain is not a position on Arkade
 * any more. A swept coin counts: it can still be recovered. Returns true when it was set open.
 */
export function promoteSubmitted(data, pos, coin) {
  const p = data.positions?.[pos.positionId];
  if (p?.status !== "submitted" || p.vtxoTxid !== pos.vtxoTxid) return false;
  if (!coin || coin.isSpent || coin.isUnrolled) return false;
  p.status = "open";
  return true;
}

/**
 * Wrap a log function so messages matching `match` are printed once, then summarised every
 * `intervalMs` ("…repeated N times") instead of on every repeat. Other messages pass through.
 * Used for the Arkade SDK's "Esplora websocket unavailable" warning, which it repeats on every
 * socket retry while HTTP polling works fine.
 */
export function throttleRepeatedLog(log, { match, intervalMs = 30 * 60_000, now = () => Date.now() } = {}) {
  let first = true;
  let suppressed = 0;
  let lastAt = 0;
  return (...args) => {
    const text = args.map(String).join(" ");
    if (!match.test(text)) return log(...args);
    const t = now();
    if (first) {
      first = false;
      lastAt = t;
      return log(...args, "(further repeats are summarised)");
    }
    suppressed++;
    if (t - lastAt >= intervalMs) {
      log(`${text.split(";")[0]} - repeated ${suppressed} time(s) in the last ${Math.round((t - lastAt) / 60_000)} min (still on HTTP polling)`);
      suppressed = 0;
      lastAt = t;
    }
  };
}

export async function createLpServer({
  port = 3456,
  enableHttp = true,
  dataDir = DEFAULT_DATA_DIR,
  lpKeyHex,
  lpName = process.env.LP_NAME || "p2pFiat-LP",
  pairs = ["BTC-USD", "BTC-EUR"],
  spreadBps = Number(process.env.LP_SPREAD_BPS || 1),
  fundingRateBpsPerDay = Number(process.env.LP_FUNDING_BPS || 3),
  // How much a late finish of a close or roll may cost the LP (see stale-finish.js); 0 = never
  staleFinishMaxLossBps = process.env.LP_STALE_FINISH_MAX_LOSS_BPS,
  termSecs: defaultTermSecs = Number(process.env.LP_TERM_SECS || 86_400),
  offerTiers = null,
  oracleQuorum = parseNostracleQuorumEnv(),
  relays: configuredRelays = [],
  relayTopUp = false,
  publicUrl,
  publishIntervalMs = 120_000,
  logStartup = false,
  // iroh fast lane for users, relay only (see iroh-lp.mjs); the daemon turns it on unless LP_IROH=0
  enableIroh = false,
  irohRelayUrls = String(process.env.LP_IROH_RELAYS || "").split(",").map((u) => u.trim()).filter(Boolean),
  publishStatusNotes = false,
  maxNotional = Number(process.env.LP_MAX_NOTIONAL || 100),
  minNotional = Number(process.env.LP_MIN_NOTIONAL || 1),
  dynamicMinNotional = process.env.LP_DYNAMIC_MIN_NOTIONAL === "1",
  l1FeeRateSatVb = null,
  manifestV7 = ENABLE_MANIFEST_V7,
  openingFeeBps,
  exitReserveBps,
  oracleFeeSats,
  wipeoutThresholdBps,
  // v8: pay the user's watchtower, half of it by the LP, when it put the coin onchain in the time
  // both signed and a party settles it. Only once every oracle of the quorum knows v8.
  manifestV8 = process.env.MANIFEST_V8 === "1",
  // v9: offer terms during which the long side cannot leave, to an app that asks for one. Only once
  // every oracle of the quorum and the watchtower know v9.
  manifestV9 = process.env.MANIFEST_V9 === "1",
  // what it offers for those terms; by default at the market rate (see lp-locked-offers.mjs)
  lockedOffers = createLockedOffers(),
  // opt-in: Arkade charges 0.2% of a fresh coin, which the LP pays for every batch-at-open
  batchAtOpen = process.env.LP_BATCH_AT_OPEN === "1",
  // called once the LP is idle after Arkade changed its key: this server must then be started again
  onServerKeyChange = null,
} = {}) {
  const useV7Server = Boolean(manifestV7);
  const useV6Server = ENABLE_BLIND_ORACLE_V6 || useV7Server;
  /**
   * The bounty terms for the user's watchtower and its backups (`backupWatchtowers` cleans what the
   * app sent): none without a watchtower, or when `expiresAt` is unknown.
   */
  const bountyTermsFor = bountyTermsOf;
  /** The same for a new contract, or null for a v7 one: the app must know v8 and a bounty be due. */
  const newBountyTerms = (body, totalSats, times, longLock = null) => {
    // v9 always has these fields; they may say that there is no bounty
    if (longLock) return bountyTermsFor(body.watchtowerPubHex, totalSats, times, body.watchtowerBackupPubs);
    if (!manifestV8 || !(Number(body?.maxManifestVersion) >= 8)) return null;
    const terms = bountyTermsFor(body.watchtowerPubHex, totalSats, times, body.watchtowerBackupPubs);
    return terms.watchtower_bounty_sats > 0 ? terms : null;
  };
  /** v9: the lock of the long side in a contract made at `openedAt`. */
  const newLongLock = ({ side, userPubHex, openedAt, endsAt }) => ({
    longPubHex: longPubHex({ side, userPubHex, lpPubHex: lpKey.pubHex }),
    endsAt,
    delaySecs: longExitDelaySecs({ endsAt, madeAt: openedAt, exitDelaySecs: Number(exitDelaySecs) }),
  });
  /** The lock is the short side's protection: while the LP is short it does not let the user leave. */
  const refuseWhileLocked = (pos) => {
    const until = lockedUntil(pos.disputeManifest, pos.userPubHex);
    if (until) throw new RpcError(400, `this long is locked until ${new Date(until * 1000).toISOString().slice(0, 16)}Z`);
  };
  const useV5Server = ENABLE_OFFCHAIN_DISPUTE_V5 || useV6Server;
  const activeOpeningFeeBps =
    openingFeeBps !== undefined
      ? Math.min(MAX_OPENING_FEE_BPS, Math.max(0, Math.round(Number(openingFeeBps))))
      : useV7Server && process.env.LP_OPENING_FEE_BPS === undefined
        ? 10
        : DEFAULT_OPENING_FEE_BPS;
  const activeExitReserveBps =
    exitReserveBps !== undefined
      ? Math.min(MAX_EXIT_RESERVE_BPS, Math.max(0, Math.round(Number(exitReserveBps))))
      : useV7Server && process.env.LP_EXIT_RESERVE_BPS === undefined
        ? 200
        : DEFAULT_EXIT_RESERVE_BPS;
  const rawActiveOracleFee =
    oracleFeeSats !== undefined ? Math.round(Number(oracleFeeSats)) : DEFAULT_ORACLE_FEE_SATS;
  const activeOracleFeeSats =
    rawActiveOracleFee > 0 ? Math.min(MAX_ORACLE_FEE_SATS, Math.max(MIN_ORACLE_FEE_SATS, rawActiveOracleFee)) : 0;
  const activeWipeoutBps =
    wipeoutThresholdBps !== undefined
      ? Math.min(MAX_WIPEOUT_THRESHOLD_BPS, Math.max(0, Math.round(Number(wipeoutThresholdBps))))
      : DEFAULT_WIPEOUT_BPS;
  const effectiveMinNotional = async (spotPrice) => {
    const floor = Math.max(1, Number(minNotional || 1));
    if (!dynamicMinNotional) return floor;
    const rate =
      l1FeeRateSatVb !== null && l1FeeRateSatVb !== undefined
        ? Number(l1FeeRateSatVb)
        : await onchainProvider.getFeeRate().catch(() => 2);
    return Math.max(floor, computeMinNotionalFiat({ feeRateSatVb: rate, spotPrice }));
  };
  /** The same for a locked term with this opening fee: its contract must also pay a watchtower. */
  const lockedMinNotional = async (spotPrice, lockFeeBps) =>
    Math.max(
      await effectiveMinNotional(spotPrice),
      lowestPart({ longLock: true, takerSide: "short", spreadBps: lockFeeBps }, spotPrice, maxNotional)
    );
  // In use now: the configured relays plus any backups (changed in place, see topUpRelays)
  const relays = [...configuredRelays];
  const relayPool = createRelayPool({ configured: configuredRelays });
  const bootLog = (step, msg) => {
    if (logStartup) console.log(`[LP boot ${step}] ${msg}`);
  };
  const tiers = resolveOfferTiers({ offerTiers, termSecs: defaultTermSecs, fundingRateBpsPerDay, spreadBps });
  const offersLocks = manifestV9 && useV7Server;
  const store = new JsonStore(path.join(dataDir, "lp.json"), {
    lpKeyHex: null,
    quotes: {},
    positions: {},
  });
  let state = store.read();
  if (!state.lpKeyHex) {
    state.lpKeyHex = lpKeyHex || randomEvenKey().privHex;
    store.write(state);
  }
  const lpKey = keyFromHex(lpKeyHex || state.lpKeyHex);
  // Changes of the operator (lp-admin commands) win over the configuration
  tiers.splice(0, tiers.length, ...applySettings(tiers, state.settings));
  const isPaused = () => store.read().settings?.paused === true;
  /** The offers without a lock that the operator did not cancel. */
  const offeredTiers = () => {
    const { settings } = store.read();
    return tiers.filter((t) => !isOff(settings, tierId(t.termSecs)));
  };
  /** The one for this term, or the first when the LP never had one for it. Throws when it was cancelled. */
  const findTierForTerm = (reqTermSecs) => {
    const n = Number(reqTermSecs);
    const offered = offeredTiers();
    const known = tiers.some((t) => t.termSecs === n);
    const tier = known ? offered.find((t) => t.termSecs === n) : offered[0];
    if (!tier) throw new RpcError(400, "this LP does not offer this term any more");
    return tier;
  };
  /** The offers that lock the long side at the market rate, without those that the operator cancelled. */
  const offeredLocks = async ({ refresh = false } = {}) => {
    const { settings } = store.read();
    const on = (list) => list.filter((t) => !isOff(settings, lockedId(t.termSecs)));
    if (!offersLocks || !LOCKED_TERM_DAYS.some((days) => !isOff(settings, lockedId(days * 86_400)))) return [];
    return on(refresh || !lockedOffers.current().length ? await lockedOffers.refresh() : lockedOffers.current());
  };
  const refuseWhilePaused = () => {
    if (isPaused()) throw new RpcError(503, "This LP is not taking new positions at the moment");
  };

  bootLog("1/4", `Starting ${lpName} (Arkade: ${ARK_URL}, relays: ${relays.length})...`);
  const arkProvider = timeArkadeCalls(new RestArkProvider(ARK_URL));
  const indexerProvider = new RestIndexerProvider(ARK_URL);
  const onchainProvider = new ExitEsploraProvider(ESPLORA_URL);
  const info = await arkProvider.getInfo();
  saveArkInfo(dataDir, ARK_URL, info);
  setBountyNetwork(info.network || "mutinynet"); // the app does the same
  const serverXOnly = toXOnly(hex.decode(info.signerPubkey));
  const deprecatedServerPubkeys = deprecatedServerXOnlyKeys(info);
  setServerKeys(info);
  const exitDelaySecs = BigInt(info.unilateralExitDelay);
  const checkpointTapscript = CSVMultisigTapscript.decode(hex.decode(info.checkpointTapscript));

  bootLog("2/4", `Connected to Arkade (${info.network || "mutinynet"}); initializing LP wallet...`);
  const wallet = await Wallet.create({
    identity: SingleKey.fromHex(lpKey.privHex),
    arkProvider,
    indexerProvider,
    onchainProvider,
    settlementConfig: false,
    storage: {
      walletRepository: new InMemoryWalletRepository(),
      contractRepository: new InMemoryContractRepository(),
    },
  });
  // Read offchain Arkade liquidity via wallet.getVtxos() (Arkade indexer only, never L1 Esplora)
  // so a flaky/rate-limited mutinynet.com Esplora never blocks offers, health checks, or faucet.
  let lastKnownBal = null;
  async function getArkBalance() {
    const vtxos = await wallet.getVtxos();
    const bal = sumSpendableVtxos(vtxos);
    lastKnownBal = bal;
    return bal;
  }
  const SPOT_FALLBACK_MAX_AGE_MS = 30_000;
  const spotCacheUsd = createWarmCache({
    fetcher: () => fetchBtcSpot("USD"),
    ttlMs: 15_000,
    accept: hasPrice,
  });
  const spotCacheEur = createWarmCache({
    fetcher: () => fetchBtcSpot("EUR"),
    ttlMs: 15_000,
    accept: hasPrice,
  });
  async function requireSpot(currency, maxAgeMs = SPOT_FALLBACK_MAX_AGE_MS) {
    const cur = String(currency || "USD").toUpperCase();
    const cache = cur === "USD" ? spotCacheUsd : cur === "EUR" ? spotCacheEur : null;
    // Through the cache: a fresh price, else the last good one if at most `maxAgeMs` old (30 s,
    // 2 min for a close), never older.
    const spot = cache ? await cache.refreshFresh(maxAgeMs) : await fetchBtcSpot(cur);
    if (hasPrice(spot)) return spot;
    throw new RpcError(503, `no reliable BTC/${cur} price right now; try again later`);
  }
  const balanceCache = createWarmCache({ fetcher: () => getArkBalance(), ttlMs: 10_000 });
  let cachedArkAddress = "";
  let oracleWatch = null; // set once the relays are known, see createOracleWatch
  // The LP's own network use per day, in traffic.json next to lp.json (see traffic-ledger.mjs)
  const trafficLedger = createTrafficLedger({ file: path.join(dataDir, "traffic.json") });
  const getCachedArkAddress = async () => {
    if (cachedArkAddress) return cachedArkAddress;
    cachedArkAddress = await wallet.getAddress().catch(() => "");
    return cachedArkAddress;
  };
  spotCacheUsd.getNonBlocking();
  spotCacheEur.getNonBlocking();
  // While users are active, prices are also fetched in the background, not only when a quote
  // comes in: when the feeds stall at that moment (a flaky home connection), the quote then falls
  // back to a price of at most 30 s old instead of failing. A cache refetches once it is 15 s old.
  // An unused LP fetches nothing extra.
  const spotWarmer = createDemandWarmer([spotCacheUsd, spotCacheEur], {
    intervalMs: SPOT_WARM_CHECK_MS,
    idleMs: SPOT_WARM_IDLE_MS,
  });
  getCachedArkAddress();
  if (logStartup) {
    const bootBal = await getArkBalance().catch(() => ({ available: 0, settled: 0, preconfirmed: 0 }));
    balanceCache.prime(bootBal);
    const openCount = Object.values(store.read().positions || {}).filter((p) => p.status === "open").length;
    const sweptCount = Object.values(store.read().positions || {}).filter(hasSweptCoin).length;
    bootLog(
      "3/4",
      `Wallet ready (available: ${Number(bootBal.available || 0).toLocaleString()} sats, open positions: ${openCount}${sweptCount ? `, ${sweptCount} of them with a swept coin` : ""}); connecting to ${relays.length} Nostr relay(s)...`
    );
  } else {
    balanceCache.getNonBlocking();
  }
  // Exit steps of the LP's own coins; a coin's chain never changes, so each is asked once.
  const stepsOf = new Map();
  async function coinsWithSteps() {
    // those under a former server key first move (`moveLpCoinsToNewKey`)
    const coins = onScript(await wallet.getVtxos(), lpArkScript);
    const live = new Set(coins.map((c) => `${c.txid}:${c.vout}`));
    for (const key of stepsOf.keys()) if (!live.has(key)) stepsOf.delete(key);
    await Promise.all(
      coins.map(async (c) => {
        const key = `${c.txid}:${c.vout}`;
        if (!stepsOf.has(key)) {
          const steps = c.isPreconfirmed ? await chainHops(indexerProvider, [c]) : 1;
          if (steps > 0) stepsOf.set(key, steps); // 0: Arkade did not answer; ask again next time
        }
        c.steps = stepsOf.get(key) ?? null;
      })
    );
    return coins;
  }
  const lpArkScript = buildDefaultArkScript(lpKey.pubXOnly, serverXOnly, exitDelaySecs);
  const lpDefaultSettleLeaf = lpArkScript.forfeit();
  const lpDefaultLeafScript = lpDefaultSettleLeaf[1].slice(0, -1); // strip 0xc0 leaf version byte
  const lpDefaultLeafHash = tapLeafHash(lpDefaultLeafScript);

  const pendingOpen = new Map();
  // Opens written down before submitTx (`pendingOpens` in the store) and not settled yet
  const unsettledOpens = new Map(
    Object.entries(store.read().pendingOpens || {}).map(([id, r]) => [id, { lpOutpoint: r.lpOutpoint, at: r.at }])
  );
  const opensInFlight = new Set();
  // An open that was proposed but never finished must not block the LP's upkeep
  const opensInProgress = () => {
    for (const [id, p] of pendingOpen) if (!p.submitting && Date.now() - p.at > OPEN_TTL_MS) pendingOpen.delete(id);
    const recent = [...unsettledOpens].filter(([, o]) => Date.now() / 1000 - o.at < 600).map(([id]) => id);
    return new Set([...pendingOpen.keys(), ...recent]).size;
  };
  let settling = false;
  const pendingRoll = createProposals({ what: "roll" });
  const pendingClose = createProposals({ what: "close" });
  const pendingCloseL1 = createProposals({ what: "L1 close" });
  const pendingRefund = new Map();
  // Two-step close/roll/refund: after step 1 the ark tx is already submitted (its inputs are
  // locked), and only the user's checkpoint signature from step 2 lets it finalize. The LP's
  // half of that checkpoint is kept in the store, so a slow relay or an LP restart between the
  // two steps does not leave the contract coin locked in a pending tx.
  //
  // Deleting the LP's half does not unlock the coin: the submitted tx stays pending on Arkade and
  // nobody can finish it. So the half is kept while the tx may still be pending, and the user's
  // app can finish it later (a lost reply, a phone put away). Within STALE_FINISH_AFTER_MS it is
  // finished as agreed. After that a close or roll, whose amounts were priced at step 1, is only
  // finished while the price move since costs the LP at most staleFinishMaxLossBps (the user's
  // app applies its own limit for the user's side), so a late finish is no free option on the
  // price; otherwise the coin stays for the onchain exit.
  const CHECKPOINT_KEEP_MS = 7 * 86_400_000;
  const STALE_FINISH_MAX_LOSS_BPS = normalizeStaleFinishBps(staleFinishMaxLossBps);
  const readPendingCheckpoints = () => store.read().pendingCheckpoints || {};
  function dropExpiredCheckpoints(now = Date.now()) {
    const expired = Object.entries(readPendingCheckpoints())
      // one with a coin of the LP stays until that coin is back: linked-renewals.mjs needs it
      .filter(([, v]) => !v?.link && now - Number(v?.createdAt || 0) > CHECKPOINT_KEEP_MS)
      .map(([k]) => k);
    if (!expired.length) return;
    store.update((d) => {
      for (const k of expired) delete d.pendingCheckpoints?.[k];
    });
  }
  /** Throws when the LP would not finish this half-done step now; asked before both steps. */
  async function assertCheckpointFinishable(cpKey, cp, what) {
    const now = Date.now();
    const age = now - Number(cp.createdAt || 0);
    if (age > CHECKPOINT_KEEP_MS) {
      dropExpiredCheckpoints(now);
      throw new RpcError(410, `${what} checkpoint expired; please retry`);
    }
    const positionId = cp.finalizeSpec?.positionId;
    if (positionId) {
      const pos = store.read().positions?.[positionId];
      if (!pos || pos.status !== "open") {
        if (!cp.link) {
          store.update((d) => {
            delete d.pendingCheckpoints?.[cpKey];
          });
        }
        throw new RpcError(409, `the position is ${pos?.status || "unknown"}; this ${what} can no longer be finished`);
      }
    }
    if (age > STALE_FINISH_AFTER_MS && cp.priceGuard) {
      const { currency, spotUsd, userSide } = cp.priceGuard;
      const spot = await requireSpot(currency);
      const refusal = staleFinishRefusal({
        party: "lp",
        userSide,
        agreedSpot: spotUsd,
        nowSpot: spot.price,
        maxLossBps: STALE_FINISH_MAX_LOSS_BPS,
        what,
      });
      if (refusal) throw new RpcError(409, refusal);
    }
  }
  async function takePendingCheckpoint(cpKey, arkTxid, what) {
    const cp = readPendingCheckpoints()[cpKey];
    if (!cp) {
      dropExpiredCheckpoints();
      throw new RpcError(404, `unknown or expired ${what} checkpoint`);
    }
    if (String(arkTxid || "").toLowerCase() !== cp.arkTxid) {
      throw new RpcError(400, `${what} checkpoint arkTxid does not match`);
    }
    await assertCheckpointFinishable(cpKey, cp, what);
    return cp;
  }
  /**
   * Step 1 again for a tx this LP already submitted (the user's app lost the reply): the same
   * reply, from what the LP stored, without submitting anything. Null when there is none.
   * Refused when step 2 would be: the user must not sign a checkpoint the LP will not finish.
   */
  async function replayStepOne(cpKey, signedArkTx, what) {
    const cp = readPendingCheckpoints()[cpKey];
    if (!cp || cp.arkTxid !== String(signedArkTx.id).toLowerCase()) return null;
    try {
      verifyTapscriptSignatures(signedArkTx, 0, [cp.userPubHex]);
    } catch {
      throw new RpcError(400, `the user's ${what} signature is missing or invalid`);
    }
    await assertCheckpointFinishable(cpKey, cp, what);
    return { ...stepOneReply(cp), replayed: true };
  }
  /**
   * Step 1 of a two-step close/roll/refund. With a coin of the LP in it (`link`) this also has the
   * LP's signatures: the user signs last and finishes it with Arkade, see userSignsLast.
   */
  const stepOneReply = (cp) => ({
    step: "checkpoint",
    arkTxid: cp.arkTxid,
    finalArkTxB64: cp.finalArkTxB64,
    serverCkB64: cp.serverCkB64,
    ...(cp.link ? { lpCkSigHex: cp.lpCkSigHex, lpCoinCkB64: cp.lpCoinServerCkB64, lpCoinSigHex: cp.lpCoinSigHex } : {}),
  });
  /** A step that the user signed last: when Arkade has it, take over the position; else null. */
  async function settleUserSigned(cpKey, cp) {
    const r = await indexerProvider.getVtxos({ outpoints: [{ txid: cp.arkTxid, vout: 0 }] });
    if (!(r?.vtxos || []).length) return null;
    // With one of its coins on Bitcoin the renewal must get there too: see linked-renewals.mjs
    const { contract, coin } = partsOf(cp);
    if ((await Promise.all([contract.txid, coin.txid].map(isOnBitcoin))).some(Boolean)) return null;
    return applyUserSigned(cpKey, cp);
  }
  /** `onBitcoin`: what the position gets as well when the renewal went through there. */
  function applyUserSigned(cpKey, cp, onBitcoin = null) {
    if (!store.update((d) => takeOverRenewal(d, cpKey, cp, onBitcoin))) return null;
    const { positionId } = cp.finalizeSpec;
    if (!onBitcoin) cachePositionUnroll(positionId).catch(() => {});
    return store.read().positions[positionId];
  }
  /** Whether Bitcoin has this transaction; throws when that cannot be seen. */
  const isOnBitcoin = (txid) =>
    esploraFetch(`/tx/${txid}`).then(Boolean, (err) => {
      if (/not found|404/i.test(err.message)) return false;
      throw err;
    });
  function checkpointReply(finalized, refund, arkTxid, finalArkTxB64) {
    if (!refund) return finalized;
    console.log(
      `  LP refund      : ${refund.contractTxid.slice(0, 14)}... -> user ${refund.userShare}, LP ${refund.lpShare} sats (${arkTxid.slice(0, 14)}...)`
    );
    return {
      refundTxid: arkTxid,
      userRefundSats: refund.userShare,
      lpRefundSats: refund.lpShare,
      finalArkTxB64,
    };
  }
  async function finishTwoStepCheckpoint(cpKey, body, what) {
    const cp = await takePendingCheckpoint(cpKey, body.arkTxid, what);
    const userCkSigned = Transaction.fromPSBT(base64.decode(String(body.signedCkB64 || "")));
    const localCk = Transaction.fromPSBT(base64.decode(cp.ckUnsignedB64));
    if (userCkSigned.id !== localCk.id) {
      throw new RpcError(400, "signed checkpoint does not match proposed checkpoint");
    }
    try {
      verifyTapscriptSignatures(userCkSigned, 0, [cp.userPubHex]);
    } catch {
      throw new RpcError(400, "the user's checkpoint signature is missing or invalid");
    }
    const serverCk = Transaction.fromPSBT(base64.decode(cp.serverCkB64));
    attachTapscriptSig(userCkSigned, 0, lpKey.pubXOnly, hex.decode(cp.settleLeafHashHex), hex.decode(cp.lpCkSigHex));
    const finalCk = combineTapscriptSigs(userCkSigned, serverCk);
    // finalizeOrQueue persists the fully signed checkpoint first, so the LP's half can go now
    const finalized = await finalizeOrQueue(
      cp.arkTxid,
      [base64.encode(finalCk.toPSBT()), ...(cp.lpCoinCkB64 ? [cp.lpCoinCkB64] : [])],
      cp.finalizeSpec
    );
    store.update((d) => {
      delete d.pendingCheckpoints?.[cpKey];
    });
    return checkpointReply(finalized, cp.refund, cp.arkTxid, cp.finalArkTxB64);
  }
  async function submitVerifiedSingleCk({
    cpKey,
    what,
    signedArkTx,
    localArkTxB64,
    ckUnsignedB64,
    userPubHex,
    lpCkSig,
    settleLeafHash,
    twoStep,
    signedCkB64,
    finalizeSpec,
    refund = null,
    priceGuard = null,
    lpCoin = null, // the coin the LP adds (a top-up): { ckUnsignedB64, ckSignedB64, ckHash }
    link = null, // with lpCoin: { pointHex, sigHex } of the user
  }) {
    const localArkTx = Transaction.fromPSBT(base64.decode(localArkTxB64));
    const localCk = Transaction.fromPSBT(base64.decode(ckUnsignedB64));
    let userCkSigned = null;
    if (!twoStep) {
      if (!signedCkB64) throw new RpcError(400, `missing signedCkB64 for ${what}`);
      userCkSigned = Transaction.fromPSBT(base64.decode(String(signedCkB64)));
      if (userCkSigned.id !== localCk.id) {
        throw new RpcError(400, "signed checkpoint does not match proposed checkpoint");
      }
    }
    const lpCoinCk = lpCoin ? Transaction.fromPSBT(base64.decode(lpCoin.ckUnsignedB64)) : null;
    const sub = await arkProvider.submitTx(base64.encode(signedArkTx.toPSBT()), [
      ckUnsignedB64,
      ...(lpCoin ? [lpCoin.ckUnsignedB64] : []),
    ]);
    const serverCkB64 = serverCheckpointFor(sub.signedCheckpointTxs, localCk, 0);
    let serverCk;
    let lpCoinCkB64 = null;
    let lpCoinServerCkB64 = null;
    try {
      verifyFinalArkTx({
        finalArkTxB64: sub.finalArkTx,
        reportedArkTxid: sub.arkTxid,
        localArkTx,
        localCheckpoints: [localCk, ...(lpCoinCk ? [lpCoinCk] : [])],
        requiredSignersByInput: [[userPubHex, lpKey.pubHex], ...(lpCoinCk ? [[lpKey.pubHex]] : [])],
        serverXOnly,
        deprecatedServerPubkeys,
      });
      ({ serverCk } = verifyServerSignedCheckpoint({
        serverCkB64,
        localCk,
        serverXOnly,
        deprecatedServerPubkeys,
      }));
      if (lpCoinCk) {
        lpCoinServerCkB64 = serverCheckpointFor(sub.signedCheckpointTxs, lpCoinCk, 1);
        const { serverCk: signed } = verifyServerSignedCheckpoint({
          serverCkB64: lpCoinServerCkB64,
          localCk: lpCoinCk,
          serverXOnly,
          deprecatedServerPubkeys,
        });
        const mine = Transaction.fromPSBT(base64.decode(lpCoin.ckSignedB64));
        lpCoinCkB64 = base64.encode(combineTapscriptSigs(mine, signed).toPSBT());
      }
    } catch (err) {
      throw new RpcError(502, `Arkade ${what} verification failed: ${err?.message || err}`);
    }
    const specWithFinal = {
      ...finalizeSpec,
      patch: { ...(finalizeSpec.patch || {}), finalArkTxB64: sub.finalArkTx },
    };
    if (twoStep) {
      dropExpiredCheckpoints();
      const cp = {
        arkTxid: String(sub.arkTxid).toLowerCase(),
        finalArkTxB64: sub.finalArkTx,
        serverCkB64,
        ckUnsignedB64,
        ...(lpCoinCkB64
          ? { lpCoinCkB64, lpCoinServerCkB64, link, lpCoinSigHex: hex.encode(adaptorSign(lpKey, lpCoin.ckHash, link.pointHex)) }
          : {}),
        lpCkSigHex: hex.encode(lpCkSig),
        settleLeafHashHex: hex.encode(settleLeafHash),
        userPubHex,
        finalizeSpec: specWithFinal,
        refund,
        priceGuard,
        createdAt: Date.now(),
      };
      store.update((d) => {
        d.pendingCheckpoints = d.pendingCheckpoints || {};
        d.pendingCheckpoints[cpKey] = cp;
      });
      return stepOneReply(cp);
    }
    attachTapscriptSig(userCkSigned, 0, lpKey.pubXOnly, settleLeafHash, lpCkSig);
    const finalCk = combineTapscriptSigs(userCkSigned, serverCk);
    const finalized = await finalizeOrQueue(
      sub.arkTxid,
      [base64.encode(finalCk.toPSBT()), ...(lpCoinCkB64 ? [lpCoinCkB64] : [])],
      specWithFinal
    );
    return checkpointReply(finalized, refund, sub.arkTxid, sub.finalArkTx);
  }
  // Contract coins being renewed through a batch: renewId -> { pos, treeKey, ... }
  const renewals = new Map();
  // Positions being opened in a batch (strict open): openId -> { position, treeKey, ... }
  const strictOpens = new Map();
  // LP coins picked for a strict open that is still being proposed
  const strictHolds = new Set();
  /** A coin the indexer reports as live, with the value and (when it says) the script claimed. */
  const usableCoin = (coin, rec) =>
    Boolean(coin) &&
    !coin.isSpent &&
    !coin.isSwept &&
    !coin.isUnrolled &&
    (secsLeft(coin) ?? 1) > 0 &&
    Number(coin.value) === Number(rec.value) &&
    (!coin.script || String(coin.script).toLowerCase() === hex.encode(extraCoinInput(rec).witnessUtxo.script));
  const RENEW_PROPOSAL_MS = 60_000;
  const MAX_RENEW_PROPOSALS = 50;
  const reservedLpOutpoints = () =>
    new Set([
      ...[...pendingOpen.values()].map((p) => p.lpOutpoint),
      ...[...unsettledOpens.values()].map((o) => o.lpOutpoint),
      ...pendingRoll.values().map((r) => r.lpCoin?.outpoint).filter(Boolean),
      ...[...renewals.values()].map((r) => r.lpFeeOutpoint).filter(Boolean),
      ...[...strictOpens.values()].map((o) => o.lpOutpoint),
      ...strictHolds,
    ]);
  /** The LP's coin for a contract of `coinTerm`, as an input of an Arkade transaction. */
  async function pickLpInput(sats, coinTerm, choose = chooseCoin) {
    if (settling) throw new RpcError(503, "LP is renewing its coins; try again in a minute");
    const allCoins = await coinsWithSteps();
    if (settling) throw new RpcError(503, "LP is renewing its coins; try again in a minute");
    // a coin promised to another open/renewal in progress is taken only when there is no other
    opensInProgress(); // drop what expired
    const promised = reservedLpOutpoints();
    const free = allCoins.filter((c) => !promised.has(`${c.txid}:${c.vout}`));
    const coin = choose(free, sats, coinTerm) || choose(allCoins, sats, coinTerm);
    if (!coin) throw new RpcError(503, `LP lacks a VTXO >= ${sats} sats`);
    // The contract coin expires with the oldest of both coins
    if (!outlivesTerm(coin, coinTerm)) {
      compactLpVtxos().catch(() => {});
      throw new RpcError(503, "LP is renewing its coins; try again in a few minutes");
    }
    return {
      coin,
      input: {
        txid: coin.txid,
        vout: coin.vout,
        value: Number(coin.value),
        tapLeafScript: lpDefaultSettleLeaf,
        tapTree: lpArkScript.encode(),
      },
    };
  }
  // A top-up that the user leaves half done keeps a coin of the LP locked: not more than this many.
  // Also once the user left with the old contract through Bitcoin: the coin is still locked then.
  const MAX_HALF_DONE_TOP_UPS = 2;
  const submittingTopUps = new Set(); // on their way to Arkade, so not in the store yet
  const refuseManyTopUps = () => {
    dropExpiredCheckpoints();
    const halfDone = Object.entries(readPendingCheckpoints()).filter(([, c]) => c.lpCoinCkB64);
    if (new Set([...halfDone.map(([k]) => k), ...submittingTopUps]).size >= MAX_HALF_DONE_TOP_UPS) {
      throw new RpcError(503, "other renewals with this LP are not finished yet; close and open again instead");
    }
  };
  const isRenewing = (positionId) =>
    [...renewals.values()].some((r) => r.started && r.pos.positionId === positionId);
  const refuseWhileExiting = (positionId) => {
    const stage = store.read().positions[positionId]?.forcedExit?.stage;
    if (["unrolling", "waiting", "signed"].includes(stage)) {
      throw new RpcError(409, "the LP is exiting this position onchain; it can still be closed until that has finished");
    }
  };
  const refuseWhileRenewing = (positionId) => {
    if (isRenewing(positionId)) throw new RpcError(409, "the position is being renewed; try again in a few minutes");
  };
  const deferred = () => {
    const d = {};
    d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject }));
    d.promise.catch(() => {}); // may reject before anyone waits for it
    return d;
  };
  const within = (promise, ms, what) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new RpcError(504, `${what} took too long`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
  };
  let latestOfferEvents = {};
  const sentOffers = new Map(); // d tag -> { pair, currency, at, until } of each offer event since the start; `until`: when the last offer expires
  let offersVersion = 0; // goes up when the operator changes what is offered

  /**
   * What was taken of the operator's orders: every position made from one, and every opening that the
   * user signed. Not the proposals: an app asks for one while its user is still looking.
   */
  function takenOfOrders(data, except = "") {
    const taken = new Map(); // an opening can be in two of these for a moment: by its id it counts once
    for (const o of strictOpens.values()) if (o.started) taken.set(o.position.positionId, o.position);
    for (const [id, rec] of Object.entries(data.pendingOpens || {})) taken.set(id, rec.position);
    for (const p of Object.values(data.positions || {})) taken.set(p.positionId, p);
    taken.delete(except);
    return [...taken.values()].filter((t) => t?.orderId);
  }
  const ORDER_GONE = "this order is gone: it was taken, cancelled or has ended";
  /** Right before the LP signs for a part of an order: is that part still there, and the order not over? */
  function refuseIfTaken({ orderId, notional }, positionId) {
    if (!orderId) return;
    const data = store.read();
    const order = (data.orders || []).find((o) => o.id === orderId);
    if (!order || hasEnded(order, Math.floor(Date.now() / 1000)) || leftOf(order, takenOfOrders(data, positionId)) < notional) throw new RpcError(410, ORDER_GONE);
  }
  /** The operator's orders with what is left of each (see orderNow). */
  async function ordersNow(spotOf) {
    const data = store.read();
    const taken = takenOfOrders(data);
    const nowSecs = Math.floor(Date.now() / 1000);
    return Promise.all(
      (data.orders || []).map(async (order) => {
        const spotPrice = spotOf(order.currency);
        const lowest = spotPrice > 0 ? await lockedMinNotional(spotPrice, order.lockFeeBps) : 0;
        return { order, ...orderNow(order, { taken, lowest, maxNotional, nowSecs }) };
      })
    );
  }
  const warmSpot = (currency) => {
    const s = (currency === "EUR" ? spotCacheEur : spotCacheUsd).getNonBlocking();
    return hasPrice(s) ? s.price : 0;
  };
  /** The operator's order for this quote, when it can (still) be taken like that; throws otherwise. */
  async function takeableOrder({ orderId, side, currency, termSecs, notional }, spotPrice) {
    const found = (await ordersNow(() => spotPrice)).find((o) => o.order.id === orderId);
    if (!found || !["open", "too small"].includes(found.state)) throw new RpcError(410, ORDER_GONE);
    const { order, min, max } = found;
    if (offeredOrder(order, found).takerSide !== side || order.currency !== currency || order.termSecs !== termSecs) throw new RpcError(400, "this is not what the order offers");
    if (found.state !== "open" || notional < min || notional > max) throw new RpcError(400, `this order can now be taken for ${min} to ${max} ${currency}`);
    return order;
  }
  let actualPort = enableHttp ? port : 0;

  // A slow or failing Arkade call must not stop the offers: publish with the last
  // known balance and say so, instead of silently publishing nothing.
  async function balanceForOffer() {
    try {
      return await getArkBalance();
    } catch (err) {
      if (lastKnownBal) {
        console.warn(`[LP offers] balance unavailable (${err?.message || err}); using last known balance`);
        return lastKnownBal;
      }
      throw new Error(`balance unavailable: ${err?.message || err}`);
    }
  }

  /** The time of a new event for `dTag`: relays and apps keep the newest, by the second. */
  const newerThanLast = (dTag) => {
    const sent = sentOffers.get(dTag) || { at: 0, until: 0 };
    sent.at = Math.max(Math.floor(Date.now() / 1000), sent.at + 1);
    sentOffers.set(dTag, sent);
    return sent.at;
  };
  /** Publish again after the operator changed what is offered. */
  const offersChanged = () => {
    offersVersion++;
    buildAndPublishOffer().catch((err) => console.warn(`[LP offers] publish failed: ${err?.message || err}`));
  };

  async function buildAndPublishOffer() {
    const version = offersVersion;
    // paused: the last offers expire by themselves
    if (isPaused()) return { event: null, events: [], relayResult: { okRelays: [], failedRelays: [] }, paused: true };
    const [spotUsd, spotEur, bal] = await Promise.all([
      spotCacheUsd.refreshFresh(SPOT_FALLBACK_MAX_AGE_MS),
      spotCacheEur.refreshFresh(SPOT_FALLBACK_MAX_AGE_MS),
      balanceForOffer(),
    ]);
    const spotsByCur = {
      ...(hasPrice(spotUsd) ? { USD: spotUsd.price } : {}),
      ...(hasPrice(spotEur) ? { EUR: spotEur.price } : {}),
    };
    if (Object.keys(spotsByCur).length === 0) throw new Error("no reliable BTC price; not publishing offers");
    const endpointUrl = enableHttp ? publicUrl || `http://127.0.0.1:${actualPort}` : "";
    const transports = [];
    if (enableHttp) transports.push("http");
    if (relays.length > 0) transports.push("nostr-nip17");
    const irohRoute = irohServer?.route() || null;
    if (irohRoute) transports.push("iroh");

    const events = [];
    const okRelaySet = new Set();
    const failedRelays = [];
    const liveNip17Relays =
      nip17Peer?.getConnectedRelays?.().length > 0 ? nip17Peer.getConnectedRelays() : relays;
    const offerTtlSecs = Math.max(300, Math.ceil((publishIntervalMs / 1000) * 2.5));

    const minUsdOffer = await effectiveMinNotional(spotsByCur.USD || spotsByCur.EUR || 0);
    const lockedTerms = await offeredLocks({ refresh: true });
    const orders = offersLocks ? (await ordersNow((cur) => spotsByCur[cur])).filter((o) => o.state === "open") : [];
    const latest = {};
    const round = new Map(); // d tag -> { pair, currency }
    for (const pair of pairs) {
      const currency = pair.includes("-") ? pair.split("-")[1].toUpperCase() : "USD";
      const spotPrice = spotsByCur[currency];
      if (!spotPrice) continue;
      // the rail names the network, so wallets on another network do not show this offer
      const rail = `arkade-${String(info.network || "mutinynet").toLowerCase()}`;
      for (const tier of offeredTiers()) {
        const s = tier.spreadBps;
        const bidPrice = Math.round(spotPrice * (1 - s / 10_000));
        const askPrice = Math.round(spotPrice * (1 + s / 10_000));
        const dTag = `p2pfiat:v1:${pair}:${rail}${tier.termSecs === 86_400 ? "" : `:${tier.termSecs}s`}`;
        round.set(dTag, { pair, currency });
        const event = createSignedOfferEvent(
          lpKey,
          {
            lpName,
            pair,
            currency,
            rail,
            dTag,
            spotPrice,
            spotUsd: spotPrice,
            bidPrice,
            askPrice,
            bidUsd: bidPrice,
            askUsd: askPrice,
            spreadBps: s,
            fundingRateBpsPerDay: tier.fundingRateBpsPerDay,
            termSecs: tier.termSecs,
            minNotionalUsd: dynamicMinNotional ? await effectiveMinNotional(spotPrice) : minUsdOffer,
            maxNotionalUsd: maxNotional,
            manifestV7: useV7Server,
            ...(useV7Server
              ? {
                  openingFeeBps: activeOpeningFeeBps,
                  exitReserveBps: activeExitReserveBps,
                  oracleFeeSats: activeOracleFeeSats,
                  wipeoutThresholdBps: activeWipeoutBps,
                }
              : {}),
            availableLiquiditySats: Number(bal.available || 0),
            endpointUrl,
            transports,
            nip17Relays: liveNip17Relays,
            ...(irohRoute ? { iroh: irohRoute } : {}),
            oracleQuorum,
          },
          { ttlSecs: offerTtlSecs, createdAt: newerThanLast(dTag) }
        );
        latest[pair] ??= event;
        latest[`${pair}:${tier.termSecs}`] = event;
        events.push(event);
      }
      // What locks the long side goes out as the order of any user does: the terms in one event, the
      // operator's own orders in a second one
      // one minimum for all locked terms: that of the lowest opening fee, which is the highest
      const range = lockedTerms.length ? { min: await lockedMinNotional(spotPrice, Math.min(...lockedTerms.map((t) => t.lockFeeBps))), max: maxNotional } : null;
      const slots = {
        locked: range && range.min <= range.max ? lockedTerms.flatMap((t) => offeredTerm(t, lpKey.pubHex, range)) : [],
        orders: orders.filter((o) => o.order.currency === currency).map((o) => offeredOrder(o.order, o)),
      };
      for (const [i, [name, list]] of Object.entries(slots).entries()) {
        if (!list.length) continue;
        const shared = { pair, network: rail.slice("arkade-".length), spotPrice, oracleQuorum, arkPubkey: lpKey.pubHex, nip17Relays: [...liveNip17Relays], slot: i + 1 };
        const dTag = `p2pfiat:v1:${pair}:${rail}:orders${i ? `:${i + 1}` : ""}`;
        round.set(dTag, { pair, currency, shared });
        const event = buildOrdersEvent(lpKey, { ...shared, orders: list, availableLiquiditySats: Number(bal.available || 0), ttlSecs: offerTtlSecs, createdAt: newerThanLast(dTag) });
        latest[pair] ??= event;
        latest[`${pair}:${name}`] = event;
        events.push(event);
      }
    }
    // the operator changed something while this was made: make it again
    if (version !== offersVersion) return buildAndPublishOffer();
    latestOfferEvents = latest;
    // What is no longer offered is replaced by an event that says so. In every round, as long as the last
    // offer could live: a relay may miss one.
    const nowSecs = Math.floor(Date.now() / 1000);
    for (const [dTag, sent] of sentOffers) {
      if (round.has(dTag) || nowSecs >= sent.until || !spotsByCur[sent.currency]) continue;
      if (sent.shared) {
        events.push(buildOrdersEvent(lpKey, { ...sent.shared, spotPrice: spotsByCur[sent.currency], ttlSecs: offerTtlSecs, createdAt: newerThanLast(dTag) }));
        continue;
      }
      const gone = { cancelled: true, lpName, pair: sent.pair, currency: sent.currency, rail: dTag.split(":")[3], dTag, spotPrice: spotsByCur[sent.currency], oracleQuorum };
      events.push(createSignedOfferEvent(lpKey, gone, { ttlSecs: offerTtlSecs, createdAt: newerThanLast(dTag) }));
    }
    for (const [dTag, of] of round) Object.assign(sentOffers.get(dTag), of, { until: sentOffers.get(dTag).at + offerTtlSecs });
    if (!events.length) return { event: null, events, relayResult: { okRelays: [], failedRelays: [] }, nothingOffered: true };
    if (relays.length > 0 && events.length > 0) {
      const res = nip17Peer
        ? await nip17Peer.publishEvents(events, { relays })
        : await publishEventsToRelays(events, relays);
      for (const r of res.okRelays) okRelaySet.add(r);
      failedRelays.push(...res.failedRelays);
    }
    if (relayTopUp) topUpRelays(okRelaySet);
    return {
      event: events[0] || null,
      events,
      relayResult: { okRelays: [...okRelaySet], failedRelays },
    };
  }

  // A relay works when it accepted an offer of this round. With fewer than five, backups join
  // from the next round on; one that accepted offers is also listened on for NIP-17 requests.
  function topUpRelays(okRelays) {
    for (const u of relays) relayPool.report(u, okRelays.has(u));
    const { added, removed } = relayPool.topUp();
    const urls = relayPool.urls();
    relays.splice(0, relays.length, ...urls);
    nip17Peer?.ensureRelays(relayPool.workingBackups()).catch(() => {});
    if (added.length) {
      console.log(`  LP relays      : only ${relayPool.workingCount()} accept offers; trying backup ${added.join(", ")}`);
    }
    if (removed.length) console.log(`  LP relays      : dropped backup ${removed.join(", ")} (did not accept offers)`);
  }

  // -- Arkade two-step submit/finalize --------------------------------------------
  // submitTx locks the inputs; only finalizeTx (with every signed checkpoint) creates the
  // outputs. If finalize fails, both parties' coins stay locked in a pending tx. So the signed
  // checkpoints are persisted right after submitTx, the position change is applied only once
  // finalize succeeds, and a background loop keeps retrying (also after a restart).
  async function finalizeOrQueue(arkTxid, checkpoints, { kind, positionId, patch }) {
    store.update((d) => queuePendingFinalize(d, arkTxid, { kind, positionId, checkpoints, patch }));
    // written down with every signature: finished from here on also when the user's app is gone
    rpcProgress.getStore()?.("committed");
    let lastErr = null;
    for (const waitMs of [0, 1_000, 3_000]) {
      if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
      try {
        await arkProvider.finalizeTx(arkTxid, checkpoints);
        return applyFinalized(arkTxid);
      } catch (err) {
        lastErr = err;
      }
    }
    const msg = lastErr?.message || String(lastErr);
    store.update((d) => {
      const rec = d.pendingFinalizes?.[arkTxid];
      if (rec) Object.assign(rec, { attempts: 3, lastError: msg });
    });
    console.warn(`  LP ${kind}: finalizeTx failed for ${arkTxid.slice(0, 14)}... (${msg}); retrying in the background`);
    throw new RpcError(503, `Arkade finalize pending for ${arkTxid} (${msg}); the LP keeps retrying`);
  }

  function dropPendingOpen(positionId) {
    store.update((d) => void delete d.pendingOpens?.[positionId]);
    unsettledOpens.delete(positionId);
  }

  const submitOpen = (rec) => arkProvider.submitTx(rec.arkTxB64, [rec.userCkUnsignedB64, rec.lpCkUnsignedB64]);

  /** Arkade signed the open: check what it returned, keep the position and finalize it. */
  async function completeOpen(positionId, rec, sub) {
    const tx = (b64) => Transaction.fromPSBT(base64.decode(b64));
    const localUserCk = tx(rec.userCkUnsignedB64);
    const localLpCk = tx(rec.lpCkUnsignedB64);
    let serverCk0;
    let serverCk1;
    try {
      verifyFinalArkTx({
        finalArkTxB64: sub.finalArkTx,
        reportedArkTxid: sub.arkTxid,
        localArkTx: tx(rec.arkTxB64),
        localCheckpoints: [localUserCk, localLpCk],
        requiredSignersByInput: [[rec.position.userPubHex], [lpKey.pubHex]],
        serverXOnly,
        deprecatedServerPubkeys,
      });
      ({ serverCk: serverCk0 } = verifyServerSignedCheckpoint({
        serverCkB64: serverCheckpointFor(sub.signedCheckpointTxs, localUserCk, 0),
        localCk: localUserCk,
        serverXOnly,
        deprecatedServerPubkeys,
      }));
      ({ serverCk: serverCk1 } = verifyServerSignedCheckpoint({
        serverCkB64: serverCheckpointFor(sub.signedCheckpointTxs, localLpCk, 1),
        localCk: localLpCk,
        serverXOnly,
        deprecatedServerPubkeys,
      }));
    } catch (err) {
      dropPendingOpen(positionId); // the LP does not sign this: the app can still recover the coin
      throw new RpcError(502, `Arkade open verification failed: ${err?.message || err}`);
    }

    const position = { ...rec.position, finalArkTxB64: sub.finalArkTx };
    const checkpoints = [
      base64.encode(combineTapscriptSigs(tx(rec.userCkSignedB64), serverCk0).toPSBT()),
      base64.encode(combineTapscriptSigs(tx(rec.lpCkSignedB64), serverCk1).toPSBT()),
    ];
    const finalize = { kind: "open", positionId, checkpoints, patch: { status: "open" } };
    // Persist right after submitTx (as "submitted", with the signed checkpoints), so the
    // position is never lost and never reported as open before Arkade has finalized it.
    const finished = store.update((d) => {
      delete d.pendingOpens?.[positionId];
      const there = d.positions[positionId];
      // finished meanwhile through finalize/recover: do not set it back
      if (there && there.status !== "submitted") return there;
      d.positions[positionId] = position;
      queuePendingFinalize(d, sub.arkTxid, finalize);
      return null;
    });
    unsettledOpens.delete(positionId);
    if (finished) return finished;
    const opened = await finalizeOrQueue(sub.arkTxid, checkpoints, finalize);
    Object.assign(position, opened || { status: "open" });
    console.log(
      `  LP open        : ${positionId} (${position.currency} ${position.notional}, ${position.totalCollateralSats} sats, vtxo ${sub.arkTxid.slice(0, 14)}…)`
    );
    return position;
  }

  // An open whose submitTx gave no answer: the LP restarted while it was out, or the call failed
  // after Arkade may have taken it. Only the first is submitted again: in the second the user's app
  // was told that it failed.
  async function settleOpen(positionId, rec) {
    if (opensInFlight.has(positionId)) return;
    opensInFlight.add(positionId);
    try {
      const [txid, v] = String(rec.lpOutpoint).split(":");
      const lpOutpoint = { txid, vout: Number(v) };
      const r = await indexerProvider.getVtxos({ outpoints: [{ txid: rec.arkTxid, vout: 0 }, lpOutpoint] });
      const coins = r?.vtxos || [];
      const age = Date.now() / 1000 - rec.at;
      if (coins.some((c) => c.txid === rec.arkTxid && Number(c.vout) === 0)) {
        store.update((d) => adoptPendingOpen(d, rec.arkTxid));
        unsettledOpens.delete(positionId);
        cachePositionUnroll(positionId).catch(() => {});
        console.log(`  LP open        : ${positionId} is final on Arkade`);
        return;
      }
      const coin = coins.find((c) => c.txid === txid && Number(c.vout) === lpOutpoint.vout);
      if (!coin) return; // next time
      if (!coin.isSpent) {
        if (age > OPEN_RESUBMIT_SECS) {
          dropPendingOpen(positionId);
          console.log(`  LP open        : ${positionId} was never opened (Arkade did not take it)`);
        } else if (!rec.submitError) {
          console.log(`  LP open        : ${positionId} submitting again (no answer from Arkade before a restart)`);
          try {
            await completeOpen(positionId, rec, await submitOpen(rec));
          } catch (err) {
            noteSubmitError(positionId, err);
            throw err;
          }
        }
        return;
      }
      const heldBy = String(coin.arkTxId || "").toLowerCase();
      if (coin.settledBy || (heldBy ? heldBy !== rec.arkTxid : coin.isSwept || coin.isUnrolled)) {
        dropPendingOpen(positionId); // the LP's coin went elsewhere: this open cannot happen
        console.log(`  LP open        : ${positionId} was never opened (its coin was spent otherwise)`);
        return;
      }
      // Arkade holds it as pending: fetch what it signed, with a proof over the LP's coin
      const intent = await wallet.makeGetPendingTxIntentSignature([
        { ...coin, forfeitTapLeafScript: lpDefaultSettleLeaf, proofTapLeafScript: lpDefaultSettleLeaf, tapTree: lpArkScript.encode() },
      ]);
      const pend = ((await arkProvider.getPendingTxs(intent)) || []).find((p) => String(p.arkTxid).toLowerCase() === rec.arkTxid);
      if (pend) {
        console.log(`  LP open        : ${positionId} finishing the transaction Arkade holds as pending`);
        await completeOpen(positionId, rec, pend);
      } else if (age > OPEN_PENDING_KEEP_SECS) {
        dropPendingOpen(positionId);
        console.log(`  LP open        : ${positionId} given up (Arkade no longer has its transaction)`);
      }
    } catch (err) {
      console.warn(`  LP open        : ${positionId} not settled yet (${err?.message || err})`);
    } finally {
      opensInFlight.delete(positionId);
    }
  }

  function noteSubmitError(positionId, err) {
    store.update((d) => {
      const r = d.pendingOpens?.[positionId];
      if (r) r.submitError = String(err?.message || err);
    });
  }

  async function cachePositionUnroll(positionId) {
    if (!positionId) return null;
    const pos = store.read().positions?.[positionId];
    if (!pos || pos.status !== "open" || !pos.vtxoTxid) return null;
    if (pos.unrollCache?.txid === pos.vtxoTxid && pos.unrollCache?.chain?.length) return pos.unrollCache;
    const entry = await fetchUnrollCacheEntry(indexerProvider, pos.vtxoTxid, Number(pos.vtxoVout || 0)).catch(
      () => null
    );
    if (!entry) return null;
    store.update((d) => {
      const cur = d.positions?.[positionId];
      if (cur && cur.status === "open" && cur.vtxoTxid === entry.txid) {
        cur.unrollCache = entry;
      }
    });
    return entry;
  }

  /** Apply a finalized tx's position change and drop its pending record; returns the position. */
  function applyFinalized(arkTxid) {
    const rec = store.read().pendingFinalizes?.[arkTxid];
    const pos = store.update((d) => applyPendingFinalize(d, arkTxid));
    if (rec && ["open", "open-strict", "roll", "renew"].includes(rec.kind) && rec.positionId) {
      cachePositionUnroll(rec.positionId).catch(() => {});
    }
    return pos;
  }

  /** A contract of an open position is closed, not refunded. */
  function refuseOpenContract(contractTxid) {
    const live = Object.values(store.read().positions || {}).find(
      (p) => String(p.vtxoTxid || "").toLowerCase() === contractTxid && p.status === "open"
    );
    if (live) throw new RpcError(400, `contract belongs to open position ${live.positionId}; use close`);
  }

  let finalizeRetryBusy = false;
  async function retryPendingFinalizes() {
    if (finalizeRetryBusy) return;
    finalizeRetryBusy = true;
    try {
      // The file is megabytes and this runs every 30 s: read it again only after a change
      let data = store.read();
      for (const [positionId, rec] of Object.entries(data.pendingOpens || {})) await settleOpen(positionId, rec);
      data = store.read();
      // finished by the user's app, which did not get to say so
      for (const [cpKey, cp] of Object.entries(data.pendingCheckpoints || {}).filter(([, c]) => c.link)) {
        const pos = await settleUserSigned(cpKey, cp).catch(() => null);
        if (pos) console.log(`  LP roll: ${cp.arkTxid.slice(0, 14)}... was finished by the user (${pos.positionId})`);
      }
      data = store.read();
      const pending = Object.entries(data.pendingFinalizes || {});
      for (const [arkTxid, rec] of pending) {
        if (rec.kind === "renew") {
          await settleRenewal(arkTxid, rec);
          continue;
        }
        if (rec.kind === "open-strict") {
          await settleStrictOpen(arkTxid, rec);
          continue;
        }
        try {
          await arkProvider.finalizeTx(arkTxid, rec.checkpoints);
          applyFinalized(arkTxid);
          console.log(`  LP ${rec.kind}: finalized ${arkTxid.slice(0, 14)}... on retry (${rec.positionId})`);
          continue;
        } catch (err) {
          // finalized meanwhile? then its first output exists on Arkade
          try {
            const r = await indexerProvider.getVtxos({ outpoints: [{ txid: arkTxid, vout: 0 }] });
            if ((r?.vtxos || []).length > 0) {
              applyFinalized(arkTxid);
              console.log(`  LP ${rec.kind}: ${arkTxid.slice(0, 14)}... is final on Arkade (${rec.positionId})`);
              continue;
            }
          } catch {}
          const msg = err?.message || String(err);
          store.update((d) => {
            const r = d.pendingFinalizes?.[arkTxid];
            if (!r) return;
            if (r.lastError !== msg) {
              console.warn(`  LP ${rec.kind}: finalize retry for ${arkTxid.slice(0, 14)}... failed: ${msg}`);
            }
            Object.assign(r, { attempts: Number(r.attempts || 0) + 1, lastError: msg });
          });
        }
      }
      if (pending.length > 0) data = store.read();
      const orphans = findOrphanSubmittedPositions(data);
      for (const pos of orphans) {
        try {
          const r = await indexerProvider.getVtxos({
            outpoints: [{ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }],
          });
          const coin = (r?.vtxos || [])[0];
          if (coin && store.update((d) => promoteSubmitted(d, pos, coin))) {
            console.log(
              `  LP recover     : promoted submitted position ${pos.positionId} (${pos.vtxoTxid.slice(0, 14)}...) to open (found on Arkade)`
            );
            cachePositionUnroll(pos.positionId).catch(() => {});
          }
        } catch {}
      }
      if (orphans.length > 0) data = store.read();
      const needCache = Object.values(data.positions || {}).filter(
        (p) => p?.status === "open" && p.vtxoTxid && (!p.unrollCache || p.unrollCache.txid !== p.vtxoTxid)
      );
      for (const pos of needCache.slice(0, 4)) {
        await cachePositionUnroll(pos.positionId).catch(() => {});
      }
    } finally {
      finalizeRetryBusy = false;
    }
  }

  // A strict open whose batch outcome is not known yet: the batch either made the contract coin,
  // or the user's coin is still unspent long after it, and the open never happened.
  async function settleStrictOpen(txid, rec) {
    if ([...strictOpens.values()].some((o) => o.position.positionId === rec.positionId)) return;
    try {
      const pos = store.read().positions[rec.positionId];
      const [t, v] = String(pos?.userInputOutpoint || ":").split(":");
      const r = await indexerProvider.getVtxos({
        outpoints: [{ txid, vout: 0 }, ...(t ? [{ txid: t, vout: Number(v) }] : [])],
      });
      const coins = r?.vtxos || [];
      if (coins.some((c) => c.txid === txid && Number(c.vout) === 0)) {
        applyFinalized(txid);
        console.log(`  LP open strict : ${rec.positionId} is open (${txid.slice(0, 14)}...)`);
      } else if (Date.now() / 1000 - rec.at > 900 && coins.some((c) => c.txid === t && Number(c.vout) === Number(v) && !c.isSpent)) {
        store.update((d) => {
          dropPendingFinalize(d, txid);
          if (d.positions[rec.positionId]?.status === "submitted") delete d.positions[rec.positionId];
        });
        console.log(`  LP open strict : ${rec.positionId} was never opened (the batch did not happen)`);
      }
    } catch {} // next time
  }

  // A renewal whose outcome is not known yet (the event stream or the LP stopped at the wrong
  // moment): the batch either created the new coin or left the old one as it was.
  async function settleRenewal(txid, rec) {
    if (isRenewing(rec.positionId)) return;
    try {
      const r = await indexerProvider.getVtxos({ outpoints: [{ txid, vout: 0 }, { txid: rec.patch.prevVtxoTxid, vout: 0 }] });
      const coins = r?.vtxos || [];
      if (coins.some((v) => v.txid === txid)) {
        applyFinalized(txid);
        console.log(`  LP renew       : ${rec.positionId} is renewed (${txid.slice(0, 14)}...)`);
      } else if (Date.now() / 1000 - rec.at > 900 && coins.some((v) => v.txid === rec.patch.prevVtxoTxid && !v.isSpent)) {
        store.update((d) => dropPendingFinalize(d, txid));
      }
    } catch {} // next time
  }

  /** The dispute manifest of a new position's coin `txid`: the terms of its quote. */
  function openManifestFor({ positionId, txid, quote, userPubHex, contractScript, disputeClosure, posQuorum, openedAt, endsAt, useV5, useV6, useV7, watchtowerBounty = null, longLock = null }) {
    const cur = (quote.currency || "USD").toUpperCase();
    const userArkScript = buildDefaultArkScript(hex.decode(userPubHex), serverXOnly, exitDelaySecs);
    return buildDisputeManifest({
          contractId: positionId,
          txid,
          currency: cur,
          side: quote.side || "short",
          totalSats: quote.totalCollateralSats,
          notional: quote.notional ?? quote.notionalUsd,
          openedAt,
          fundingBps: quote.fundingRateBpsPerDay,
          userPubHex,
          lpKey,
          contractScript,
          disputeClosure,
          endsAt,
          ...(useV5
            ? {
                userArkScriptHex: hex.encode(userArkScript.pkScript),
                lpArkScriptHex: hex.encode(lpArkScript.pkScript),
                arkServerPubkeyHex: hex.encode(serverXOnly),
              }
            : {}),
          ...(useV6 ? { earlyExitFeeBps: quote.longLock || (useV7 && Number(quote.openingFeeBps || 0) > 0) ? 0 : EARLY_EXIT_FEE_BPS } : {}),
          ...(useV7
            ? {
                openingFeeBps: Number(quote.openingFeeBps ?? activeOpeningFeeBps),
                feePayerRole: quote.feePayerRole || "user",
                exitReserveSats: Number(quote.exitReserveSats || 0),
                oracleFeeSats: Number(quote.oracleFeeSats ?? activeOracleFeeSats),
                oraclePayoutScripts:
                  Number(quote.oracleFeeSats ?? activeOracleFeeSats) > 0
                    ? defaultOraclePayoutScripts(
                        (posQuorum?.oracles || []).map((o) => o.pubkey),
                        serverXOnly,
                        exitDelaySecs
                      )
                    : [],
                wipeoutThresholdBps: Number(quote.wipeoutThresholdBps ?? activeWipeoutBps),
                watchtowerBounty,
                longExitDelaySecs: longLock?.delaySecs,
              }
            : {}),
        });
  }

  /** What this LP makes contracts and papers with (see contract-papers.js). */
  const papersContext = () => ({
    lpKey,
    serverXOnly,
    exitDelaySecs,
    quorum: oracleQuorum,
    defaults: {
      fundingBps: (side) => (side === "long" ? -fundingRateBpsPerDay : fundingRateBpsPerDay),
      termSecs: tiers[0].termSecs,
      earlyExitFeeBps: EARLY_EXIT_FEE_BPS,
      wipeoutThresholdBps: DEFAULT_WIPEOUT_BPS,
    },
  });
  /** The contract the next coin of `pos` gets. */
  const renewedContract = (pos) => orRefuse(() => nextContract(pos, papersContext()));
  /** The dispute manifest and exit suite of a position's renewed coin. */
  const renewedPapers = (pos, txid, watchtowerPubHex, coinExpiresAt = null, watchtowerBackupPubs = []) =>
    orRefuse(() => nextPapers(pos, txid, { watchtowerPubHex, watchtowerBackupPubs, coinExpiresAt }, papersContext()));

  // Transport-agnostic LP RPC dispatcher (shared by HTTP and NIP-17 encrypted DMs)
  // the running request's progress report, for a sender that asked for it
  const rpcProgress = new AsyncLocalStorage();
  async function handleRpc(method, body = {}, senderPubkey = "", { progress = null } = {}) {
    let told = false; // an open reports before submitTx, and finalizeOrQueue reports again
    const once = progress && ((stage) => {
      if (told) return;
      told = true;
      progress(stage);
    });
    return rpcProgress.run(once, async () => rpcResultToSend(await runRpc(method, body, senderPubkey)));
  }

  async function runRpc(method, body, senderPubkey) {
    spotWarmer.touch(); // a user is active: keep prices warm for their next quote
    if (method === "faucet") {
      const net = String(info.network || "mutinynet").toLowerCase();
      if (net === "bitcoin" || net === "mainnet") {
        throw new RpcError(403, "Faucet is strictly disabled on Bitcoin mainnet");
      }
      const arkAddress = String(body.arkAddress || "").trim();
      if (!arkAddress.startsWith("tark1")) {
        throw new RpcError(400, "Invalid Mutinynet Arkade address (expected tark1…)");
      }
      const claimKey = (senderPubkey || arkAddress).toLowerCase();
      const d = store.read();
      const prev = d.faucetClaims?.[claimKey];
      if (prev) {
        throw new RpcError(409, `Faucet already claimed for this identity (txid ${prev.txid})`);
      }
      const FAUCET_USD = 10;
      const MIN_LP_RESERVE_SATS = 20_000;
      const [spot, bal] = await Promise.all([requireSpot("USD"), getArkBalance()]);
      const effectiveSpot = spot.price * (1 - spreadBps / 10_000);
      // Compute exact sats needed for $10 USD backed by BTC + 500-sat volatility/spread buffer, clamped to [5k, 35k].
      const rawNeeded = Math.ceil((FAUCET_USD / effectiveSpot) * 1e8) + 500;
      const faucetSats = Math.max(5_000, Math.min(35_000, rawNeeded));
      // Ensure LP has enough liquidity for both the faucet grant AND matching the user's $10 DLC open.
      if (Number(bal.available || 0) < faucetSats * 2 + MIN_LP_RESERVE_SATS) {
        throw new RpcError(503, "LP faucet reserve low — try again shortly");
      }
      const txid = await wallet.send({ address: arkAddress, amount: faucetSats });
      store.update((st) => {
        if (!st.faucetClaims) st.faucetClaims = {};
        st.faucetClaims[claimKey] = {
          txid,
          arkAddress,
          amountSats: faucetSats,
          targetUsd: FAUCET_USD,
          spotUsd: spot.price,
          claimedAt: Math.floor(Date.now() / 1000),
        };
      });
      console.log(
        `  LP faucet      : sent ${faucetSats} sats ($${FAUCET_USD} @ $${spot.price}) -> ${arkAddress.slice(0, 18)}… (${txid})`
      );
      return { ok: true, txid, amountSats: faucetSats, targetUsd: FAUCET_USD, spotUsd: spot.price, arkAddress };
    }

    if (method === "health") {
      // Never block /health on 4s external exchange spot feeds; serve warm cache and refresh in background.
      const spotUsd = spotCacheUsd.getNonBlocking();
      const spotEur = spotCacheEur.getNonBlocking();
      const bal =
        balanceCache.getNonBlocking() ||
        lastKnownBal ||
        (await balanceCache.refreshNow()) || { available: 0, settled: 0, preconfirmed: 0 };
      const arkAddress = cachedArkAddress || (await getCachedArkAddress());
      return {
        ok: true,
        lpName,
        pairs,
        spreadBps,
        fundingRateBpsPerDay,
        offerTiers: offeredTiers(),
        ...(offersLocks ? { lockedOffers: lockedOffers.current().filter((t) => !isOff(store.read().settings, lockedId(t.termSecs))) } : {}),
        oracleQuorum,
        relays,
        transports: [
          ...(enableHttp ? ["http"] : []),
          ...(relays.length > 0 ? ["nostr-nip17"] : []),
        ],
        ...(irohServer?.route() ? { iroh: irohServer.route() } : {}),
        network: info.network,
        arkUrl: ARK_URL,
        offchainDisputeV5: useV5Server,
        blindOracleV6: useV6Server,
        manifestV7: useV7Server,
        earlyExitFeeBps: useV7Server && activeOpeningFeeBps > 0 ? 0 : EARLY_EXIT_FEE_BPS,
        openingFeeBps: useV7Server ? activeOpeningFeeBps : 0,
        exitReserveBps: useV7Server ? activeExitReserveBps : 0,
        oracleFeeSats: useV7Server ? activeOracleFeeSats : 0,
        wipeoutThresholdBps: useV7Server ? activeWipeoutBps : DEFAULT_WIPEOUT_BPS,
        minNotionalUsd: await effectiveMinNotional(hasPrice(spotUsd) ? spotUsd.price : hasPrice(spotEur) ? spotEur.price : 0),
        maxNotionalUsd: maxNotional,
        batchAtOpen: Boolean(batchAtOpen),
        // strict: a batch open; next-batch: an instant open the user anchors (and pays) at once
        openModes: OPEN_MODES,
        lpPubkey: lpKey.pubHex,
        lpArkAddress: arkAddress,
        // 0: spot still warming / no reliable price yet (LP is still online)
        spotUsd: hasPrice(spotUsd) ? spotUsd.price : 0,
        spotEur: hasPrice(spotEur) ? spotEur.price : 0,
        spotReady: hasPrice(spotUsd) || hasPrice(spotEur),
        // how old each price is: the app does not offer a close on a price the LP may not use
        spotAgesMs: {
          USD: hasPrice(spotUsd) ? spotCacheUsd.ageMs() : null,
          EUR: hasPrice(spotEur) ? spotCacheEur.ageMs() : null,
        },
        spots: {
          USD: hasPrice(spotUsd) ? spotUsd.price : 0,
          EUR: hasPrice(spotEur) ? spotEur.price : 0,
        },
        spotSources: spotUsd?.sources || 0,
        arkBalance: { available: bal.available, settled: bal.settled, preconfirmed: bal.preconfirmed },
        openPositions: Object.values(store.read().positions).filter((p) => p.status === "open").length,
        // open, but their coin was swept: they wait for their user's app to recover them
        sweptPositions: Object.values(store.read().positions).filter(hasSweptCoin).length,
        // whether the oracles still publish prices (null until the first check)
        oracles: oracleWatch?.status() || null,
        // the LP's own network use: today, this month, last 30 days (MB)
        traffic: (({ today, month, last30Days }) => ({ today, month, last30Days }))(trafficLedger.summary()),
      };
    }

    if (method === "offer") {
      if (Object.keys(latestOfferEvents).length === 0) await buildAndPublishOffer();
      const pair = body.pair || "BTC-USD";
      const event = latestOfferEvents[pair] || Object.values(latestOfferEvents)[0];
      if (!event) throw new RpcError(503, "this LP offers nothing at the moment");
      return event;
    }

    if (method === "positions") {
      // Over NIP-17 anyone can ask, so only one user's positions are returned. The local HTTP
      // endpoint (127.0.0.1, the operator) may still list everything.
      if (senderPubkey && !String(body?.userPubHex || "").trim()) {
        throw new RpcError(400, "positions over NIP-17 requires userPubHex");
      }
      const list = filterPositionsQuery(Object.values(store.read().positions), body);
      return pagePositions(list, { offset: body?.offset });
    }

    if (method === "quote") {
      refuseWhilePaused();
      const currency = String(body.currency || "USD").toUpperCase();
      if (currency !== "USD" && currency !== "EUR") {
        throw new RpcError(400, `unsupported currency: ${currency}`);
      }
      const side = String(body.side || "short").toLowerCase() === "long" ? "long" : "short";
      const pair = `BTC-${currency}`;
      const notional = Number(body.notional ?? body.notionalUsd);
      const termSecs = Number(body.termSecs || (offeredTiers()[0] || tiers[0]).termSecs);
      if (!Number.isFinite(notional) || notional <= 0) {
        throw new RpcError(400, "notional must be > 0");
      }
      if (notional > maxNotional) throw new RpcError(400, `at most ${maxNotional} ${currency} per position`);
      const longLock = body.longLock === true && offersLocks && Number(body.maxManifestVersion) >= 9;
      if (body.longLock === true && !longLock) throw new RpcError(400, "this LP offers no terms that lock the long side");
      // only for a term on offer: a lock at the rate of another term is not what the LP priced
      // (without relays nothing is published, so nothing else asked for the market rate yet)
      const askedId = body.orderId ? String(body.orderId) : null;
      if (askedId && !longLock) throw new RpcError(400, "an order of this LP locks the long side");
      // a term that is always on offer, or an order of the operator, of which there is only so much
      const isTerm = askedId && offeredTerm({ termSecs }, lpKey.pubHex, {}).some((o) => o.id === askedId && o.takerSide === side);
      const orderId = isTerm ? null : askedId;
      let spot = orderId ? await requireSpot(currency) : null;
      const lockedOffer = orderId
        ? await takeableOrder({ orderId, side, currency, termSecs, notional }, spot.price)
        : longLock && (await offeredLocks()).find((t) => t.termSecs === termSecs);
      if (longLock && !lockedOffer) throw new RpcError(400, "this LP does not offer this term");
      const tier = lockedOffer || findTierForTerm(termSecs);
      if (longLock) {
        const now = Math.floor(Date.now() / 1000);
        try {
          refundSequence(longExitDelaySecs({ endsAt: now + termSecs, madeAt: now, exitDelaySecs: Number(exitDelaySecs) }));
        } catch {
          throw new RpcError(400, "this term is too long to lock the long side");
        }
      }
      spot ??= await requireSpot(currency);
      const minUsd = lockedOffer ? await lockedMinNotional(spot.price, lockedOffer.lockFeeBps) : await effectiveMinNotional(spot.price);
      if (notional < minUsd) throw new RpcError(400, `at least ${minUsd} ${currency} per position`);
      // a locked term has the same price, fees and reserve as an order between users
      const locked = lockedOffer
        ? priceLockedP2pQuote({ side, notional, spotPrice: spot.price, spreadBps: offerFeeBps(lockedOffer, side) })
        : null;
      const quoteSpreadBps = locked ? locked.spreadBps : tier.spreadBps;
      const effectiveSpot = locked
        ? locked.effectiveSpot
        : side === "long"
          ? Math.round(spot.price * (1 + tier.spreadBps / 10_000))
          : Math.round(spot.price * (1 - tier.spreadBps / 10_000));
      const sideFundingBps = side === "long" ? -tier.fundingRateBpsPerDay : tier.fundingRateBpsPerDay;
      const split =
        locked ||
        (useV7Server
          ? computeOpenCollateralSplit({
              notional,
              effectiveSpot,
              openingFeeBps: activeOpeningFeeBps,
              feePayerRole: "user",
              exitReserveBps: activeExitReserveBps,
            })
          : null);
      const userCollateralSats = split
        ? split.userCollateralSats
        : Math.max(1_000, Math.round((notional / effectiveSpot) * 1e8));
      const lpCollateralSats = split ? split.lpCollateralSats : userCollateralSats;
      const quote = {
        quoteId: `q-${crypto.randomBytes(6).toString("hex")}`,
        lpName,
        side,
        leverage: side === "long" ? 2 : 1,
        liquidationPrice: side === "long" ? Math.round(effectiveSpot * 0.5) : 0,
        currency,
        pair,
        notional,
        notionalUsd: notional,
        spotPrice: spot.price,
        spotUsd: spot.price,
        effectiveSpotUsd: effectiveSpot,
        spreadBps: quoteSpreadBps,
        termSecs,
        fundingRateBpsPerDay: sideFundingBps,
        userCollateralSats,
        lpCollateralSats,
        totalCollateralSats: userCollateralSats + lpCollateralSats,
        ...(useV7Server
          ? {
              manifestV7: true,
              openingFeeBps: activeOpeningFeeBps,
              openingFeeSats: split.openingFeeSats,
              feePayerRole: "user",
              exitReserveBps: activeExitReserveBps,
              exitReserveSats: split.exitReserveSats,
              oracleFeeSats: activeOracleFeeSats,
              wipeoutThresholdBps: activeWipeoutBps,
              minNotionalUsd: minUsd,
            }
          : {}),
        ...(locked ? lockedQuoteFields(locked) : {}),
        ...(orderId ? { orderId } : {}),
        lpPubkey: lpKey.pubHex,
        oracleQuorum,
        expiresAt: Math.floor(Date.now() / 1000) + QUOTE_TTL_SECS,
      };
      store.update((d) => {
        const now = Math.floor(Date.now() / 1000);
        for (const [id, q] of Object.entries(d.quotes)) if (!(q.expiresAt >= now)) delete d.quotes[id];
        d.quotes[quote.quoteId] = quote;
      });
      return quote;
    }

    if (method === "open/propose") {
      refuseWhilePaused();
      requireV4(body);
      const d = store.read();
      const quote = d.quotes[body.quoteId];
      if (!quote) throw new RpcError(404, "unknown quoteId");
      if (Math.floor(Date.now() / 1000) > quote.expiresAt) {
        throw new RpcError(400, "quote expired");
      }
      refuseIfTaken(quote);

      const userPubXOnly = hex.decode(body.userPubHex);
      const posQuorum = quote.oracleQuorum || oracleQuorum;
      const useV7 = Boolean(quote.manifestV7 ?? useV7Server);
      const useV6 = useV6Server || useV7;
      const useV5 = useV5Server || useV6;
      const openedAt = Math.floor(Date.now() / 1000);
      const endsAt = openedAt + Number(quote.termSecs || tiers[0].termSecs);
      if (quote.longLock && !(Number(body.maxManifestVersion) >= 9)) throw new RpcError(400, "refresh the app: it does not know this contract");
      const longLock = quote.longLock ? newLongLock({ side: quote.side, userPubHex: body.userPubHex, openedAt, endsAt }) : null;
      const { vtxoScript: contractScript, settleClosure, exitClosure, disputeClosure } = buildDlcContractScript(
        userPubXOnly,
        lpKey.pubXOnly,
        serverXOnly,
        exitDelaySecs,
        posQuorum,
        { offchainDisputeV5: useV5, blindOracleV6: useV6, manifestV7: useV7, longLock }
      );
      const disputeControlBlockHex = disputeClosure
        ? hex.encode(
            btc.TaprootControlBlock.encode(
              contractScript.findLeaf(disputeClosure.scriptHex)[0]
            )
          )
        : null;

      const coinTerm = coinTermSecs(quote);
      const { coin: lpVtxo, input: lpArkInput } = await pickLpInput(quote.lpCollateralSats, coinTerm);
      const userCoin = (
        await indexerProvider
          .getVtxos({ outpoints: [{ txid: String(body.userInput.txid), vout: Number(body.userInput.vout) }] })
          .catch(() => null)
      )?.vtxos?.[0];
      if (userCoin && !outlivesTerm(userCoin, coinTerm)) {
        throw new RpcError(400, "your coin expires on Arkade too soon for this term; renew your coins first");
      }

      const userVtxoScript = VtxoScript.decode(hex.decode(body.userInput.tapTreeHex));
      const userTapLeaf = userVtxoScript.findLeaf(body.userInput.leafScriptHex);
      const userArkInput = {
        txid: body.userInput.txid,
        vout: Number(body.userInput.vout),
        value: Number(body.userInput.value),
        tapLeafScript: userTapLeaf,
        tapTree: userVtxoScript.encode(),
      };

      const outputs = [
        { script: contractScript.pkScript, amount: BigInt(quote.totalCollateralSats) },
      ];
      const userChange = BigInt(userArkInput.value) - BigInt(quote.userCollateralSats);
      if (userChange < 0n) throw new RpcError(400, "userInput smaller than userCollateralSats");
      const change = openChange(userChange, BigInt(lpArkInput.value) - BigInt(quote.lpCollateralSats));
      if (change.user > 0n) outputs.push({ script: hex.decode(body.userChangeScriptHex), amount: change.user });
      if (change.lp > 0n) outputs.push({ script: lpArkScript.pkScript, amount: change.lp });

      const { arkTx, checkpoints } = buildOffchainTx([userArkInput, lpArkInput], outputs, checkpointTapscript);
      const [userCk, lpCk] = checkpoints;

      const prevScripts = [userCk.getOutput(0).script, lpCk.getOutput(0).script];
      const prevAmounts = [userCk.getOutput(0).amount, lpCk.getOutput(0).amount];
      const lpArkHash = tapscriptSighash(arkTx, 1, prevScripts, prevAmounts, lpDefaultLeafScript);
      const lpCkHash = tapscriptSighash(lpCk, 0, [lpArkScript.pkScript], [BigInt(lpArkInput.value)], lpDefaultLeafScript);

      // Both LP signatures stay here until the user returns the signed proposal in time
      const lpArkSig = schnorrSign(lpKey, lpArkHash);
      const lpCkUnsignedB64 = base64.encode(lpCk.toPSBT());
      const lpCkSigned = Transaction.fromPSBT(base64.decode(lpCkUnsignedB64));
      attachTapscriptSig(lpCkSigned, 0, lpKey.pubXOnly, lpDefaultLeafHash, schnorrSign(lpKey, lpCkHash));

      const positionId = `pos-${crypto.randomBytes(6).toString("hex")}`;
      const primaryOracle = (quote.oracleQuorum || oracleQuorum)?.oracles?.[0];
      const cur = (quote.currency || "USD").toUpperCase();
      const openTermSecs = Number(quote.termSecs || tiers[0].termSecs);
      const oracleEventId = `btc${cur.toLowerCase()}-${endsAt}`;
      const useLeanDisputeMode = Boolean(disputeClosure);
      let disputeManifest = null;
      if (useLeanDisputeMode) {
        disputeManifest = openManifestFor({
          positionId,
          txid: arkTx.id,
          quote,
          userPubHex: body.userPubHex,
          contractScript,
          disputeClosure,
          posQuorum,
          openedAt,
          endsAt,
          useV5,
          useV6,
          useV7,
          longLock,
          watchtowerBounty: newBountyTerms(body, quote.totalCollateralSats, {
            expiresAt: firstExpiry([userCoin, lpVtxo]),
            endsAt,
            openedAt,
          }, longLock),
        });
      }
      const liveAnn =
        !useLeanDisputeMode && primaryOracle && relays.length > 0
          ? await fetchLatestNostracleAnnouncement({
              oraclePubkeyHex: primaryOracle.pubkey,
              unit: cur,
              relays,
              timeoutMs: 2500,
            }).catch(() => null)
          : null;
      const exitSuite = primaryOracle
        ? buildLpExitSuite({
            vtxoTxid: arkTx.id,
            vtxoVout: 0,
            totalCollateralSats: quote.totalCollateralSats,
            notionalUsd: quote.notional ?? quote.notionalUsd,
            openSpotUsd: quote.spotPrice ?? quote.spotUsd,
            side: quote.side || "short",
            contractScript,
            exitClosure,
            exitDelaySecs,
            userPubXOnly,
            lpKey,
            oraclePubHex: primaryOracle.pubkey,
            oracleEventId,
            announcement: liveAnn,
            watchtowerPubHex: body.watchtowerPubHex || lpKey.pubHex,
            watchtowerBackupPubs: body.watchtowerPubHex ? body.watchtowerBackupPubs : [],
            refundLockTime: computeRefundLockTime({ endsAt, watchtowerStartAt: disputeManifest?.watchtower_start_at }),
            disputeDelaySecs: lastDisputeDelaySecs(disputeManifest, exitDelaySecs),
            carriedInterestUsd: 0,
            fundingRateBpsPerDay: quote.fundingRateBpsPerDay,
            termSecs: openTermSecs,
            exitReserveSats: Number(quote.exitReserveSats || 0),
            includeAdaptorPayouts: !useLeanDisputeMode,
            disputeSpec: useLeanDisputeMode ? buildDisputeSpec(contractScript, disputeClosure, posQuorum) : null,
          })
        : null;

      // one position per quote: it is a price
      store.update((st) => {
        delete st.quotes[body.quoteId];
      });
      pendingOpen.set(positionId, {
        arkTxid: arkTx.id,
        arkTxB64: base64.encode(arkTx.toPSBT()),
        lpArkSig,
        lpOutpoint: `${lpVtxo.txid}:${lpVtxo.vout}`,
        at: Date.now(),
        quote,
        openedAt,
        userPubHex: body.userPubHex,
        contractScriptHex: hex.encode(contractScript.pkScript),
        contractTapTreeHex: hex.encode(contractScript.encode()),
        settleScriptHex: hex.encode(settleClosure.script),
        exitScriptHex: hex.encode(exitClosure.script),
        disputeScriptHex: disputeClosure?.scriptHex || null,
        disputeControlBlockHex,
        disputeCsvSequence: disputeClosure?.csvSequence || null,
        disputeManifest,
        userCkUnsignedB64: base64.encode(userCk.toPSBT()),
        lpCkUnsignedB64,
        lpCkSigned,
        exitSuite,
      });

      return {
        positionId,
        openedAt,
        lpPubHex: lpKey.pubHex,
        contractAddress: contractScript.address("tark", serverXOnly).encode(),
        contractPkScriptHex: hex.encode(contractScript.pkScript),
        contractTapTreeHex: hex.encode(contractScript.encode()),
        settleScriptHex: hex.encode(settleClosure.script),
        exitScriptHex: hex.encode(exitClosure.script),
        disputeScriptHex: disputeClosure?.scriptHex || null,
        disputeControlBlockHex,
        disputeCsvSequence: disputeClosure?.csvSequence || null,
        exitDelaySecs: Number(exitDelaySecs),
        arkTxB64: base64.encode(arkTx.toPSBT()),
        userCkB64: base64.encode(userCk.toPSBT()),
        lpCkB64: lpCkUnsignedB64, // unsigned: it shows which coin of the LP the contract spends
        exitSuite,
        disputeManifest,
      };
    }

    if (method === "open/finalize") {
      const signedArkTx = Transaction.fromPSBT(base64.decode(String(body.signedArkTxB64 || "")));
      const userCkSigned = Transaction.fromPSBT(base64.decode(String(body.signedUserCkB64 || "")));
      // Sent again while the LP is finishing it (e.g. over a restart): "unknown proposal" would make
      // the app open a second time, so say that this one is still on its way.
      if (unsettledOpens.has(body.positionId)) throw new RpcError(503, "finalize pending: the LP is still finishing this open");
      let pend;
      try {
        pend = checkOpenProposal(pendingOpen.get(body.positionId), signedArkTx.id);
        const ckTxid = Transaction.fromPSBT(base64.decode(pend.userCkUnsignedB64)).id;
        checkUserOpenSigs(verifyTapscriptSignatures, signedArkTx, userCkSigned, ckTxid, pend.userPubHex);
      } catch (err) {
        throw new RpcError(err.status, err.message);
      }
      const disputeManifest = withUserSig(pend.disputeManifest, body.userManifestSigHex);
      const exitSuite = withUserRefundSig(pend.exitSuite, body.userRefundSigHex, {
        contractPkScriptHex: pend.contractScriptHex,
        totalCollateralSats: pend.quote.totalCollateralSats,
        exitScriptHex: pend.exitScriptHex,
        userPubHex: pend.userPubHex,
      });
      attachTapscriptSig(signedArkTx, 1, lpKey.pubXOnly, lpDefaultLeafHash, pend.lpArkSig);

      const position = {
        positionId: body.positionId,
        status: "submitted",
        side: pend.quote.side || "short",
        leverage: pend.quote.leverage || (pend.quote.side === "long" ? 2 : 1),
        liquidationPrice: pend.quote.liquidationPrice || 0,
        currency: pend.quote.currency || "USD",
        pair: pend.quote.pair || `BTC-${pend.quote.currency || "USD"}`,
        openedAt: pend.openedAt || Math.floor(Date.now() / 1000),
        vtxoTxid: signedArkTx.id,
        vtxoVout: 0,
        notional: pend.quote.notional ?? pend.quote.notionalUsd,
        notionalUsd: pend.quote.notional ?? pend.quote.notionalUsd,
        openSpotPrice: pend.quote.spotPrice ?? pend.quote.spotUsd,
        openSpotUsd: pend.quote.spotPrice ?? pend.quote.spotUsd,
        spreadBps: pend.quote.spreadBps,
        termSecs: Number(pend.quote.termSecs || tiers[0].termSecs),
        ...(pend.quote.orderId ? { orderId: pend.quote.orderId } : {}),
        fundingRateBpsPerDay: pend.quote.fundingRateBpsPerDay,
        oracleQuorum: pend.quote.oracleQuorum || oracleQuorum,
        userCollateralSats: pend.quote.userCollateralSats,
        lpCollateralSats: pend.quote.lpCollateralSats,
        totalCollateralSats: pend.quote.totalCollateralSats,
        ...(pend.quote.manifestV7
          ? {
              openingFeeBps: pend.quote.openingFeeBps,
              feePayerRole: pend.quote.feePayerRole,
              exitReserveSats: pend.quote.exitReserveSats,
              oracleFeeSats: pend.quote.oracleFeeSats,
              wipeoutThresholdBps: pend.quote.wipeoutThresholdBps,
            }
          : {}),
        userPubHex: pend.userPubHex,
        lpPubHex: lpKey.pubHex,
        contractPkScriptHex: pend.contractScriptHex,
        contractTapTreeHex: pend.contractTapTreeHex,
        settleScriptHex: pend.settleScriptHex,
        exitScriptHex: pend.exitScriptHex,
        disputeScriptHex: pend.disputeScriptHex,
        disputeControlBlockHex: pend.disputeControlBlockHex,
        disputeCsvSequence: pend.disputeCsvSequence,
        disputeManifest,
        exitSuite,
        exitDelaySecs: Number(exitDelaySecs),
      };
      // Written down with every signature before anything is submitted: from here on the LP finishes
      // the open without the user's app, after a restart too (see settleOpen).
      const record = {
        at: Math.floor(Date.now() / 1000),
        arkTxid: signedArkTx.id,
        arkTxB64: base64.encode(signedArkTx.toPSBT()),
        userCkUnsignedB64: pend.userCkUnsignedB64,
        lpCkUnsignedB64: pend.lpCkUnsignedB64,
        userCkSignedB64: base64.encode(userCkSigned.toPSBT()),
        lpCkSignedB64: base64.encode(pend.lpCkSigned.toPSBT()),
        lpOutpoint: pend.lpOutpoint,
        position,
      };
      refuseIfTaken(position, body.positionId);
      opensInFlight.add(body.positionId);
      try {
        store.update((d) => void ((d.pendingOpens = d.pendingOpens || {})[body.positionId] = record));
        unsettledOpens.set(body.positionId, { lpOutpoint: record.lpOutpoint, at: record.at });
        pend.submitting = true; // its coin stays promised meanwhile
        rpcProgress.getStore()?.("committed");
        let sub;
        try {
          sub = await submitOpen(record);
        } catch (err) {
          pend.submitting = false;
          noteSubmitError(body.positionId, err);
          throw err;
        }
        pendingOpen.delete(body.positionId);
        if (position.orderId) offersChanged(); // less is left
        return await completeOpen(body.positionId, record, sub);
      } finally {
        opensInFlight.delete(body.positionId);
      }
    }

    // Strict open: the user's coin and the LP's coin go into one batch intent, so the contract coin
    // is born in the batch and the open is all-or-nothing without trusting the operator.
    // propose -> start (registers the intent) -> coin (papers of the new coin) -> forfeit.
    if (method === "open/strict/propose") {
      refuseWhilePaused();
      requireV4(body);
      const quote = store.read().quotes[body.quoteId];
      if (!quote) throw new RpcError(404, "unknown quoteId");
      if (Math.floor(Date.now() / 1000) > quote.expiresAt) throw new RpcError(400, "quote expired");
      refuseIfTaken(quote);
      const userTreeKey = String(body.userTreeKeyHex || "").toLowerCase();
      if (!/^0[23][0-9a-f]{64}$/.test(userTreeKey)) throw new RpcError(400, "userTreeKeyHex must be a compressed key");
      const userPubXOnly = hex.decode(body.userPubHex);
      const posQuorum = quote.oracleQuorum || oracleQuorum;
      const useV7 = Boolean(quote.manifestV7 ?? useV7Server);
      const useV6 = useV6Server || useV7;
      const useV5 = useV5Server || useV6;
      const openedAt = Math.floor(Date.now() / 1000);
      const endsAt = openedAt + Number(quote.termSecs || tiers[0].termSecs);
      if (quote.longLock && !(Number(body.maxManifestVersion) >= 9)) throw new RpcError(400, "refresh the app: it does not know this contract");
      const longLock = quote.longLock ? newLongLock({ side: quote.side, userPubHex: body.userPubHex, openedAt, endsAt }) : null;
      const { vtxoScript: contractScript, settleClosure, exitClosure, disputeClosure } = buildDlcContractScript(
        userPubXOnly,
        lpKey.pubXOnly,
        serverXOnly,
        exitDelaySecs,
        posQuorum,
        { offchainDisputeV5: useV5, blindOracleV6: useV6, manifestV7: useV7, longLock }
      );
      if (!disputeClosure) throw new RpcError(400, "a strict open needs a contract with dispute leaves");
      const ui = body.userInput || {};
      const userRecord = {
        txid: String(ui.txid || "").toLowerCase(),
        vout: Number(ui.vout),
        value: Number(ui.value),
        tapTreeHex: String(ui.tapTreeHex || "").toLowerCase(),
        leafScriptHex: String(ui.leafScriptHex || "").toLowerCase(),
      };
      try {
        if (!/^[0-9a-f]{64}$/.test(userRecord.txid) || !Number.isInteger(userRecord.vout) || userRecord.vout < 0) {
          throw new Error("no outpoint");
        }
        const leaf = extraCoinInput(userRecord).tapLeafScript[0][1].subarray(0, -1);
        // the LP signs every input whose leaf has its key: never one of the user's
        if (leafHasPubkey(leaf, lpKey.pubXOnly)) throw new Error("it names the LP's key");
      } catch (err) {
        throw new RpcError(400, `bad userInput: ${err.message}`);
      }
      if (settling) throw new RpcError(503, "LP is renewing its coins; try again in a minute");
      for (const [id, x] of strictOpens) if (!x.started && Date.now() - x.at > RENEW_PROPOSAL_MS) strictOpens.delete(id);
      if (strictOpens.size >= MAX_RENEW_PROPOSALS) throw new RpcError(503, "too many opens in progress; try again later");
      opensInProgress();
      const [info, allCoins] = await Promise.all([arkProvider.getInfo(), coinsWithSteps()]);
      const lpRecordOf = (c) => ({
        txid: c.txid,
        vout: Number(c.vout),
        value: Number(c.value),
        tapTreeHex: hex.encode(lpArkScript.encode()),
        leafScriptHex: hex.encode(lpDefaultLeafScript),
      });
      const userKey = `${userRecord.txid}:${userRecord.vout}`;
      const candidates = allCoins
        .filter((c) => Number(c.value) >= Number(quote.lpCollateralSats) && `${c.txid}:${c.vout}` !== userKey)
        .slice(0, 50);
      // every coin as the indexer reports it: the wallet's list can lag, and the user checks the
      // fee against the same data
      const seen = await indexerProvider
        .getVtxos({
          outpoints: [
            { txid: userRecord.txid, vout: userRecord.vout },
            ...candidates.map((c) => ({ txid: c.txid, vout: Number(c.vout) })),
          ],
        })
        .catch(() => null);
      const find = (txid, vout) => (seen?.vtxos || []).find((v) => v.txid === txid && Number(v.vout) === Number(vout));
      const userCoin = find(userRecord.txid, userRecord.vout);
      if (!usableCoin(userCoin, userRecord)) {
        throw new RpcError(400, "your coin is not a live coin on Arkade with that value and script");
      }
      // taken now, not before the wait: another open may have picked a coin meanwhile
      const taken = reservedLpOutpoints();
      const lpPick = chooseStrictCoin(
        candidates.filter((c) => !taken.has(`${c.txid}:${c.vout}`) && usableCoin(find(c.txid, c.vout), lpRecordOf(c))),
        quote.lpCollateralSats
      );
      if (!lpPick) throw new RpcError(503, `LP lacks a live VTXO >= ${quote.lpCollateralSats} sats`);
      const lpCoin = find(lpPick.txid, lpPick.vout);
      const lpRecord = lpRecordOf(lpPick);
      const lpHold = `${lpPick.txid}:${lpPick.vout}`;
      strictHolds.add(lpHold); // held from here, until the open is kept or refused
      try {
        let plan;
        try {
          plan = planStrictOpen({
            info,
            userCoin,
            lpCoin,
            userCollateralSats: quote.userCollateralSats,
            lpCollateralSats: quote.lpCollateralSats,
            contractScriptHex: hex.encode(contractScript.pkScript),
            userChangeScriptHex: String(body.userChangeScriptHex || "").toLowerCase(),
            lpChangeScriptHex: hex.encode(lpArkScript.pkScript),
          });
        } catch (err) {
          throw new RpcError(400, err.message);
        }

        const positionId = `pos-${crypto.randomBytes(6).toString("hex")}`;
        const termSecs = Number(quote.termSecs || tiers[0].termSecs);
        const disputeControlBlockHex = hex.encode(
          btc.TaprootControlBlock.encode(contractScript.findLeaf(disputeClosure.scriptHex)[0])
        );
        // the manifest's terms; the coin it names is known only in the batch
        const draftManifest = openManifestFor({
          positionId,
          txid: "00".repeat(32),
          quote,
          userPubHex: body.userPubHex,
          contractScript,
          disputeClosure,
          posQuorum,
          openedAt,
          endsAt,
          useV5,
          useV6,
          useV7,
          longLock,
          // a stand-in, like the coin: the batch tells when it expires
          watchtowerBounty: newBountyTerms(body, quote.totalCollateralSats, {
            expiresAt: openedAt + BATCH_LIFE_SECS,
            endsAt,
            openedAt,
          }, longLock),
        });
        const position = {
          positionId,
          side: quote.side || "short",
          leverage: quote.leverage || (quote.side === "long" ? 2 : 1),
          liquidationPrice: quote.liquidationPrice || 0,
          currency: quote.currency || "USD",
          pair: quote.pair || `BTC-${quote.currency || "USD"}`,
          openedAt,
          notional: quote.notional ?? quote.notionalUsd,
          notionalUsd: quote.notional ?? quote.notionalUsd,
          openSpotPrice: quote.spotPrice ?? quote.spotUsd,
          openSpotUsd: quote.spotPrice ?? quote.spotUsd,
          spreadBps: quote.spreadBps,
          termSecs,
          ...(quote.orderId ? { orderId: quote.orderId } : {}),
          fundingRateBpsPerDay: quote.fundingRateBpsPerDay,
          oracleQuorum: posQuorum,
          userCollateralSats: quote.userCollateralSats,
          lpCollateralSats: quote.lpCollateralSats,
          totalCollateralSats: quote.totalCollateralSats,
          ...(quote.manifestV7
            ? {
                openingFeeBps: quote.openingFeeBps,
                feePayerRole: quote.feePayerRole,
                exitReserveSats: quote.exitReserveSats,
                oracleFeeSats: quote.oracleFeeSats,
                wipeoutThresholdBps: quote.wipeoutThresholdBps,
              }
            : {}),
          userPubHex: String(body.userPubHex).toLowerCase(),
          lpPubHex: lpKey.pubHex,
          contractPkScriptHex: hex.encode(contractScript.pkScript),
          contractTapTreeHex: hex.encode(contractScript.encode()),
          settleScriptHex: hex.encode(settleClosure.script),
          exitScriptHex: hex.encode(exitClosure.script),
          disputeScriptHex: disputeClosure.scriptHex,
          disputeControlBlockHex,
          disputeCsvSequence: disputeClosure.csvSequence,
          disputeManifest: draftManifest,
          exitDelaySecs: Number(exitDelaySecs),
          openMode: "strict",
          userInputOutpoint: `${userRecord.txid}:${userRecord.vout}`,
        };
        renewedPapers(position, "00".repeat(32)); // refuse here what could not be signed later
        store.update((st) => {
          delete st.quotes[body.quoteId]; // one position per quote: it is a price
        });
        const treeKey = await newTreeKey();
        const openId = crypto.randomBytes(16).toString("hex");
        const expireAt = Math.floor(Date.now() / 1000) + RENEW_INTENT_SECS;
        strictOpens.set(openId, {
          position,
          treeKey,
          cosigners: [userTreeKey, treeKey.pubHex],
          inputs: [userRecord, lpRecord],
          outputs: plan.outputs,
          feeSats: plan.feeSats,
          expireAt,
          lpOutpoint: `${lpRecord.txid}:${lpRecord.vout}`,
          watchtowerPubHex: body.watchtowerPubHex,
          watchtowerBackupPubs: body.watchtowerBackupPubs,
          at: Date.now(),
          coin: deferred(),
          forfeit: deferred(),
        });
        return {
          openId,
          positionId,
          openedAt,
          lpPubHex: lpKey.pubHex,
          lpTreeKeyHex: treeKey.pubHex,
          expireAt,
          contractPkScriptHex: position.contractPkScriptHex,
          contractTapTreeHex: position.contractTapTreeHex,
          settleScriptHex: position.settleScriptHex,
          exitScriptHex: position.exitScriptHex,
          disputeScriptHex: position.disputeScriptHex,
          disputeControlBlockHex,
          disputeCsvSequence: position.disputeCsvSequence,
          exitDelaySecs: Number(exitDelaySecs),
          lpInput: lpRecord,
          lpChangeScriptHex: hex.encode(lpArkScript.pkScript),
          disputeManifest: draftManifest,
          outputs: plan.outputs,
          feeSats: plan.feeSats,
          userFeeSats: plan.userFeeSats,
        };
      } finally {
        strictHolds.delete(lpHold);
      }
    }

    if (method === "open/strict/start") {
      const o = strictOpens.get(body.openId);
      if (!o || o.started || Date.now() - o.at > RENEW_PROPOSAL_MS) throw new RpcError(410, "unknown or expired open");
      const userPub = hex.decode(o.position.userPubHex);
      const intent = buildBatchIntent({
        inputs: o.inputs,
        outputs: o.outputs,
        cosigners: o.cosigners,
        expireAt: o.expireAt,
        feeSats: o.feeSats,
      });
      try {
        attachSigs(intent.proof, userPub, body.userProofSigs, "user");
        attachSigs(intent.deleteProof, userPub, body.userDeleteSigs, "user");
      } catch (err) {
        throw new RpcError(400, err.message);
      }
      refuseIfTaken(o.position, o.position.positionId);
      o.started = true;
      const lpDeleteSigs = signScriptInputs(intent.deleteProof, lpKey);
      attachSigs(intent.proof, lpKey.pubXOnly, signScriptInputs(intent.proof, lpKey), "LP");
      attachSigs(intent.deleteProof, lpKey.pubXOnly, lpDeleteSigs, "LP");

      const intentId = deferred();
      const abort = new AbortController();
      const finish = (why) => {
        if (!strictOpens.delete(body.openId) || !why) return;
        o.coin.reject(new RpcError(502, why));
        o.forfeit.reject(new RpcError(502, why));
        console.warn(`  LP open strict : ${o.position.positionId} not opened (${why})`);
      };
      try {
        followBatch({
          arkProvider,
          info: await arkProvider.getInfo(),
          inputs: o.inputs,
          treeKey: o.treeKey,
          cosigners: o.cosigners,
          intentId: intentId.promise,
          abort,
          outputs: o.outputs,
          onCoin: async (outpoint, _all, expiresAt) => {
            o.outpoint = outpoint;
            o.papers = renewedPapers(o.position, outpoint.split(":")[0], o.watchtowerPubHex, expiresAt, o.watchtowerBackupPubs);
            o.coin.resolve(o.papers);
          },
          onForfeit: (forfeits) => o.forfeit.resolve(forfeits),
        }).then(
          ({ commitmentTxid }) => {
            finish();
            applyFinalized(o.outpoint.split(":")[0]);
            if (o.position.orderId) offersChanged();
            console.log(
              `  LP open strict : ${o.position.positionId} (${o.position.currency} ${o.position.notional}, ${o.position.totalCollateralSats} sats) in batch ${commitmentTxid.slice(0, 14)}...`
            );
          },
          async (err) => {
            finish(err?.message || String(err));
            // after the forfeits were sent the batch may still finish: settleStrictOpen finds out
            if (o.registered) await withdrawIntent(arkProvider, intent);
          }
        );
        intentId.resolve(await arkProvider.registerIntent({ message: intent.message, proof: psbtB64(intent.proof) }));
        o.registered = true;
      } catch (err) {
        intentId.reject(err);
        abort.abort();
        finish(`Arkade refused it: ${err?.message || err}`);
        throw new RpcError(502, `Arkade refused the open: ${err?.message || err}`);
      }
      return { intentId: await intentId.promise, lpDeleteSigs };
    }

    if (method === "open/strict/coin") {
      const o = strictOpens.get(body.openId);
      if (!o?.started) throw new RpcError(404, "unknown open");
      const papers = await within(o.coin.promise, 15_000, "the batch");
      if (body.outpoint !== o.outpoint) throw new RpcError(409, "the LP sees another new coin");
      return { positionId: o.position.positionId, ...papers };
    }

    if (method === "open/strict/forfeit") {
      const o = strictOpens.get(body.openId);
      if (!o?.started || o.forfeited) throw new RpcError(404, "unknown open");
      const forfeits = await within(o.forfeit.promise, 15_000, "the batch");
      if (!o.papers) throw new RpcError(409, "the new coin is not known yet");
      // without both signatures the LP could not force an exit of the new coin
      if (!body.userManifestSigHex) throw new RpcError(400, "the manifest signature is missing");
      if (!body.userRefundSigHex) throw new RpcError(400, "the refund signature is missing");
      const pos = o.position;
      const disputeManifest = withUserSig(o.papers.disputeManifest, body.userManifestSigHex);
      const exitSuite = withUserRefundSig(o.papers.exitSuite, body.userRefundSigHex, {
        contractPkScriptHex: pos.contractPkScriptHex,
        totalCollateralSats: pos.totalCollateralSats,
        exitScriptHex: pos.exitScriptHex,
        userPubHex: pos.userPubHex,
      });
      if (o.forfeited) throw new RpcError(409, "already done");
      const [userForfeit, lpForfeit] = forfeits;
      try {
        attachSigs(userForfeit, hex.decode(pos.userPubHex), body.userForfeitSigs, "user");
      } catch (err) {
        throw new RpcError(400, err.message);
      }
      o.forfeited = true;
      attachSigs(lpForfeit, lpKey.pubXOnly, signScriptInputs(lpForfeit, lpKey), "LP");
      const txid = o.outpoint.split(":")[0];
      // kept before the LP's coin is signed away, as "submitted" until the batch is final
      store.update((d) => {
        d.positions[pos.positionId] = {
          ...pos,
          status: "submitted",
          vtxoTxid: txid,
          vtxoVout: 0,
          disputeManifest,
          exitSuite,
        };
        queuePendingFinalize(d, txid, {
          kind: "open-strict",
          positionId: pos.positionId,
          checkpoints: [],
          patch: { status: "open" },
        });
      });
      await arkProvider.submitSignedForfeitTxs([psbtB64(userForfeit), psbtB64(lpForfeit)]);
      return { submitted: true, positionId: pos.positionId, vtxoTxid: txid };
    }

    if (method === "renew/propose" || method === "recover/propose") {
      const payout = method === "recover/propose";
      const allowPaid = Boolean(body.allowPaid) && !payout;
      // next batch: the user anchors a fresh coin and pays the fee with a coin of its own
      const userPays = allowPaid && Boolean(body.userFeeInput);
      const pos = store.read().positions[body.positionId];
      if (!pos) throw new RpcError(404, "unknown positionId");
      if (pos.status !== "open") throw new RpcError(400, `position is ${pos.status}`);
      refuseWhileRenewing(pos.positionId);
      refuseWhileExiting(pos.positionId);
      if (body.vtxoTxid !== pos.vtxoTxid) throw new RpcError(409, "the position's coin is another one at the LP");
      const userTreeKey = String(body.userTreeKeyHex || "").toLowerCase();
      if (!/^0[23][0-9a-f]{64}$/.test(userTreeKey)) throw new RpcError(400, "userTreeKeyHex must be a compressed key");
      if (payout) refuseWhileLocked(pos); // a payout ends the position; renewing the coin does not
      const keyState = contractKeyState(pos);
      if (!payout && keyState !== "current" && !body.serverKeyHex) throw new RpcError(400, "Arkade has a new key: refresh the app to move this contract to it");
      // both must build the contract with the same key, each as its own Arkade server says
      if (body.serverKeyHex && String(body.serverKeyHex).toLowerCase() !== hex.encode(serverXOnly)) {
        throw new RpcError(409, "Arkade has a new key and one of the two sides does not use it yet; try again in a few minutes");
      }
      const next = payout ? pos : renewedContract(pos);
      if (!payout) {
        // refuse here what could not be signed later
        if (keyState === "current") renewedPapers(pos, "00".repeat(32));
        renewedPapers(next, "00".repeat(32));
      }
      const [info, r] = await Promise.all([
        arkProvider.getInfo(),
        indexerProvider.getVtxos({ outpoints: [{ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }] }),
      ]);
      const oldCoin = (r?.vtxos || [])[0];
      const contractOut = { scriptHex: next.contractPkScriptHex, amount: Number(pos.totalCollateralSats) };
      const baseFee = payout ? 0 : estimateRenewIntentFeeSats(info, oldCoin, [], [contractOut]);
      const blocked = renewBlocked(oldCoin, pos.totalCollateralSats, undefined, {
        // a paid batch only anchors a coin that is not in a batch yet
        allowPaid: allowPaid && Boolean(oldCoin?.isPreconfirmed) && (Boolean(batchAtOpen) || userPays),
        feeSats: baseFee,
        moving: keyState === "old",
      });
      if (blocked) throw new RpcError(400, blocked);
      const recover = Boolean(oldCoin.isSwept);
      if (keyState === "closed" && !recover) throw new RpcError(400, KEY_CLOSED_TEXT);
      if (payout && !recover) throw new RpcError(400, "the contract coin is not swept: close the position instead");

      for (const [id, x] of renewals) if (!x.started && Date.now() - x.at > RENEW_PROPOSAL_MS) renewals.delete(id);
      if (renewals.size >= MAX_RENEW_PROPOSALS) throw new RpcError(503, "too many renewals in progress; try again later");

      let outputs = next === pos ? null : [contractOut];
      let terms = {};
      let extraInputs = [];
      let feeSats = 0;
      let lpFeeOutpoint = null;
      let feePayer = null;

      if (payout) {
        const spot = await requireSpot((pos.currency || "USD").toUpperCase());
        const now = Math.floor(Date.now() / 1000);
        const userPayoutSats = userEquitySats(pos, spot.price, now);
        const lpPayoutSats = Number(pos.totalCollateralSats) - userPayoutSats;
        const userScript = buildDefaultArkScript(hex.decode(pos.userPubHex), serverXOnly, exitDelaySecs);
        outputs = [
          { scriptHex: hex.encode(userScript.pkScript), amount: userPayoutSats },
          { scriptHex: hex.encode(lpArkScript.pkScript), amount: lpPayoutSats },
        ];
        terms = { closeSpotUsd: spot.price, userPayoutSats, lpPayoutSats, accruedInterestUsd: accruedFiat(pos, now) };
      } else if (!recover && baseFee > 0 && userPays) {
        const fi = body.userFeeInput;
        const rec = {
          txid: String(fi.txid || "").toLowerCase(),
          vout: Number(fi.vout),
          value: Number(fi.value),
          tapTreeHex: String(fi.tapTreeHex || "").toLowerCase(),
          leafScriptHex: String(fi.leafScriptHex || "").toLowerCase(),
        };
        try {
          if (!/^[0-9a-f]{64}$/.test(rec.txid) || !Number.isInteger(rec.vout) || rec.vout < 0 || rec.txid === pos.vtxoTxid) {
            throw new Error("no other outpoint");
          }
          const leaf = extraCoinInput(rec).tapLeafScript[0][1].subarray(0, -1);
          if (leafHasPubkey(leaf, lpKey.pubXOnly)) throw new Error("it names the LP's key");
        } catch (err) {
          throw new RpcError(400, `bad userFeeInput: ${err.message}`);
        }
        const seen = await indexerProvider.getVtxos({ outpoints: [{ txid: rec.txid, vout: rec.vout }] }).catch(() => null);
        const feeCoin = (seen?.vtxos || [])[0];
        if (!usableCoin(feeCoin, rec)) throw new RpcError(400, "the fee coin is not a live coin on Arkade with that value and script");
        let plan;
        try {
          plan = planUserPaidAnchor(info, oldCoin, feeCoin, contractOut, String(body.userChangeScriptHex || "").toLowerCase());
        } catch (err) {
          throw new RpcError(400, err.message);
        }
        extraInputs = [rec];
        feeSats = plan.feeSats;
        outputs = plan.outputs;
        feePayer = { userPays: true, feeSats, userChangeSats: plan.changeSats };
      } else if (!recover && baseFee > 0) {
        if (!allowPaid || !batchAtOpen) throw new RpcError(400, "LP does not sponsor paid batch-at-open");
        opensInProgress();
        const promised = reservedLpOutpoints();
        const lpScriptHex = hex.encode(lpArkScript.pkScript);
        const candidates = (await coinsWithSteps())
          .filter((c) => !promised.has(`${c.txid}:${c.vout}`) && !c.isSpent && !c.isUnrolled && !c.isSwept && Number(c.value) > 0)
          .sort((a, b) => {
            const aFree = (secsLeft(a) ?? 0) < FREE_REFRESH_SECS ? 0 : 1;
            const bFree = (secsLeft(b) ?? 0) < FREE_REFRESH_SECS ? 0 : 1;
            return aFree - bFree || Number(a.value) - Number(b.value);
          });
        let picked = null;
        for (const c of candidates) {
          const val = BigInt(c.value);
          const feeWithChange = estimateRenewIntentFeeSats(info, oldCoin, [c], [
            contractOut,
            { scriptHex: lpScriptHex, amount: Number(val) },
          ]);
          const change = val - BigInt(feeWithChange);
          if (change >= DUST) {
            picked = { coin: c, fee: feeWithChange, change: Number(change) };
            break;
          }
          const feeNoChange = estimateRenewIntentFeeSats(info, oldCoin, [c], [contractOut]);
          if (val >= BigInt(feeNoChange) && Number(val) <= feeNoChange + Number(DUST)) {
            picked = { coin: c, fee: Number(val), change: 0 };
            break;
          }
        }
        if (!picked) throw new RpcError(503, "LP lacks a coin to sponsor batch-at-open fee");
        const maxFee = Math.max(
          5_000,
          Math.ceil(((Number(pos.totalCollateralSats) + Number(picked.coin.value)) * MAX_BATCH_AT_OPEN_FEE_BPS) / 10_000) + 1_000
        );
        if (picked.fee > maxFee) throw new RpcError(503, "Arkade intent fee exceeds LP safety cap");
        const feeInput = {
          txid: picked.coin.txid,
          vout: Number(picked.coin.vout || 0),
          value: Number(picked.coin.value),
          tapTreeHex: hex.encode(lpArkScript.encode()),
          leafScriptHex: hex.encode(lpDefaultLeafScript),
        };
        extraInputs = [feeInput];
        feeSats = picked.fee;
        lpFeeOutpoint = `${picked.coin.txid}:${Number(picked.coin.vout || 0)}`;
        outputs = [
          contractOut,
          ...(picked.change > 0 ? [{ scriptHex: lpScriptHex, amount: picked.change }] : []),
        ];
        feePayer = {
          feeSats,
          feeInput,
          lpChangeScriptHex: picked.change > 0 ? lpScriptHex : null,
          lpChangeSats: picked.change,
        };
      }

      const treeKey = await newTreeKey();
      const renewId = crypto.randomBytes(16).toString("hex");
      const expireAt = Math.floor(Date.now() / 1000) + RENEW_INTENT_SECS;
      renewals.set(renewId, {
        pos,
        next,
        treeKey,
        cosigners: [userTreeKey, treeKey.pubHex],
        expireAt,
        watchtowerPubHex: body.watchtowerPubHex,
        watchtowerBackupPubs: body.watchtowerBackupPubs,
        at: Date.now(),
        recover,
        payout: Boolean(payout),
        outputs,
        extraInputs,
        feeSats,
        lpFeeOutpoint,
        userPays,
        terms,
        coin: deferred(),
        forfeit: deferred(),
        signed: deferred(), // recover: the user's manifest signature is there
      });
      return {
        renewId,
        lpTreeKeyHex: treeKey.pubHex,
        expireAt,
        recover,
        // v9: the app checks it against its own clock and builds the same contract
        ...(longLockOf(next.disputeManifest) && next !== pos ? { longExitDelaySecs: next.disputeManifest.long_exit_delay_secs } : {}),
        ...(feePayer ? { feePayer } : {}),
        ...(payout ? { ...terms, lpScriptHex: outputs[1].scriptHex } : {}),
      };
    }

    if (method === "renew/start") {
      const s = renewals.get(body.renewId);
      if (!s || s.started || Date.now() - s.at > RENEW_PROPOSAL_MS) throw new RpcError(410, "unknown or expired renewal");
      const { pos, treeKey, cosigners } = s;
      const cur = store.read().positions[pos.positionId];
      if (cur?.status !== "open" || cur.vtxoTxid !== pos.vtxoTxid) throw new RpcError(409, "position changed since the proposal");
      refuseWhileRenewing(pos.positionId);
      const userPub = hex.decode(pos.userPubHex);
      const intent = buildRenewIntent(pos, {
        cosigners,
        expireAt: s.expireAt,
        outputs: s.outputs,
        extraInputs: s.extraInputs || [],
        feeSats: s.feeSats || 0,
      });
      try {
        attachSigs(intent.proof, userPub, body.userProofSigs, "user");
        attachSigs(intent.deleteProof, userPub, body.userDeleteSigs, "user");
      } catch (err) {
        throw new RpcError(400, err.message);
      }
      s.started = true;
      const lpDeleteSigs = signScriptInputs(intent.deleteProof, lpKey);
      attachSigs(intent.proof, lpKey.pubXOnly, signScriptInputs(intent.proof, lpKey), "LP");
      attachSigs(intent.deleteProof, lpKey.pubXOnly, lpDeleteSigs, "LP");

      const intentId = deferred();
      const abort = new AbortController();
      const finish = (why) => {
        if (!renewals.delete(body.renewId) || !why) return;
        s.coin.reject(new RpcError(502, why));
        s.forfeit.reject(new RpcError(502, why));
        s.signed.reject(new RpcError(502, why));
        console.warn(`  LP renew       : ${pos.positionId} not renewed (${why})`);
      };
      try {
        followRenewBatch({
          arkProvider,
          info: await arkProvider.getInfo(),
          pos,
          treeKey,
          cosigners,
          intentId: intentId.promise,
          abort,
          recover: s.recover,
          ...(s.outputs ? { outputs: s.outputs } : {}),
          extraInputs: s.extraInputs || [],
          onCoin: async (outpoint, outpoints, expiresAt) => {
            if (s.payout) {
              // paid out: the LP's own coin tells later whether the batch happened
              s.outpoint = outpoints[1];
              const txid = outpoints[1].split(":")[0];
              store.update((d) =>
                queuePendingFinalize(d, txid, {
                  kind: "renew",
                  positionId: pos.positionId,
                  checkpoints: [],
                  patch: {
                    status: "closed",
                    prevVtxoTxid: pos.vtxoTxid,
                    closedAt: Math.floor(Date.now() / 1000),
                    closeTxid: outpoint.split(":")[0],
                    recovered: true,
                    ...s.terms,
                  },
                })
              );
              return;
            }
            s.outpoint = outpoint;
            s.papers = renewedPapers(s.next, outpoint.split(":")[0], s.watchtowerPubHex, expiresAt, s.watchtowerBackupPubs);
            s.coin.resolve(s.papers);
            // nothing is signed away afterwards, so the tree is signed only with both signatures
            if (s.recover) await within(s.signed.promise, 25_000, "the user's signature");
          },
          onForfeit: (tx, _outpoint, extraForfeits) => s.forfeit.resolve({ tx, extraForfeits: extraForfeits || [] }),
        }).then(
          ({ commitmentTxid }) => {
            finish();
            applyFinalized(s.outpoint.split(":")[0]);
            console.log(`  LP renew       : ${pos.positionId} ${s.payout ? "paid out" : "renewed"} in batch ${commitmentTxid.slice(0, 14)}...`);
          },
          async (err) => {
            finish(err?.message || String(err));
            // after the forfeit was sent the batch may still finish: settleRenewal finds out
            if (s.registered) await withdrawIntent(arkProvider, intent);
          }
        );
        intentId.resolve(await arkProvider.registerIntent({ message: intent.message, proof: psbtB64(intent.proof) }));
        s.registered = true;
      } catch (err) {
        intentId.reject(err);
        abort.abort();
        finish(`Arkade refused it: ${err?.message || err}`);
        throw new RpcError(502, `Arkade refused the renewal: ${err?.message || err}`);
      }
      return { intentId: await intentId.promise, lpDeleteSigs };
    }

    if (method === "renew/coin") {
      const s = renewals.get(body.renewId);
      if (!s?.started || s.payout) throw new RpcError(404, "unknown renewal");
      const papers = await within(s.coin.promise, 15_000, "the batch");
      if (body.outpoint !== s.outpoint) throw new RpcError(409, "the LP sees another new coin");
      return papers;
    }

    if (method === "renew/forfeit") {
      const s = renewals.get(body.renewId);
      if (!s?.started || s.forfeited || s.payout) throw new RpcError(404, "unknown renewal");
      const bundle = s.recover ? null : await within(s.forfeit.promise, 15_000, "the batch");
      const tx = bundle?.tx || null;
      const extraForfeits = bundle?.extraForfeits || [];
      if (!s.papers) throw new RpcError(409, "the new coin is not known yet");
      // without both manifest signatures the LP could not force an exit of the new coin
      if (!body.userManifestSigHex) throw new RpcError(400, "the manifest signature is missing");
      const disputeManifest = withUserSig(s.papers.disputeManifest, body.userManifestSigHex);
      const exitSuite = withUserRefundSig(s.papers.exitSuite, body.userRefundSigHex, {
        contractPkScriptHex: s.next.contractPkScriptHex,
        totalCollateralSats: s.pos.totalCollateralSats,
        exitScriptHex: s.next.exitScriptHex,
        userPubHex: s.pos.userPubHex,
      });
      if (s.forfeited) throw new RpcError(409, "already done");
      if (tx) {
        try {
          attachSigs(tx, hex.decode(s.pos.userPubHex), body.userForfeitSigs, "user");
          // a fee coin of the user is forfeited by the user
          if (s.userPays) {
            extraForfeits.forEach((etx, i) =>
              attachSigs(etx, hex.decode(s.pos.userPubHex), body.userExtraForfeitSigs?.[i], "user")
            );
          }
        } catch (err) {
          throw new RpcError(400, err.message);
        }
      }
      s.forfeited = true;
      if (tx) {
        attachSigs(tx, lpKey.pubXOnly, signScriptInputs(tx, lpKey), "LP");
        if (!s.userPays) {
          for (const etx of extraForfeits) attachSigs(etx, lpKey.pubXOnly, signScriptInputs(etx, lpKey), "LP");
        }
      }
      const txid = s.outpoint.split(":")[0];
      store.update((d) =>
        queuePendingFinalize(d, txid, {
          kind: "renew",
          positionId: s.pos.positionId,
          checkpoints: [],
          patch: {
            prevVtxoTxid: s.pos.vtxoTxid,
            vtxoTxid: txid,
            vtxoVout: 0,
            ...(s.next === s.pos
              ? {}
              : Object.fromEntries(
                  CONTRACT_FIELDS.map((k) => [k, s.next[k]])
                )),
            disputeManifest,
            exitSuite,
            renewedTxid: txid,
            renewedAt: Math.floor(Date.now() / 1000),
            renewCount: Number(s.pos.renewCount || 0) + 1,
          },
        })
      );
      if (tx) await arkProvider.submitSignedForfeitTxs([psbtB64(tx), ...extraForfeits.map(psbtB64)]);
      else s.signed.resolve();
      return { submitted: true };
    }

    if (method === "roll/propose") {
      requireV4(body);
      refuseWhileRenewing(body.positionId);
      refuseWhileExiting(body.positionId);
      const pos = store.read().positions[body.positionId];
      if (!pos) throw new RpcError(404, "unknown positionId");
      if (pos.status !== "open") throw new RpcError(400, `position is ${pos.status}`);
      if (contractKeyState(pos) === "closed") throw new RpcError(400, KEY_CLOSED_TEXT);
      if (longLockOf(pos.disputeManifest)) throw new RpcError(400, LOCKED_NO_ROLL_TEXT);

      const cur = (pos.currency || "USD").toUpperCase();
      const side = pos.side === "long" ? "long" : "short";
      const notional = Number(pos.notional ?? pos.notionalUsd);
      // After a fall of BTC the LP can fill its side up again in the same transaction (see
      // renew-cover.js). That is new money of the LP, so what holds for a new position holds here.
      const topUp = body.topUp === true;
      if (topUp) {
        refuseWhilePaused();
        refuseManyTopUps();
        if (notional > maxNotional) throw new RpcError(400, `at most ${maxNotional} ${cur} per position`);
      }
      const spot = await requireSpot(cur);
      const rollSpotUsd = spot.price;
      const elapsedSecs = fundedSecs(pos);
      const defaultSideFunding = side === "long" ? -fundingRateBpsPerDay : fundingRateBpsPerDay;
      const prevFundingBps = Number(pos.fundingRateBpsPerDay ?? defaultSideFunding);
      const prevCarriedInterestUsd = Number(pos.carriedInterestUsd || 0);
      const periodInterestUsd = notional * (prevFundingBps / 10_000) * (elapsedSecs / 86_400);
      const accruedInterestUsd = prevCarriedInterestUsd + periodInterestUsd;
      const total = BigInt(pos.totalCollateralSats);
      const rollExitReserve = BigInt(pos.exitReserveSats ?? pos.disputeManifest?.exit_reserve_sats ?? 0);
      const rollBaseTotal = total - rollExitReserve * 2n;
      let userEquity;
      let lpEquity;
      if (side === "long") {
        const lpBase = computeFiatPayoutSats(
          Math.max(0.01, notional - accruedInterestUsd),
          rollSpotUsd,
          rollBaseTotal,
          DUST
        );
        userEquity = rollBaseTotal - lpBase + rollExitReserve;
        lpEquity = lpBase + rollExitReserve;
      } else {
        const userBase = computeFiatPayoutSats(
          Math.max(0.01, notional + accruedInterestUsd),
          rollSpotUsd,
          rollBaseTotal,
          DUST
        );
        userEquity = userBase + rollExitReserve;
        lpEquity = rollBaseTotal - userBase + rollExitReserve;
      }

      const targetPerSide = BigInt(Math.max(1_000, Math.round((notional / rollSpotUsd) * 1e8))) + rollExitReserve;
      let newTotal = total;
      let userSurplus = 0n;
      let lpSurplus = 0n;
      let addedSats = 0n;
      if (topUp) {
        addedSats = orRefuse(() =>
          BigInt(topUpSats(pos, { spot: rollSpotUsd, lpEquity: Number(lpEquity), userEquity: Number(userEquity) }))
        );
        userSurplus = userEquity - targetPerSide >= DUST ? userEquity - targetPerSide : 0n;
        newTotal = total + addedSats - userSurplus;
      } else if (userEquity >= targetPerSide && lpEquity >= targetPerSide) {
        const candidateUserSurplus = userEquity - targetPerSide;
        const candidateLpSurplus = lpEquity - targetPerSide;
        userSurplus = candidateUserSurplus >= DUST ? candidateUserSurplus : 0n;
        lpSurplus = candidateLpSurplus >= DUST ? candidateLpSurplus : 0n;
        newTotal = total - userSurplus - lpSurplus;
      }
      // Interest that was not paid out now (below Arkade dust) is carried forward. It is part of
      // the user's surplus on a fiat position, and of the LP's surplus on a long.
      const interestPaid = (side === "long" ? lpSurplus : userSurplus) >= DUST;
      const newCarriedInterestUsd = interestPaid ? 0 : accruedInterestUsd;

      const contractScript = VtxoScript.decode(hex.decode(pos.contractTapTreeHex));
      const settleScript = hex.decode(pos.settleScriptHex);
      const settleLeaf = contractScript.findLeaf(pos.settleScriptHex);
      const settleLeafHash = tapLeafHash(settleScript);
      const userPubXOnly = hex.decode(pos.userPubHex);
      const userArkScript = buildDefaultArkScript(userPubXOnly, serverXOnly, exitDelaySecs);
      const posQuorum = pos.oracleQuorum || oracleQuorum;
      const useV7 = useV7Server || Number(pos.disputeManifest?.manifest_version) >= 7;
      const useV6 = useV6Server || useV7;
      const useV5 = useV5Server || useV6;
      const termSecs = Number(body.termSecs || pos.termSecs || tiers[0].termSecs);
      if (topUp && findTierForTerm(termSecs).termSecs !== termSecs) throw new RpcError(400, "this LP does not offer this term");
      const rolledAt = Math.floor(Date.now() / 1000);
      // the new term's contract: a roll moves an older one to the rule of two out of three parties
      const { vtxoScript: newScript, settleClosure, exitClosure, disputeClosure } = buildDlcContractScript(
        userPubXOnly,
        lpKey.pubXOnly,
        serverXOnly,
        exitDelaySecs,
        posQuorum,
        { offchainDisputeV5: useV5, blindOracleV6: useV6, manifestV7: useV7 }
      );
      if (!disputeClosure) throw new RpcError(400, "this contract has no oracles; close it and lock again");

      const rollCoinTerm = coinTermSecs({ termSecs });
      const added = topUp ? await pickLpInput(Number(addedSats), rollCoinTerm, chooseTopUpCoin) : null;
      const outputs = [{ script: newScript.pkScript, amount: newTotal }];
      if (userSurplus >= DUST) outputs.push({ script: userArkScript.pkScript, amount: userSurplus });
      if (lpSurplus >= DUST) outputs.push({ script: lpArkScript.pkScript, amount: lpSurplus });
      const lpChange = added ? openChange(0n, BigInt(added.input.value) - addedSats).lp : 0n;
      if (lpChange > 0n) outputs.push({ script: lpArkScript.pkScript, amount: lpChange });

      const { arkTx, checkpoints } = buildOffchainTx(
        [
          {
            txid: pos.vtxoTxid,
            vout: pos.vtxoVout,
            value: pos.totalCollateralSats,
            tapLeafScript: settleLeaf,
            tapTree: contractScript.encode(),
          },
          ...(added ? [added.input] : []),
        ],
        outputs,
        checkpointTapscript
      );
      const [ck, addedCk] = checkpoints;
      const ckHash = tapscriptSighash(ck, 0, [contractScript.pkScript], [total], settleScript);
      const prevScripts = checkpoints.map((c) => c.getOutput(0).script);
      const prevAmounts = checkpoints.map((c) => c.getOutput(0).amount);
      const arkHash = tapscriptSighash(arkTx, 0, prevScripts, prevAmounts, settleScript);
      let lpCoin = null;
      if (added) {
        const signed = Transaction.fromPSBT(addedCk.toPSBT());
        const hash = tapscriptSighash(addedCk, 0, [lpArkScript.pkScript], [BigInt(added.input.value)], lpDefaultLeafScript);
        attachTapscriptSig(signed, 0, lpKey.pubXOnly, lpDefaultLeafHash, schnorrSign(lpKey, hash));
        lpCoin = {
          outpoint: `${added.coin.txid}:${added.coin.vout}`,
          arkSig: schnorrSign(lpKey, tapscriptSighash(arkTx, 1, prevScripts, prevAmounts, lpDefaultLeafScript)),
          ckUnsignedB64: base64.encode(addedCk.toPSBT()),
          ckSignedB64: base64.encode(signed.toPSBT()),
          ckHash: hash,
        };
      }

      // Both LP signatures stay here until the user returns the signed proposal in time
      const lpArkSig = schnorrSign(lpKey, arkHash);
      const ckUnsignedB64 = base64.encode(ck.toPSBT());
      const lpCkSig = schnorrSign(lpKey, ckHash);

      // The LP cannot force an exit before the new term ends: the coin must outlive it, or be renewed
      const rollCoin = (
        await indexerProvider
          .getVtxos({ outpoints: [{ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }] })
          .catch(() => null)
      )?.vtxos?.[0];
      // without its expiry there would be no bounty for the user's watchtower in the new contract
      if (topUp && !rollCoin) throw new RpcError(503, "Arkade does not show the contract coin now; try again in a minute");
      if (rollCoin && !outlivesTerm(rollCoin, rollCoinTerm)) {
        throw new RpcError(400, "the contract coin expires on Arkade too soon for a new term; renew it first");
      }
      const rollTier = findTierForTerm(termSecs);
      const newFundingRateBpsPerDay =
        side === "long" ? -rollTier.fundingRateBpsPerDay : rollTier.fundingRateBpsPerDay;
      // The rolled coin is a new coin: without its own manifest no dispute can be signed for it
      const disputeManifest = buildDisputeManifest({
        contractId: pos.positionId,
        txid: arkTx.id,
        currency: cur,
        side,
        totalSats: newTotal,
        notional: manifestNotional(side, notional, newCarriedInterestUsd),
        openedAt: rolledAt,
        fundingBps: newFundingRateBpsPerDay,
        userPubHex: pos.userPubHex,
        lpKey,
        contractScript: newScript,
        disputeClosure,
        endsAt: rolledAt + termSecs,
        ...(useV5
          ? {
              userArkScriptHex: hex.encode(userArkScript.pkScript),
              lpArkScriptHex: hex.encode(lpArkScript.pkScript),
              arkServerPubkeyHex: hex.encode(serverXOnly),
            }
          : {}),
        ...(useV6 ? { earlyExitFeeBps: useV7 && Number(pos.openingFeeBps ?? pos.disputeManifest?.opening_fee_bps ?? 0) > 0 ? 0 : EARLY_EXIT_FEE_BPS } : {}),
        ...(useV7
          ? {
              openingFeeBps: 0,
              feePayerRole: pos.disputeManifest?.fee_payer_role || pos.feePayerRole || "user",
              exitReserveSats: Number(rollExitReserve),
              oracleFeeSats: Number(pos.disputeManifest?.oracle_fee_sats ?? pos.oracleFeeSats ?? activeOracleFeeSats),
              oraclePayoutScripts:
                Number(pos.disputeManifest?.oracle_fee_sats ?? pos.oracleFeeSats ?? activeOracleFeeSats) > 0
                  ? pos.disputeManifest?.oracle_payout_scripts?.length
                    ? onServerKey(pos, hex.encode(serverXOnly), exitDelaySecs).disputeManifest.oracle_payout_scripts
                    : defaultOraclePayoutScripts(
                        (posQuorum?.oracles || []).map((o) => o.pubkey),
                        serverXOnly,
                        exitDelaySecs
                      )
                  : [],
              wipeoutThresholdBps: Number(pos.disputeManifest?.wipeout_threshold_bps ?? pos.wipeoutThresholdBps ?? activeWipeoutBps),
              watchtowerBounty: newBountyTerms(body, Number(newTotal), {
                expiresAt: added ? firstExpiry([rollCoin, added.coin]) : batchExpiresAt(rollCoin),
                endsAt: rolledAt + termSecs,
                openedAt: rolledAt,
              }),
            }
          : {}),
      });
      const disputeSpec = buildDisputeSpec(newScript, disputeClosure, posQuorum);
      const primaryOracle = posQuorum?.oracles?.[0];
      const oracleEventId = `btc${cur.toLowerCase()}-${rolledAt + termSecs}`;
      const refundLockTime = computeRefundLockTime({
        endsAt: rolledAt + termSecs,
        watchtowerStartAt: disputeManifest.watchtower_start_at,
      });
      const exitSuite = primaryOracle
        ? buildLpExitSuite({
            vtxoTxid: arkTx.id,
            vtxoVout: 0,
            totalCollateralSats: Number(newTotal),
            notionalUsd: notional,
            openSpotUsd: rollSpotUsd,
            side,
            contractScript: newScript,
            exitClosure,
            exitDelaySecs,
            userPubXOnly,
            lpKey,
            oraclePubHex: primaryOracle.pubkey,
            oracleEventId,
            watchtowerPubHex: body.watchtowerPubHex || lpKey.pubHex,
            watchtowerBackupPubs: body.watchtowerPubHex ? body.watchtowerBackupPubs : [],
            refundLockTime,
            disputeDelaySecs: lastDisputeDelaySecs(disputeManifest, exitDelaySecs),
            carriedInterestUsd: newCarriedInterestUsd,
            fundingRateBpsPerDay: newFundingRateBpsPerDay,
            termSecs,
            exitReserveSats: Number(rollExitReserve),
            includeAdaptorPayouts: false,
            disputeSpec,
          })
        : null;

      const arkTxB64 = base64.encode(arkTx.toPSBT());
      pendingRoll.set(pos.positionId, {
        pos,
        rollSpotUsd,
        accruedInterestUsd,
        newCarriedInterestUsd,
        newTotalCollateralSats: Number(newTotal),
        userSurplusSats: Number(userSurplus),
        lpSurplusSats: Number(lpSurplus),
        addedSats: Number(addedSats),
        lpCoin,
        termSecs,
        newFundingRateBpsPerDay,
        rolledAt,
        disputeManifest,
        contract: {
          oracleQuorum: posQuorum,
          contractPkScriptHex: hex.encode(newScript.pkScript),
          contractTapTreeHex: hex.encode(newScript.encode()),
          settleScriptHex: hex.encode(settleClosure.script),
          exitScriptHex: hex.encode(exitClosure.script),
          disputeScriptHex: disputeClosure.scriptHex,
          disputeControlBlockHex: disputeSpec.control_block_hex,
          disputeCsvSequence: disputeClosure.csvSequence,
          exitDelaySecs: Number(exitDelaySecs),
        },
        arkTxid: arkTx.id,
        arkTxB64,
        ckUnsignedB64,
        lpArkSig,
        lpCkSig,
        ckHash,
        settleLeafHash,
        exitSuite,
      });

      return {
        positionId: pos.positionId,
        rollSpotUsd,
        accruedInterestUsd,
        carriedInterestUsd: newCarriedInterestUsd,
        newTotalCollateralSats: Number(newTotal),
        userSurplusSats: Number(userSurplus),
        lpSurplusSats: Number(lpSurplus),
        // the user's app needs to see which coin the LP adds; both signatures stay here
        ...(lpCoin ? { topUpSats: Number(addedSats), lpCkB64: lpCoin.ckUnsignedB64, userSignsLast: true } : {}),
        termSecs,
        fundingRateBpsPerDay: rollTier.fundingRateBpsPerDay,
        arkTxB64,
        ckB64: ckUnsignedB64,
        checkpointTwoStep: true,
        exitSuite,
        disputeManifest,
      };
    }

    if (method === "roll/finalize") {
      const cpKey = `roll:${body.positionId}`;
      if (body.finished) {
        const cp = readPendingCheckpoints()[cpKey];
        if (!cp?.link || cp.arkTxid !== String(body.arkTxid || "").toLowerCase()) throw new RpcError(404, "unknown renewal");
        const pos = await settleUserSigned(cpKey, cp);
        if (!pos) throw new RpcError(409, "this renewal cannot be taken over now");
        return { positionId: body.positionId, vtxoTxid: pos.vtxoTxid };
      }
      refuseWhileRenewing(body.positionId);
      refuseWhileExiting(body.positionId);
      if (body.signedCkB64 && body.arkTxid && !body.signedArkTxB64) {
        return finishTwoStepCheckpoint(cpKey, body, "roll");
      }
      const signedArkTx = Transaction.fromPSBT(base64.decode(String(body.signedArkTxB64 || "")));
      const replay = body.twoStep ? await replayStepOne(cpKey, signedArkTx, "roll") : null;
      if (replay) return replay;
      const pend = pendingRoll.take(body.positionId, {
        position: store.read().positions[body.positionId],
        txid: signedArkTx.id,
      });
      try {
        verifyTapscriptSignatures(signedArkTx, 0, [pend.pos.userPubHex]);
      } catch {
        throw new RpcError(400, "the user's roll signature is missing or invalid");
      }
      if (pend.lpCoin) {
        // The LP hands over its signatures before it has the user's last one. The user could put the
        // checkpoint of the LP's coin on Bitcoin and leave it there, for the operator to take. Its
        // signature is linked to the user's: that would give the LP the user's as well.
        const { pointHex, sigHex } = body.link || {};
        const linked =
          /^0[23][0-9a-f]{64}$/i.test(String(pointHex)) &&
          /^[0-9a-f]{128}$/i.test(String(sigHex)) &&
          adaptorVerify(hex.decode(sigHex), hex.decode(pend.pos.userPubHex), pend.ckHash, pointHex);
        if (!linked) throw new RpcError(400, "a renewal in one transaction needs the user's linked signature; close and open again instead");
        refuseWhilePaused();
        refuseManyTopUps();
      }
      const disputeManifest = withUserSig(pend.disputeManifest, body.userManifestSigHex);
      const exitSuite = withUserRefundSig(pend.exitSuite, body.userRefundSigHex, {
        contractPkScriptHex: pend.contract.contractPkScriptHex,
        totalCollateralSats: pend.newTotalCollateralSats,
        exitScriptHex: pend.contract.exitScriptHex,
        userPubHex: pend.pos.userPubHex,
      });
      attachTapscriptSig(signedArkTx, 0, lpKey.pubXOnly, pend.settleLeafHash, pend.lpArkSig);
      if (pend.lpCoin) attachTapscriptSig(signedArkTx, 1, lpKey.pubXOnly, lpDefaultLeafHash, pend.lpCoin.arkSig);

      const cur = store.read().positions[body.positionId];
      if (pend.lpCoin) submittingTopUps.add(cpKey);
      return submitVerifiedSingleCk({
        cpKey,
        what: "roll",
        lpCoin: pend.lpCoin,
        link: pend.lpCoin ? { pointHex: body.link.pointHex, sigHex: body.link.sigHex } : null,
        priceGuard: {
          currency: (pend.pos.currency || "USD").toUpperCase(),
          userSide: pend.pos.side === "long" ? "long" : "short",
          spotUsd: Number(pend.rollSpotUsd),
        },
        signedArkTx,
        localArkTxB64: pend.arkTxB64,
        ckUnsignedB64: pend.ckUnsignedB64,
        userPubHex: pend.pos.userPubHex,
        lpCkSig: pend.lpCkSig,
        settleLeafHash: pend.settleLeafHash,
        twoStep: Boolean(body.twoStep && !body.signedCkB64),
        signedCkB64: body.signedCkB64,
        finalizeSpec: {
          kind: "roll",
          positionId: body.positionId,
          patch: {
            ...pend.contract,
            prevVtxoTxid: cur.vtxoTxid,
            vtxoTxid: pend.arkTxid,
            vtxoVout: 0,
            openSpotUsd: pend.rollSpotUsd,
            openSpotPrice: pend.rollSpotUsd,
            totalCollateralSats: pend.newTotalCollateralSats,
            termSecs: pend.termSecs,
            fundingRateBpsPerDay: pend.newFundingRateBpsPerDay,
            lastRolledAt: pend.rolledAt,
            disputeManifest,
            exitSuite,
            rollCount: Number(cur.rollCount || 0) + 1,
            // what the LP put in, for its result (see lp-result.mjs)
            ...(pend.addedSats ? { lpCollateralSats: Number(cur.lpCollateralSats || 0) + pend.addedSats } : {}),
            lastRollInterestUsd: pend.accruedInterestUsd,
            carriedInterestUsd: pend.newCarriedInterestUsd,
            lastRollUserSurplusSats: pend.userSurplusSats,
            totalPaidInterestSats: Number(cur.totalPaidInterestSats || 0) + Number(pend.userSurplusSats || 0),
          },
        },
      }).finally(() => submittingTopUps.delete(cpKey));
    }

    async function priceClosePosition(pos, distributableSats) {
      const cur = (pos.currency || "USD").toUpperCase();
      const side = pos.side === "long" ? "long" : "short";
      const notional = Number(pos.notional ?? pos.notionalUsd);
      // A close may use a price up to 2 min old when the feeds stall: the user's app checks it
      // against its own live price before signing, so an old price cannot pay the user less.
      const spot = await requireSpot(cur, CLOSE_SPOT_MAX_AGE_MS);
      const closeSpotUsd = spot.price;
      const elapsedSecs = fundedSecs(pos);
      const defaultSideFunding = side === "long" ? -fundingRateBpsPerDay : fundingRateBpsPerDay;
      const fundingBps = Number(pos.fundingRateBpsPerDay ?? defaultSideFunding);
      const prevCarriedInterestUsd = Number(pos.carriedInterestUsd || 0);
      const accruedInterestUsd =
        prevCarriedInterestUsd + notional * (fundingBps / 10_000) * (elapsedSecs / 86_400);
      const { userPayout, lpPayout } = splitClosePayout({
        side,
        notional,
        accruedInterestUsd,
        closeSpot: closeSpotUsd,
        distributableSats,
        exitReserveSats: BigInt(pos.exitReserveSats ?? pos.disputeManifest?.exit_reserve_sats ?? 0),
      });
      return { closeSpotUsd, accruedInterestUsd, userPayout, lpPayout };
    }

    if (method === "close/propose") {
      refuseWhileRenewing(body.positionId);
      const pos = store.read().positions[body.positionId];
      if (!pos) throw new RpcError(404, "unknown positionId");
      if (pos.status !== "open") throw new RpcError(400, `position is ${pos.status}`);
      if (await blindWatcher.hasActiveBlindExit(pos)) {
        throw new RpcError(409, "Blind Oracle exit already requested for this contract — settle at slot price");
      }
      refuseWhileLocked(pos);
      if (contractKeyState(pos) === "closed") throw new RpcError(400, KEY_CLOSED_TEXT);

      const { closeSpotUsd, accruedInterestUsd, userPayout, lpPayout } = await priceClosePosition(
        pos,
        BigInt(pos.totalCollateralSats)
      );

      const contractScript = VtxoScript.decode(hex.decode(pos.contractTapTreeHex));
      const settleScript = hex.decode(pos.settleScriptHex);
      const settleLeaf = contractScript.findLeaf(pos.settleScriptHex);
      const settleLeafHash = tapLeafHash(settleScript);
      const userArkScript = buildDefaultArkScript(hex.decode(pos.userPubHex), serverXOnly, exitDelaySecs);

      const { arkTx, checkpoints } = buildOffchainTx(
        [
          {
            txid: pos.vtxoTxid,
            vout: pos.vtxoVout,
            value: pos.totalCollateralSats,
            tapLeafScript: settleLeaf,
            tapTree: contractScript.encode(),
          },
        ],
        [
          { script: userArkScript.pkScript, amount: userPayout },
          { script: lpArkScript.pkScript, amount: lpPayout },
        ],
        checkpointTapscript
      );
      const ck = checkpoints[0];
      const ckHash = tapscriptSighash(ck, 0, [contractScript.pkScript], [BigInt(pos.totalCollateralSats)], settleScript);
      const arkHash = tapscriptSighash(arkTx, 0, [ck.getOutput(0).script], [ck.getOutput(0).amount], settleScript);

      // Both LP signatures stay here until the user returns the signed proposal in time
      const lpArkSig = schnorrSign(lpKey, arkHash);
      const ckUnsignedB64 = base64.encode(ck.toPSBT());
      const lpCkSig = schnorrSign(lpKey, ckHash);

      const arkTxB64 = base64.encode(arkTx.toPSBT());
      pendingClose.set(pos.positionId, {
        pos,
        closeSpotUsd,
        accruedInterestUsd,
        userPayoutSats: Number(userPayout),
        lpPayoutSats: Number(lpPayout),
        arkTxid: arkTx.id,
        arkTxB64,
        ckUnsignedB64,
        lpArkSig,
        lpCkSig,
        settleLeafHash,
      });

      return {
        positionId: pos.positionId,
        closeSpotUsd,
        accruedInterestUsd,
        userPayoutSats: Number(userPayout),
        lpPayoutSats: Number(lpPayout),
        arkTxB64,
        ckB64: ckUnsignedB64,
        checkpointTwoStep: true,
      };
    }

    if (method === "close/finalize") {
      refuseWhileRenewing(body.positionId);
      const cpKey = `close:${body.positionId}`;
      if (body.signedCkB64 && body.arkTxid && !body.signedArkTxB64) {
        return finishTwoStepCheckpoint(cpKey, body, "close");
      }
      const signedArkTx = Transaction.fromPSBT(base64.decode(String(body.signedArkTxB64 || "")));
      const replay = body.twoStep ? await replayStepOne(cpKey, signedArkTx, "close") : null;
      if (replay) return replay;
      const pend = pendingClose.take(body.positionId, {
        position: store.read().positions[body.positionId],
        txid: signedArkTx.id,
      });
      try {
        verifyTapscriptSignatures(signedArkTx, 0, [pend.pos.userPubHex]);
      } catch {
        throw new RpcError(400, "the user's close signature is missing or invalid");
      }
      attachTapscriptSig(signedArkTx, 0, lpKey.pubXOnly, pend.settleLeafHash, pend.lpArkSig);

      return submitVerifiedSingleCk({
        cpKey,
        what: "close",
        priceGuard: {
          currency: (pend.pos.currency || "USD").toUpperCase(),
          userSide: pend.pos.side === "long" ? "long" : "short",
          spotUsd: Number(pend.closeSpotUsd),
        },
        signedArkTx,
        localArkTxB64: pend.arkTxB64,
        ckUnsignedB64: pend.ckUnsignedB64,
        userPubHex: pend.pos.userPubHex,
        lpCkSig: pend.lpCkSig,
        settleLeafHash: pend.settleLeafHash,
        twoStep: Boolean(body.twoStep && !body.signedCkB64),
        signedCkB64: body.signedCkB64,
        finalizeSpec: {
          kind: "close",
          positionId: body.positionId,
          patch: {
            status: "closed",
            closedAt: Math.floor(Date.now() / 1000),
            closeSpotUsd: pend.closeSpotUsd,
            accruedInterestUsd: pend.accruedInterestUsd,
            closeTxid: pend.arkTxid,
            userPayoutSats: pend.userPayoutSats,
            lpPayoutSats: pend.lpPayoutSats,
          },
        },
      });
    }

    if (method === "close_l1/propose") {
      refuseWhileRenewing(body.positionId);
      refuseWhileExiting(body.positionId);
      const data = store.read();
      const pos = data.positions[body.positionId];
      if (!pos) throw new RpcError(404, "unknown positionId");
      if (pos.status !== "open") throw new RpcError(400, `position is ${pos.status}`);
      refuseWhileLocked(pos);
      if (!pos.contractTapTreeHex || !pos.exitScriptHex) {
        throw new RpcError(400, "position lacks Leaf 1 script data for cooperative L1 close");
      }

      const vout = Number(pos.vtxoVout || 0);
      const st = await esploraFetch(`/tx/${pos.vtxoTxid}/status`);
      if (!st?.confirmed) {
        throw new RpcError(400, "position is still offchain on Arkade — use close/propose");
      }
      const spend = await esploraFetch(`/tx/${pos.vtxoTxid}/outspend/${vout}`).catch(() => null);
      if (spend?.spent) {
        throw new RpcError(409, "contract coin is already spent onchain");
      }

      const tipHash = String(await esploraFetch("/blocks/tip/hash")).trim();
      const tipBlock = await esploraFetch(`/block/${tipHash}`);
      const delay = Number(pos.exitDelaySecs || Number(exitDelaySecs));
      const csv = csvMaturityStatus({
        confirmed: true,
        blockTime: Number(st.block_time || 0),
        tipMedianTime: Number(tipBlock?.mediantime || Math.floor(Date.now() / 1000)),
        exitDelaySecs: delay,
      });
      if (!csv.ready) {
        const mins = csv.remainingSecs == null ? "?" : Math.ceil(csv.remainingSecs / 60);
        throw new RpcError(400, `L1 exit delay (CSV) not elapsed yet (~${mins} min remaining)`);
      }

      const feeRateSatVb = Math.max(1, Number(await onchainProvider.getFeeRate().catch(() => 2)) || 2);
      const minerFeeSats = computeL1CloseFeeSats(feeRateSatVb);
      const total = BigInt(pos.totalCollateralSats);
      if (total <= DUST * 2n + BigInt(minerFeeSats)) {
        throw new RpcError(400, "contract collateral too small after L1 close miner fee");
      }

      const { closeSpotUsd, accruedInterestUsd, userPayout, lpPayout } = await priceClosePosition(
        pos,
        total - BigInt(minerFeeSats)
      );
      const built = buildCooperativeL1CloseTx({
        vtxoTxid: pos.vtxoTxid,
        vtxoVout: vout,
        totalCollateralSats: pos.totalCollateralSats,
        contractTapTreeHex: pos.contractTapTreeHex,
        exitScriptHex: pos.exitScriptHex,
        exitDelaySecs: delay,
        userPubHex: pos.userPubHex,
        lpPubHex: lpKey.pubHex,
        userPayoutSats: userPayout,
        lpPayoutSats: lpPayout,
        minerFeeSats,
      });
      const lpSig = schnorrSign(lpKey, built.sighash);

      pendingCloseL1.set(pos.positionId, {
        pos,
        arkTxid: built.txid, // reused by createProposals().take() txid check
        closeSpotUsd,
        accruedInterestUsd,
        userPayoutSats: built.userPayoutSats,
        lpPayoutSats: built.lpPayoutSats,
        minerFeeSats: built.minerFeeSats,
        rawUnsignedTxHex: built.rawUnsignedTxHex,
        sighash: built.sighash,
        lpSig,
        exitScript: built.exitScript,
        exitControlBlock: built.exitControlBlock,
      });

      return {
        positionId: pos.positionId,
        closeSpotUsd,
        accruedInterestUsd,
        userPayoutSats: built.userPayoutSats,
        lpPayoutSats: built.lpPayoutSats,
        minerFeeSats: built.minerFeeSats,
        feeRateSatVb,
        csvSequence: built.csvSequence,
        txid: built.txid,
        rawUnsignedTxHex: built.rawUnsignedTxHex,
        sighashHex: built.sighashHex,
        exitScriptHex: built.exitScriptHex,
        exitControlBlockHex: built.exitControlBlockHex,
      };
    }

    if (method === "close_l1/finalize") {
      refuseWhileRenewing(body.positionId);
      refuseWhileExiting(body.positionId);
      const pend = pendingCloseL1.take(body.positionId, {
        position: store.read().positions[body.positionId],
        txid: String(body.txid || ""),
      });
      const userSigHex = String(body.userSigHex || "").trim().toLowerCase();
      if (!/^[0-9a-f]{128}$/.test(userSigHex)) {
        throw new RpcError(400, "userSigHex must be a 64-byte hex Schnorr signature");
      }
      let finalized;
      try {
        finalized = finalizeCooperativeL1CloseTx({
          rawUnsignedTxHex: pend.rawUnsignedTxHex,
          lpSig: pend.lpSig,
          userSig: userSigHex,
          exitScript: pend.exitScript,
          exitControlBlock: pend.exitControlBlock,
          userPubXOnly: pend.pos.userPubHex,
          lpPubXOnly: lpKey.pubXOnly,
          sighash: pend.sighash,
        });
      } catch (err) {
        throw new RpcError(400, err?.message || "invalid signature for L1 close");
      }

      let broadcastTxid;
      try {
        broadcastTxid = String(await esploraFetch("/tx", finalized.rawSignedTxHex)).trim();
      } catch (err) {
        throw new RpcError(502, `L1 close broadcast failed: ${err?.message || err}`);
      }

      store.update((d) => {
        const cur = d.positions?.[body.positionId];
        if (!cur) return;
        Object.assign(cur, {
          status: "closed",
          settledOnchain: true,
          closedAt: Math.floor(Date.now() / 1000),
          closeSpotUsd: pend.closeSpotUsd,
          accruedInterestUsd: pend.accruedInterestUsd,
          closeTxid: broadcastTxid || finalized.txid,
          unrollCache: undefined,
          userPayoutSats: pend.userPayoutSats,
          lpPayoutSats: pend.lpPayoutSats,
        });
      });
      console.log(
        `  LP L1 close    : ${body.positionId} -> user ${pend.userPayoutSats}, LP ${pend.lpPayoutSats} sats (fee ${pend.minerFeeSats} sats, tx ${(broadcastTxid || finalized.txid).slice(0, 14)}...)`
      );
      return {
        positionId: body.positionId,
        closeTxid: broadcastTxid || finalized.txid,
        rawSignedTxHex: finalized.rawSignedTxHex,
        closeSpotUsd: pend.closeSpotUsd,
        accruedInterestUsd: pend.accruedInterestUsd,
        userPayoutSats: pend.userPayoutSats,
        lpPayoutSats: pend.lpPayoutSats,
        minerFeeSats: pend.minerFeeSats,
      };
    }

    if (method === "finalize/recover") {
      // A user's lock with this LP was submitted but never finalized, and the signed
      // checkpoints were lost. The user fetched the pending tx from Arkade and signed their
      // checkpoint; the LP signs its own and finalizes. Only for a tx the LP already agreed to:
      // one of its positions (or pending finalizes) must reference this ark txid.
      const arkTxid = String(body.arkTxid || "").toLowerCase();
      const data = store.read();
      const pos = data.positions?.[body.positionId];
      const known =
        (pos && String(pos.vtxoTxid || "").toLowerCase() === arkTxid) ||
        (body.positionId && data.pendingFinalizes?.[arkTxid]?.positionId === body.positionId) ||
        Object.values(data.pendingOpens || {}).some((r) => r.arkTxid === arkTxid);

      const { arkTx: pendingArkTx, checkpoints } = parsePendingTx({
        arkTxid,
        finalArkTxB64: body.finalArkTxB64,
        checkpointsB64: body.checkpointsB64,
      });
      // Without a record (a lock from before records were kept), the LP's own valid signature
      // on the ark tx proves it agreed to exactly this transaction.
      if (!known && !hasValidSignatureFrom(pendingArkTx, lpKey.pubXOnly)) {
        throw new RpcError(404, "no LP position for this transaction and no LP signature on it");
      }
      const serverKeys = [serverXOnly, ...deprecatedServerPubkeys];
      if (!serverKeys.some((k) => hasValidSignatureFrom(pendingArkTx, k))) {
        throw new RpcError(400, "pending ark transaction lacks valid Arkade server signature");
      }
      const mine = ownCheckpointIndex(checkpoints, hex.encode(lpArkScript.pkScript));
      if (mine < 0) throw new RpcError(400, "the pending transaction has no LP checkpoint");
      const signed = [...body.checkpointsB64];
      signed[mine] = signCheckpoint(checkpoints[mine], {
        privHex: lpKey.privHex,
        leafScript: lpDefaultLeafScript,
      });
      await arkProvider.finalizeTx(arkTxid, signed);
      console.log(
        `  LP recover     : finalized stuck tx ${arkTxid.slice(0, 14)}... ${body.positionId ? `for ${body.positionId}` : "(no position record; refund follows)"}`
      );
      const recovered = store.update((d) => {
        if (d.pendingFinalizes?.[arkTxid]) return applyPendingFinalize(d, arkTxid);
        const adopted = adoptPendingOpen(d, arkTxid);
        if (adopted) return adopted;
        const p = body.positionId ? d.positions[body.positionId] : null;
        if (p && p.status === "submitted") p.status = "open";
        return p || { arkTxid, finalized: true, recorded: false };
      });
      // null: a queued finalize without a position record
      if (recovered?.positionId) unsettledOpens.delete(recovered.positionId);
      return recovered;
    }

    if (method === "refund/propose") {
      // A contract this LP has no record of (a recovered lock from before records were kept):
      // pay both parties back what they put in, through the cooperative settle leaf. The LP's
      // share is computed from the ark tx that created the contract, so it gets exactly its
      // contribution back; the user gets the rest.
      const contractTxid = String(body.contractTxid || "").toLowerCase();
      const contractVout = Number(body.contractVout || 0);
      const userPub = hex.decode(String(body.userPubHex || ""));
      if (userPub.length !== 32) throw new RpcError(400, "userPubHex must be a 32-byte x-only key");
      refuseOpenContract(contractTxid);

      const coinRes = await indexerProvider.getVtxos({ outpoints: [{ txid: contractTxid, vout: contractVout }] });
      const coin = (coinRes?.vtxos || [])[0];
      if (!coin) throw new RpcError(404, "contract coin not found on Arkade");
      if (coin.isSpent) throw new RpcError(400, "contract coin is already spent");

      const contractScript = VtxoScript.decode(hex.decode(String(body.contractTapTreeHex || "")));
      if (hex.encode(contractScript.pkScript) !== String(coin.script || "").toLowerCase()) {
        throw new RpcError(400, "contractTapTreeHex does not match the contract coin");
      }
      let settleScript;
      let settleLeaf;
      // Arkade may have replaced the key this contract was made with
      for (const key of [serverXOnly, ...deprecatedServerPubkeys]) {
        settleScript = MultisigTapscript.encode({ pubkeys: [userPub, lpKey.pubXOnly, toXOnly(key)] }).script;
        try {
          settleLeaf = contractScript.findLeaf(hex.encode(settleScript));
          break;
        } catch {}
      }
      if (!settleLeaf) throw new RpcError(400, "contract has no user/LP/server settle leaf");
      const settleScriptHex = hex.encode(settleScript);

      // LP contribution from the creating ark tx and its checkpoints
      const vt = await indexerProvider.getVirtualTxs([contractTxid]);
      if (!vt?.txs?.length) throw new RpcError(404, "creating transaction not found");
      const createTx = Transaction.fromPSBT(base64.decode(vt.txs[0]), { allowUnknown: true });
      const ckTxids = [];
      for (let i = 0; i < createTx.inputsLength; i++) ckTxids.push(hex.encode(createTx.getInput(i).txid));
      const ckRes = await indexerProvider.getVirtualTxs(ckTxids);
      const createCks = (ckRes?.txs || []).map((b) => Transaction.fromPSBT(base64.decode(b), { allowUnknown: true }));
      const lpShare = contributionOf({ arkTx: createTx, checkpoints: createCks, ownPkScriptHex: hex.encode(lpArkScript.pkScript) });
      const total = BigInt(coin.value);
      if (lpShare <= 0n || lpShare >= total) throw new RpcError(400, `LP contribution ${lpShare} does not fit the contract`);
      const userShare = total - lpShare;
      if (userShare < BigInt(DUST)) throw new RpcError(400, "user share below dust");

      const userArkScript = buildDefaultArkScript(userPub, serverXOnly, exitDelaySecs);
      const { arkTx, checkpoints } = buildOffchainTx(
        [
          {
            txid: contractTxid,
            vout: contractVout,
            value: Number(total),
            tapLeafScript: settleLeaf,
            tapTree: contractScript.encode(),
          },
        ],
        [
          { script: userArkScript.pkScript, amount: userShare },
          { script: lpArkScript.pkScript, amount: lpShare },
        ],
        checkpointTapscript
      );
      const ck = checkpoints[0];
      const settleLeafHash = tapLeafHash(settleScript);
      const ckHash = tapscriptSighash(ck, 0, [contractScript.pkScript], [total], settleScript);
      const arkHash = tapscriptSighash(arkTx, 0, [ck.getOutput(0).script], [ck.getOutput(0).amount], settleScript);
      const lpArkSig = schnorrSign(lpKey, arkHash);
      attachTapscriptSig(arkTx, 0, lpKey.pubXOnly, settleLeafHash, lpArkSig);
      const ckUnsignedB64 = base64.encode(ck.toPSBT());
      const arkTxB64 = base64.encode(arkTx.toPSBT());
      const userPubHex = hex.encode(userPub);
      pendingRefund.set(contractTxid, {
        arkTxid: arkTx.id,
        arkTxB64,
        ckUnsignedB64,
        lpArkSig,
        lpCkSig: schnorrSign(lpKey, ckHash),
        settleLeafHash,
        userPubHex,
        userShare: Number(userShare),
        lpShare: Number(lpShare),
      });
      return {
        contractTxid,
        lpPubHex: lpKey.pubHex,
        userRefundSats: Number(userShare),
        lpRefundSats: Number(lpShare),
        settleScriptHex,
        arkTxB64,
        ckB64: ckUnsignedB64,
        checkpointTwoStep: true,
      };
    }

    if (method === "refund/finalize") {
      const contractTxid = String(body.contractTxid || "").toLowerCase();
      refuseOpenContract(contractTxid); // it may have been set open since the proposal
      const cpKey = `refund:${contractTxid}`;
      if (body.signedCkB64 && body.arkTxid && !body.signedArkTxB64) {
        return finishTwoStepCheckpoint(cpKey, body, "refund");
      }
      const signedArkTx = Transaction.fromPSBT(base64.decode(String(body.signedArkTxB64 || "")));
      const replay = body.twoStep ? await replayStepOne(cpKey, signedArkTx, "refund") : null;
      if (replay) return replay;
      const pend = pendingRefund.get(contractTxid);
      if (!pend) throw new RpcError(404, "unknown pending refund");
      if (signedArkTx.id !== pend.arkTxid) {
        throw new RpcError(400, "signed transaction is not the proposed refund");
      }
      try {
        verifyTapscriptSignatures(signedArkTx, 0, [pend.userPubHex]);
      } catch {
        throw new RpcError(400, "the user's refund signature is missing or invalid");
      }
      const hasLpSig = (signedArkTx.getInput(0).tapScriptSig || []).some(
        ([k]) => hex.encode(k.pubKey) === lpKey.pubHex
      );
      if (!hasLpSig) {
        attachTapscriptSig(signedArkTx, 0, lpKey.pubXOnly, pend.settleLeafHash, pend.lpArkSig);
      }
      // Taken before the submit, so a retry that arrives meanwhile cannot submit it again
      pendingRefund.delete(contractTxid);
      return submitVerifiedSingleCk({
        cpKey,
        what: "refund",
        signedArkTx,
        localArkTxB64: pend.arkTxB64,
        ckUnsignedB64: pend.ckUnsignedB64,
        userPubHex: pend.userPubHex,
        lpCkSig: pend.lpCkSig,
        settleLeafHash: pend.settleLeafHash,
        twoStep: Boolean(body.twoStep && !body.signedCkB64),
        signedCkB64: body.signedCkB64,
        finalizeSpec: {
          kind: "refund",
          positionId: null,
          patch: {},
        },
        refund: { contractTxid, userShare: pend.userShare, lpShare: pend.lpShare },
      }).catch((err) => {
        // it failed: the same proposal may be tried again, unless a newer one took its place
        if (!pendingRefund.has(contractTxid)) pendingRefund.set(contractTxid, pend);
        throw err;
      });
    }

    throw new RpcError(404, `unknown method: ${method}`);
  }

  let server = null;
  if (enableHttp) {
    server = http.createServer(async (req, res) => {
      try {
        if (req.method === "OPTIONS") {
          res.writeHead(204, {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type",
          });
          return res.end();
        }
        const url = new URL(req.url, `http://127.0.0.1:${actualPort}`);
        const routeKey = `${req.method} ${url.pathname}`;
        const routeMap = LP_HTTP_ROUTES;
        const method = routeMap[routeKey];
        if (!method) return sendJson(res, 404, { error: "not found" });
        const body = req.method === "POST" ? await readJsonBody(req) : {};
        const result = await handleRpc(method, body);
        return sendJson(res, 200, result);
      } catch (err) {
        const status = err instanceof RpcError ? err.status : 500;
        sendJson(res, status, { error: err?.message || String(err) });
      }
    });
    await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
    actualPort = server.address().port;
  }

  // Start NIP-17 encrypted P2P listener on Nostr relays whenever relays are configured
  let nip17Peer = null;
  let irohServer = null;
  let nip17Connected = 0;
  let publishTimer = null;
  let initialPublish = null;
  if (relays.length > 0) {
    nip17Peer = new Nip17Peer(lpKey, relays, {
      onRequest: (method, params, senderPubkey, context) => handleRpc(method, params, senderPubkey, context),
    });
    const peer = nip17Peer;
    const irohStart = enableIroh
      ? startIrohServer({ handleWrap: (wrap) => peer.handleDirectWrap(wrap), relayUrls: irohRelayUrls })
          .then((srv) => {
            irohServer = srv;
            if (logStartup) console.log(`  iroh           : ${srv.route()?.relayUrl || "?"} (relay only, endpoint ${srv.endpointId.slice(0, 12)}…)`);
          })
          .catch((err) => console.warn(`  iroh           : off (${err?.message || err})`))
      : Promise.resolve();
    nip17Connected = await nip17Peer.connect();
    await irohStart;
    initialPublish = await buildAndPublishOffer().catch((err) => ({
      error: err?.message || String(err),
      relayResult: { okRelays: [], failedRelays: [] },
    }));
    let lastPublishError = initialPublish?.error || null;
    publishTimer = setInterval(() => {
      buildAndPublishOffer()
        .then((r) => {
          if (lastPublishError) {
            console.log(`[LP offers] publishing again (${r?.events?.length || 0} offer(s) to ${r?.relayResult?.okRelays?.length || 0} relays)`);
            lastPublishError = null;
          }
        })
        .catch((err) => {
          const msg = err?.message || String(err);
          // log each new error once, not on every publish
          if (msg !== lastPublishError) console.warn(`[LP offers] publish failed: ${msg}`);
          lastPublishError = msg;
        });
    }, publishIntervalMs);
    publishTimer.unref?.();
  }

  async function publishStatusNote(text, status = "online") {
    if (!publishStatusNotes || relays.length === 0 || !text) {
      return { okRelays: [], failedRelays: [], skipped: true };
    }
    const note = createSignedStatusNote(lpKey, text, { status });
    const res = nip17Peer
      ? await nip17Peer.publishEvents([note], { relays, timeoutMs: 4_000 })
      : await publishOfferToRelays(note, relays, 4_000);
    if (logStartup) {
      console.log(
        `  LP status note : [${status}] published to ${res.okRelays.length}/${relays.length} relays`
      );
    }
    return { ...res, event: note };
  }

  // Automatic L1 boarding -> Arkade onboarding: whenever confirmed sats arrive at the LP's
  // boarding address (e.g. funded via L1 Mutinynet/Bitcoin), onboard them into spendable Arkade VTXOs.
  let onboarding = false;
  async function onboardLpBoardingUtxos() {
    if (onboarding || settling || opensInProgress() > 0 || pendingRoll.count() > 0 || pendingClose.count() > 0 || pendingCloseL1.count() > 0) return;
    onboarding = true;
    try {
      const bal = await wallet.getBalance();
      const confirmed = Number(bal?.boarding?.confirmed || 0);
      if (confirmed < 1_000) return;
      console.log(`  LP onboard     : boarding ${confirmed.toLocaleString()} confirmed L1 sats into Arkade...`);
      const txid = await new Ramps(wallet).onboard(info.fees);
      console.log(`  LP onboard     : boarded ${confirmed.toLocaleString()} sats into Arkade (${txid || "ok"})`);
      if (relays.length > 0) {
        buildAndPublishOffer().catch(() => {});
        publishStatusNote(
          `⚡ ${lpName} boarded +${confirmed.toLocaleString()} sats into Arkade liquidity #p2pfiat`,
          "online"
        ).catch(() => {});
      }
    } catch (err) {
      console.warn(`  LP onboard     : skipped (${err?.message || err})`);
    } finally {
      onboarding = false;
    }
  }
  const onboardTimer = setInterval(() => {
    onboardLpBoardingUtxos().catch(() => {});
  }, 5 * 60 * 1000);
  onboardTimer.unref?.();
  const bootOnboardTimer = setTimeout(() => {
    onboardLpBoardingUtxos().catch(() => {});
  }, 10_000);
  bootOnboardTimer.unref?.();

  // Renew the LP's coins through a batch before they expire or their exit chain gets long.
  const coinsInUse = () =>
    settling || onboarding || opensInProgress() > 0 || pendingRoll.count() > 0 || pendingClose.count() > 0 || pendingCloseL1.count() > 0;
  async function renewLpCoins(reason, thresholdSeconds) {
    settling = true;
    try {
      const manager = await wallet.getVtxoManager();
      const txid = await manager.renewVtxos(undefined, { thresholdSeconds, split: renewSplit });
      console.log(`  LP VTXO round  : renewed coins (${reason}) in batch ${txid || "ok"}`);
      return txid;
    } finally {
      settling = false;
    }
  }
  /** Arkade has a new key: the coins still under a former one go along, free, with a payment to the LP itself. */
  async function moveLpCoinsToNewKey() {
    const coins = await wallet.getVtxos();
    if (onScript(coins, lpArkScript).length === coins.length || coinsInUse()) return;
    settling = true;
    try {
      const sats = movedSats(await (await wallet.getVtxoManager()).migrateDeprecatedSignerVtxos());
      if (sats) console.log(`  LP server key  : moved ${sats.toLocaleString()} sats to Arkade's new key`);
    } finally {
      settling = false;
    }
  }
  /**
   * The key is read once, at the start, and every contract is checked against it. So when Arkade has
   * another one, this LP needs a restart, as soon as nothing is half done.
   */
  let keyChangeSaid = false;
  async function checkServerKey() {
    const now = hex.encode(toXOnly(hex.decode((await arkProvider.getInfo()).signerPubkey)));
    if (now === hex.encode(serverXOnly)) return false;
    if (!keyChangeSaid) console.warn(`  LP server key  : Arkade has a new key (${now.slice(0, 12)}…); restarting once nothing is in progress`);
    keyChangeSaid = true;
    if (coinsInUse() || [...renewals.values()].some((x) => x.started)) return false;
    onServerKeyChange?.();
    return true;
  }
  const serverKeyTimer = setInterval(() => {
    checkServerKey().catch(() => {});
  }, 5 * 60_000);
  serverKeyTimer.unref?.();
  async function compactLpVtxos() {
    if (coinsInUse()) return;
    try {
      await moveLpCoinsToNewKey();
      const coins = await coinsWithSteps();
      const deepest = Math.max(0, ...coins.map((c) => c.steps || 0));
      // refreshPlan's own limit is for a user's few coins; the LP renews whenever it is free
      const plan = refreshPlan(coins, { maxHops: deepest > LP_MAX_STEPS ? Infinity : 0 });
      if (!plan || coinsInUse()) return;
      await renewLpCoins(Number.isFinite(deepest) ? `${plan.reason.replace("Infinity", deepest)}` : plan.reason, plan.thresholdSeconds);
    } catch (err) {
      console.warn(`  LP VTXO round  : skipped (${err?.message || err})`);
    }
  }
  // Keep finalizing txs whose finalize failed (also those left by a previous run).
  const finalizeRetryTimer = setInterval(() => {
    retryPendingFinalizes().catch(() => {});
  }, 30_000);
  finalizeRetryTimer.unref?.();
  const bootFinalizeTimer = setTimeout(() => {
    const d = store.read();
    const n = Object.keys(d.pendingFinalizes || {}).length + Object.keys(d.pendingOpens || {}).length;
    if (n > 0) console.log(`  LP finalize    : ${n} submitted tx(s) awaiting Arkade finalization; retrying`);
    retryPendingFinalizes().catch(() => {});
  }, 5_000);
  bootFinalizeTimer.unref?.();

  // Forced exits: when the operator asks for one, when a coin is about to expire, or someone else put a coin onchain (see lp-exit.mjs and lp-admin.mjs).
  const exitIdentity = SingleKey.fromHex(lpKey.privHex);
  const exitBumper = await OnchainWallet.create(exitIdentity, info.network, onchainProvider);
  const forcedExits = createForcedExits({
    store,
    indexerProvider,
    onchainProvider,
    bumper: exitBumper,
    esplora: esploraFetch,
    requestSig: (pub, params) => {
      if (!nip17Peer) throw new Error("no Nostr relays");
      return nip17Peer.request(pub, "sign_dispute", params, DISPUTE_RPC_TIMEOUT_MS);
    },
    requestExit: (pub, params) => {
      if (!nip17Peer) throw new Error("no Nostr relays");
      return nip17Peer.request(pub, "request_exit", params, DISPUTE_RPC_TIMEOUT_MS);
    },
    relays: [...relays],
    getSpot: async (cur) => (await requireSpot(cur)).price,
    records: (outpoint, oraclePubs) => fetchDisputeRecords(outpoint, [...relays], oraclePubs),
    lpPubHex: lpKey.pubHex,
    signAsLp: (sighash) => schnorrSign(lpKey, sighash),
    finishRenewal: applyUserSigned,
    checkpointDelaySecs: checkpointDelayOf(info),
  });
  const exitTimer = setInterval(() => {
    forcedExits.tick().catch((err) => console.warn(`  LP exit        : ${err?.message || err}`));
  }, 3 * 60_000);
  exitTimer.unref?.();
  // Do the oracles still publish prices? Without a quorum of them no exit or settlement works.
  oracleWatch = createOracleWatch({
    oracles: oracleQuorum.oracles,
    threshold: Number(oracleQuorum.threshold || 2),
    fetchNewest: (authors, since) => fetchNewestByAuthor({ relays: [...relays], authors, since }),
  });
  const oracleWatchBoot = setTimeout(() => oracleWatch.check().catch(() => {}), 60_000);
  oracleWatchBoot.unref?.();
  const oracleWatchTimer = setInterval(() => oracleWatch.check().catch(() => {}), ORACLE_WATCH_MS);
  oracleWatchTimer.unref?.();
  const blindWatcher = createBlindExitWatcher({
    store,
    arkProvider,
    relays: [...relays],
    lpKey,
    serverXOnly,
    deprecatedServerPubkeys,
    checkpointTapscript,
    isOnchain: (pos) => isOnBitcoin(pos.vtxoTxid), // unknown: ask again later rather than have the wrong payout signed
    requestExit: (pub, params) => {
      if (!nip17Peer) throw new Error("no Nostr relays");
      return nip17Peer.request(pub, "request_exit", params, DISPUTE_RPC_TIMEOUT_MS);
    },
    requestDisputeSig: (pub, params) => {
      if (!nip17Peer) throw new Error("no Nostr relays");
      return nip17Peer.request(pub, "sign_dispute", params, DISPUTE_RPC_TIMEOUT_MS);
    },
  });
  const blindWatchTimer = setInterval(() => {
    blindWatcher.tick().catch((err) => console.warn(`  Blind watch    : ${err?.message || err}`));
  }, 30_000);
  blindWatchTimer.unref?.();
  // Network counters for the console (see net-monitor.mjs): cheap, local, no extra requests
  const netMonitor = createNetMonitor({ ledger: trafficLedger });
  netMonitor.sample();
  const netTimer = setInterval(() => netMonitor.sample(), DEFAULT_SAMPLE_MS);
  netTimer.unref?.();
  // Bug reports from the app go to a separate inbox key; fetched every 10 minutes, no open socket.
  let bugInbox = null;
  let bugPollTimer = null;
  let bugFirstPoll = null;
  if (process.env.LP_BUG_INBOX !== "0" && relays.length > 0) {
    try {
      bugInbox = createBugInbox({
        key: loadOrCreateBugKey(path.join(dataDir, "bug-report-key.json")),
        relays,
        file: path.join(dataDir, "bug-reports.json"),
      });
      console.log(`  Bug inbox      : ${bugInbox.snapshot().npub}`);
      const pollBugs = () => bugInbox.poll().catch((err) => console.warn(`  Bug inbox      : ${err?.message || err}`));
      bugFirstPoll = setTimeout(pollBugs, 60_000);
      bugFirstPoll.unref?.();
      bugPollTimer = setInterval(pollBugs, BUG_POLL_MS);
      bugPollTimer.unref?.();
    } catch (err) {
      console.warn(`  Bug inbox      : off (${err?.message || err})`);
    }
  }
  // The LP's money on Bitcoin; the operator moves a chosen amount of it to Arkade.
  const lpBitcoin = createLpBitcoin({
    scripts: [serverXOnly, ...deprecatedServerPubkeys].map((key) => buildDefaultArkScript(lpKey.pubXOnly, key, exitDelaySecs)),
    exitDelaySecs: Number(exitDelaySecs),
    lpKey,
    feeAddress: exitBumper.address,
    getBoardingAddress: () => wallet.getBoardingAddress(),
    network: exitBumper.network, // the one its address is made with
    esplora: esploraFetch,
    indexerProvider,
    getFeeRate: () => onchainProvider.getFeeRate(),
    feesInUse: forcedExits.feesInUse,
  });
  const startedAt = Math.floor(Date.now() / 1000);
  const orderMarket = createOrderMarket({ relays: () => relays, network: info.network });
  /** Everything this LP can offer, each with an id to cancel it by. */
  const offersList = async () => {
    const { settings } = store.read();
    // every term, also without a rate now: a cancelled one must stay there to offer it again
    const rates = new Map(lockedOffers.current().map((t) => [t.termSecs, t]));
    const terms = !offersLocks ? [] : LOCKED_TERM_DAYS.map((days) => rates.get(days * 86_400) || { termSecs: days * 86_400, fundingRateBpsPerDay: null, lockFeeBps: null });
    return {
      orders: (await ordersNow(warmSpot)).map(({ order, left, state }) => ({ ...order, left, state })),
      locked: terms.map((t) => ({ id: lockedId(t.termSecs), ...t, on: !isOff(settings, lockedId(t.termSecs)) })),
      unlocked: tiers.map((t) => ({ id: tierId(t.termSecs), ...t, on: !isOff(settings, tierId(t.termSecs)) })),
      canLock: offersLocks,
      maxNotional,
    };
  };
  const ownOfferIds = () => [...tiers.map((t) => tierId(t.termSecs)), ...(offersLocks ? LOCKED_TERM_DAYS.map((days) => lockedId(days * 86_400)) : [])];
  const adminChannel = serveAdmin(path.join(dataDir, "admin"), {
    ...forcedExits.commands,
    overview: async () => {
      const [coins, balance, list, bitcoin] = await Promise.all([
        coinsWithSteps(),
        getArkBalance(),
        forcedExits.commands.list(),
        lpBitcoin.summary().catch((err) => ({ error: err?.message || String(err) })),
      ]);
      const data = store.read();
      return buildOverview({
        paused: isPaused(),
        renewFeeSats: renewFee(coins),
        result: results(data.positions, list.positions, { faucetClaims: data.faucetClaims }),
        lp: { name: lpName, pubkey: lpKey.pubHex, network: info.network, startedAt, arkAddress: await wallet.getAddress() },
        balance,
        coins,
        bitcoin,
        list,
        positions: data.positions || {},
        relays: { connected: nip17Peer?.getConnectedRelays?.() || [], all: relays },
        offers: await offersList(),
        tiers, // for a console from before `offers`
        pending: { finalizes: Object.keys(data.pendingFinalizes || {}).length, renewals: renewals.size, opens: opensInProgress(), renewingCoins: settling },
        netTraffic: netMonitor.snapshot(),
        bugReports: bugInbox?.snapshot() || null,
        oracles: oracleWatch?.status() || null,
      });
    },
    /** Fetch new bug reports now instead of waiting for the next 10-minute round. */
    pollBugReports: async () => {
      if (!bugInbox) throw new Error("the bug inbox is off");
      return bugInbox.poll();
    },
    /** Forget a bug report, e.g. once it is fixed. */
    dismissBugReport: async (params) => {
      if (!bugInbox) throw new Error("the bug inbox is off");
      return bugInbox.dismiss(params);
    },
    /** Stop or resume taking new positions. Existing ones go on as before. */
    setPaused: async ({ paused }) => {
      if (typeof paused !== "boolean") throw new Error("paused must be true or false");
      store.update((d) => void (d.settings = { ...d.settings, paused }));
      console.log(`  LP admin       : ${paused ? "paused: no new positions" : "taking new positions again"}`);
      if (!paused) buildAndPublishOffer().catch(() => {});
      return { paused };
    },
    /** Change the rate and spread of one of the offers, for new and rolled positions. */
    setOffer: async (params) => {
      const next = checkOffer(tiers, params);
      const i = tiers.findIndex((t) => t.termSecs === next.termSecs);
      tiers[i] = next;
      store.update((d) => {
        const others = (d.settings?.tiers || []).filter((t) => Number(t.termSecs) !== next.termSecs);
        d.settings = { ...d.settings, tiers: [...others, { termSecs: next.termSecs, fundingRateBpsPerDay: next.fundingRateBpsPerDay, spreadBps: next.spreadBps }] };
      });
      console.log(`  LP admin       : offer ${next.termSecs}s is now ${next.fundingRateBpsPerDay} bps/day, spread ${next.spreadBps} bps`);
      offersChanged();
      return next;
    },
    /** What the console's "Make Order" shows: the market rate, the offers of others, the price of now. */
    orderMarket: async ({ currency = "USD" }) => {
      if (!["USD", "EUR"].includes(currency)) throw new Error("currency must be USD or EUR");
      const [market, spot] = await Promise.all([orderMarket(currency), requireSpot(currency)]);
      return { currency, spot: spot.price, ownPubkey: lpKey.pubHex, ...market };
    },
    /** An order of the operator: others can take it, or parts of it, until it ends or is cancelled. */
    makeOrder: async (params) => {
      if (!offersLocks) throw new Error("this LP makes no contracts that lock the long side: start it with MANIFEST_V7=1 and MANIFEST_V9=1");
      const order = newOrder(params, { id: orderIdOf(crypto.randomBytes(5).toString("hex")), maxNotional, currencies: pairs.map((p) => p.split("-")[1]), nowSecs: Math.floor(Date.now() / 1000) });
      store.update((d) => {
        if ((d.orders || []).length >= MAX_ORDERS) throw new Error(`at most ${MAX_ORDERS} orders; cancel one first`);
        d.orders = [...(d.orders || []), order];
      });
      console.log(`  LP admin       : order ${order.id}: ${order.side} ${order.notional} ${order.currency}, ${order.termSecs / 86_400} days, ${order.fundingRateBpsPerDay} bps/day, opening fee ${order.lockFeeBps} bps`);
      offersChanged();
      return order;
    },
    /** Stop offering this: an order, or an offer that the LP makes by itself. Positions stay as they are. */
    cancelOffer: async ({ id }) => {
      const { orders = [] } = store.read();
      const isOrder = orders.some((o) => o.id === id);
      if (!isOrder && !ownOfferIds().includes(id)) throw new Error("there is no such offer");
      store.update((d) => {
        if (isOrder) d.orders = (d.orders || []).filter((o) => o.id !== id);
        else d.settings = switchOffer(d.settings, id, false);
      });
      console.log(`  LP admin       : offer ${id} cancelled`);
      offersChanged();
      return { id };
    },
    /** Offer it again. A cancelled order is gone: make a new one. */
    offerAgain: async ({ id }) => {
      if (!ownOfferIds().includes(id)) throw new Error("there is no such offer");
      store.update((d) => void (d.settings = switchOffer(d.settings, id, true)));
      console.log(`  LP admin       : offer ${id} is back`);
      offersChanged();
      return { id };
    },
    /** The LP's money on Bitcoin, and what moving a chosen amount of it to Arkade would cost. */
    bitcoin: () => lpBitcoin.summary(),
    planToArkade: ({ amountSats }) => lpBitcoin.plan({ amountSats }),
    /** Move `amountSats` (or "max") from Bitcoin to Arkade, for at most `maxFee` sats. */
    toArkade: async ({ amountSats, maxFee, allowFees }) => {
      await forcedExits.whenIdle(); // both spend from the fee address
      const r = await forcedExits.withFees(() => lpBitcoin.move({ amountSats, maxFee, allowFees }));
      console.log(`  LP admin       : ${r.amountSats.toLocaleString()} sats on their way from Bitcoin to Arkade (fee ${r.feeSats}, tx ${r.txid})`);
      return r;
    },
    /** Renew and split the LP's coins now, if it costs at most `maxFee` sats. */
    renewCoins: async ({ maxFee = 0 }) => {
      if (coinsInUse()) throw new Error("the coins are in use; try again in a minute");
      const fee = renewFee(await wallet.getVtxos());
      if (!(fee <= Number(maxFee))) throw new Error(`renewing now costs about ${fee} sats`);
      if (coinsInUse()) throw new Error("the coins are in use; try again in a minute");
      return { batch: await renewLpCoins("asked for by the operator", 8 * 86_400), feeSats: fee };
    },
  });

  const settleTimer = setInterval(() => {
    compactLpVtxos().catch(() => {});
  }, 30 * 60 * 1000);
  settleTimer.unref?.();
  const bootSettleTimer = setTimeout(() => {
    compactLpVtxos().catch(() => {});
  }, 20_000);
  bootSettleTimer.unref?.();

  return {
    server,
    port: actualPort,
    url: enableHttp ? `http://127.0.0.1:${actualPort}` : null,
    lpKey,
    lpName,
    wallet,
    store,
    nip17Peer,
    nip17Connected,
    initialPublish,
    publishOffer: buildAndPublishOffer,
    publishStatusNote,
    getArkBalance,
    onboardLpBoardingUtxos,
    compactLpVtxos,
    checkServerKey,
    forcedExits,
    handleRpc,
    retryPendingFinalizes,
    close: async () => {
      if (publishTimer) clearInterval(publishTimer);
      clearInterval(onboardTimer);
      clearTimeout(bootOnboardTimer);
      clearInterval(settleTimer);
      clearInterval(serverKeyTimer);
      clearInterval(netTimer);
      spotWarmer.stop();
      clearInterval(bugPollTimer);
      clearTimeout(bugFirstPoll);
      clearInterval(finalizeRetryTimer);
      clearInterval(exitTimer);
      forcedExits.stop();
      clearInterval(blindWatchTimer);
      adminChannel.close();
      clearTimeout(bootFinalizeTimer);
      clearTimeout(bootSettleTimer);
      nip17Peer?.close();
      await irohServer?.close().catch(() => {});
      await wallet.dispose?.();
      if (server) await new Promise((resolve) => server.close(resolve));
    },
  };
}

// Run standalone if invoked directly (`node src/lp.mjs`)
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  console.warn = throttleRepeatedLog(console.warn.bind(console), { match: /^Esplora websocket unavailable/ });
  // Never let transient upstream Esplora / network timeouts inside SDK background pollers
  // crash the 24/7 LP process (offchain Arkade RPCs only need the Arkade server + Nostr relays).
  process.on("unhandledRejection", (reason) => {
    console.warn(`  [LP unhandledRejection] ${reason?.message || reason}`);
  });
  process.on("uncaughtException", (err) => {
    console.warn(`  [LP uncaughtException] ${err?.message || err}`);
  });

  const enableHttp = process.env.LP_NO_HTTP !== "1" && process.env.LP_NO_HTTP !== "true";
  const port = Number(process.env.LP_PORT || 3456);
  const lpName = process.env.LP_NAME || "p2pFiat-LP";
  const spreadBps = Number(process.env.LP_SPREAD_BPS || 1);
  const fundingRateBpsPerDay = Number(process.env.LP_FUNDING_BPS || 3);
  const termSecs = Number(process.env.LP_TERM_SECS || 86_400);
  const offerTiers = parseOfferTiers(process.env.LP_EXTRA_OFFERS, {
    termSecs,
    fundingRateBpsPerDay,
    spreadBps,
  });
  const publicUrl = process.env.LP_PUBLIC_URL || undefined;
  const dataDir = process.env.LP_DATA_DIR ? path.resolve(process.env.LP_DATA_DIR) : undefined;
  const relays =
    process.env.NOSTR_RELAYS === "none"
      ? []
      : process.env.NOSTR_RELAYS
      ? process.env.NOSTR_RELAYS.split(",").map((s) => s.trim()).filter(Boolean)
      : DEFAULT_RELAYS;

  const publishStatusNotes = process.env.LP_STATUS_NOTES !== "0" && process.env.LP_STATUS_NOTES !== "false";
  await exitOnlyUntilArkade({
    dataDir: dataDir || DEFAULT_DATA_DIR,
    arkUrl: ARK_URL,
    arkProvider: new RestArkProvider(ARK_URL),
    indexerProvider: new RestIndexerProvider(ARK_URL),
    onchainProvider: new ExitEsploraProvider(ESPLORA_URL),
    esplora: esploraFetch,
    getSpot: async (cur) => {
      const spot = await fetchBtcSpot(cur);
      if (!hasPrice(spot)) throw new Error(`no reliable BTC/${cur} price right now`);
      return spot.price;
    },
    relays,
  });
  const lp = await createLpServer({
    port,
    enableHttp,
    dataDir,
    lpName,
    spreadBps,
    fundingRateBpsPerDay,
    termSecs,
    offerTiers,
    publicUrl,
    relays,
    relayTopUp: relays.length > 0 && process.env.LP_RELAY_TOPUP !== "0",
    logStartup: true,
    enableIroh: process.env.LP_IROH !== "0",
    publishStatusNotes,
    onServerKeyChange: async () => {
      console.warn("[LP restart] Arkade has a new key: stopping, so that the process manager starts this LP again with it");
      await lp.close().catch(() => {});
      process.exit(1); // not 0: some process managers only start again after a failure
    },
  });
  const tierSummary = offerTiers
    .map((t) => `${t.termSecs >= 86_400 ? `${Math.round(t.termSecs / 86_400)}d` : `${Math.round(t.termSecs / 3600)}h`}@${t.fundingRateBpsPerDay}bps/d`)
    .join(", ");
  const bal = await lp.getArkBalance().catch(() => ({ available: 0 }));
  const openCount = Object.values(lp.store.read().positions || {}).filter((p) => p.status === "open").length;
  console.log(
    `[LP boot 4/4] ONLINE & READY (${lp.lpName}, spread=${spreadBps}bps, tiers=[${tierSummary}])`
  );
  console.log(`  HTTP endpoint  : ${lp.url || "DISABLED (serverless NIP-17 P2P mode)"}`);
  console.log(`  LP pubkey      : ${lp.lpKey.pubHex}`);
  console.log(`  LP Ark address : ${await lp.wallet.getAddress()}`);
  console.log(`  LP boarding    : ${await lp.wallet.getBoardingAddress()}`);
  console.log(`  LP liquidity   : ${Number(bal.available || 0).toLocaleString()} sats (${openCount} open position${openCount === 1 ? "" : "s"})`);
  if (relays.length > 0) {
    const ok = lp.initialPublish?.relayResult?.okRelays || [];
    const evCount = lp.initialPublish?.events?.length || 0;
    console.log(`  Nostr offers   : published ${evCount} offer(s) to ${ok.length}/${relays.length} relays (${ok.join(", ") || "none"})`);
    if (lp.initialPublish?.error) {
      console.log(`  Offer error    : ${lp.initialPublish.error} (retrying in the background)`);
    }
    console.log(`  NIP-17 P2P RPC : listening on ${lp.nip17Connected}/${relays.length} relays`);
    // "Back online" note, so wallets stop showing the last maintenance note. Retried (every
    // minute, up to 10 times) when no relay accepted it, and the outcome is always logged.
    const announceOnline = async (attempt = 1) => {
      let res = null;
      let err = null;
      try {
        res = await lp.publishStatusNote(
          `🟢 ${lp.lpName} is online on Arkade · ${Number(bal.available || 0).toLocaleString()} sats liquidity · tiers: ${tierSummary} #p2pfiat`,
          "online"
        );
      } catch (e) {
        err = e;
      }
      if (res?.skipped || (res?.okRelays?.length || 0) > 0) return;
      const why = err?.message || (res?.failedRelays || []).map((f) => f?.reason || f).join("; ") || "no relay accepted it";
      if (attempt >= 10) {
        console.warn(`  LP status note : [online] not published after ${attempt} tries (${why})`);
        return;
      }
      console.warn(`  LP status note : [online] not published (${why}); retrying in 60 s`);
      setTimeout(() => announceOnline(attempt + 1).catch(() => {}), 60_000).unref?.();
    };
    await announceOnline();
    const customAnnouncement = String(process.env.LP_ANNOUNCEMENT || "").trim();
    if (customAnnouncement) {
      const tag = /maint|shut|down|restart|pause/i.test(customAnnouncement) ? "maintenance" : "announcement";
      await lp.publishStatusNote(`${lp.lpName}: ${customAnnouncement} #p2pfiat`, tag).catch(() => {});
    }
  }

  let shuttingDown = false;
  async function gracefulShutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[LP shutdown] Received ${signal} — announcing maintenance on Nostr...`);
    await lp
      .publishStatusNote(
        `🟠 ${lp.lpName} shutting down for maintenance — open positions remain safe on Arkade. Back shortly! #p2pfiat`,
        "maintenance"
      )
      .catch(() => {});
    await lp.close().catch(() => {});
    process.exit(0);
  }
  process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.on("SIGINT", () => gracefulShutdown("SIGINT"));
}
