/**
 * p2pFiat Web Wallet PWA — UI Controller (`mvp/web/src/main.js`)
 *
 * Orchestrates the mobile-first 3-tier self-custody interface:
 *   1. USD/EUR backed by BTC (DLC positions, live yield ticker, auto-stabilize Receive, auto-liquidate Send)
 *   2. Spending BTC (Arkade VTXOs + Boltz Lightning VHTLC invoices via Unified BIP-21 QR)
 *   3. Bitcoin Vault (L1 P2TR, 0 timelock, bidirectional bridge to Spending)
 *
 * Also manages the Nostr Order Book, P2P Maker Orders, Nostracle reputation & custom oracle
 * settings, keyless Watchtower auto-sync, and 1-string `nsec1...` backup/restore.
 */

import "./style.css";
import { hex } from "@scure/base";
import QRCode from "qrcode";
import {
  createPendingDeltaTracker,
  formatPendingDelta,
  resolveIncomingPendingDeltas,
} from "./pending-deltas.js";
import { loadBalanceSnapshot, saveBalanceSnapshot } from "./balance-cache.js";
import { lpHealthFailureVerdict, resolveLpStatusPill } from "./lp-health-cache.js";
import { initPwaInstallPrompt } from "./pwa-install.js";
import {
  createLiveSpotTracker,
  spotLight,
  streamPublicSpotFeeds,
  subscribeNostracleSpots,
} from "./live-spot.js";
import {
  AUTO_COVER,
  autoCoverNewPositions,
  autoCoverOn,
  autoCoverSpot,
  autoCoverText,
  coverDueKind,
  coverProblem,
  mayAutoCover,
  needsAsking,
  noteFall,
  setAutoCoverNewPositions,
} from "./auto-cover.js";
import { createMakeOrderForm } from "./make-order-form.js";
import { MARKET_SOURCE_URL, loadMarketRates, rateAt, rateNote } from "./market-curve.js";
import { chartRange, offerApr } from "./make-order.js";
import { offersByTerm, shownRows } from "./offer-list.js";
import { createRateChart } from "./rate-chart.js";
import {
  chooseGuardSpot,
  fetchSpotReadings,
  GUARD_SOURCE_TIMEOUT_MS,
  lpRelaysFromOffers,
  peerSpotTargets,
  NO_INDEPENDENT_SPOT_TEXT,
  spotFromHealth,
} from "./autoroll.js";
import { l1CloseLabel, l1CloseTimes, l1PositionText } from "./l1-position.js";
import { lockLongText } from "./locked-rules.js";
import {
  NO_RENEWAL_TEXT,
  RENEW_LEFT_STEPS,
  lastRenewLeft,
  mayRenewTerm,
  renewLeftNewPositions,
  renewLeftOf,
  setRenewLeftNewPositions,
  spanText,
  termEndOf,
  termNeedsUser,
  termOver,
  termRenewalDue,
  termRenewalText,
  yieldAfterFeesText,
} from "./term-renewal.js";
import { AUTO_LOCK_SECS, longLockOf, ownExitDelaySecs, ownLockedUntil } from "./long-lock.js";
import { lockedTermText, openFeeText } from "./p2p-open.js";
import {
  BrowserP2pFiatWallet,
  ARK_SERVER_PRESETS,
  getArkServerConfig,
  setArkServerConfig,
  getArkScope,
  probeArkServer,
  getLpUrl,
  getNostrRelays,
  getSavedNostrRelays,
  setNostrRelays,
  setActiveBackupRelays,
  isRelayTopUpEnabled,
  setRelayTopUpEnabled,
  getWatchtowerPubkey,
  setWatchtowerPubkey,
  setDiscoveredWatchtowers,
  getQuorumPreset,
  setQuorumPreset,
  getCustomNostracles,
  addCustomNostracle,
  removeCustomNostracle,
  loadPositions,
  savePositions,
  restorePositionsFromNostr,
  backupExitCacheToNostr,
  restoreExitCacheFromNostr,
  getExitCacheNostrStatus,
  restoreFromBackupKey,
  createFreshNostrWallet,
  loadPriceNegotiation,
  savePriceNegotiation,
  effectiveSpotDriftPct,
  computeSpotDriftCost,
} from "./wallet.js";
import { formatByteSize, clearExitCacheNostrMeta } from "./exit-cache-nostr.js";
import {
  LocalOrderBook,
  NOSTRACLE_POOL,
  QUORUM_PRESETS,
  buildQuorumForPreset,
  pubkeyHexToNpub,
  noLiveOfferText,
  fetchLpStatusNote,
  isStatusNoteSuperseded,
  setActiveNostraclePool,
  isQuorumPresetAvailable,
  publishOfferEvent,
} from "./offerbook.js";
import { irohEnabled, setIrohEnabled } from "./iroh-transport.js";
import {
  mergeLastSeen,
  oracleSeenState,
  scanNostracleReputation,
  fetchCuratedNostracleList,
  fetchCuratedWatchtowerList,
} from "./nostracle-client.js";
import { isOrder, isP2pPosition, offerFeeBps, priceP2pQuote } from "./p2p-close.js";
import { lateExitText, settledOnBitcoinText } from "./late-step.js";
import { closeProgress, isPositionGoneError, plainError, positionsToResume } from "./close-recovery.js";
import {
  STALE_FINISH_AFTER_MS,
  loadStaleFinishMaxLossBps,
  saveStaleFinishMaxLossBps,
} from "./stale-finish.js";
import { inHowLong } from "./coin-cleanup.js";
import { nostrProfileUrl } from "./nostr-links.js";
import { closeAtSpotVerdict, LP_CHECK_TTL_MS, LP_RETRY_MS, lpSpotFromHealth, nextFailingSince } from "./position-lp-check.js";
import { MAX_PRICE_TOLERANCE_PCT } from "./price-negotiation.js";
import { hasLegacyDisputeLeaf, LEGACY_POSITION_TEXT } from "./dispute-witness.js";
import { createOwnPayoutTracker } from "./own-payouts.js";
import { createTxQueue } from "./tx-queue.js";
import { confirmingKind, stepShown, stuckStep, SAFE_TO_CLOSE_TEXT, WATCHTOWER_LATER_TEXT } from "./confirming.js";
import { CLOSE_PREPARED_MAX_AGE_MS, OPEN_PREPARED_MAX_AGE_MS, createCombineAhead, createPreparer } from "./prepared.js";
import { createAutoRecoverer } from "./auto-recover.js";
import { coverWarning, estimatedPayoutSats, exitReserveOf, liquidationPriceOf, longPnl, marginSats, payoutText, userEquitySats } from "./settle-check.js";
import { accrualEnd } from "./dispute-manifest.js";
import { FREE_REFRESH_SECS, coinTermSecs, outlivesTerm } from "./vtxo-refresh.js";
import { arkExitClosed, contractKeyState, keyCutoffAt } from "./server-key.js";
import { autoRenewal, estimateRenewIntentFeeSats, isTransientRenewRelayError, mayRetryRenew, renewDue } from "./renew.js";
import { AUTO_UNROLL_MAX_COST, autoExitOf, autoUnrollDue, exitUnderway, nextAutoUnroll, watchtowerWillExit } from "./auto-unroll.js";
import { OPEN_MODE_TEXT, OPEN_MODES, anchorNow, getOpenMode, lpOpenModes, manualAnchorOffer, setOpenMode } from "./open-modes.js";
import { cameraErrorText, startQrScan } from "./qr-scan.js";
import {
  MIN_NOTIONAL,
  canFundSend,
  loadFiatSend,
  pendingKind,
  planFiatSend,
  resolveInterrupted,
  restToOpen,
  saveFiatSend,
  sendFromFiat,
  settleFiatSend,
  slackOf,
  withFiatSendLock,
} from "./fiat-send.js";
import {
  RENEW_COVER_LIMITS,
  agreedCoverLimits,
  canTopUp,
  confirmedCoverLimits,
  coverAmount,
  coverConfirmText,
  coverCostBps,
  coverFallPct,
  coverMaxSats,
  coverRecord,
  coverRenewalDue,
  coverRenewalText,
  dearerCoverText,
  firstQuote,
  pickCoverOffer,
  pickDearerOffer,
  renewCover,
  limitsFor,
  quotedTermLimits,
  TERM_LIMITS,
  resumeCover,
  topUpFirst,
} from "./renew-cover.js";
import { positionSummary, showToFiat, simpleViewHint } from "./simple-view.js";
import { createOfferPick } from "./offer-pick.js";
import { orderRange, rangeText } from "./order-parts.js";
import { locksLong, offerFitsSide, pickAutoOffer, reviewQuorum, sameQuorum } from "./oracle-choice.js";
import { NO_RELAY_WAIT_MS, makerAnswers, makersToAsk } from "./maker-answers.js";
import { collectScanInputs } from "./position-scan.js";
import { axisLabels, layoutLabels, payoffScale } from "./long-payoff.js";
import { createRelayPool, MIN_WORKING_RELAYS } from "./relay-pool.js";
import {
  buildActivityRows,
  loadActivity,
  needsPrice,
  priceAt,
  recordPositions,
  saveActivity,
  splitRecentActivityRows,
  stampPrices,
} from "./activity.js";
import { exitCostSats, offlinePromise, positionBountySats, tooDeepForWatchtower, watchtowerCanProtect, watchtowerConfirmed, watchtowerRefusal, watchtowerSyncDue, WATCHTOWER_MAX_STEPS, WATCHTOWER_MIN_BOUNTY_SATS } from "./watchtower-bounty.js";
import {
  fetchNostrProfile,
  publishNostrProfile,
  hasNip07Extension,
  hasStoredAccount,
  getActiveIdentity,
  loginWithNip07Extension,
  clearAllWalletAuth,
} from "./nostr-account.js";
import { playAcousticToken, startAcousticListen, micErrorText } from "./nearby-audio.js";
import {
  generateNearbyToken,
  formatNearbyCode,
  parseNearbyCode,
  buildNearbyEvent,
  publishNearbyEvent,
  fetchNearbyBeacons,
  nearbyFingerprint,
  NEARBY_TTL_SECS,
  NEARBY_GEO_TTL_SECS,
  buildGeoNearbyEvent,
  fetchGeoNearbyBeacons,
  getBrowserLocation,
  geoErrorText,
} from "./nearby-pay.js";
import {
  formatNearbyScanStatus,
  isNearbyAutoLocationEnabled,
  mergeNearbyPeers,
  setNearbyAutoLocationEnabled,
  sortNearbyPeers,
} from "./nearby-scan.js";
import {
  buildConnectBeacon,
  buildConnectHelloPayload,
  buildContactAddrRequestPayload,
  buildContactAddrResponsePayload,
  buildContactPayRequestPayload,
  buildGeoConnectBeacon,
  CONTACT_MSG_ADDR_REQUEST,
  CONTACT_MSG_ADDR_RESPONSE,
  CONTACT_MSG_CONNECT_HELLO,
  CONTACT_MSG_PAY_REQUEST,
  fetchConnectBeacons,
  fetchFollowersPubkeys,
  fetchFollowListEvent,
  fetchGeoConnectBeacons,
  fetchProfilesBatch,
  filterContacts,
  mergeContactLists,
  parseNostrPubkeyInput,
  publishConnectBeacon,
  publishFollowUpdate,
  sendContactMessage,
  contactSenderKey,
  contactReceiveKeys,
  ensureContactInboxAnnounced,
  subscribeContactMessages,
} from "./contacts.js";
import {
  computeCombinedBalance,
  convertContactAmount,
  planCombinedContactSend,
  computeCombinedLnDebit,
} from "./contact-send.js";
import { blindExitWaitMessage, blindExitCountdown } from "./dispute-exit.js";
import { describeV7Fees } from "./v7-fees.js";
import { createBugReporter, sendBugReportNostr } from "./bug-report.js";
import { bugReportRecipientHex } from "./bug-report-config.js";
import { wrapGift as wrapGiftForBug, randomEvenKey as randomBugSenderKey } from "./nip17.js";
import { BLOSSOM_SERVERS, prepareProfileImageFile, uploadToBlossomServers } from "./blossom-upload.js";
import { networkBadgeLabel, summarizeArkSwitchWarning, isMainnetNetwork, MAINNET_WARNING, inferArkNetwork } from "./ark-config.js";
import {
  evaluatePositionExitPolicy,
  clearAllUnrollCaches,
  summarizeEmergencyL1State,
  exportOfflineUnrollBackup,
  importOfflineUnrollBackup,
} from "./l1-exit.js";

const $ = (id) => document.getElementById(id);

// --- Bug reports: errors the app shows are sent scrubbed and NIP-17 encrypted to the maintainer. ---
const LS_BUG_REPORTS = "p2pfiat_bug_reports";
const LS_AUTO_PAID_ANCHOR = "p2pfiat_auto_paid_anchor"; // "0": never pay to anchor a deep coin by itself
function autoPaidAnchorEnabled() {
  return localStorage.getItem(LS_AUTO_PAID_ANCHOR) !== "0";
}
/* global __BUILD_ID__ */
const BUILD_ID = typeof __BUILD_ID__ !== "undefined" ? __BUILD_ID__ : "dev";
function currentNetworkName() {
  try {
    return String(appWallet?.info?.network || getArkServerConfig().network || "mutinynet").toLowerCase();
  } catch {
    return "unknown";
  }
}
/** On unless the user turned it off; off by default on mainnet. */
function bugReportsEnabled() {
  const saved = localStorage.getItem(LS_BUG_REPORTS);
  if (saved === "1") return true;
  if (saved === "0") return false;
  return !isMainnetNetwork(currentNetworkName());
}
const bugReporter = createBugReporter({
  isEnabled: () => bugReportsEnabled() && Boolean(bugReportRecipientHex()),
  context: () => ({
    build: BUILD_ID,
    network: currentNetworkName(),
    ua: navigator.userAgent.slice(0, 160),
  }),
  send: (report) =>
    sendBugReportNostr(report, bugReportRecipientHex(), getNostrRelays(), {
      wrapGift: wrapGiftForBug,
      randomEvenKey: randomBugSenderKey,
      publish: publishOfferEvent,
    }),
});
/** Record an error the app caught and showed; sent at most once per session per kind of bug. */
function reportCaught(err, where) {
  bugReporter.capture("caught", err, where).catch(() => {});
}
for (const level of ["log", "warn", "error"]) {
  const orig = console[level].bind(console);
  console[level] = (...args) => {
    try {
      bugReporter.log(level, ...args);
    } catch {}
    orig(...args);
  };
}
window.addEventListener("error", (ev) => {
  bugReporter.capture("uncaught", ev.error || ev.message, ev.filename ? ev.filename.split("/").pop() : "").catch(() => {});
});
window.addEventListener("unhandledrejection", (ev) => {
  bugReporter.capture("unhandled-rejection", ev.reason, "").catch(() => {});
});

let appWallet = null;
let arkOnlineState = true;
const lpOnlineMap = new Map(); // lpPubkeyHex -> { online, checkedAt }
const closeRefusedMap = new Map(); // positionId -> { at, reason }
const openExitDrawers = new Set(); // positionIds with inline Emergency / L1 drawer open
const unrollPlanCache = new Map(); // outpoint -> planUnroll result (or { error })
const l1CsvCache = new Map(); // txid -> csvMaturityStatus result
let activeCurrency = "USD";
let longChartMode = "btc"; // "btc" = payout in sats, "fiat" = its value in activeCurrency
let activeSide = "short"; // "short" (USD/EUR backed by BTC) | "long" (2x Long BTC)
let spots = { USD: 0, EUR: 0 };
// Currencies with a live (not cached) BTC price this session: Close at Spot waits for one
const liveSpotReady = new Set();
let lastAvailSats = 0;
let lastVaultSats = 0;
let lastVaultUnconfirmedSats = 0;
let lastBoardingTotalSats = 0;
let autoStabilizeInFlightSats = 0;
let lastLongSats = 0; // estimated payout of the open longs, and its value in activeCurrency
let lastLongFiat = 0;
let lastPeggedSats = 0;
let lastPeggedFiat = 0;
let cachedAccountOwner = "";
let incomingFundsUnsub = null;
let incomingRefreshTimer = null;
let triggerStableAutoCheck = null;
const knownVtxoOutpoints = new Set();
let lastWalletTxEndedAtMs = 0;

const pendingDeltas = createPendingDeltaTracker();
const liveSpot = createLiveSpotTracker();
let nostracleSpotSub = null;
let publicSpotTimer = null;

const SPOT_CONNECTING_MS = 15_000;
const pageStartedAtMs = Date.now();
let spotLightTimer = null;

/** Sets the red/yellow/green light next to the price, and its explanation. */
function renderSpotLight() {
  const el = $("spot-light");
  if (!el) return;
  const light = spotLight(liveSpot.getSpot(activeCurrency), {
    connecting: Date.now() - pageStartedAtMs < SPOT_CONNECTING_MS,
  });
  el.className = `spot-light ${light.level}`;
  el.setAttribute("aria-label", `Price status: ${light.title}. ${light.detail}`);
  if ($("spot-light-title")) $("spot-light-title").textContent = light.title;
  if ($("spot-light-detail")) $("spot-light-detail").textContent = light.detail;
  // prices age without a new event: look again regularly
  if (!spotLightTimer) spotLightTimer = setInterval(renderSpotLight, 15_000);
}

function applyLiveSpot(cur = activeCurrency) {
  const res = liveSpot.getSpot(cur);
  if (res.price > 0) {
    spots[cur] = res.price;
    if (res.source !== "cache") {
      spotQuotes[cur] = { price: res.price, at: Date.now() };
      if (!liveSpotReady.has(cur)) {
        liveSpotReady.add(cur);
        if (appWallet) renderPositions();
      }
    }
  }
  const activeRes = liveSpot.getSpot(activeCurrency);
  const shownSpot = activeRes.price > 0 ? activeRes.price : spots[activeCurrency] || spots.USD || 0;
  const pill = $("spot-pill");
  if (pill) {
    if (shownSpot > 0) {
      pill.textContent = `BTC ${curSym()}${shownSpot.toLocaleString()}`;
    }
    pill.title = activeRes.tooltip || "Loading BTC spot…";
  }
  renderSpotLight();
  tickInterest();
  if (res.price > 0 && res.source !== "cache") {
    saveCurrentBalanceSnapshot();
  }
}

function startPublicSpotBootstrap() {
  const first = activeCurrency === "EUR" ? "EUR" : "USD";
  const second = first === "EUR" ? "USD" : "EUR";
  for (const cur of [first, second]) {
    streamPublicSpotFeeds(cur, {
      waitForAll: true,
      timeoutMs: 10_000, // as the Nostracles: 10 s per source
      onPrice: (r) => {
        liveSpot.recordPublic(r);
        applyLiveSpot(r.currency);
      },
    }).catch(() => {});
  }
}

function startNostracleSpotSubscription() {
  if (nostracleSpotSub) {
    try {
      nostracleSpotSub.close();
    } catch {}
    nostracleSpotSub = null;
  }
  const pubkeys = getEffectiveNostraclePool().map((o) => o.pubkey).filter(Boolean);
  const relays = getNostrRelays();
  if (!pubkeys.length || !relays.length) return;
  nostracleSpotSub = subscribeNostracleSpots({
    pubkeys,
    relays,
    onPrice: (p) => {
      liveSpot.recordNostracle(p);
      applyLiveSpot(p.currency);
    },
  });
}

function stopLiveSpotStreams() {
  if (publicSpotTimer) {
    clearInterval(publicSpotTimer);
    publicSpotTimer = null;
  }
  if (nostracleSpotSub) {
    try {
      nostracleSpotSub.close();
    } catch {}
    nostracleSpotSub = null;
  }
}

function displayedAvailSats() {
  return Math.max(0, lastAvailSats - autoStabilizeInFlightSats);
}

/**
 * Show held incoming sats in Spending again and drop their "pending" in USD/EUR. Receive in USD/EUR
 * hides them from Spending while it locks them; when it stops before that happens (the panel closed,
 * or a check never ran), nothing else would put them back until the page reloads.
 */
function releaseAutoStabilizeHold() {
  autoStabilizeInFlightSats = 0;
  pendingDeltas.remove("incoming-receive");
  renderCachedBalancesToDom();
  renderPendingDeltas();
}

function isStableAutoReceiveActive() {
  return receiveContext === "stable" && !$("deposit-panel")?.classList.contains("hidden");
}

function currentSpotForPending(cur = activeCurrency) {
  return spots[cur] || spots.USD || 0;
}

function currentAccountOwner() {
  return (appWallet?.authIdentity?.pubHex || appWallet?.nostrKey?.pubHex || cachedAccountOwner || "").toLowerCase();
}

function saveCurrentBalanceSnapshot() {
  if (!hasStoredAccount()) return;
  saveBalanceSnapshot(
    localStorage,
    {
      owner: currentAccountOwner(),
      availSats: lastAvailSats,
      vaultSats: lastVaultSats,
      vaultUnconfirmedSats: lastVaultUnconfirmedSats,
      spots: { USD: spots.USD || 0, EUR: spots.EUR || 0 },
      currency: activeCurrency,
    },
    getArkScope()
  );
}

function renderCachedBalancesToDom() {
  const availShown = displayedAvailSats();
  if ($("avail-sats")) $("avail-sats").textContent = `${availShown.toLocaleString()} sats`;
  if ($("vault-sats")) $("vault-sats").textContent = `${lastVaultSats.toLocaleString()} sats`;
  if ($("vault-sub")) {
    $("vault-sub").textContent =
      lastVaultUnconfirmedSats > 0
        ? `0 timelock · +${lastVaultUnconfirmedSats.toLocaleString()} pending`
        : "0 timelock · L1";
  }
  const activeRes = liveSpot.getSpot(activeCurrency);
  const shownSpot = activeRes.price > 0 ? activeRes.price : spots[activeCurrency] || spots.USD || 0;
  if ($("spot-pill")) {
    if (shownSpot > 0) $("spot-pill").textContent = `BTC ${curSym()}${shownSpot.toLocaleString()}`;
    $("spot-pill").title = activeRes.tooltip || "";
  }
  renderSpotLight();
}

function currentTierBalances() {
  return {
    stable: lastPeggedFiat,
    spending: displayedAvailSats(),
    vault: lastVaultSats,
    long: lastLongSats,
  };
}

function syncBoardingPendingDelta(boardingSats) {
  lastBoardingTotalSats = Math.max(0, Math.round(Number(boardingSats) || 0));
  if (lastBoardingTotalSats <= 0) {
    if (!autoOnboardInFlight) {
      pendingDeltas.remove("incoming-boarding");
      renderPendingDeltas();
    }
    return;
  }
  const autoStab = isStableAutoReceiveActive();
  const deltas = resolveIncomingPendingDeltas({
    sats: lastBoardingTotalSats,
    autoStabilize: autoStab,
    spotPrice: currentSpotForPending(),
  });
  if (deltas.spending > 0 && pendingDeltas.totals({ excludeKey: "incoming-boarding" }).spending > 0) {
    pendingDeltas.remove("incoming-boarding");
  } else {
    pendingDeltas.upsert("incoming-boarding", {
      deltas,
      baseline: currentTierBalances(),
      sticky: false,
    });
  }
  renderPendingDeltas();
}

function scheduleIncomingRefresh(delayMs = 250) {
  if (incomingRefreshTimer) clearTimeout(incomingRefreshTimer);
  incomingRefreshTimer = setTimeout(() => {
    incomingRefreshTimer = null;
    refresh();
  }, delayMs);
}

function stopIncomingFundsListener() {
  if (incomingRefreshTimer) {
    clearTimeout(incomingRefreshTimer);
    incomingRefreshTimer = null;
  }
  if (typeof incomingFundsUnsub === "function") {
    try {
      incomingFundsUnsub();
    } catch {}
    incomingFundsUnsub = null;
  }
}

function renderPendingDeltas() {
  const sums = pendingDeltas.totals();
  const sym = curSym();
  for (const [tier, elId] of [
    ["stable", "pending-stable"],
    ["spending", "pending-spending"],
    ["vault", "pending-vault"],
    ["long", "pending-long"],
  ]) {
    const el = $(elId);
    if (!el) continue;
    const fmt = formatPendingDelta(tier, sums[tier], sym);
    if (!fmt) {
      el.textContent = "";
      el.className = "pending-delta hidden";
    } else {
      el.textContent = fmt.text;
      el.className = `pending-delta ${fmt.tone}`;
    }
  }
}
let lastArkAddr = "";
let lastVaultAddr = "";
let activeLnInvoice = "";
let activeLnAmountSats = 0;
let receiveContext = "spending"; // "spending" | "vault" | "stable"
let sendSource = "spending"; // "spending" | "vault" | "stable"
let sendIsMax = false;
let stableRecvPollTimer = null;
let stableRecvBaselineSats = 0;
let stableRecvBusy = false;
let openPositionsVerified = false;
// Transactions that locked a coin of this wallet without a position record (found on Arkade).
let stuckTxs = [];

function renderStuckTxs() {
  const list = $("positions-list");
  if (!list) return;
  let box = document.getElementById("stuck-tx-box");
  const orphans = stuckTxs.filter((t) => !t.positionId);
  if (orphans.length === 0) {
    box?.remove();
    return;
  }
  if (!box) {
    box = document.createElement("div");
    box.id = "stuck-tx-box";
    list.parentNode.insertBefore(box, list);
  }
  box.innerHTML = orphans
    .map((t) => {
      const txid = String(t.arkTxid || "").toLowerCase();
      const st = autoRecoverer?.getState("tx:" + txid);
      const btnHtml = st?.inFlight
        ? `<button class="btn primary small" disabled>Recovering automatically…</button>`
        : `<button class="btn primary small" data-recover-tx="${escapeHtml(t.arkTxid)}">Recover &amp; refund</button>`;
      const errHtml =
        !st?.inFlight && st?.lastError
          ? `<div class="muted">Auto-recovery failed: ${escapeHtml(plainError(st.lastError))}</div>`
          : "";
      return `
      <div class="pos-item">
        <div class="pos-top"><strong>⚠ Stuck transaction</strong><span class="pill muted-pill">not finalized</span></div>
        <div class="pos-meta">
          <code>${escapeHtml(t.arkTxid.slice(0, 16))}…</code> was submitted to Arkade but never finalized.
          <strong>${Number(t.coin.value).toLocaleString()} sats</strong> of this wallet are locked by it.
          Recovering finishes it with the LP and pays the locked contract back to both sides.
        </div>
        <div class="action-row">${btnHtml}</div>
        ${errHtml}
      </div>`;
    })
    .join("");
  box.querySelectorAll("[data-recover-tx]").forEach((btn) => {
    btn.onclick = async () => {
      if (walletBusyGuard()) return;
      const txid = btn.getAttribute("data-recover-tx");
      autoRecoverer.reset("tx:" + String(txid || "").toLowerCase());
      btn.disabled = true;
      btn.textContent = "Recovering…";
      try {
        const r = await walletTx.run(`Recovering ${txid.slice(0, 10)}…`, () => appWallet.recoverStuckTx(txid));
        showToast(
          r.status === "recovered-and-refunded"
            ? `✓ Recovered: ${Number(r.userRefundSats).toLocaleString()} sats refunded to Spending, plus your change`
            : r.status === "already-final"
            ? "✓ That transaction is already final on Arkade"
            : "✓ Recovered: the lock is now final on Arkade",
          9000
        );
        stuckTxs = await appWallet.findStuckTransactions().catch(() => stuckTxs);
        renderStuckTxs();
        await refresh();
      } catch (e) {
        reportCaught(e, "renderStuckTxs");
        showToast(`Recover failed: ${e.message}`, 9000);
        btn.disabled = false;
        btn.textContent = "Recover & refund";
      }
    };
  });
}

// One coin-spending wallet transaction at a time (locks, rolls, closes, sends, recoveries,
// Auto-Stabilize, Auto-Roll, onboarding): two at once could pick the same coin. While one runs,
// the action buttons are greyed out and a pill says what is running.
const walletTx = createTxQueue();
/**
 * True (and says so) when a new transaction has to wait. With `mayQueue`, one may already be asked
 * for while the running one only waits for Arkade: it starts by itself right after.
 */
function walletBusyGuard({ mayQueue = false } = {}) {
  if (!walletTx.busy()) return false;
  if (mayQueue && walletTxConfirming && walletTxState.waiting === 0) return false;
  showToast(`⏳ Wait until "${walletTx.current() || "the previous transaction"}" has finished`, 3500);
  return true;
}
// The step a running transaction is at (e.g. "Asking the LP for its close price… (20 s)"),
// shown inside the busy pill so it is never hidden behind it.
let walletTxDetail = "";
let walletTxState = { running: null, waiting: 0 };
// Set once the running open or close is signed and sent: only Arkade still has to confirm it.
let walletTxConfirming = false;
const CONFIRMING_TEXT = "usually 15 to 25 seconds";
// Set once the LP can finish the running transaction without this app (see startTxStatus)
let walletTxSafe = false;
const safeToClose = new Set(); // ids of the positions it is about
const txSteps = new Map(); // position id -> step of its running roll or renewal, shown on its card
function setWalletTxConfirming(on) {
  walletTxConfirming = on;
  document.body.classList.toggle("wallet-confirming", on);
  renderWalletBusyPill();
}
function renderWalletBusyPill() {
  const { running, waiting } = walletTxState;
  const busy = running !== null || waiting > 0;
  let pill = document.getElementById("wallet-busy-pill");
  if (!pill) {
    pill = document.createElement("div");
    pill.id = "wallet-busy-pill";
    pill.className = "wallet-busy-pill";
    pill.setAttribute("role", "status");
    pill.setAttribute("aria-live", "polite");
    document.body.appendChild(pill);
  }
  pill.replaceChildren();
  if (busy) {
    const head = document.createElement("div");
    head.className = "wallet-busy-head";
    head.textContent = `⏳ ${walletTxConfirming ? `Signed, being confirmed: ${running}` : `${running || "Waiting"}…`}${waiting > 0 ? ` (+${waiting} waiting)` : ""}`;
    pill.appendChild(head);
    if (walletTxDetail) {
      const step = document.createElement("div");
      step.className = "wallet-busy-step";
      step.textContent = stepShown(walletTxDetail, waiting);
      pill.appendChild(step);
    }
    // once the app may be closed the step above says so; nothing to add under it
    if (!walletTxSafe) {
      const note = document.createElement("div");
      note.className = "wallet-busy-note";
      note.textContent = walletTxConfirming
        ? "You can keep using the app; keep it open for now"
        : "Other transactions wait until this one is done";
      pill.appendChild(note);
    }
  }
  pill.hidden = !busy;
  // messages shown meanwhile go just above the pill (see .toast in style.css)
  if (busy) document.body.style.setProperty("--busy-pill-h", `${pill.offsetHeight || 84}px`);
}
/** Shows `text` as the current step of the running transaction (empty clears it). */
function setWalletTxDetail(text) {
  walletTxDetail = String(text || "");
  renderWalletBusyPill();
}
walletTx.onChange(({ running, waiting }) => {
  const busy = running !== null || waiting > 0;
  if (!busy) lastWalletTxEndedAtMs = Date.now();
  if (!busy || running !== walletTxState.running) {
    walletTxDetail = ""; // a new step list per transaction
    walletTxConfirming = false;
    walletTxSafe = false;
    safeToClose.clear();
    document.body.classList.remove("wallet-confirming");
  }
  walletTxState = { running, waiting };
  if (walletTxSafe) queueMicrotask(renderPositions); // what the cards say depends on the queue
  // whatever was prepared may use a coin this transaction spends
  // and a price fetched now would be old by the time a queued close gets its turn
  if (busy) {
    openPreparer.clear();
    closePreparer.clear();
  }
  queueMicrotask(() => renderFiatSendPending());
  document.body.classList.toggle("wallet-busy", busy);
  renderWalletBusyPill();
});

// The slow part of an open or a close, fetched while the user looks at it (see prepared.js).
const preparedAllowed = () =>
  Boolean(appWallet) && arkOnlineState && !walletTx.busy() && document.visibilityState === "visible";
const openPreparer = createPreparer({
  prepare: ({ amt, lp, cur, side, key }) =>
    appWallet.prepareOpen(amt, lp, cur, side, { onSplit: (split) => combiner.split(key, split) }),
  maxAgeMs: OPEN_PREPARED_MAX_AGE_MS,
  renewals: 3,
  allowed: () => preparedAllowed() && lockFormShown(),
});
const closePreparer = createPreparer({
  prepare: (id) => appWallet.prepareClose(id),
  maxAgeMs: CLOSE_PREPARED_MAX_AGE_MS,
  allowed: preparedAllowed,
});
function lockFormShown() {
  const el = $("lock-body");
  return Boolean(el) && el.offsetParent !== null;
}
/** What exactly would be opened now: a preparation for anything else is not used. */
function openPrepareKey(lp) {
  return [$("usd-input").value, activeCurrency, activeSide, lp.offerKey, lp.acceptOracles].join("|");
}
/** `chosen`: the user just chose this amount, currency, side or offer (not only looks at the form). */
function prepareOpenSoon({ chosen = true } = {}) {
  const lp = getSelectedLp();
  const amt = getActiveTradeNotionalFiat();
  if (!(amt > 0) || !lp.pubkey || !preparedAllowed() || !lockFormShown()) {
    openPreparer.clear();
    return;
  }
  const key = openPrepareKey(lp);
  openPreparer.want(key, { amt, lp, cur: activeCurrency, side: activeSide, key });
  if (chosen) combiner.chose(key);
}
/**
 * The amount the user chose needs coins combined first, which takes Arkade about 10 seconds: do
 * that now, not after the click. The user only sends to themselves here, and a click meanwhile
 * waits its turn. If it fails, the click combines them.
 */
const combiner = createCombineAhead({
  currentKey: () => openPrepareKey(getSelectedLp()),
  allowed: () => preparedAllowed() && lockFormShown(),
  run: (split) =>
    walletTx
      .run("Combining your coins for this amount", () =>
        runOwnPayoutOp(
          // once it is sent, an open or close may be asked for already
          () => appWallet.combineAhead(split, { onSend: () => setWalletTxConfirming(true) }),
          () => 0
        )
      )
      .then((done) => done && prepareOpenSoon({ chosen: false }))
      .catch(() => {}),
});

/** The signed open or close is on its way: show it and give the screen back to the user. */
function showConfirming() {
  setWalletTxConfirming(true); // the pill says so, until Arkade is done
  renderPositions();
}
/** The LP no longer had the proposal: nothing is being confirmed, it is done all over again. */
function showRestarted() {
  setWalletTxConfirming(false);
  renderPositions();
}

/**
 * Queue an open or close. Its steps are shown from the moment its turn comes: before that the
 * pill is about the transaction still running.
 */
function runWithStatus(label, fn, opts) {
  return walletTx.run(label, () => withTxStatus(fn, opts));
}

/** Calls `fn(onStatus, onSafeToClose)` for the transaction that is running now. */
async function withTxStatus(fn, opts) {
  const progress = startTxStatus(opts);
  try {
    return await fn(progress.set, progress.safe);
  } finally {
    progress.stop();
  }
}

/**
 * An open or close is done: show the position as it is now, and sync the rest in the background.
 * The position's own amount is no longer pending; Spending is, until the sync has the new balance.
 */
function showResultThenSync(pendingId) {
  if (pendingId) pendingDeltas.updateAmount(pendingId, { stable: 0, long: 0 });
  renderPositions();
  renderPendingDeltas();
  refresh().finally(() => {
    pendingDeltas.remove(pendingId);
    renderPendingDeltas();
  });
}

/**
 * Steps of a running transaction in the busy pill, refreshed at least every 10 s with the time
 * elapsed, so the user sees it is still working. With `card` (a position id) the step is shown on
 * that position too. Returns `{ set, safe, stop }`; pass `set` as `onStatus`, and call `safe` when
 * the LP says it finishes the transaction without this app.
 */
function startTxStatus({ card = null } = {}) {
  let over = false;
  let safe = false;
  const show = (text) => {
    setWalletTxDetail(text);
    if (!card) return;
    if (text) txSteps.set(card, text);
    else txSteps.delete(card);
    renderTxSteps();
  };
  const p = closeProgress(show, { everyMs: 10_000 });
  return {
    set(text) {
      if (!safe) p.set(text); // it stays true whatever the app still checks afterwards
    },
    safe(positionId, { newContract = false } = {}) {
      if (over) return; // a late message must not speak for the next transaction
      safe = true;
      p.set(""); // no elapsed time behind this one
      walletTxSafe = true;
      safeToClose.add(positionId);
      show(newContract && getWatchtowerPubkey() ? `${SAFE_TO_CLOSE_TEXT} ${WATCHTOWER_LATER_TEXT}` : SAFE_TO_CLOSE_TEXT);
      renderWalletBusyPill();
      renderPositions();
    },
    stop() {
      over = true;
      p.stop();
      show("");
    },
  };
}

/** Fills each card's step line (see startTxStatus). */
function renderTxSteps() {
  document.querySelectorAll("[data-tx-step]").forEach((el) => {
    const text = txSteps.get(el.getAttribute("data-tx-step"));
    el.textContent = text ? stepShown(text, walletTxState.waiting) : "";
    el.hidden = !text;
  });
}

const autoRecoverer = createAutoRecoverer({
  runLock: (id) => walletTx.run(`Recovering ${id}`, () => appWallet.recoverStuckLock(id)),
  runTx: (txid) => walletTx.run(`Recovering ${txid.slice(0, 10)}…`, () => appWallet.recoverStuckTx(txid)),
  isBusy: () => walletTx.busy(),
  onStateChange: () => {
    renderStuckTxs();
    renderPositions();
  },
  onRecovered: async (target, r) => {
    if (target.kind === "tx") {
      showToast(
        r.status === "recovered-and-refunded"
          ? `✓ Auto-recovered: ${Number(r.userRefundSats).toLocaleString()} sats refunded to Spending, plus your change`
          : "✓ Auto-recovered: stuck transaction is now final on Arkade",
        9000
      );
    } else {
      showToast(
        r.status === "already-final"
          ? `✓ ${target.id} is already final on Arkade`
          : `✓ Auto-recovered ${target.id}: lock is now final on Arkade`,
        6000
      );
    }
    stuckTxs = await appWallet.findStuckTransactions().catch(() => stuckTxs);
    renderStuckTxs();
    await refresh();
  },
});

function triggerAutoRecovery() {
  if (!appWallet || walletTx.busy()) return;
  autoRecoverer.runOnce({ positions: loadPositions(), stuckTxs }).catch(() => {});
}

// Own payouts (close payouts, yield paid out on a roll) raise the available balance just like
// an incoming payment, but Auto-Stabilize must not lock them. Every balance reading goes
// through noteAvailable(): the part of an increase that own payouts explain moves the
// Auto-Stabilize baseline instead of counting as received.
const ownPayouts = createOwnPayoutTracker();
let ownPayoutOpsInFlight = 0;
let lastSeenAvailSats = null;

function noteAvailable(curAvail) {
  // While a close/roll runs, its payout may land before we know its size: wait.
  if (ownPayoutOpsInFlight > 0) return;
  if (lastSeenAvailSats !== null && curAvail > lastSeenAvailSats) {
    stableRecvBaselineSats += ownPayouts.absorb(curAvail - lastSeenAvailSats);
  }
  lastSeenAvailSats = curAvail;
}

/** Run a close/roll; its payout to the wallet (from `payoutOf(result)`) is not "received". */
async function runOwnPayoutOp(fn, payoutOf) {
  ownPayoutOpsInFlight++;
  try {
    const result = await fn();
    ownPayouts.add(payoutOf(result));
    return result;
  } finally {
    ownPayoutOpsInFlight--;
  }
}
let vaultDirection = "vault-to-ark"; // "vault-to-ark" | "ark-to-vault"
let vaultIsMax = false;
const orderBook = new LocalOrderBook();
let relaySub = null;
const offerPick = createOfferPick();
const syncedLpKeys = new Set();
const lpStatusFeedCache = new Map();

function fmtRelativeAge(createdAtSecs) {
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - Number(createdAtSecs || 0));
  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86_400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86_400)}d ago`;
}

async function refreshLpStatusFeed(selected) {
  const el = $("lp-status-feed");
  if (!el) return;
  const pk = String(selected?.pubkey || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pk)) {
    el.classList.add("hidden");
    return;
  }
  const cached = lpStatusFeedCache.get(pk);
  const nowMs = Date.now();
  let note = cached?.note ?? null;
  if (!cached || nowMs - cached.fetchedAt > 60_000) {
    const relays = selected?.relays?.length ? [...new Set([...getNostrRelays(), ...selected.relays])] : getNostrRelays();
    note = await fetchLpStatusNote(pk, relays, 3000).catch(() => note);
    lpStatusFeedCache.set(pk, { note, fetchedAt: nowMs });
  }
  const maxAgeSecs = 24 * 3600;
  if (!note || Math.floor(nowMs / 1000) - note.createdAt > maxAgeSecs) {
    el.classList.add("hidden");
    return;
  }
  // A maintenance note goes away once the LP is live again after it: a newer signed offer.
  if (isStatusNoteSuperseded(note, orderBook.lastSeen.get(pk)?.createdAt)) {
    el.classList.add("hidden");
    return;
  }
  const isWarn = note.status === "maintenance" || note.status === "shutdown";
  el.className = `lp-status-feed${isWarn ? " warn" : ""}`;
  el.textContent = "";
  const msgSpan = document.createElement("span");
  msgSpan.textContent = `${note.content} (${fmtRelativeAge(note.createdAt)})`;
  const link = document.createElement("a");
  link.href = nostrProfileUrl(pubkeyHexToNpub(pk));
  link.target = "_blank";
  link.rel = "noopener noreferrer";
  link.textContent = "Nostr feed ↗";
  el.appendChild(msgSpan);
  el.appendChild(link);
}

/** The position's LP name, linked to its Nostr profile (status notes) when its key is known. */
function lpLinkHtml(p) {
  const name = String(p?.lpName || "").replace(/[<>&"]/g, "");
  const pk = String(p?.lpPubkey || p?.lpPubHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pk)) return name ? `<span class="muted">(${name})</span>` : "";
  return `<a class="muted lp-link" href="${nostrProfileUrl(pubkeyHexToNpub(pk))}" target="_blank" rel="noopener noreferrer" title="${name || "LP"} on Nostr: status and maintenance notes">(${name || "LP"} ↗)</a>`;
}

function positionLpState(p) {
  const pk = String(p?.lpPubkey || p?.lpPubHex || "").trim().toLowerCase();
  const recorded = pk ? lpOnlineMap.get(pk) : null;
  if (recorded) return recorded.online ? "online" : "offline";
  if (pk && orderBook?.getOffers?.().some((o) => String(o?.pubkey || "").toLowerCase() === pk)) {
    return "online";
  }
  return "unknown";
}

function lpStateBadgeHtml(p) {
  const st = positionLpState(p);
  const refused = closeRefusedMap.has(p.positionId);
  if (refused) return `<span class="lp-state-tag offline" title="Close at Spot failed or was refused">⚠ Close refused</span>`;
  if (st === "online") return `<span class="lp-state-tag online" title="LP reachable">● LP online</span>`;
  if (st === "offline") return `<span class="lp-state-tag offline" title="LP unreachable / offline">● LP offline</span>`;
  return `<span class="lp-state-tag unknown" title="LP status not yet checked">○ LP unknown</span>`;
}

function formatDurationShort(secs) {
  const s = Math.max(0, Math.round(Number(secs || 0)));
  if (s < 60) return `${s}s`;
  const m = Math.ceil(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return remM > 0 ? `${h}h ${remM}m` : `${h}h`;
}

/** Quorums the wallet could have used: each preset over the Nostracle pool, fallback and curated. */
function scanPoolQuorums() {
  const out = [];
  for (const pool of [NOSTRACLE_POOL, getEffectiveNostraclePool()]) {
    for (const p of Object.values(QUORUM_PRESETS)) {
      if (pool.length >= p.total) out.push({ threshold: p.threshold, oracles: pool.slice(0, p.total) });
    }
  }
  return out;
}

const FOUND_STATE_TEXT = {
  ark: "on Arkade",
  l1: "on L1 (unrolled)",
  swept: "swept by the server (recoverable)",
};

function renderFoundContracts() {
  const el = $("found-contracts-list");
  if (!el || !appWallet?.getFoundContracts) return;
  const list = appWallet.getFoundContracts();
  if (list.length === 0) {
    el.innerHTML = lastScanSummary ? escapeHtml(lastScanSummary) : "";
    return;
  }
  el.innerHTML =
    (lastScanSummary ? `<div style="margin-bottom:4px">${escapeHtml(lastScanSummary)}</div>` : "") +
    list
      .map((f) => {
        const who = f.counterpartyName || `${pubkeyHexToNpub(f.counterpartyPubHex).slice(0, 16)}…`;
        const role = f.myRole === "user" ? "you are the user" : "you are the LP / maker";
        const canAsk = f.counterpartyKind !== "p2p";
        return (
          `<div class="found-contract" style="padding:6px 0;border-top:1px solid var(--border, #333)">` +
          `<strong>${Number(f.valueSats || 0).toLocaleString()} sats</strong> · ${escapeHtml(FOUND_STATE_TEXT[f.state] || f.state)}<br/>` +
          `With ${escapeHtml(who)} (${role}) · <code title="${escapeHtml(f.outpoint)}">${escapeHtml(f.txid.slice(0, 12))}…:${f.vout}</code><br/>` +
          `<span>The terms (amount, price, side) are not in the coin. ${canAsk ? "The LP keeps them: ask it for the record." : "Your P2P counterparty keeps them."}</span>` +
          (canAsk
            ? ` <button class="link-btn" data-found-ask="${escapeHtml(f.counterpartyPubHex)}" data-found-name="${escapeHtml(f.counterpartyName || "")}">↻ Ask LP for the record</button>`
            : "") +
          `</div>`
        );
      })
      .join("");
  el.querySelectorAll("[data-found-ask]").forEach((btn) => {
    btn.onclick = async () => {
      const pubkey = btn.getAttribute("data-found-ask");
      const lpName = btn.getAttribute("data-found-name") || pubkey.slice(0, 10);
      btn.disabled = true;
      try {
        const res = await appWallet.syncPositionsFromLp({ pubkey, preferNip17: true, lpName });
        showToast(
          res?.recoveredCount > 0
            ? `↻ Recovered ${res.recoveredCount} position${res.recoveredCount === 1 ? "" : "s"} from ${lpName}`
            : `${lpName} has no open position for this wallet that is missing here`,
          6000
        );
        renderPositions();
        tickInterest();
      } catch (e) {
        reportCaught(e, "renderFoundContracts");
        showToast(`${lpName} did not answer: ${e.message}`, 5000);
      } finally {
        btn.disabled = false;
        renderFoundContracts();
      }
    };
  });
}
let lastScanSummary = "";

function renderEmergencyL1Summary() {
  const cfg = getArkServerConfig();
  const netName = appWallet?.info?.network || cfg.network;
  const badge = $("network-badge");
  if (badge) badge.textContent = networkBadgeLabel(netName, cfg.arkUrl);

  const positions = Object.values(loadPositions());
  const spendingVtxos = appWallet?.listCachedSpendingVtxos?.() || [];
  const positionChains = new Map();
  if (appWallet?.unrollStore) {
    for (const p of positions) {
      if (!p || p.status !== "open" || !p.vtxoTxid || p.onchain) continue;
      const op = `${p.vtxoTxid}:${Number(p.vtxoVout || 0)}`;
      const cached = appWallet.unrollStore.getPosition(op);
      if (cached?.chain) positionChains.set(op, cached.chain);
    }
  }
  const summary = summarizeEmergencyL1State({
    arkOnline: arkOnlineState,
    positions,
    spendingVtxos,
    vaultBalanceSats: lastVaultSats,
    positionChains,
  });

  const banner = $("ark-offline-banner");
  const bannerText = $("ark-offline-banner-text");
  if (banner) {
    banner.classList.toggle("hidden", arkOnlineState);
    if (!arkOnlineState && bannerText) {
      bannerText.innerHTML =
        `⚠ <strong>Arkade (${escapeHtml(cfg.arkUrl)}) unreachable</strong> — cooperative actions on Ark are paused. ` +
        `Cached here: <strong>${summary.cachedSpendingCount}</strong> Spending coin(s) (${summary.spendingTotalSats.toLocaleString()} sats) &amp; ` +
        `<strong>${summary.openArkPositionsCount}</strong> open DLC(s) on Ark` +
        (summary.needsVaultFunding
          ? `. Need ~${summary.estimatedMinFeeSats.toLocaleString()} L1 sats in Vault to unroll (Vault: ${summary.vaultBalanceSats.toLocaleString()} sats).`
          : ".");
    }
  }

  const box = $("emergency-l1-box");
  if (box) box.classList.toggle("offline", !arkOnlineState);

  const el = $("settings-emergency-summary");
  if (el) {
    const cacheStatus = getExitCacheNostrStatus(appWallet);
    const cacheSizeText = formatByteSize(cacheStatus.localBytes);
    const nostrMeta = cacheStatus.meta;
    const nostrBackupLine = nostrMeta?.backedUpAt
      ? `Nostr encrypted backup: <strong>${formatByteSize(nostrMeta.compressedBytes || cacheStatus.localBytes)}</strong>` +
        ` (${nostrMeta.encoding === "gzip-b64" ? "gzip + NIP-44" : "NIP-44"}, ${Number(nostrMeta.chunkCount || 1)} event${Number(nostrMeta.chunkCount || 1) === 1 ? "" : "s"}, ${fmtRelativeAge(nostrMeta.backedUpAt)})`
      : "Nostr encrypted backup: <span class=\"muted\">not synced yet</span>";
    const feeLine =
      summary.totalArkItems > 0
        ? `Est. L1 unroll fee: ~<strong>${summary.estimatedMinFeeSats.toLocaleString()} sats</strong> · Vault: <strong>${summary.vaultBalanceSats.toLocaleString()} sats</strong>` +
          (summary.needsVaultFunding && lastVaultAddr
            ? `<div class="l1-sibling-warn" style="margin-top:5px">⚠ Top up Bitcoin Vault (<code>${escapeHtml(lastVaultAddr)}</code>) before unrolling, or use Watchtower for DLCs.</div>`
            : "")
        : `Vault balance: <strong>${summary.vaultBalanceSats.toLocaleString()} sats</strong> (no unconfirmed Ark exit needed right now).`;
    el.innerHTML =
      `Server: <code>${escapeHtml(cfg.arkUrl)}</code><br/>` +
      `Cached on Ark: <strong>${summary.cachedSpendingCount}</strong> Spending coin(s) (${summary.spendingTotalSats.toLocaleString()} sats) · ` +
      `<strong>${summary.openArkPositionsCount}</strong> open DLC(s)` +
      (summary.l1PositionsCount > 0 ? ` · <strong>${summary.l1PositionsCount}</strong> L1 Position(s)` : "") +
      (summary.unrollingCount > 0 ? ` · <span class="warn">${summary.unrollingCount} exiting now</span>` : "") +
      `<br/>Exit cache size: <strong>${cacheSizeText}</strong> · ${nostrBackupLine}` +
      `<br/>${feeLine}`;
  }
  renderFoundContracts();
  renderCoinCleanup();

  const spBtn = $("settings-exit-spending-btn");
  if (spBtn) {
    spBtn.textContent =
      summary.cachedSpendingCount > 0
        ? `⛓ Exit Spending BTC to L1 (${summary.cachedSpendingCount})`
        : "⛓ Exit Spending BTC to L1";
  }
  const posBtn = $("settings-exit-positions-btn");
  if (posBtn) {
    posBtn.textContent =
      summary.openArkPositionsCount + summary.l1PositionsCount > 0
        ? `⛓ Exit DLC Positions to L1 (${summary.openArkPositionsCount + summary.l1PositionsCount})`
        : "⛓ Exit DLC Positions to L1";
  }
}

// "Clean up Spending coins" in Settings → Emergency Exit to L1: what it costs, what it saves, and
// from when it is free. Worked out at most once a minute (it asks Arkade for each coin's chain).
let coinCleanupInfo = null;
let coinCleanupAt = 0;
let coinCleanupBusy = false;
async function renderCoinCleanup(force = false) {
  const el = $("cleanup-coins-info");
  const btn = $("cleanup-coins-btn");
  if (!el || !btn || !appWallet) return;
  if (!arkOnlineState) {
    el.textContent = "Arkade is offline: cleaning up needs Arkade.";
    btn.disabled = true;
    return;
  }
  if (coinCleanupBusy) return;
  if (force || !coinCleanupInfo || Date.now() - coinCleanupAt > 60_000) {
    coinCleanupBusy = true;
    try {
      coinCleanupInfo = await appWallet.spendingCleanupInfo();
      coinCleanupAt = Date.now();
    } catch (e) {
      el.textContent = `Could not work out the cost right now (${e?.message || e}).`;
      btn.disabled = true;
      return;
    } finally {
      coinCleanupBusy = false;
    }
  }
  const c = coinCleanupInfo;
  if (!c) return;
  const n = (v) => Number(v || 0).toLocaleString("en-US");
  if (c.count === 0) {
    el.textContent = "You have no Spending coins on Arkade.";
    btn.disabled = true;
    return;
  }
  const exitLine =
    `Your Spending is <strong>${c.count} coin${c.count === 1 ? "" : "s"}</strong> (${n(c.totalSats)} sats). ` +
    `An exit to L1 now takes about <strong>${c.stepsNow}</strong> L1 transaction${c.stepsNow === 1 ? "" : "s"}: ` +
    `~<strong>${n(c.exitCostNow)} sats</strong> at ${c.feeRate} sat/vB.`;
  if (!c.needed) {
    el.innerHTML = `${exitLine}<br/>Nothing to clean up: it is already one coin with a short exit.`;
    btn.disabled = true;
    return;
  }
  const afterLine =
    `After cleaning up: <strong>1 coin</strong>, about <strong>${c.stepsAfter}</strong> L1 transaction${c.stepsAfter === 1 ? "" : "s"}: ` +
    `~<strong>${n(c.exitCostAfter)} sats</strong> (saves ~<strong>${n(c.savingSats)} sats</strong> at today's L1 fee rate; ` +
    `the depth of the new coin depends on the Arkade batch).`;
  const freeAt = c.freeFromSecs ? new Date(c.freeFromSecs * 1000) : null;
  const freeWhen = freeAt
    ? `${freeAt.toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })} (${inHowLong(c.freeFromSecs)})`
    : "once every coin has less than 6 days left";
  const costLine = c.freeNow
    ? `Cost now: <strong class="ok">free</strong> (every coin has less than 6 days left on Arkade).`
    : `Cost now: Arkade fee <strong>${n(c.renewFeeSats)} sats</strong>, taken from your coins. ` +
      `It is <strong>free from ${escapeHtml(freeWhen)}</strong>, when every coin has less than 6 days left on Arkade (about a day after the newest coin was made).`;
  const autoLine =
    `<span class="muted">The app also renews coins by itself, for free, once one has less than 5 days left or its exit takes more than 6 transactions.</span>`;
  el.innerHTML = `${exitLine}<br/>${afterLine}<br/>${costLine}<br/>${autoLine}`;
  btn.disabled = false;
  btn.textContent = c.freeNow ? "🧹 Clean up Spending coins (free)" : `🧹 Clean up now (${n(c.renewFeeSats)} sats fee)`;
}

function updateArkStatusUi(online) {
  arkOnlineState = Boolean(online);
  for (const id of ["ark-status-pill", "spending-l1-ark-pill", "settings-ark-pill"]) {
    const el = $(id);
    if (!el) continue;
    el.textContent = arkOnlineState ? "● Ark online" : "● Ark offline";
    el.className = `pill ${arkOnlineState ? "ok" : "err"}`;
  }
  const hasActiveSpendingExit = appWallet
    ?.listCachedSpendingVtxos?.()
    .some((v) => v?.exitState && v.exitState.stage !== "claimed");
  const toggleBtn = $("spending-l1-exit-toggle");
  if (toggleBtn) {
    toggleBtn.classList.toggle("hidden", arkOnlineState && !hasActiveSpendingExit);
    toggleBtn.textContent = hasActiveSpendingExit
      ? "⛓ Unfinished exit to L1 — open →"
      : "⛓ Ark offline? Exit to Vault (L1) →";
  }
  renderEmergencyL1Summary();
}

async function ensureUnrollPlan(outpoint, kind, positionId = null, force = false) {
  if (!appWallet) return null;
  if (!force && unrollPlanCache.has(outpoint)) return unrollPlanCache.get(outpoint);
  try {
    const plan = await appWallet.planUnroll({ outpoint, kind, positionId });
    unrollPlanCache.set(outpoint, plan);
    return plan;
  } catch (e) {
    reportCaught(e, "ensureUnrollPlan");
    const errObj = { error: e?.message || "Failed to load L1 unroll plan" };
    unrollPlanCache.set(outpoint, errObj);
    return errObj;
  }
}

async function renderSpendingL1Panel() {
  const listEl = $("spending-l1-list");
  if (!listEl || !appWallet) return;
  const vtxos = appWallet.listCachedSpendingVtxos();
  if (vtxos.length === 0) {
    listEl.innerHTML = `<div class="empty">${
      arkOnlineState
        ? "No cached Spending VTXOs yet. Receiving or syncing Spending BTC caches unroll data automatically."
        : "Ark is offline and no cached Spending VTXOs were saved in this browser."
    }</div>`;
    return;
  }

  listEl.innerHTML = vtxos
    .map((v) => {
      const st = v.exitState || null;
      const plan = unrollPlanCache.get(v.outpoint);
      const csv = l1CsvCache.get(v.txid);
      const stage = st?.stage || (plan?.alreadyConfirmed ? (csv?.ready ? "ready" : "waiting_csv") : "on_ark");
      let statusLine = "On Ark (cached for offline L1 unroll)";
      if (stage === "claimed") statusLine = `✓ Claimed to Vault (${escapeHtml((st?.claimTxid || "").slice(0, 12))}…)`;
      else if (stage === "waiting_csv" || plan?.alreadyConfirmed) {
        statusLine = csv?.ready
          ? "✓ Confirmed on L1 & exit delay passed — ready to sweep to Bitcoin Vault"
          : csv?.stage === "waiting_csv"
            ? `⏳ Confirmed on L1 — exit delay: ~${formatDurationShort(csv.remainingSecs)} remaining`
            : "⏳ Waiting for L1 confirmation of Spending coin…";
      } else if (stage === "unrolling") {
        statusLine = `⏳ Unrolling to L1 (step ${Number(st?.stepsDone || 0)})${st?.waitingConfirm ? " — waiting for L1 block…" : ""}`;
      }

      const planHtml = plan?.error
        ? `<div class="muted">⚠ ${escapeHtml(plan.error)}</div>`
        : plan
          ? `<div class="muted">Hops: ${plan.unconfirmedHops}/${plan.totalHops} unconfirmed · Est. L1 fee: ~${plan.estimatedFeeSats.toLocaleString()} sats · Vault: ${plan.bumperBalanceSats.toLocaleString()} sats</div>` +
            (!plan.sufficientFunds
              ? `<div class="l1-sibling-warn">⚠ Insufficient Vault L1 sats (${plan.bumperBalanceSats} &lt; ${plan.estimatedFeeSats} sats). Deposit to <code>${escapeHtml(plan.bumperAddress)}</code> first.</div>`
              : "") +
            (plan.harmedPositions?.length
              ? `<div class="l1-sibling-warn">⚠ Unrolling this coin shares ancestors with open position(s): ${plan.harmedPositions.map((h) => `<code>${escapeHtml(h.positionId)}</code>`).join(", ")}. Their L1 exits may break after ~68 min unless also exited.</div>`
              : "")
          : `<div class="muted">Checking L1 hops &amp; Vault fees…</div>`;

      const canUnroll = stage !== "claimed" && !plan?.alreadyConfirmed && stage !== "waiting_csv";
      const canClaim = stage !== "claimed" && (plan?.alreadyConfirmed || stage === "waiting_csv") && Boolean(csv?.ready);
      const canRecheck = stage !== "claimed" && !canClaim;
      return `
        <div class="spending-vtxo-item">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px">
            <strong>${Number(v.value || 0).toLocaleString()} sats</strong>
            <code class="muted">${escapeHtml(v.txid.slice(0, 12))}…:${v.vout}</code>
          </div>
          <div style="margin-bottom:6px">${statusLine}</div>
          ${planHtml}
          <div class="action-row" style="margin-top:8px">
            ${canUnroll ? `<button class="btn small danger" data-sp-unroll="${escapeHtml(v.outpoint)}">${stage === "unrolling" ? "↻ Next Unroll Step" : "⛓ Exit Ark (Unroll to L1)"}</button>` : ""}
            ${canRecheck ? `<button class="btn small secondary" data-sp-check="${escapeHtml(v.outpoint)}">↻ Refresh Status</button>` : ""}
            ${canClaim ? `<button class="btn small primary" data-sp-claim="${escapeHtml(v.outpoint)}">🏦 Claim to Bitcoin Vault</button>` : ""}
          </div>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll("[data-sp-unroll]").forEach((btn) => {
    btn.onclick = async () => {
      const op = btn.getAttribute("data-sp-unroll");
      btn.disabled = true;
      btn.textContent = "Unrolling…";
      try {
        const res = await appWallet.executeUnrollStep({ outpoint: op, kind: "spending" });
        await ensureUnrollPlan(op, "spending", null, true);
        if (res.done) {
          const [txid] = op.split(":");
          const csv = await appWallet.getCsvStatus(txid);
          l1CsvCache.set(txid, csv);
          showToast("✓ Spending coin is onchain! Waiting for CSV delay before claiming to Vault.", 6500);
        } else if (res.waitingConfirm) {
          showToast("⏳ Unroll step is in mempool — wait 1 Mutinynet block and click Next Step.", 6000);
        } else {
          showToast(`⛓ Broadcast unroll step ${res.stepsDone} (${(res.txid || "").slice(0, 12)}…)`, 5500);
        }
        updateArkStatusUi(arkOnlineState);
        await renderSpendingL1Panel();
      } catch (e) {
        reportCaught(e, "renderSpendingL1Panel");
        showToast(`Unroll failed: ${e.message}`, 6000);
        await renderSpendingL1Panel();
      }
    };
  });

  listEl.querySelectorAll("[data-sp-check]").forEach((btn) => {
    btn.onclick = async () => {
      const op = btn.getAttribute("data-sp-check");
      btn.disabled = true;
      await ensureUnrollPlan(op, "spending", null, true);
      const [txid] = op.split(":");
      const csv = await appWallet.getCsvStatus(txid).catch(() => null);
      if (csv) l1CsvCache.set(txid, csv);
      await renderSpendingL1Panel();
    };
  });

  listEl.querySelectorAll("[data-sp-claim]").forEach((btn) => {
    btn.onclick = async () => {
      const op = btn.getAttribute("data-sp-claim");
      const vtxo = (appWallet?.listCachedSpendingVtxos?.() || []).find((v) => v.outpoint === op);
      const claimSats = Number(vtxo?.value || 0);
      const pendingId =
        claimSats > 0
          ? pendingDeltas.add({
              deltas: { spending: -claimSats, vault: claimSats },
              baseline: currentTierBalances(),
              sticky: true,
              ttlMs: 3 * 60_000,
            })
          : null;
      renderPendingDeltas();
      btn.disabled = true;
      btn.textContent = "Sweeping…";
      try {
        const res = await appWallet.claimUnrolledSpendingVtxos([op]);
        pendingDeltas.updateAmount(pendingId, { spending: 0 });
        renderPendingDeltas();
        showToast(
          `🏦 Swept ${res.outputSats.toLocaleString()} sats to Bitcoin Vault (fee ${res.feeSats} sats, tx ${res.claimTxid.slice(0, 12)}…)`,
          7000
        );
        updateArkStatusUi(arkOnlineState);
        await refresh();
        await renderSpendingL1Panel();
      } catch (e) {
        reportCaught(e, "renderSpendingL1Panel");
        pendingDeltas.remove(pendingId);
        renderPendingDeltas();
        showToast(`Claim failed: ${e.message}`, 6000);
        await renderSpendingL1Panel();
      }
    };
  });
}

async function openSpendingL1ExitPanel() {
  const panel = $("spending-l1-exit-panel");
  if (!panel) return;
  $("deposit-panel")?.classList.add("hidden");
  $("send-panel")?.classList.add("hidden");
  $("vault-panel")?.classList.add("hidden");
  const slot = $("spending-drawer-slot");
  if (slot) slot.appendChild(panel);
  panel.classList.remove("hidden");
  reveal(panel);
  await renderSpendingL1Panel();
  // Hydrate plans and CSV checks in background and re-render once populated.
  const vtxos = appWallet?.listCachedSpendingVtxos() || [];
  await Promise.all(
    vtxos.map(async (v) => {
      const plan = await ensureUnrollPlan(v.outpoint, "spending");
      if (plan?.alreadyConfirmed || v.exitState?.stage === "waiting_csv") {
        const csv = await appWallet.getCsvStatus(v.txid).catch(() => null);
        if (csv) l1CsvCache.set(v.txid, csv);
      }
    })
  );
  if (!panel.classList.contains("hidden")) await renderSpendingL1Panel();
}

function offerKeyOf(o) {
  return o?.offerKey || `${o?.pubkey || ""}:${o?.dTag || o?.pair || ""}`;
}

function fmtTermShort(secs) {
  const s = Math.max(60, Math.round(Number(secs || 86_400)));
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))}m`;
  if (s < 86_400) return `${Math.max(1, Math.round(s / 3600))}h`;
  return `${Math.max(1, Math.round(s / 86_400))}d`;
}

function curSym(cur = activeCurrency) {
  return String(cur || "USD").toUpperCase() === "EUR" ? "€" : "$";
}

function activePair() {
  return `BTC-${activeCurrency}`;
}

function fmtFiat(n, cur = activeCurrency) {
  return `${curSym(cur)}${Number(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Place the price labels under the 2x Long BTC chart at their points. `defs`: [{ id, text, x, cls,
 * color }] with x in chart units; a label not listed is hidden. Labels that would overlap go to
 * a next row.
 */
function renderLongPriceLabels(defs) {
  const box = $("long-gauge-labels");
  const svg = $("long-payoff-svg");
  if (!box || !svg) return;
  for (const el of box.children) {
    const d = defs.find((x) => x.id === el.id);
    el.style.display = d ? "" : "none";
    if (!d) continue;
    el.textContent = d.text;
    el.className = d.cls || "";
    el.style.color = d.color || "";
  }
  // the drawing keeps its proportions, so it may be narrower than its box
  const r = svg.getBoundingClientRect();
  if (!(r.width > 0)) return; // folded: placed when it opens
  const unit = Math.min(r.width / 340, r.height / 88);
  const x0 = r.left - box.getBoundingClientRect().left + (r.width - 340 * unit) / 2;
  const { items, rows } = layoutLabels(
    defs.map((d) => ({ id: d.id, centre: x0 + d.x * unit, width: $(d.id).offsetWidth })),
    box.clientWidth
  );
  const rowHeight = 16;
  for (const it of items) {
    $(it.id).style.left = `${it.left}px`;
    $(it.id).style.top = `${it.row * rowHeight}px`;
  }
  box.style.height = `${rows * rowHeight}px`;
}

/** Draw the y-axis labels of the 2x Long BTC payoff chart for the chosen view. */
function renderLongChartAxis(scale, marginFiat) {
  const shown = axisLabels({ mode: longChartMode, scale, marginFiat, sym: curSym() });
  for (const key of ["0x", "1x", "15x", "2x"]) {
    const el = $(`long-y-lbl-${key}`);
    if (!el) continue;
    const l = shown.find((x) => x.key === key);
    el.style.display = l ? "" : "none";
    if (!l) continue;
    el.textContent = l.text;
    el.setAttribute("y", (l.y + 3).toFixed(1));
  }
  // the 2x cap is a cap in sats; there is none in fiat
  const cap = $("long-cap-line");
  if (cap) cap.style.display = longChartMode === "fiat" ? "none" : "";
}

function fmtYield(bpsPerDay) {
  const bps = Number(bpsPerDay ?? 3);
  const apr = (bps * 365) / 100;
  const sign = apr >= 0 ? "+" : "";
  return `${sign}${apr.toFixed(1)}% APR`;
}

function fmtInterestFiat(amount, cur = activeCurrency) {
  const val = Number(amount || 0);
  const sign = val >= 0 ? "+" : "-";
  return `${sign}${curSym(cur)}${Math.abs(val).toFixed(5)}`;
}

function computeAccruedInterestUsd(pos, nowMs = Date.now()) {
  if (pos.status !== "open") return Number(pos.accruedInterestUsd || 0);
  const fundingBps = Number(pos.fundingRateBpsPerDay ?? 3);
  const sinceTs = Number(pos.lastRolledAt || pos.openedAt || nowMs / 1000);
  const elapsedSecs = Math.max(0, Math.min(nowMs / 1000, accrualEnd(pos.disputeManifest)) - sinceTs);
  const carried = Number(pos.carriedInterestUsd || 0);
  return carried + Number(pos.notional ?? pos.notionalUsd ?? 0) * (fundingBps / 10_000) * (elapsedSecs / 86_400);
}

function showToast(msg, ms = 3500) {
  const el = $("toast");
  el.textContent = plainError(msg);
  el.classList.remove("hidden");
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.add("hidden"), ms);
}

/**
 * Shows the steps of a close in the toast, refreshed at least every 10 s with the time elapsed,
 * so the user sees it is still working. Returns `{ set, stop }`; pass `set` as `onStatus`.
 */
function startCloseStatus(_id) {
  return startTxStatus();
}

/**
 * When an action failed because the position's coin is already gone (closed from another device
 * or after a lost reply), marks it closed if Arkade proves the payout to this wallet. Returns true
 * when it did, after telling the user.
 */
async function settleGonePosition(id, err) {
  if (!isPositionGoneError(err)) return false;
  const done = await appWallet.confirmClosedPosition(id).catch(() => null);
  if (!done) {
    // Not closed: maybe renewed or rolled where this browser did not see it. Then the LP holds
    // the live coin, and retrying with the spent one would fail until the live one expires.
    const moved = await appWallet.adoptLpCoin(id).catch(() => null);
    if (!moved) return false;
    noteRenewTry(id, null);
    showToast(`✓ ${id} was renewed or rolled elsewhere: the app now uses its new contract coin. Try again.`, 8000);
    contractExpiryAt = 0;
    await refreshContractExpiry().catch(() => {});
    await refresh().catch(() => {});
    return true;
  }
  closeRefusedMap.delete(id);
  openExitDrawers.delete(id);
  showToast(
    `✓ ${id} was already closed (from another device or after a lost reply): ${Number(done.userPayoutSats || 0).toLocaleString()} sats are in your wallet`,
    9000
  );
  await refresh().catch(() => {});
  return true;
}

/** The price the app shows now, to compare with one fetched a moment before the click; 0 without. */
function shownSpot(cur) {
  const c = String(cur || "USD").toUpperCase();
  return Number(liveSpot.getSpot(c)?.price || 0) || Number(spots[c] || 0);
}

/** The message after Close at Spot: a normal close, or a refund when the LP had no record. */
function closedToastText(id, closed) {
  return closed?.refunded
    ? `Refunded ${id}: the LP had no record of this position (its open failed at the LP), so both sides got back what they put in — ${Number(closed.userPayoutSats || 0).toLocaleString()} sats to you`
    : `Closed ${id}: received ${closed.userPayoutSats} sats at ${curSym(closed.currency || "USD")}${Number(closed.closeSpotUsd).toLocaleString()}`;
}

function getActiveTradeNotionalFiat() {
  const ofOrder = offerPick.notional($("usd-input")?.value, activeSide, orderBook);
  if (ofOrder) return ofOrder; // exactly that, whatever the price does meanwhile
  const raw = Number($("usd-input")?.value || 0);
  if (activeSide === "long") {
    const sp = spots[activeCurrency] || spots.USD || 60000;
    return sp > 0 && raw > 0 ? Number(((raw / 1e8) * sp).toFixed(2)) : 0;
  }
  return raw;
}

/** Whether `o` is the live order of this wallet, which it cannot take itself. */
const isOwnOrder = (o) => o.pubkey === appWallet?.nostrKey?.pubHex;

/** Whether the maker of this offer answers: true, false, or null when not known. */
const answersNow = (o) => makerAnswers(o, lpOnlineMap);
const makersAsked = new Set();
/** Asks the makers of these offers whether they are there, while Compare Offers is open. */
function askMakers(offers) {
  if (!appWallet || $("orderbook-drawer").classList.contains("hidden") || document.hidden) return;
  for (const offer of makersToAsk(offers, { known: lpOnlineMap, asking: makersAsked, ownPubkey: appWallet.nostrKey?.pubHex })) {
    const key = offer.pubkey.toLowerCase();
    makersAsked.add(key);
    withTimeout(appWallet.fetchLpHealth(offerTarget(offer)), GUARD_SOURCE_TIMEOUT_MS, "the other side")
      .then(() => true, (err) => (lpHealthFailureVerdict(err) === "unknown" ? null : false))
      .then((online) => {
        const done = () => {
          makersAsked.delete(key);
          renderOrderBook(); // asks again who is due
        };
        // without a relay the question fails at once: wait, or this goes round and round
        if (online === null) return void setTimeout(done, NO_RELAY_WAIT_MS);
        lpOnlineMap.set(key, { online, checkedAt: Date.now() });
        done();
      });
  }
}

/** How to reach the maker of an offer. */
const offerTarget = (o) => ({
  url: o.endpointUrl || "",
  pubkey: o.pubkey,
  preferNip17: !o.endpointUrl,
  relays: Array.isArray(o.nip17Relays) ? o.nip17Relays : [],
});

/** The offers that can be taken: with the long side locked. The others only guide the rate of an order. */
const takeableOffers = (query) => orderBook.getOffers(query).filter(locksLong);

/** The offer to use now for what the user chose; without one, { pubkey: null, url: "" }. */
function getSelectedLp() {
  const amt = getActiveTradeNotionalFiat();
  const offers = takeableOffers({ pair: activePair(), side: activeSide, notionalFiat: amt }).filter(
    (o) => offerFitsSide(o, activeSide) && !isOwnOrder(o)
  );
  const picked = offerPick.key ? offers.find((o) => offerKeyOf(o) === offerPick.key) : null;
  const chosen = picked || pickAutoOffer(offers, getEffectiveNostraclePool(), activeSide, { answers: answersNow });
  if (!chosen) return { url: "", lpName: "", pubkey: null };
  return {
    // picking an offer accepts the oracles shown at that moment, not what it says later
    acceptOracles: Boolean(picked) && sameQuorum(offerPick.quorum, picked.oracleQuorum),
    ...offerTarget(chosen),
    lpName: "", // its quote has one, for the position
    offerKey: offerKeyOf(chosen),
    termSecs: Number(chosen.termSecs || 86_400),
    longLock: chosen.longLock === true,
    offer: chosen,
  };
}

/** A warning that names the oracles of an offer that are not on the user's list; "" when all are on it. */
function unknownOraclesHtml(quorum) {
  const r = reviewQuorum(quorum, getEffectiveNostraclePool());
  if (!r.valid) return `<span class="accent-red">⚠ No valid oracles</span>`;
  if (r.allApproved) return "";
  const unknown = r.oracles.filter((o) => !o.approved).map(({ pubkey }) => {
    const npub = pubkeyHexToNpub(pubkey);
    return `<a class="tx-link" href="${nostrProfileUrl(npub)}" target="_blank" rel="noopener noreferrer" title="${npub}">${shortNpub(npub)}</a>`;
  });
  return `<span class="accent-red">⚠ ${unknown.length} of its ${r.oracles.length} oracles not on your list:</span> ${unknown.join(" · ")}`;
}

/** What the app does for a new position by itself, next to the Lock button. */
function renderLockChoices(selected) {
  $("lock-autocover-row").classList.toggle("hidden", activeSide === "long");
  $("lock-renew-box").classList.toggle("hidden", activeSide === "long");
  if (selected) {
    // what the app would take by itself, so never an order of another user
    const lockSecs = Number(selected.offer?.termSecs || AUTO_LOCK_SECS);
    lockRenew = { termSecs: lockSecs, offer: coverTarget({ currency: activeCurrency, lockSecs }, getActiveTradeNotionalFiat(), { limits: TERM_LIMITS })?.offer || null };
  }
  const pct = renewLeftNewPositions();
  $("lock-renew-on").checked = pct > 0;
  $("lock-renew-slide").hidden = !pct;
  $("lock-renew-off").hidden = pct > 0;
  if (!pct) return;
  $("lock-renew-left").value = RENEW_LEFT_STEPS.indexOf(pct);
  showRenewChoice($("lock-renew-slide"), pct, lockRenew);
}
let lockRenew = { termSecs: AUTO_LOCK_SECS, offer: null }; // the term chosen in the Lock card, and the offer that would renew it

/** What the slider of a renewal before the end of the term says at `pct`; `end`: when that term ends, if known. */
function showRenewChoice(box, pct, { termSecs, offer, end = 0 }) {
  const at = end ? new Date((end - (termSecs * pct) / 100) * 1000).toLocaleDateString() : "";
  box.querySelector("[data-renew-value]").textContent = `${spanText((termSecs * pct) / 100)} before the end`;
  box.querySelector("[data-renew-when]").textContent = `${pct}% of the ${spanText(termSecs)} is then left${at ? `, around ${at}` : ""}. Keep the app open then.`;
  box.querySelector("[data-renew-yield]").textContent = yieldAfterFeesText(offer, pct);
}

/** The slider itself: from longer protected (much of the term left) to fewer opening fees. */
const renewSliderHtml = (attrs, pct) =>
  `<div class="order-line"><label>Renew</label><strong data-renew-value class="order-value"></strong></div>
   <input type="range" min="0" max="${RENEW_LEFT_STEPS.length - 1}" step="1" value="${Math.max(0, RENEW_LEFT_STEPS.indexOf(pct))}" aria-label="How much of the term is left when the app renews" ${attrs} />
   <div class="order-line order-note"><span>Longer protected</span><span>Fewer opening fees</span></div>
   <div class="order-note" data-renew-when></div>
   <div class="order-note" data-renew-yield></div>`;

/** Warn next to the quote when the offer in use has oracles that are not on the user's list. */
function renderSelectedOracles(selected) {
  const el = $("offer-oracles");
  if (!el) return;
  const quorum = selected.offer?.oracleQuorum;
  const warning = selected.offer ? unknownOraclesHtml(quorum) : "";
  const advice = !reviewQuorum(quorum).valid
    ? "The app refuses this offer. Choose another."
    : selected.acceptOracles
    ? "You picked this offer. In a dispute its oracles decide the payout."
    : "Pick the offer under Compare Offers to accept them, or choose another.";
  el.hidden = !warning;
  el.innerHTML = warning && `${warning}<br/>${advice}`;
}

function shortNpub(npub) {
  if (!npub || npub.length < 20) return npub || "—";
  return `${npub.slice(0, 14)}…${npub.slice(-8)}`;
}

let nostracleRep = {};
let nostracleScanBusy = false;
let curatedNostracles = null;
let nostrProfile = null;

function renderNostrAccount() {
  const id = appWallet?.authIdentity || appWallet?.nostrKey;
  if (!id) return;
  const isNip07 = id.mode === "nip07";
  const displayName = (nostrProfile?.name || "").trim();
  const picture =
    nostrProfile?.picture && /^https?:\/\//i.test(nostrProfile.picture)
      ? nostrProfile.picture.trim()
      : "";
  const hasProfile = Boolean(displayName || picture);

  // Top-right header: when signed in, show Contacts button + profile pill and hide Login button
  $("contacts-btn")?.classList.remove("hidden");
  renderContactsHeaderBadge();
  const pill = $("nostr-pill");
  const headerLoginBtn = $("header-nostr-login-btn");
  headerLoginBtn?.classList.add("hidden");
  if (hasProfile || isNip07) {
    pill.textContent = "";
    if (picture) {
      const img = document.createElement("img");
      img.src = picture;
      img.alt = displayName || "Profile";
      img.onerror = () => img.remove();
      pill.appendChild(img);
    }
    const span = document.createElement("span");
    span.textContent = displayName || `⚡ ${id.npub.slice(0, 10)}…`;
    pill.appendChild(span);
    pill.classList.remove("hidden");
  } else {
    pill.classList.add("hidden");
  }

  // Auth mode badge in Settings
  const modeBadge = $("auth-mode-badge");
  if (modeBadge) {
    modeBadge.innerHTML = isNip07
      ? `⚡ <strong>Signed in via Nostr Extension</strong> (<code>${id.npub.slice(0, 14)}…</code>) — Arkade &amp; L1 Vault seed synced encrypted via NIP-44`
      : `🔑 <strong>Signed in with Local Backup Key</strong> (<code>${id.npub.slice(0, 14)}…</code>)`;
  }

  // Unified Wallet Backup Key (nsec in local mode, emergency offline walletSeed in NIP-07 mode)
  $("backup-key-label").textContent = isNip07
    ? "Emergency Offline Wallet Seed (already synced encrypted via NIP-44 to your Nostr Extension)"
    : "Wallet Backup Key (single secret string — restores your entire wallet)";
  $("backup-key-input").value = isNip07 ? id.walletSeedHex : id.nsec;
  $("legacy-key-warning").classList.toggle("hidden", !appWallet.isLegacySeparateKey);

  // Advanced → Nostr section
  $("nostr-npub").textContent = id.npub;
  const profileLink = $("nostr-profile-link");
  if (profileLink) profileLink.href = nostrProfileUrl(id.npub);
  if (displayName && !$("nostr-name-input").value) {
    $("nostr-name-input").value = displayName;
  }
  if (picture && !$("nostr-pic-input").value) {
    $("nostr-pic-input").value = picture;
  }

  const headerEl = $("nostr-profile-header");
  if (hasProfile) {
    headerEl.classList.remove("hidden");
    $("nostr-display-name").textContent = displayName || "Profile";
    $("nostr-nip05").textContent = nostrProfile?.nip05 || "";
    const avatarEl = $("nostr-avatar");
    avatarEl.textContent = "";
    if (picture) {
      const img = document.createElement("img");
      img.src = picture;
      img.alt = displayName || "Profile avatar";
      img.onerror = () => {
        avatarEl.textContent = (displayName || "P").slice(0, 1).toUpperCase();
      };
      avatarEl.appendChild(img);
    } else {
      avatarEl.textContent = displayName.slice(0, 1).toUpperCase();
    }
  } else {
    headerEl.classList.add("hidden");
  }
}

async function refreshNostrProfile() {
  const id = appWallet?.authIdentity || appWallet?.nostrKey;
  if (!id) return;
  nostrProfile = await fetchNostrProfile(id.pubHex, getNostrRelays()).catch(() => null);
  renderNostrAccount();
}

function getEffectiveNostraclePool() {
  const custom = getCustomNostracles();
  const base = curatedNostracles && curatedNostracles.length > 0 ? curatedNostracles : NOSTRACLE_POOL;
  const seen = new Set();
  const merged = [];
  for (const o of [...custom, ...base]) {
    if (!o?.pubkey || seen.has(o.pubkey)) continue;
    seen.add(o.pubkey);
    merged.push(o);
  }
  return merged;
}

async function refreshNostracleReputation() {
  if (nostracleScanBusy) return;
  nostracleScanBusy = true;
  try {
    const relays = getNostrRelays();
    const [liveDir, liveWts] = await Promise.all([
      fetchCuratedNostracleList(relays).catch(() => null),
      fetchCuratedWatchtowerList(relays).catch(() => null),
    ]);
    if (liveDir && liveDir.length > 0) curatedNostracles = liveDir;
    if (liveWts && liveWts.length > 0) {
      setDiscoveredWatchtowers(liveWts);
      if ($("wt-pubkey-input") && !$("wt-pubkey-input").matches(":focus")) {
        $("wt-pubkey-input").value = getWatchtowerPubkey();
      }
    }
    const pool = getEffectiveNostraclePool();
    // also the oracles of open positions, which may no longer be in the pool
    const inPositions = Object.values(loadPositions())
      .filter((p) => p.status === "open")
      .flatMap((p) => p.oracleQuorum?.oracles || [])
      .map((o) => String(o?.pubkey || "").toLowerCase())
      .filter((pk) => /^[0-9a-f]{64}$/.test(pk));
    const pubkeys = [...new Set([...pool.map((o) => o.pubkey), ...inPositions])];
    nostracleRep = mergeLastSeen(nostracleRep, await scanNostracleReputation(pubkeys, relays, 8_000));
    renderNostracles();
    if (appWallet) {
      renderOrderBook(); // the list of approved oracles may have changed
      renderPositions();
      tickInterest();
    }
  } finally {
    nostracleScanBusy = false;
  }
}

function fmtAge(rep) {
  if (!rep || rep.ageDays === null) return "no relay history";
  if (rep.ageDays === 0) return "<1d online";
  return `${rep.ageDays}d history`;
}

// Online Nostracles first, so quorums use live oracles; until the first relay scan the
// whole pool counts as live.
function syncActiveNostraclePool() {
  const pool = getEffectiveNostraclePool();
  const scanned = Object.keys(nostracleRep).length > 0;
  const online = scanned ? pool.filter((o) => nostracleRep[o.pubkey]?.online) : pool;
  const ordered = [...online, ...pool.filter((o) => !online.includes(o))];
  setActiveNostraclePool(ordered, online.length);
  return { pool: ordered, liveCount: online.length, scanned };
}

const NOSTRACLE_RUN_YOUR_OWN_URL = "https://github.com/p2pfiat/nostracle#readme";

function renderQuorumOptions(liveCount) {
  const sel = $("quorum-select");
  if (!sel) return;
  for (const opt of sel.options) {
    const meta = QUORUM_PRESETS[opt.value];
    if (!meta) continue;
    const ok = isQuorumPresetAvailable(opt.value, liveCount);
    opt.disabled = !ok;
    opt.textContent = ok
      ? opt.dataset.label || opt.textContent
      : `${opt.dataset.label || opt.textContent} — not enough Nostracles (${liveCount}/${meta.total} live), run your own`;
  }
  const hint = $("quorum-run-own");
  if (hint) {
    const blocked = [...sel.options].filter((o) => o.disabled).map((o) => o.value);
    hint.hidden = blocked.length === 0;
    if (blocked.length) {
      hint.innerHTML = `${blocked.join(" and ")} need more live Nostracles than the ${liveCount} online now. ` +
        `<a href="${NOSTRACLE_RUN_YOUR_OWN_URL}" target="_blank" rel="noopener">Run your own Nostracle</a> to add one.`;
    }
  }
}

function renderNostracles() {
  const { pool, liveCount } = syncActiveNostraclePool();
  renderQuorumOptions(liveCount);
  const presetId = getQuorumPreset();
  const baseQ = buildQuorumForPreset(presetId, pool);
  const q = { ...baseQ, oracles: pool.slice(0, Math.min(baseQ.total, pool.length)) };
  const meta = QUORUM_PRESETS[baseQ.preset] || QUORUM_PRESETS["2-of-3"];
  const sel = $("quorum-select");
  if (sel) sel.value = baseQ.preset;
  const note = $("quorum-note");
  const onlineInQuorum = q.oracles.filter((o) => nostracleRep[o.pubkey]?.online).length;
  const scanned = Object.keys(nostracleRep).length > 0;

  if (note) {
    const cheapestSum = [...q.oracles]
      .map((o) => nostracleRep[o.pubkey]?.advertisedFeeSats ?? o.feeSats ?? 0)
      .sort((a, b) => a - b)
      .slice(0, q.threshold)
      .reduce((s, f) => s + f, 0);
    const liveSummary = scanned
      ? ` · Live on relays: ${onlineInQuorum}/${q.oracles.length}` +
        (onlineInQuorum < q.threshold ? " (⚠ fewer online than threshold)" : "")
      : " · Scanning relay reputation…";
    note.textContent = `${meta.note} Cheapest ${q.threshold} dispute zaps ≈ ${cheapestSum} sats${liveSummary}`;
  }

  const box = $("nostracles-box");
  if (!box) return;
  box.innerHTML = q.oracles
    .map((o) => {
      const npub = o.npub || (o.pubkey ? pubkeyHexToNpub(o.pubkey) : "");
      const rep = nostracleRep[o.pubkey];
      const fee = rep?.advertisedFeeSats ?? o.feeSats ?? 0;
      const statusHtml = rep
        ? rep.online
          ? `<span class="accent-green">● Online</span> · ${fmtAge(rep)} · ${rep.announcements} ann / ${rep.attestations} att / ${rep.socialPosts} notes · ${fee}s`
          : `<span class="muted">○ Offline/Test</span> · ${fmtAge(rep)} · ${fee}s`
        : `<span class="muted">Checking relays… · ${fee}s</span>`;
      return `
        <div class="nostracle-item">
          <div class="copy-row" style="justify-content:space-between">
            <span style="font-size:0.8rem;font-weight:600">${o.name}${o.custom ? ` <span class="pill ok" style="font-size:0.65rem;padding:1px 6px">Custom</span>` : ""} <span class="muted" style="font-family:monospace;font-weight:400" title="${npub}">${shortNpub(npub)}</span></span>
            <span class="mini-actions" style="margin-top:0">
              <button class="btn small secondary" data-copy-text="${npub}" style="flex:0 0 auto">Copy</button>
              <a class="btn small secondary" href="${nostrProfileUrl(npub)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;flex:0 0 auto">Feed ↗</a>
              ${o.custom ? `<button class="close-x" data-rm-nostracle="${o.pubkey}" title="Remove custom Nostracle" aria-label="Remove">✕</button>` : ""}
            </span>
          </div>
          <div class="nostracle-rep">${statusHtml}</div>
        </div>`;
    })
    .join("");
  box.querySelectorAll("[data-copy-text]").forEach((btn) => {
    btn.onclick = async () => {
      const txt = btn.getAttribute("data-copy-text");
      await navigator.clipboard.writeText(txt);
      showToast(`Copied ${shortNpub(txt)}`);
    };
  });
  box.querySelectorAll("[data-rm-nostracle]").forEach((btn) => {
    btn.onclick = () => {
      removeCustomNostracle(btn.getAttribute("data-rm-nostracle"));
      renderNostracles();
      showToast("Removed custom Nostracle");
    };
  });
}

let makeOrderForm = null;

/**
 * The user picks this offer of the order book. An order sets the side and amount too:
 * `wanted` when it can be taken for that, else the nearest amount.
 */
function pickOffer(offerKey, offer, wanted = getActiveTradeNotionalFiat()) {
  const input = offerPick.choose(offerKey, offer, wanted);
  if (offerPick.isOrder) {
    activeSide = offer.takerSide === "long" ? "long" : "short";
    if (input) {
      clearAmountChips(); // or the next applyCurrencyUi puts their amount back
      $("usd-input").value = input;
    }
    applyCurrencyUi();
  }
  renderOrderBook();
  refresh();
  fetchQuoteUi();
}

/** Why there is nothing to take for what the user chose. */
function noOfferText(pair = activePair()) {
  if (!orderBook.relaysAnswered) return "Scanning Nostr relays for live offers…";
  if (takeableOffers({ pair }).length) return "No offer takes this side and amount now. Try another amount, or make an order yourself.";
  if (orderBook.getOffers({ pair }).length) return "No offer locks the long side until the end of a term now, and the app takes no other. You can make an order yourself.";
  return `${noLiveOfferText({ answered: true, lastSeen: orderBook.getLastSeenLp() })}. Quotes appear as soon as someone publishes again.`;
}

const openTerms = new Set(); // "side:term" of which Compare Offers lists every offer
let otherSideShown = false;
let offerListHtml = "";
let offerChart = null;
let offerRates = { today: null, weeks: [] };
let offerRatesNextAt = 0;
let offerRatesLoading = false;
let offerChartPoint = () => {};

const apr1 = (v) => `${(Math.round(v * 10) / 10 + 0).toFixed(1)}%`;

/** The offers for a taker who is `side`, as a table with a line per term. */
function offerTableHtml(offers, side, selectedKey) {
  const long = side === "long";
  const inUse = ({ offer }) => offerKeyOf(offer) === selectedKey;
  const row = (r, rest) => {
    const o = r.offer;
    const term = lockedTermText(o.termSecs) || fmtTermShort(o.termSecs);
    const fee = `${(((long ? -1 : 1) * r.feeBps) / 100 + 0).toFixed(2)}%`;
    const sub = r.own ? "Your order" : !r.funded ? "No coins for this now" : r.answers === false ? "No answer now" : rest > 0 ? `+${rest} more` : "";
    const label = `${term}: ${long ? "interest" : "yield"} ${apr1(r.apr)} a year, ${long ? "you get" : "fee"} ${fee}, net ${apr1(r.net)} a year`;
    return (
      `<button type="button" class="ob-row${inUse(r) ? " selected" : ""}${r.own || !r.funded || r.answers === false ? " off" : ""}" data-offer-key="${escapeHtml(offerKeyOf(o))}" aria-pressed="${inUse(r)}" aria-label="${escapeHtml(label)}${r.answers && !r.own ? ", the other side is online" : ""}${sub ? `, ${sub}` : ""}">` +
      `<span>${r.answers && !r.own ? `<i class="ob-live"></i>` : ""}${term}${sub ? `<small>${sub}</small>` : ""}</span><span>${apr1(r.apr)}</span><span class="fee">${fee}</span><span class="net">${apr1(r.net)}</span></button>` +
      // picking an offer accepts its oracles, so unknown ones show before that
      (r.oraclesOk ? "" : `<div class="ob-warn">${unknownOraclesHtml(o.oracleQuorum)}</div>`) +
      (inUse(r) ? offerDetailHtml(r, long) : "")
    );
  };
  const groups = offersByTerm(offers, { side, approved: getEffectiveNostraclePool(), ownPubkey: appWallet?.nostrKey?.pubHex, answers: answersNow });
  return (
    `<div class="ob-head"><span>Term</span><span>${long ? "Interest" : "Yield"}</span><span>${long ? "You get" : "Fee"}</span><span>${long ? "Net cost" : "Net yield"}</span></div>` +
    groups
      .map(({ termSecs, rows }) => {
        const id = `${side}:${termSecs}`;
        const open = openTerms.has(id);
        const shown = shownRows(rows, { open, inUse });
        const rest = rows.length - shown.length;
        // once a line of this term is in use, the others are a tap away
        const more = rows.length > 1 && (open || shown.some(inUse));
        const moreTxt = open ? `Show less${rest > 0 ? ` (${rest} more not listed)` : ""}` : `Show ${rest} more for ${lockedTermText(termSecs) || fmtTermShort(termSecs)}`;
        return shown.map((r, i) => row(r, i || open || more ? 0 : rest)).join("") + (more && (open || rest > 0) ? `<button type="button" class="link-btn ob-more" data-term="${id}">${moreTxt}</button>` : "");
      })
      .join("")
  );
}

/** What else there is to know of the offer in use. */
function offerDetailHtml({ offer: o, answers }, long) {
  const line = (name, value) => `<div class="order-line"><span>${name}</span><span>${value}</span></div>`;
  const entry = long ? Number(o.askPrice ?? o.askUsd) : Number(o.bidPrice ?? o.bidUsd);
  // not how many: all offers of a maker share the same coins, and "Amount" is what they are enough for
  const coins = !o.coinsProven
    ? `<span class="accent-red">not proven</span>`
    : !o.pofVerified
    ? "checking…"
    : (o.mostNow ?? o.canFill) ? "✓ seen on Arkade" : `<span class="accent-red">${o.verifiedLiquiditySats > 0 ? "too small now" : "none found"}</span>`;
  return (
    `<div class="ob-detail">` +
    line("Entry price", `${curSym()}${entry.toLocaleString("en-US")}`) +
    line("Amount", rangeText(orderRange(o), (x) => fmtFiat(x))) +
    line("Other side", answers === null ? "checking…" : answers ? "online" : `<span class="accent-red">does not answer now</span>`) +
    line("Coins behind it", coins) +
    `</div>`
  );
}

/** The market rate of the past year for the term of the offer in use, with the rate of that offer. */
function renderOfferChart(selected) {
  const offer = selected.offer;
  for (const id of ["ob-chart", "ob-chart-legend"]) $(id).hidden = !offer;
  if (!offer) $("ob-rate-note").textContent = "";
  if (!offer || $("orderbook-drawer").classList.contains("hidden")) return;
  loadOfferRates().catch((e) => console.warn("[market rate]", e?.message || e));
  const days = Number(offer.termSecs || 86_400) / 86_400;
  const term = lockedTermText(offer.termSecs) || fmtTermShort(offer.termSecs);
  const apr = offerApr(offer);
  const now = rateAt(offerRates.today, days);
  const weeks = offerRates.weeks.map((w) => ({ at: w.at, apr: rateAt(w.curve, days).apr }));
  const marketText = (w) =>
    w && w.apr !== undefined
      ? `Market${w.at && Date.now() - w.at > 3 * 86_400_000 ? `, ${new Date(w.at).toLocaleDateString("en-US", { day: "numeric", month: "short" })}` : " now"}: ${apr1(w.apr)}`
      : offerRatesLoading ? "Loading the market rate…" : "Market rate not available";
  $("ob-legend-offer").textContent = `This offer, ${term}: ${apr1(apr)}`;
  $("ob-legend-market").textContent = marketText(now);
  const note = rateNote(now, days);
  $("ob-rate-note").textContent = `${activeCurrency === "USD" ? "" : " (USD)"}${note ? ` · ${note}` : ""}`;
  offerChartPoint = (w) => ($("ob-legend-market").textContent = marketText(w || now));
  offerChart ||= createRateChart($("ob-chart"), { height: 124, onPoint: (w) => offerChartPoint(w) });
  offerChart.render({
    nowMs: Date.now(),
    range: chartRange([...weeks.map((w) => w.apr), now?.apr, apr]),
    weeks,
    today: now?.apr ?? null,
    label: "",
    takeable: [{ apr, title: $("ob-legend-offer").textContent }],
    competing: [],
    rate: null,
  });
}

/** Loads the market rates for Compare Offers: at most every 5 minutes, or 30 seconds after it failed. */
async function loadOfferRates() {
  if (offerRatesLoading || Date.now() < offerRatesNextAt) return;
  offerRatesLoading = true;
  const use = (r) => {
    offerRates = r;
    renderOfferChart(getSelectedLp());
  };
  try {
    offerRates = await loadMarketRates({ storage: localStorage, onToday: use });
  } finally {
    offerRatesNextAt = Date.now() + (offerRates.today ? 5 * 60_000 : 30_000);
    offerRatesLoading = false;
    renderOfferChart(getSelectedLp());
  }
}

let pickFits = true; // whether the picked offer is the one in use

function renderOrderBook() {
  makeOrderForm?.refresh();
  if (offerPick.dropIfGone(orderBook)) fetchQuoteUi(); // the quote shown is of that order
  const amt = getActiveTradeNotionalFiat();
  const pair = activePair();
  const offers = takeableOffers({ pair, side: activeSide, notionalFiat: amt });
  const selected = getSelectedLp();
  // Someone else took a part of the picked order, or the user wants more than it takes: another offer is used
  // now, so the quote on screen may not stay
  const fits = !offerPick.key || selected.offerKey === offerPick.key;
  if (fits !== pickFits) {
    pickFits = fits;
    const range = !fits && offerPick.isOrder && orderRange(orderBook.get(offerPick.key));
    if (range) showToast(`The order you picked takes ${rangeText(range, (x) => fmtFiat(x))} now; for your amount the app uses another offer`, 6000);
    fetchQuoteUi();
  }
  renderNostracles(selected.offer?.oracleQuorum);
  renderSelectedOracles(selected);
  renderLockChoices(selected);

  const long = activeSide === "long";
  const mine = offers.filter((o) => offerFitsSide(o, activeSide));
  const others = offers.filter((o) => !offerFitsSide(o, activeSide)); // orders that only the other side can take
  $("ob-auto-btn").hidden = !offerPick.key;
  $("ob-title").textContent = `Offers for ${fmtFiat(amt)} ${long ? "2× Long BTC" : `${activeCurrency} yield`}`;
  const obToggle = $("ob-toggle-btn");
  if (obToggle) {
    const isOpen = !$("orderbook-drawer")?.classList.contains("hidden");
    obToggle.textContent = `${isOpen ? "Hide" : "Compare"} Offers (${mine.length || "none"}) ${isOpen ? "▴" : "▾"}`;
  }
  renderOfferChart(selected);
  askMakers([...mine, ...(otherSideShown ? others : [])]);
  $("ob-note").textContent = mine.length
    ? `Yearly rates. Net: after the ${long ? "fee you get" : "fee"}, when held for the whole term. 🔒 ${long ? "You cannot close before the end of the term; the other side can." : "The long side cannot close before the end of the term; you can."} ● The other side is online now.`
    : "";

  const otherSide = long ? "short" : "long";
  const otherName = long ? `${activeCurrency} yield` : "2× Long BTC";
  const html =
    (mine.length ? offerTableHtml(mine, activeSide, selected.offerKey) : `<div class="empty">${noOfferText(pair)}</div>`) +
    (others.length
      ? `<button type="button" class="link-btn ob-more" data-other-side>${otherSideShown ? "Hide" : "Show"} ${others.length} order${others.length === 1 ? "" : "s"} for ${otherName} ${otherSideShown ? "▴" : "▾"}</button>` +
        (otherSideShown ? offerTableHtml(others, otherSide, selected.offerKey) : "")
      : "");
  const container = $("orderbook-list");
  // offers come in all the time: only touch the list when it changed, and keep the keyboard focus
  if (html !== offerListHtml) {
    const focused = container.contains(document.activeElement) ? document.activeElement.dataset.offerKey : null;
    container.innerHTML = offerListHtml = html;
    if (focused) [...container.querySelectorAll("[data-offer-key]")].find((el) => el.dataset.offerKey === focused)?.focus({ preventScroll: true });
  }
  container.onclick = (e) => {
    const btn = e.target.closest("button"); // a link opens the feed of an oracle
    if (!btn) return;
    if (btn.dataset.term) {
      if (!openTerms.delete(btn.dataset.term)) openTerms.add(btn.dataset.term);
      renderOrderBook();
    } else if ("otherSide" in btn.dataset) {
      otherSideShown = !otherSideShown;
      renderOrderBook();
    } else if (btn.dataset.offerKey) {
      const clicked = offers.find((o) => offerKeyOf(o) === btn.dataset.offerKey);
      if (clicked && isOwnOrder(clicked)) showToast("This is your own live order, waiting for someone to take it");
      else pickOffer(btn.dataset.offerKey, clicked);
    }
  };
}

function renderMyP2pOrderBanner() {
  const el = $("my-p2p-order-banner");
  if (!el) return;
  const filling = appWallet?.fillingP2pOrder();
  const ord = filling || appWallet?.liveP2pOrder();
  if (!ord) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }
  const sideTxt = ord.makerSide === "long" ? "🚀 2× Long BTC" : `🛡 ${ord.currency} backed by BTC`;
  const taken = ord.notional - appWallet.leftOfOrder(ord).left;
  const amountTxt = `${fmtFiat(ord.notional, ord.currency)}${taken > 0.005 ? ` (${fmtFiat(taken, ord.currency)} taken)` : ""}`;
  if (filling) {
    el.innerHTML = `<span>⏳ <strong>Someone is taking your P2P order:</strong> ${amountTxt} ${sideTxt}. Waiting for Arkade; keep this tab open.</span>`;
    el.classList.remove("hidden");
    return;
  }
  el.innerHTML = `
    <span>${ord.paused ? "⏸ <strong>Your P2P Order is paused:</strong>" : "🟢 <strong>Your P2P Order is Live:</strong>"} ${amountTxt} ${sideTxt} (${fmtYield(ord.makerFundingBps)} · ${fmtTimeLeft(ord.expiresAt - Math.floor(Date.now() / 1000))} left · keep tab open)${ord.paused ? `<br/>Nobody can take it: ${escapeHtml(ord.paused.text)}.` : ""}</span>
    <button id="cancel-p2p-btn" class="btn small danger" style="flex:0 0 auto">Cancel</button>
  `;
  el.classList.remove("hidden");
  $("cancel-p2p-btn").onclick = async () => {
    $("cancel-p2p-btn").disabled = true;
    try {
      await appWallet.cancelP2pOrder();
      renderMyP2pOrderBanner();
      showToast("P2P order cancelled");
    } catch (e) {
      reportCaught(e, "#cancel-p2p-btn");
      showToast(`Cancel failed: ${e.message}`, 4000);
    }
  };
}

/** Called for the user's own order when someone took it, or a part of it. `left`: what can still be taken. */
async function onOrderFilled(pos, left) {
  const leftTxt = fmtFiat(left, pos.currency);
  const restOf = () => {
    if (appWallet.liveP2pOrder()) return `; ${leftTxt} is still open`;
    if (appWallet.fillingP2pOrder()) return ". Another part is not certain yet"; // that one may come free again
    return `. The order is closed; ${leftTxt} was not taken`;
  };
  const rest = left > 0 ? restOf() : "";
  renderMyP2pOrderBanner();
  showToast(
    `🎉 Your P2P order matched! Opened ${fmtFiat(pos.notional, pos.currency)} (${pos.side === "long" ? "2× Long BTC" : `${pos.currency} backed by BTC`})${rest}`,
    6000
  );
  await refresh();
}

// another open copy of the app took, filled or cancelled it
window.addEventListener("storage", (e) => {
  if (e.key?.startsWith("p2pfiat_my_p2p_order")) renderMyP2pOrderBanner();
});

let orderCoinTriedAt = 0;
/** Every minute: keeps the user's own order in the order book, and gets a coin ready when it lacks one. */
async function keepMyOrder() {
  if (!appWallet?.activeP2pOrder) return;
  const warn = (e) => console.warn("[my order]", e?.message || e);
  await appWallet.keepP2pOrder().catch(warn);
  if (appWallet.liveP2pOrder()?.paused?.coins && !walletTx.busy() && Date.now() - orderCoinTriedAt > 10 * 60_000) {
    orderCoinTriedAt = Date.now();
    await runWithStatus("Getting a coin ready for your order", (onStatus) => runOwnPayoutOp(() => appWallet.readyP2pOrder(onStatus), () => 0)).catch(warn);
  }
  renderMyP2pOrderBanner();
}

let pofBusy = false;
async function verifyOrderBookPof(force = false) {
  if (!appWallet || pofBusy) return;
  pofBusy = true;
  try {
    const updated = await appWallet.verifyOrderBook(orderBook, { force });
    if (updated > 0) {
      renderOrderBook();
    }
  } finally {
    pofBusy = false;
  }
}

let relayTopUpTimer = null;
let orderBookRefreshTimer = null;

function startOrderBookSubscription() {
  relaySub?.close();
  clearInterval(relayTopUpTimer);
  setActiveBackupRelays([]);
  const relays = getSavedNostrRelays();
  const pool = createRelayPool({ configured: relays });
  let statuses = {};
  const sub = orderBook.subscribeRelays(relays, {
    onUpdate: () => {
      renderOrderBook();
      verifyOrderBookPof(false);
      refreshSelectedLpHealth().catch(() => {});
      if (!orderBookRefreshTimer) {
        orderBookRefreshTimer = setTimeout(() => {
          orderBookRefreshTimer = null;
          refresh();
        }, 1_200);
      }
    },
    onStatus: (s) => {
      statuses = s;
      const values = Object.values(s);
      const live = values.filter((v) => v === "live" || v === "connected").length;
      const backups = Object.keys(s).filter((u) => !relays.includes(u));
      const pill = $("relay-status");
      pill.textContent = `Relays: ${live}/${values.length}`;
      pill.className = live > 0 ? "" : "accent-red";
      pill.title = backups.length
        ? `Fewer than ${MIN_WORKING_RELAYS} of your relays work, so backup relays were added: ${backups.join(", ")}`
        : "";
    },
  });
  relaySub = sub;

  const checkRelays = () => {
    // offline says nothing about the relays
    if (relaySub !== sub || navigator.onLine === false) return;
    for (const [url, st] of Object.entries(statuses)) {
      if (st === "live") pool.report(url, true);
      else if (st === "error" || st === "closed") pool.report(url, false);
    }
    if (isRelayTopUpEnabled()) {
      const { added, removed } = pool.topUp();
      if (removed.length) sub.removeRelays(removed);
      if (added.length) sub.addRelays(added);
    }
    const working = pool.workingBackups();
    setActiveBackupRelays(working);
    appWallet?.nip17Peer?.ensureRelays(working).catch(() => {});
  };
  // first check once slow relays have had time to answer
  setTimeout(checkRelays, 8_000);
  relayTopUpTimer = setInterval(checkRelays, 20_000);
}

function estimatePositionSats(pos, spotPrice) {
  return estimatedPayoutSats(pos, spotPrice, Date.now() / 1000);
}

function tickInterest() {
  const list = Object.values(loadPositions());
  const open = list.filter((p) => p.status === "open");
  let totalInterestActive = 0;
  let peggedActive = 0;
  let peggedWeightedAprSum = 0;
  let peggedSatsTotal = 0; // with the exit reserve, which comes back when the position is closed
  let peggedReserveSats = 0;
  let longEquityActive = 0;
  let longCostActive = 0;
  let longPnlFiat = 0;
  let longSatsTotal = 0;
  let longInitSatsTotal = 0;
  let longWeightedEntrySum = 0;
  let longWeightedLiqSum = 0;
  let longCount = 0;
  const nowMs = Date.now();
  const activeSpot = spots[activeCurrency] || spots.USD || 0;

  for (const p of open) {
    const pCur = (p.currency || "USD").toUpperCase();
    const pNotional = Number(p.notional ?? p.notionalUsd ?? 0);
    const interest = computeAccruedInterestUsd(p, nowMs);
    const pSpot = spots[pCur] || p.openSpotPrice || p.openSpotUsd || activeSpot;
    const estSats = estimatePositionSats(p, pSpot);

    const fx =
      pCur === activeCurrency
        ? 1
        : spots[activeCurrency] && spots[pCur]
        ? spots[activeCurrency] / spots[pCur]
        : 1;

    if (p.side === "long") {
      const valFiat = pSpot > 0 ? (estSats / 1e8) * pSpot : pNotional;
      const initSats = Number(marginSats(p) || 0);
      const entryP = Number(p.openSpotPrice ?? p.openSpotUsd ?? pSpot) * fx;
      const liqP = liquidationPriceOf(p, pSpot) * fx;
      longCount++;
      longSatsTotal += estSats;
      longInitSatsTotal += initSats;
      longEquityActive += valFiat * fx;
      longCostActive += pNotional * fx;
      longWeightedEntrySum += entryP * Math.max(1, initSats);
      longWeightedLiqSum += liqP * Math.max(1, initSats);
      const { fiat: pnlFiat, sats: pnlSats, pct: pnlPct } = longPnl(p, pSpot, nowMs / 1000);
      longPnlFiat += pnlFiat * fx;
      const el = document.querySelector(`[data-interest-pos="${p.positionId}"]`);
      if (el) {
        const sign = pnlFiat >= 0 ? "+" : "-";
        const sSign = pnlSats >= 0 ? "+" : "-";
        el.textContent = `${sign}${curSym(pCur)}${Math.abs(pnlFiat).toFixed(2)} (${sign}${Math.abs(pnlPct).toFixed(1)}%) · ${sSign}${Math.abs(pnlSats).toLocaleString()} sats · ${payoutText(p, estSats)}`;
        el.className = pnlFiat >= 0 ? "accent-green" : "accent-red";
      }
    } else {
      const posFiatActive = pNotional * fx;
      const posApr = (Number(p.fundingRateBpsPerDay ?? 3) * 365) / 100;
      peggedActive += posFiatActive;
      peggedWeightedAprSum += posFiatActive * posApr;
      peggedSatsTotal += estSats;
      peggedReserveSats += exitReserveOf(p);
      totalInterestActive += interest * fx;
      const el = document.querySelector(`[data-interest-pos="${p.positionId}"]`);
      if (el) {
        el.textContent = `${fmtInterestFiat(interest, pCur)} · ${payoutText(p, estSats)}`;
        el.className = interest >= 0 ? "accent-green" : "accent-red";
      }
    }
  }

  lastLongSats = longSatsTotal;
  lastLongFiat = longEquityActive;
  lastPeggedSats = peggedSatsTotal;
  lastPeggedFiat = peggedActive + totalInterestActive;
  $("pegged-usd").textContent = fmtFiat(peggedActive, activeCurrency);
  if ($("pegged-sats")) {
    // with the exit reserve, like the total balance; the position card names the reserve
    $("pegged-sats").textContent = `≈ ${peggedSatsTotal.toLocaleString()} sats`;
  }
  const sub = $("accrued-interest-total");
  if (sub) {
    const weightedApr = peggedActive > 0 ? peggedWeightedAprSum / peggedActive : 0;
    const aprSign = weightedApr >= 0 ? "+" : "";
    const aprPart = peggedActive > 0 ? ` · ${aprSign}${weightedApr.toFixed(1)}% APR` : "";
    sub.textContent = `${fmtInterestFiat(totalInterestActive, activeCurrency)} yield${aprPart}`;
    sub.className = `interest-sub ${totalInterestActive >= 0 ? "accent-green" : "accent-red"}`;
  }
  const availShown = displayedAvailSats();
  const spendingFiat = activeSpot > 0 ? (availShown / 1e8) * activeSpot : 0;
  const vaultFiat = activeSpot > 0 ? (lastVaultSats / 1e8) * activeSpot : 0;
  if ($("avail-fiat")) $("avail-fiat").textContent = `≈ ${fmtFiat(spendingFiat, activeCurrency)}`;
  if ($("vault-fiat")) $("vault-fiat").textContent = `≈ ${fmtFiat(vaultFiat, activeCurrency)}`;
  const longBox = $("long-tier-box");
  if (longBox) {
    longBox.classList.remove("hidden");
    const sym = curSym();
    const x0 = 30;
    const x1 = 330;
    const yBottom = 78;
    const yTop = 10; // 2.0x sats theoretical collateral-pool cap
    const setVisible = (id, show) => {
      const el = $(id);
      if (el) el.style.display = show ? "" : "none";
    };
    const manageBtn = $("long-manage-btn");

    // What the curve and the labels count: sats, or fiat value (see long-payoff.js)
    const isFiatChart = longChartMode === "fiat";
    const unit = isFiatChart ? "value" : "sats";

    if (longCount > 0) {
      if (manageBtn) {
        manageBtn.textContent = "Manage";
        manageBtn.dataset.mode = "manage";
      }
      const longPnlSats = longSatsTotal - longInitSatsTotal;
      const longPnlPct = longCostActive > 0 ? (longPnlFiat / longCostActive) * 100 : 0;
      const sign = longPnlFiat >= 0 ? "+" : "-";
      const sSign = longPnlSats >= 0 ? "+" : "-";
      if ($("long-sats")) $("long-sats").textContent = `${longSatsTotal.toLocaleString()} sats`;
      if ($("long-fiat")) $("long-fiat").textContent = `≈ ${fmtFiat(longEquityActive, activeCurrency)}`;
      const lr = $("long-return");
      if (lr) {
        lr.textContent = `${sign}${sym}${Math.abs(longPnlFiat).toFixed(2)} (${sign}${Math.abs(longPnlPct).toFixed(1)}%) · ${sSign}${Math.abs(longPnlSats).toLocaleString()} sats`;
        lr.className = `interest-sub ${longPnlFiat >= 0 ? "accent-green" : "accent-red"}`;
      }
      const denom = Math.max(1, longInitSatsTotal);
      const avgEntry = Math.round(longWeightedEntrySum / denom);
      const avgLiq = Math.round(longWeightedLiqSum / denom);
      const nowSpot = Math.round(activeSpot || avgEntry);
      const maxP = Math.round(Math.max(avgEntry * 2.0, nowSpot * 1.15));
      const span = Math.max(1, maxP - avgLiq);
      const priceToX = (p) => x0 + Math.min(1, Math.max(0, (p - avgLiq) / span)) * (x1 - x0);
      const entryX = priceToX(avgEntry).toFixed(1);
      const nowX = priceToX(nowSpot).toFixed(1);
      const scale = payoffScale({ mode: longChartMode, entry: avgEntry, maxPrice: maxP, yBottom, yTop });
      const nowMult = nowSpot > 0 ? scale.multAt(nowSpot) : 1;
      const nowY = scale.toY(nowMult).toFixed(1);
      const y1x = scale.toY(1).toFixed(1);
      const y15x = scale.toY(scale.multAt(avgEntry * 2.0)).toFixed(1);
      const isUp = nowSpot >= avgEntry;
      const strokeCol = isUp ? "#22c55e" : "#ef4444";
      const haloCol = isUp ? "rgba(34,197,94,0.28)" : "rgba(239,68,68,0.28)";

      const lossPts = scale.points(avgLiq, avgEntry, priceToX, 14);
      const gainPts = scale.points(avgEntry, maxP, priceToX, 18);
      $("long-loss-line")?.setAttribute("points", lossPts.join(" "));
      $("long-gain-line")?.setAttribute("points", gainPts.join(" "));
      $("long-loss-poly")?.setAttribute("points", `${lossPts.join(" ")} ${entryX},${yBottom} ${x0},${yBottom}`);
      $("long-gain-poly")?.setAttribute("points", `${gainPts.join(" ")} ${x1},${yBottom} ${entryX},${yBottom}`);

      $("long-be-line")?.setAttribute("y1", y1x);
      $("long-be-line")?.setAttribute("y2", y1x);

      const p15x = avgEntry * 2.0; // 1.5x the sats (2 - 1/2), worth 3x in fiat
      const x15 = priceToX(p15x).toFixed(1);
      $("long-15x-h")?.setAttribute("x2", x15);
      $("long-15x-h")?.setAttribute("y1", y15x);
      $("long-15x-h")?.setAttribute("y2", y15x);
      $("long-15x-v")?.setAttribute("x1", x15);
      $("long-15x-v")?.setAttribute("x2", x15);
      $("long-15x-v")?.setAttribute("y1", y15x);
      $("long-15x-dot")?.setAttribute("cx", x15);
      $("long-15x-dot")?.setAttribute("cy", y15x);
      setVisible("long-15x-h", true);
      setVisible("long-15x-v", true);
      setVisible("long-15x-dot", true);

      $("long-entry-guide")?.setAttribute("x1", entryX);
      $("long-entry-guide")?.setAttribute("x2", entryX);
      $("long-entry-dot")?.setAttribute("cx", entryX);
      $("long-entry-dot")?.setAttribute("cy", y1x);
      setVisible("long-entry-guide", true);
      setVisible("long-entry-dot", true);

      const dot = $("long-now-dot");
      const halo = $("long-now-halo");
      const guide = $("long-now-guide");
      if (dot) {
        dot.setAttribute("cx", nowX);
        dot.setAttribute("cy", nowY);
        dot.setAttribute("fill", strokeCol);
      }
      if (halo) {
        halo.setAttribute("cx", nowX);
        halo.setAttribute("cy", nowY);
        halo.setAttribute("fill", haloCol);
      }
      if (guide) {
        guide.setAttribute("x1", nowX);
        guide.setAttribute("y1", String(yTop));
        guide.setAttribute("x2", nowX);
        guide.setAttribute("y2", String(yBottom));
        guide.setAttribute("stroke", strokeCol);
      }
      const px = (v) => `${sym}${Math.round(v).toLocaleString()}`;
      renderLongPriceLabels([
        { id: "long-lbl-liq", text: `Liq ${px(avgLiq)}`, x: priceToX(avgLiq), cls: "accent-red" },
        { id: "long-lbl-entry", text: `Entry ${px(avgEntry)}`, x: Number(entryX), color: "var(--accent)" },
        {
          id: "long-lbl-now",
          text: `Now ${px(nowSpot)} (${nowMult.toFixed(2)}× ${unit})`,
          x: Number(nowX),
          cls: isUp ? "accent-green" : "accent-red",
        },
        { id: "long-lbl-2x", text: `2× entry ${px(avgEntry * 2)}`, x: priceToX(avgEntry * 2), cls: "accent-green" },
      ]);
      renderLongChartAxis(scale, (longInitSatsTotal / 1e8) * avgEntry);
    } else {
      // Honest sats-multiplier preview curve when no 2x Long BTC position is open:
      // M(P) = 2 - P_now / P  -> 0x at Liq (-50%), 1x at Now, 1.5x sats at 2x BTC (+100%), max <2x sats cap.
      if (manageBtn) {
        manageBtn.textContent = "Go Long BTC";
        manageBtn.dataset.mode = "open-long";
      }
      if ($("long-sats")) $("long-sats").textContent = "0 sats";
      if ($("long-fiat")) $("long-fiat").textContent = `≈ ${fmtFiat(0, activeCurrency)}`;
      const lr = $("long-return");
      if (lr) {
        lr.textContent = isFiatChart
          ? `${activeCurrency} value: 0× at -50% · 1× now · 3× at +100%`
          : "Sats multiplier: 0× at -50% · 1.5× at +100% · cap 2×";
        lr.className = "interest-sub muted";
      }
      const refSpot = Math.round(activeSpot || 70_000);
      const hasSpot = activeSpot > 0;
      const liqP = Math.round(refSpot * 0.5);
      const p15x = Math.round(refSpot * 2.0); // Exact price where sats payout = 1.5x
      const span = Math.max(1, p15x - liqP);
      const priceToX = (p) => x0 + Math.min(1, Math.max(0, (p - liqP) / span)) * (x1 - x0);
      const xNow = priceToX(refSpot).toFixed(1);
      const x15 = String(x1);
      const scale = payoffScale({ mode: longChartMode, entry: refSpot, maxPrice: p15x, yBottom, yTop });
      const y1x = scale.toY(1).toFixed(1);
      const y15x = scale.toY(scale.multAt(p15x)).toFixed(1);

      const lossPts = scale.points(liqP, refSpot, priceToX, 14);
      const gainPts = scale.points(refSpot, p15x, priceToX, 18);
      $("long-loss-line")?.setAttribute("points", lossPts.join(" "));
      $("long-gain-line")?.setAttribute("points", gainPts.join(" "));
      $("long-loss-poly")?.setAttribute("points", `${lossPts.join(" ")} ${xNow},${yBottom} ${x0},${yBottom}`);
      $("long-gain-poly")?.setAttribute("points", `${gainPts.join(" ")} ${x15},${yBottom} ${xNow},${yBottom}`);

      $("long-be-line")?.setAttribute("y1", y1x);
      $("long-be-line")?.setAttribute("y2", y1x);
      $("long-15x-h")?.setAttribute("x2", x15);
      $("long-15x-h")?.setAttribute("y1", y15x);
      $("long-15x-h")?.setAttribute("y2", y15x);
      $("long-15x-v")?.setAttribute("x1", x15);
      $("long-15x-v")?.setAttribute("x2", x15);
      $("long-15x-v")?.setAttribute("y1", y15x);
      $("long-15x-dot")?.setAttribute("cx", x15);
      $("long-15x-dot")?.setAttribute("cy", y15x);
      setVisible("long-15x-h", true);
      setVisible("long-15x-v", true);
      setVisible("long-15x-dot", true);
      setVisible("long-entry-guide", false);
      setVisible("long-entry-dot", false);

      $("long-now-guide")?.setAttribute("x1", xNow);
      $("long-now-guide")?.setAttribute("y1", String(yTop));
      $("long-now-guide")?.setAttribute("x2", xNow);
      $("long-now-guide")?.setAttribute("y2", String(yBottom));
      $("long-now-guide")?.setAttribute("stroke", "#f7931a");
      $("long-now-halo")?.setAttribute("cx", xNow);
      $("long-now-halo")?.setAttribute("cy", y1x);
      $("long-now-halo")?.setAttribute("fill", "rgba(247,147,26,0.28)");
      $("long-now-dot")?.setAttribute("cx", xNow);
      $("long-now-dot")?.setAttribute("cy", y1x);
      $("long-now-dot")?.setAttribute("fill", "#f7931a");

      const top = isFiatChart ? "3× value" : "1.5× sats";
      const px = (v) => `${sym}${v.toLocaleString()}`;
      renderLongPriceLabels([
        { id: "long-lbl-liq", text: hasSpot ? `Liq ${px(liqP)}` : "Liq -50%", x: priceToX(liqP), cls: "accent-red" },
        { id: "long-lbl-now", text: hasSpot ? `Now ${px(refSpot)} (1×)` : "Now (1×)", x: Number(xNow), color: "var(--accent)" },
        { id: "long-lbl-2x", text: hasSpot ? `${top} @ ${px(p15x)}` : `${top} (+100%)`, x: Number(x15), cls: "accent-green" },
      ]);
      renderLongChartAxis(scale, 0); // no margin yet: multiples
    }
  }
  const reserveFiat = activeSpot > 0 ? (peggedReserveSats / 1e8) * activeSpot : 0;
  $("total-usd").textContent = fmtFiat(
    peggedActive + totalInterestActive + reserveFiat + longEquityActive + spendingFiat + vaultFiat,
    activeCurrency
  );
  const totalSats = Math.round(peggedSatsTotal + longSatsTotal + displayedAvailSats() + lastVaultSats);
  if ($("total-sats")) $("total-sats").textContent = `≈ ${totalSats.toLocaleString()} sats`;
  updateWalletView();
}

function fmtTimeLeft(secs) {
  if (secs <= 0) return "Expired";
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

let closedPositionsOpen = false; // renderPositions rewrites the list, so keep these outside it
// Open by default: a position may need attention (a lock to recover, an expired term)
let fiatPegsOpen = true;
let longPositionsOpen = true;
// Each position card starts closed. Opening one asks its LP for a price over NIP-17; Close at
// Spot is offered only once the LP answered and its price agrees with the app's own.
const expandedPositions = new Set();
const positionLpChecks = new Map(); // positionId -> { state, lpSpot, error, at, failingSince }
const positionLpInFlight = new Set();
let positionLpCheckTimer = null;

/** The same as a refused Close at Spot: unlocks the forced exit, which the user starts in the drawer. */
function openNostracleExit(id, reason) {
  closeRefusedMap.set(id, { at: Date.now(), reason });
  openExitDrawers.add(id);
  expandedPositions.add(id);
  renderPositions();
  document.querySelector(`details[data-pos-details="${CSS.escape(id)}"] .l1-exit-drawer, details[data-pos-details="${CSS.escape(id)}"] [data-dispute]`)?.scrollIntoView({ behavior: "smooth", block: "center" });
}

/** Whether Close at Spot is possible for `p` now, and if not why (see position-lp-check.js). */
function positionCloseVerdict(p, check = positionLpChecks.get(p.positionId)) {
  const cur = (p.currency || "USD").toUpperCase();
  return closeAtSpotVerdict(check, liveSpot.getSpot(cur), {
    limitPct: effectiveSpotDriftPct(loadPriceNegotiation(), MAX_PRICE_TOLERANCE_PCT),
    sym: curSym(cur),
    p2p: isP2pPosition(p),
  });
}

async function checkPositionLp(id, { force = false } = {}) {
  const p = loadPositions()[id];
  if (!p || p.status !== "open" || p.onchain || !appWallet || positionLpInFlight.has(id)) return;
  const prev = positionLpChecks.get(id);
  // a working close is checked again every 30 s, a failing one every 10 s until the prices agree
  const ttl = prev && positionCloseVerdict(p, prev).ok ? LP_CHECK_TTL_MS : LP_RETRY_MS;
  if (!force && prev && prev.state !== "checking" && Date.now() - prev.at < ttl) return;
  positionLpInFlight.add(id);
  // keep showing the last answer while it is checked again
  if (!prev || prev.state !== "answered") {
    positionLpChecks.set(id, { state: "checking", at: Date.now(), failingSince: prev?.failingSince || null });
    renderPositions();
  }
  const pk = String(p.lpPubkey || p.lpPubHex || "").toLowerCase();
  let next;
  try {
    const health = await withTimeout(appWallet.fetchLpHealth(positionLpTarget(p)), 25_000, "LP health");
    const cur = (p.currency || "USD").toUpperCase();
    next = { state: "answered", ...lpSpotFromHealth(health, cur), at: Date.now() };
    if (pk) lpOnlineMap.set(pk, { online: true, checkedAt: Date.now() });
  } catch (e) {
    // not marked offline: one missed answer must not unlock the emergency routes
    next = { state: "unreachable", error: e?.message || "no answer", at: Date.now() };
  } finally {
    // how long the LP side has failed: after a minute the Nostracle exit is offered
    if (next) next.failingSince = nextFailingSince(prev?.failingSince, positionCloseVerdict(p, next));
    if (next) positionLpChecks.set(id, next);
    positionLpInFlight.delete(id);
    renderPositions();
  }
  if (!positionLpCheckTimer) {
    positionLpCheckTimer = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      for (const pid of expandedPositions) checkPositionLp(pid);
    }, LP_RETRY_MS);
  }
}

// Simple view: the fiat balance and a short summary; the rest is under Advanced. The choice lasts
// for this visit.
const SS_ADVANCED = "p2pfiat_advanced";
let advancedOpen = sessionStorage.getItem(SS_ADVANCED) === "1";

function setAdvanced(open) {
  advancedOpen = open;
  sessionStorage.setItem(SS_ADVANCED, open ? "1" : "0");
  document.querySelectorAll(".adv").forEach((el) => el.classList.toggle("hidden", !open));
  const t = $("advanced-toggle");
  t.classList.toggle("open", open);
  t.setAttribute("aria-expanded", String(open));
  updateWalletView();
  if (open && appWallet) tickInterest(); // the chart labels can only be measured when visible
}

/** Make `el` visible wherever it is: open Advanced and the folded parts around it. */
function reveal(el) {
  if (!el) return;
  if (!advancedOpen && el.closest(".adv")) setAdvanced(true);
  for (let d = el.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
}

function openPriceNegotiationSettings() {
  const sp = $("settings-panel");
  if (sp) {
    sp.classList.remove("hidden");
    reveal(sp);
  }
  setTimeout(() => {
    const inp = $("price-neg-pct");
    if (inp) {
      inp.scrollIntoView?.({ behavior: "smooth", block: "center" });
      inp.focus();
      inp.select?.();
    }
  }, 50);
}

function promptSpotMismatchOverride(mismatch) {
  const sym = curSym(mismatch.currency || "USD");
  const verb = mismatch.action === "close" ? "closing" : "opening";
  const costText = mismatch.favorable
    ? `in your favor (+~${sym}${mismatch.impliedCostFiat.toFixed(4)} / ${mismatch.diffPct.toFixed(2)}%)`
    : `est. extra cost ~${sym}${mismatch.impliedCostFiat.toFixed(4)} (${mismatch.diffPct.toFixed(2)}%)`;
  return window.confirm(
    `Price warning (${verb}):\n` +
      `• LP spot: ${sym}${Number(mismatch.lpSpot).toLocaleString()}\n` +
      `• Your wallet spot: ${sym}${Number(mismatch.walletSpot).toLocaleString()}\n` +
      `• Difference: ${mismatch.diffPct.toFixed(2)}% (warning threshold: ${mismatch.limitPct}%)\n` +
      `• Implied impact on ${fmtFiat(mismatch.notionalFiat, mismatch.currency)}: ${costText}\n\n` +
      `Press OK to accept this offer anyway, or Cancel to abort (you can also adjust the ${mismatch.limitPct}% warning threshold in Settings).`
  );
}

function updateWalletView() {
  const positions = loadPositions();
  const longs = Object.values(positions).filter((p) => p.status === "open" && p.side === "long").length;
  $("btn-to-fiat").classList.toggle(
    "hidden",
    !showToFiat({ advanced: advancedOpen, spendingSats: lastAvailSats, vaultSats: lastVaultSats })
  );
  const spot = spots[activeCurrency] || 0;
  const fiatOf = (sats) => (spot > 0 ? fmtFiat((sats / 1e8) * spot) : "");
  const nowMs = Date.now();
  const openList = Object.values(positions).filter((p) => p?.status === "open");
  // The app renews an expiring coin by itself, and recovers a swept one, except one of the old
  // contract format; that one, or one that expired but is not swept yet, needs the user.
  const coinOf = (p) => contractCoins[p.vtxoTxid];
  const expiring = (p) => coinOf(p) && !p.onchain && coinOf(p).expiresAt.getTime() - nowMs < EXPIRY_WARN_MS;
  const coinProblem = (p) =>
    coinOf(p)?.swept || (expiring(p) && (coinOf(p).expiresAt.getTime() <= nowMs || hasLegacyDisputeLeaf(p)));
  const sweptIds = openList.filter(coinProblem).map((p) => p.positionId);
  const expiringIds = openList.filter((p) => expiring(p) && !coinProblem(p)).map((p) => p.positionId);
  const { attention, refreshing } = positionSummary(positions, {
    nowSecs: Math.floor(nowMs / 1000),
    blockedIds: openList.filter((p) => termNeedsUser(termTries.get(p.positionId))).map((p) => p.positionId),
    expiringIds,
    sweptIds,
    stuckTxs: stuckTxs.filter((t) => !t.positionId).length,
  });
  const hint = simpleViewHint({
    spendingSats: lastAvailSats,
    spendingFiat: fiatOf(lastAvailSats),
    vaultSats: lastVaultSats,
    vaultFiat: fiatOf(lastVaultSats),
    longs,
    longSats: lastLongSats,
    longFiat: spot > 0 ? fmtFiat(lastLongFiat) : "",
    coverFiat: coverDueFiat() > 0 ? fmtFiat(coverDueFiat(), activeCurrency) : "",
    coverKind: coverDueKind(coverDuePositions().map((pos) => ({ pos, state: coverFalls.get(pos.positionId) }))),
    onBitcoinFiat: onBitcoinFiat() > 0 ? fmtFiat(onBitcoinFiat(), activeCurrency) : "",
    attention,
    refreshing,
    p2pOrder: !$("my-p2p-order-banner").classList.contains("hidden"),
  });
  const el = $("simple-hint");
  el.classList.toggle("hidden", !hint); // stays where it is when Advanced opens
  el.classList.toggle("warn", Boolean(hint?.warn));
  el.textContent = hint?.text || "";
}

/** Open a group in the positions card and scroll to it (to the card when there is none). */
function showPositionGroup(id) {
  const g = $(id);
  reveal(g || $("positions-card"));
  (g || $("positions-card"))?.scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderPositions() {
  if (renewSliding) return; // drawn again when the slider is let go
  const list = Object.values(loadPositions()).sort((a, b) => (b.openedAt || 0) - (a.openedAt || 0));
  const open = list.filter((p) => p.status === "open");
  $("pos-count").textContent = `${open.length} open`;

  const container = $("positions-list");
  if (list.length === 0) {
    container.innerHTML = `<div class="empty">No positions yet. Board Mutinynet sats and lock USD/EUR above.</div>`;
    tickInterest();
    return 0;
  }
  const nowMs = Date.now();
  const nowSecs = Math.floor(nowMs / 1000);
  const configuredWt = getWatchtowerPubkey();
  const active = list.filter((p) => p.status !== "closed");
  const closed = list.filter((p) => p.status === "closed");
  const card = (p) => {
      const isOpen = p.status === "open";
      const isLong = p.side === "long";
      const pCur = (p.currency || "USD").toUpperCase();
      const pSym = curSym(pCur);
      const pNotional = Number(p.notional ?? p.notionalUsd ?? 0);
      const pSpot = spots[pCur] || p.openSpotPrice || p.openSpotUsd || 0;
      const interest = computeAccruedInterestUsd(p, nowMs);
      const yieldBps = Number(p.fundingRateBpsPerDay ?? (isLong ? -3 : 3));
      const estSats = isOpen
        ? estimatePositionSats(p, pSpot)
        : p.userPayoutSats || p.userCollateralSats;
      // from what is in the pool: a roll after a price drop adds no collateral
      const liqPrice = isLong ? liquidationPriceOf(p, pSpot) : 0;
      const liveP = spots[pCur];
      const coverDue = isOpen && canRenewCover(p) && coverRenewalDue(p, liveP);
      const coverWarn = coverDue ? coverRenewalText(p, liveP, pSym) : isOpen && !p.onchain ? coverWarning(p, pSpot, pSym) : null;
      const { fiat: longPnlFiat, pct: longPnlPct } =
        isLong && isOpen ? longPnl(p, pSpot, nowSecs) : { fiat: 0, pct: 0 };
      const longPnlSign = longPnlFiat >= 0 ? "+" : "-";
      const keyClosed = isOpen && contractKeyState(p, nowSecs) === "closed"; // Arkade signs no more for it
      const otherLock = isOpen && !isLong ? longLockOf(p.disputeManifest) : null;
      const unlocked = isOpen && !isLong && !otherLock;
      const wtStatusHtml = configuredWt
        ? watchtowerConfirmed(p, configuredWt)
          ? isOpen && !p.onchain && tooDeepForWatchtower(contractCoins[p.vtxoTxid])
            ? notProtectedYetHtml(p)
            : offlinePromise(p)
            ? `<span class="accent-green">🛡 Protected by Watchtower</span>`
            : `<span class="accent-green" title="The bounty of this position (${positionBountySats(p).toLocaleString()} sats) pays for an exit while fees are low. At high fees it costs about ${exitCostSats().toLocaleString()} sats, which would be more than 5% of this pool: the watchtower may then wait. Nostracle dispute protection still applies.">🛡 Protected by Watchtower while fees are low</span>`
          : !watchtowerCanProtect(p)
          ? `<span class="muted" title="The watchtower bounty of this position (${positionBountySats(p).toLocaleString()} sats) is below the watchtower minimum of ${WATCHTOWER_MIN_BOUNTY_SATS.toLocaleString()} sats. Nostracle dispute protection still applies.">⚠ Too small for watchtower protection</span>`
          : watchtowerRefusal(p, configuredWt)
          ? `<span class="warn">⚠ Watchtower refused: ${escapeHtml(watchtowerRefusal(p, configuredWt))}</span> <button class="link-btn" data-wt-nip17="${p.positionId}">Try again</button>`
          : `${p.watchtower?.outpoint === `${p.vtxoTxid}:${Number(p.vtxoVout || 0)}` ? `<span class="muted">🛡 Sent to Watchtower, not confirmed yet</span> ` : ""}<button class="link-btn" data-wt-nip17="${p.positionId}">🛡 Sync to Watchtower</button>`
        : `<button class="link-btn warn" data-setup-wt="1">⚠ No Watchtower — Set up in Settings →</button>`;
      const legacy = hasLegacyDisputeLeaf(p);
      const lockEnd = isOpen ? ownLockedUntil(p, nowSecs) : 0;
      const closeVerdict = lockEnd
        ? { ok: false, text: `Locked until ${new Date(lockEnd * 1000).toLocaleString()}`, title: "This long cannot be closed before the end of its term" }
        : keyClosed
          ? { ok: false, text: "Arkade has a new key: this contract closes through Bitcoin", title: "⚡ Emergency / L1, step 1" }
        : isOpen && !p.onchain
          ? positionCloseVerdict(p)
          : null;
      const expanded =
        expandedPositions.has(p.positionId) || openExitDrawers.has(p.positionId) || Boolean(isOpen && p.pendingBlindExit);
      const csvSt = p.onchain ? l1CsvCache.get(p.vtxoTxid) : null;
      const l1Times = p.onchain ? l1CloseTimes(p, csvSt, nowSecs) : null;
      const lpState = positionLpState(p);
      const policy = isOpen
        ? evaluatePositionExitPolicy({
            pos: p,
            arkOnline: arkOnlineState,
            lpState,
            closeRefused: closeRefusedMap.has(p.positionId),
            stepStuck: Boolean(stuckStep(p, Math.floor(Date.now() / 1000))),
            keyClosed,
            legacy,
            csvReady: Boolean(csvSt?.ready),
            togetherReady: Boolean(l1Times?.together),
            exitDelaySecs: Number(appWallet?.exitDelaySecs || 0) || null,
            csvUnlockAt: csvSt?.unlockAt || null,
            tipMedianTime: csvSt?.tipMedianTime || null,
          })
        : null;
      const outpoint = `${p.vtxoTxid}:${Number(p.vtxoVout || 0)}`;
      const l1DrawerHtml =
        isOpen && policy.isL1Position && openExitDrawers.has(p.positionId)
          ? `<div class="l1-exit-drawer">
               <div class="l1-exit-section">
                 <div class="l1-exit-section-head">
                   <strong>⚡ Force Exit DLC on L1 (Nostracles)</strong>
                   <button class="link-btn" data-check-lp="${p.positionId}" title="Ping LP health now">↻ Check LP</button>
                 </div>
                 <div class="muted" style="margin-bottom:4px">
                   Fallback when the LP is offline or refuses <strong>Close on L1 at Spot</strong>. Pays directly to your Bitcoin Vault.
                 </div>
                 <div class="action-row" style="margin-top:6px">
                   <button class="btn small danger" data-dispute="${p.positionId}" ${policy.canForceExitDlc && !policy.requiresCsvWait ? "" : "disabled"}>⚡ Force Exit DLC on L1 (Nostracles)</button>
                 </div>
                 ${policy.blockReason ? `<div class="muted" style="margin-top:4px">${escapeHtml(policy.blockReason)}</div>` : ""}
               </div>
               ${
                 policy.hasSignedRefund
                   ? `<div class="l1-exit-section">
                        <div class="l1-exit-section-head">
                          <strong>⏱ Last-Price Refund on L1 (No Oracles)</strong>
                          <span class="pill ${policy.refundUnlocked ? "ok" : "muted-pill"}">${policy.refundUnlockAt ? fmtTxWhen(policy.refundUnlockAt * 1000) : "Post-term"}</span>
                        </div>
                        <div class="muted" style="margin-bottom:4px">
                          The last way out, at the price of your last roll, for when the Nostracles of this contract are gone. It needs no LP, Arkade, Nostracle or watchtower, only Bitcoin. It opens well after the other onchain exits (60 days in new contracts), at the date shown. Use Force Exit before then for a fair price: the LP can send this refund too.
                        </div>
                        <div class="action-row" style="margin-top:6px">
                          <button class="btn small secondary" data-refund-l1="${p.positionId}" ${policy.canBroadcastL1Refund ? "" : "disabled"}>⏱ Broadcast L1 Refund</button>
                        </div>
                        ${policy.refundBlockReason ? `<div class="muted" style="margin-top:4px">${escapeHtml(policy.refundBlockReason)}</div>` : ""}
                      </div>`
                   : ""
               }
             </div>`
          : "";
      const drawerHtml =
        isOpen && !policy.isL1Position && openExitDrawers.has(p.positionId)
          ? (() => {
              const plan = unrollPlanCache.get(outpoint);
              const exitSt = p.l1Exit || null;
              const planBody = !plan
                ? `<div class="muted">Checking unroll hops, Vault L1 fees &amp; sibling positions…</div>`
                : plan.error
                  ? `<div class="muted">⚠ ${escapeHtml(plan.error)}</div>`
                  : `<div class="muted">Hops: ${plan.unconfirmedHops}/${plan.totalHops} unconfirmed · Est. L1 fee: ~${plan.estimatedFeeSats.toLocaleString()} sats · Vault: ${plan.bumperBalanceSats.toLocaleString()} sats</div>` +
                    (!plan.sufficientFunds
                      ? `<div class="l1-sibling-warn">⚠ Insufficient Vault L1 sats (${plan.bumperBalanceSats} &lt; ${plan.estimatedFeeSats} sats). Fund Vault <code>${escapeHtml(plan.bumperAddress)}</code> first.</div>`
                      : "") +
                    (plan.harmedPositions?.length
                      ? `<div class="l1-sibling-warn">⚠ Unrolling shares ancestors with open position(s): ${plan.harmedPositions.map((h) => `<code>${escapeHtml(h.positionId)}</code>`).join(", ")}. Those sibling L1 exits may break after ~68 min unless also exited.</div>`
                      : "") +
                    (plan.unknownSiblings > 0
                      ? `<div class="muted">ℹ ${plan.unknownSiblings} other open position(s) had uncached chains and could not be checked offline.</div>`
                      : "");
              const unrollLabel =
                exitSt?.stage === "unrolling"
                  ? exitSt.waitingConfirm
                    ? `↻ Check Confirmation &amp; Continue (step ${Number(exitSt.stepsDone || 0)})`
                    : `↻ Next Unroll Step (${Number(exitSt.stepsDone || 0)} done)`
                  : "⛓ Exit from Ark (Unroll to L1)";
              return `
                <div class="l1-exit-drawer">
                  <div class="l1-exit-section">
                    <div class="l1-exit-section-head">
                      <strong>1. ⛓ Exit from Ark (Unroll to Bitcoin L1)</strong>
                      <span class="pill ${arkOnlineState ? "muted-pill" : "err"}">${arkOnlineState ? "Ark online" : "Ark offline"}</span>
                    </div>
                    <div class="muted" style="margin-bottom:4px">
                      Moves this DLC coin onto Bitcoin L1 as an <strong>L1 Position</strong> (no Arkade expiry; Roll/Renew disabled).
                      ${policy.arkOnlineWarning ? "<em>Ark is online — Close at Spot + To Vault avoids L1 fees.</em>" : ""}
                    </div>
                    ${planBody}
                    <div class="action-row" style="margin-top:6px">
                      <button class="btn small secondary" data-unroll-pos="${p.positionId}">${unrollLabel}</button>
                    </div>
                  </div>
                  <div class="l1-exit-section">
                    <div class="l1-exit-section-head">
                      <strong>2. ⚡ Force Exit from DLC (Nostracles)</strong>
                      <button class="link-btn" data-check-lp="${p.positionId}" title="Ping LP health now">↻ Check LP</button>
                    </div>
                    <div class="muted" style="margin-bottom:4px">
                      ${
                        stuckStep(p, Math.floor(Date.now() / 1000))
                          ? "The Nostracles settle it on Bitcoin L1, after step 1 confirms and the L1 exit delay passes."
                          : !policy.requiresArkExitFirst
                          ? "Contract v5 settles offchain directly on Ark (0 L1 fee, outputs stay in Spending BTC)."
                          : "V4 Nostracle disputes settle on Bitcoin L1 after Step 1 confirms and the L1 exit delay passes."
                      }
                    </div>
                    <div class="action-row" style="margin-top:6px">
                      ${
                        !policy.requiresArkExitFirst
                          ? `<button class="btn small danger" data-dispute-ark="${p.positionId}" ${policy.canForceExitDlcOnArk ? "" : "disabled"}>⚡ Force Exit DLC on Ark (Nostracles)</button>`
                          : `<button class="btn small danger" data-dispute="${p.positionId}" ${policy.canForceExitDlc ? "" : "disabled"}>⚡ Force Exit DLC (Nostracles)</button>`
                      }
                    </div>
                    ${policy.blockReason ? `<div class="muted" style="margin-top:4px">${escapeHtml(policy.blockReason)}</div>` : ""}
                  </div>
                </div>`;
            })()
          : "";
      const confirming = confirmingKind(p, Math.floor(Date.now() / 1000));
      const stuck = stuckStep(p, Math.floor(Date.now() / 1000));
      const stuckHtml = stuck
        ? `<div class="autoroll-status warn">⚠ Your ${stuck} has not happened: the LP has not finished it. Your position is still open and its coin is locked. ${
            p.l1Exit?.stage
              ? "You started the exit, so the app signs nothing more for it."
              : "The app keeps trying. You can also leave through the Nostracles yourself: ⚡ Emergency / L1 below."
          }</div>`
        : "";
      const actionsHtml = confirming === "close"
        ? `<div class="autoroll-status">${
            safeToClose.has(p.positionId) && walletTxState.waiting === 0
              ? "✓ You can close the app now: the LP has your signature and Arkade is confirming the close."
              : `⏳ Signed. Arkade is confirming the close, ${CONFIRMING_TEXT}. Keep the app open for now.`
          }</div>`
        : isOpen
        ? policy.isL1Position
          ? `<div class="action-row">
               <button class="btn danger small" data-close-l1="${p.positionId}" ${policy.canCoopCloseOnL1 && !policy.togetherWait ? "" : "disabled"}>
                 ${escapeHtml(l1CloseLabel(l1Times, fmtTxWhen))}
               </button>
               ${
                 policy.offerForceExit
                   ? `<button class="btn danger small" data-dispute="${p.positionId}" title="Settles at the price of the Nostracles, about 10 minutes later. The other side is not needed.">⚡ Close without the LP</button>`
                   : ""
               }
               <button class="btn secondary small" data-refresh-l1="${p.positionId}">↻ Refresh L1</button>
             </div>
             <div class="wt-footer">
               <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
                 ${wtStatusHtml}
               </div>
               <div style="display:flex;gap:10px;align-items:center">
                 <button class="link-btn warn" data-toggle-exit="${p.positionId}" title="Force Exit via Nostracles if the LP is offline or refuses Close on L1">⚡ Emergency (Nostracles)</button>
                 <button class="link-btn" data-wt="${p.positionId}">Backup JSON</button>
               </div>
             </div>
             ${l1DrawerHtml}`
          : `<div class="action-row">
               <button class="btn danger small" data-close="${p.positionId}" ${legacy || !arkOnlineState || !closeVerdict?.ok ? "disabled" : ""} title="${escapeHtml(closeVerdict?.title || "")}">Close at Spot</button>
               ${closeVerdict && !closeVerdict.ok ? `<span class="close-reason" title="${escapeHtml(closeVerdict.title)}">⚠ ${escapeHtml(closeVerdict.text)}${closeVerdict.offerNostracles ? ` · <button class="link-btn warn" data-nostracle-exit="${p.positionId}" title="Opens ⚡ Emergency with the forced exit through the Nostracles, which settles without the LP">Exit with the Nostracles →</button>` : ""}</span>` : ""}
             </div>
             ${!arkOnlineState ? `<div class="autoroll-status warn">⚠ Arkade server offline — Close at Spot paused. Use <strong>⚡ Emergency / L1</strong> below to unroll to L1.</div>` : ""}
             <div class="wt-footer">
               <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap">
                 ${wtStatusHtml}
                 ${legacy || isLong ? "" : `<label class="autoroll-toggle" title="When BTC fell 25%, half of the other side's money is gone. The app then closes this position and opens it again at the price of that moment, so that you are covered about 50% down again. The yield and the term are those of the new offer. Only while this app is open, for at most 0.5%, and only when the other side signs along. When it does not, the position stays open and you decide.">
                   <input type="checkbox" data-autocover="${escapeHtml(p.positionId)}" ${autoCoverOn(p) ? "checked" : ""} />
                   <span>Renew at −25%</span>
                 </label>`}
               </div>
               <div style="display:flex;gap:10px;align-items:center">
                 <button class="link-btn warn" data-toggle-exit="${p.positionId}" title="Exit from Ark (Unroll to L1) or Force Exit DLC via Nostracles">⚡ Emergency / L1${p.l1Exit?.stage === "unrolling" ? " (unrolling)" : ""}</button>
                 <button class="link-btn" data-wt="${p.positionId}">Backup JSON</button>
               </div>
             </div>
             ${drawerHtml}
             ${otherLock ? `<div class="muted">🔒 ${otherLock.endsAt > nowSecs ? `The other side is locked until ${new Date(otherLock.endsAt * 1000).toLocaleString()}; you can close at any time.` : "The term has ended: the other side can close too."}</div>` : ""}
             ${legacy || isLong ? "" : termRenewHtml(p, nowSecs)}
             ${unlocked ? `<div class="autoroll-status warn">⚠ This position is from before the other side was always locked: it can close at any time. Close it and lock the amount again to have it locked for the term.</div>` : ""}`
        : "";
      return `
        <details class="pos-item" data-pos-details="${escapeHtml(p.positionId)}"${expanded ? " open" : ""}>
          <summary class="pos-top">
            <strong>${isLong ? `🚀 2× Long BTC (${fmtFiat(pNotional, pCur)} margin)` : `${fmtFiat(pNotional, pCur)} ${pCur} Peg`} ${lpLinkHtml(p)}${isOpen ? lpStateBadgeHtml(p) : ""}</strong>
            ${coverDue ? `<span class="pill err">protection halved</span>` : ""}
            <span class="pill ${isOpen ? (p.onchain ? "l1-pill" : "ok") : "muted-pill"}">${confirming === "close" ? "closing" : confirming === "open" ? "confirming" : isOpen && p.onchain ? "⛓ L1" : p.status}</span>
          </summary>
          <div class="pos-body">
          <div data-tx-step="${escapeHtml(p.positionId)}" class="autoroll-status" hidden></div>
          ${isOpen && p.pendingBlindExit && !p.disputeBroadcastTxid ? blindExitBannerHtml(p) : ""}
          <div class="pos-meta">
            ID: <code>${p.positionId}</code>${p.rollCount ? ` · <span class="accent-green">Rolled ${p.rollCount}×</span>` : ""} · ${isLong ? "Funding" : "Yield"}: <span class="${yieldBps >= 0 ? "accent-green" : "accent-red"}">${fmtYield(yieldBps)}</span><br/>
            Entry: ${pSym}${Number(p.openSpotPrice ?? p.openSpotUsd).toLocaleString()}${isLong ? ` · Liq: <strong>${pSym}${liqPrice.toLocaleString()}</strong>` : ""}${marginSats(p) ? ` · Your margin: ${marginSats(p).toLocaleString()} sats` : ""}<br/>
            ${
              isOpen
                ? (isLong
                    ? `Live P&amp;L: <strong data-interest-pos="${p.positionId}" class="${longPnlFiat >= 0 ? "accent-green" : "accent-red"}">${longPnlSign}${pSym}${Math.abs(longPnlFiat).toFixed(2)} (${longPnlSign}${Math.abs(longPnlPct).toFixed(1)}%) · ${payoutText(p, estSats)}</strong>`
                    : `Accrued interest: <strong data-interest-pos="${p.positionId}" class="${interest >= 0 ? "accent-green" : "accent-red"}">${fmtInterestFiat(interest, pCur)} · ${payoutText(p, estSats)}</strong>`) +
                  (Number(p.totalPaidInterestSats || 0) > 0
                    ? `<br/><span class="accent-green">Paid to Available BTC: +${Number(p.totalPaidInterestSats).toLocaleString()} sats</span>`
                    : "")
                : p.status === "pending"
                ? confirming === "open"
                  ? `<span class="muted">${
                      safeToClose.has(p.positionId) && walletTxState.waiting === 0
                        ? "✓ You can close the app now: the LP has your signature and Arkade is confirming it. Not final yet."
                        : `⏳ Signed. Arkade is confirming it, ${CONFIRMING_TEXT}. Not final yet. Keep the app open for now.`
                    }</span>`
                  : (() => {
                    const recSt = autoRecoverer?.getState("lock:" + p.positionId);
                    const recCtrl = !p.awaitingFinalize
                      ? ""
                      : recSt?.inFlight
                      ? `<br/><button class="btn small primary" disabled>Recovering automatically…</button>`
                      : `<br/><button class="btn small primary" data-recover="${escapeHtml(p.positionId)}">Recover lock</button> <span class="muted">signs your part again and finishes it${p.peerCkB64 ? "" : p.p2p ? "; the other user's app must be open for this" : " together with the LP"}</span>` +
                        (recSt?.lastError ? `<div class="muted">Auto-recovery failed: ${escapeHtml(plainError(recSt.lastError))}</div>` : "");
                    return (
                      `<span class="accent-red">⏳ ${p.awaitingFinalize ? "Waiting for Arkade to finalize this lock — your coin is held by a submitted transaction" : "Waiting for Arkade confirmation"}. Not active yet and not counted in your balances.</span>` +
                      recCtrl
                    );
                  })()
                : p.settledOnchain
                ? `Settled onchain → ${escapeHtml(settledOnBitcoinText(p, { claimed: appWallet?.unrollStore?.getSpendingExit(p.latePayout?.outpoint)?.stage === "claimed" }))}`
                : `Closed at ${pSym}${p.closeSpotUsd} → User: ${p.userPayoutSats} sats${p.accruedInterestUsd ? ` (incl. ${fmtInterestFiat(p.accruedInterestUsd, pCur)} ${isLong ? "funding" : "yield"})` : ""}`
            }
            ${positionTxLinksHtml(p)}${isOpen ? positionOraclesHtml(p) + contractExpiryHtml(p) : ""}
          </div>
          ${coverWarn ? `<div class="roll-hint">${escapeHtml(coverWarn)}${coverDue ? coverActionsHtml(p) : ""}</div>` : ""}
          ${isOpen && !(coverDue && autoCoverOn(p)) && canRenewCover(p) ? termActionsHtml(p, nowSecs) : ""}
          ${
            isOpen && legacy
              ? `<div class="autoroll-status warn">⚠ ${LEGACY_POSITION_TEXT}</div>`
              : ""
          }
          ${stuckHtml}
          ${actionsHtml}
          </div>
        </details>`;
  };
  // Active positions grouped by kind (collapsible); closed ones at the bottom.
  const fiatPegs = active.filter((p) => p.side !== "long");
  const longs = active.filter((p) => p.side === "long");
  const group = (id, title, items, open) =>
    items.length
      ? `<details class="pos-group" id="${id}"${open ? " open" : ""}><summary>${title} (${items.length})</summary>${items.map(card).join("")}</details>`
      : "";
  container.innerHTML =
    group("pos-group-fiat", "🛡 USD/EUR backed by BTC", fiatPegs, fiatPegsOpen) +
    group("pos-group-long", "🚀 2× Long BTC", longs, longPositionsOpen) +
    (closed.length
      ? `<details class="pos-closed"${closedPositionsOpen ? " open" : ""}><summary>Closed (${closed.length})</summary>${closed.map(card).join("")}</details>`
      : "");
  container.querySelectorAll("details[data-pos-details]").forEach((d) => {
    d.addEventListener("toggle", () => {
      const id = d.getAttribute("data-pos-details");
      if (d.open) {
        // drawing an open card again fires this too: prepare only when the user opens it
        if (!expandedPositions.has(id) && preparedAllowed()) closePreparer.want(id, id);
        expandedPositions.add(id);
        checkPositionLp(id);
      } else {
        expandedPositions.delete(id);
        openExitDrawers.delete(id);
      }
    });
  });
  container.querySelectorAll("details.pos-group").forEach((d) => {
    d.addEventListener("toggle", () => {
      if (d.id === "pos-group-fiat") fiatPegsOpen = d.open;
      if (d.id === "pos-group-long") longPositionsOpen = d.open;
    });
  });
  container.querySelector("details.pos-closed")?.addEventListener("toggle", (e) => {
    closedPositionsOpen = e.target.open;
  });
  renderTxSteps();

  container.querySelectorAll("[data-copy-text]").forEach((el) => {
    el.onclick = async () => {
      const txt = el.getAttribute("data-copy-text");
      await navigator.clipboard.writeText(txt);
      showToast(`Copied ${shortNpub(txt)}`);
    };
  });

  container.querySelectorAll("[data-renew]").forEach((btn) => {
    btn.onclick = () => {
      if (walletBusyGuard()) return;
      renewPositionNow(btn.getAttribute("data-renew"));
    };
  });

  container.querySelectorAll("[data-anchor]").forEach((btn) => {
    btn.onclick = () => {
      if (walletBusyGuard()) return;
      renewPositionNow(btn.getAttribute("data-anchor"), { allowPaid: true, userPays: true, reason: "batch-at-open" });
    };
  });

  container.querySelectorAll("[data-toggle-exit]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-toggle-exit");
      if (openExitDrawers.has(id)) {
        openExitDrawers.delete(id);
        renderPositions();
        return;
      }
      openExitDrawers.add(id);
      renderPositions();
      const pos = loadPositions()[id];
      if (pos?.vtxoTxid && !pos.onchain) {
        const op = `${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`;
        await ensureUnrollPlan(op, "position", id);
        if (openExitDrawers.has(id)) renderPositions();
      }
    };
  });

  container.querySelectorAll("[data-nostracle-exit]").forEach((btn) => {
    btn.onclick = () => {
      const id = btn.getAttribute("data-nostracle-exit");
      const pos = loadPositions()[id];
      if (!pos) return;
      const v = positionCloseVerdict(pos);
      openNostracleExit(id, `${v.text}: ${v.title}`);
    };
  });

  container.querySelectorAll("[data-cover-exit]").forEach((btn) => {
    btn.onclick = () => openNostracleExit(btn.getAttribute("data-cover-exit"), "The other side did not renew the protection");
  });

  container.querySelectorAll("[data-cover-keep]").forEach((btn) => {
    btn.onclick = () => {
      setAutoCover(btn.getAttribute("data-cover-keep"), false);
      showToast("Left as it is: the app does not ask the other side again. You can still tap Renew protection.", 5000);
    };
  });

  container.querySelectorAll("[data-autocover]").forEach((cb) => {
    cb.onchange = () => {
      setAutoCover(cb.getAttribute("data-autocover"), cb.checked);
      showToast(
        cb.checked
          ? "The app renews the protection of this position when BTC fell 25%, while the app is open"
          : "The app no longer renews the protection of this position by itself",
        3500
      );
      if (cb.checked) checkCoverRenewals();
    };
  });

  container.querySelectorAll("[data-renew-on]").forEach((cb) => {
    cb.onchange = () => {
      setRenewLeft(cb.getAttribute("data-renew-on"), cb.checked ? lastRenewLeft() : 0);
      showToast(cb.checked ? "The app renews this position before its term ends, while it is open" : `The app does not renew this position. ${NO_RENEWAL_TEXT}`, 5000);
    };
  });
  container.querySelectorAll("[data-renew-left]").forEach((range) => {
    const id = range.getAttribute("data-renew-left");
    const box = range.parentElement;
    const show = () => {
      const p = loadPositions()[id];
      if (p) showRenewChoice(box, RENEW_LEFT_STEPS[Number(range.value)], { termSecs: Number(p.termSecs || 86_400), offer: termOffer(p), end: termEndOf(p) });
    };
    range.oninput = () => {
      renewSliding = true;
      show();
    };
    range.onchange = () => {
      renewSliding = false;
      setRenewLeft(id, RENEW_LEFT_STEPS[Number(range.value)]);
      $("positions-list").querySelector(`[data-renew-left="${CSS.escape(id)}"]`)?.focus({ preventScroll: true }); // for the arrow keys
    };
    // let go where it was: no change follows
    range.onblur = range.onpointerup = range.onpointercancel = () => {
      renewSliding = false;
    };
    show();
  });
  container.querySelectorAll("[data-renew-term]").forEach((btn) => {
    btn.onclick = () => renewCoverNow(btn.getAttribute("data-renew-term"), btn, { term: true });
  });

  container.querySelectorAll("[data-check-lp]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-check-lp");
      const pos = loadPositions()[id];
      if (!pos) return;
      const pk = String(pos.lpPubkey || pos.lpPubHex || "").toLowerCase();
      btn.disabled = true;
      btn.textContent = "Checking…";
      try {
        await appWallet.fetchLpHealth(positionLpTarget(pos));
        if (pk) lpOnlineMap.set(pk, { online: true, checkedAt: Date.now() });
        showToast("● LP is online — use Close at Spot for instant offchain close.", 4500);
      } catch {
        if (pk) lpOnlineMap.set(pk, { online: false, checkedAt: Date.now() });
        showToast("● LP is offline — ⚡ Force Exit DLC (Nostracles) is now unlocked.", 5000);
      }
      renderPositions();
    };
  });

  container.querySelectorAll("[data-unroll-pos]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-unroll-pos");
      const pos = loadPositions()[id];
      if (!pos) return;
      const op = `${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`;
      const plan = await ensureUnrollPlan(op, "position", id);
      if (plan && !plan.error && !plan.alreadyConfirmed) {
        if (!plan.sufficientFunds) {
          showToast(
            `Need ~${plan.estimatedFeeSats} sats in Bitcoin Vault (${plan.bumperAddress}) to pay L1 unroll fees`,
            6500
          );
          return;
        }
        const siblingMsg = plan.harmedPositions?.length
          ? `\n\n⚠ WARNING: Unrolling this contract shares ancestors with ${plan.harmedPositions.map((h) => h.positionId).join(", ")}. Those sibling positions may lose their L1 exit after ~68 min unless also exited!`
          : "";
        if (pos.l1Exit?.stage !== "unrolling") {
          const ok = window.confirm(
            `Exit ${id} from Ark onto Bitcoin L1?\n\n• Hops: ${plan.unconfirmedHops}/${plan.totalHops} unconfirmed\n• Est. L1 fee (from Bitcoin Vault): ~${plan.estimatedFeeSats.toLocaleString()} sats\n• The DLC contract remains intact as an L1 Position (Roll/Renew disabled; Ark expiry removed).${siblingMsg}`
          );
          if (!ok) return;
        }
      }
      btn.disabled = true;
      btn.textContent = "Unrolling…";
      try {
        const res = await appWallet.executeUnrollStep({ outpoint: op, kind: "position", positionId: id });
        await ensureUnrollPlan(op, "position", id, true);
        if (res.done) {
          const csv = await appWallet.getCsvStatus(pos.vtxoTxid, ownExitDelaySecs(pos)).catch(() => null);
          if (csv) l1CsvCache.set(pos.vtxoTxid, csv);
          showToast(`⛓ ${id} is now confirmed on Bitcoin L1 (L1 Position).`, 6500);
        } else if (res.waitingConfirm) {
          showToast("⏳ Unroll step is in mempool — wait 1 Mutinynet block, then click Check Confirmation.", 6000);
        } else {
          showToast(`⛓ Broadcast unroll step ${res.stepsDone} (${(res.txid || "").slice(0, 12)}…)`, 5500);
        }
      } catch (e) {
        reportCaught(e, "group");
        showToast(`L1 unroll failed: ${e.message}`, 6000);
      }
      renderPositions();
    };
  });

  container.querySelectorAll("[data-close-l1]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-close-l1");
      if (walletBusyGuard()) return;
      const p = loadPositions()[id];
      const pCur = (p?.currency || activeCurrency || "USD").toUpperCase();
      const pSpot = spots[pCur] || p?.openSpotPrice || p?.openSpotUsd || 60_000;
      const estSats = p
        ? estimatePositionSats(p, pSpot)
        : 0;
      const pNotional = Number(p?.notional ?? p?.notionalUsd ?? 0);
      const pendingId =
        estSats > 0
          ? pendingDeltas.add({
              deltas: p?.side === "long" ? { long: -estSats, vault: estSats } : { stable: -pNotional, vault: estSats },
              baseline: currentTierBalances(),
              sticky: true,
              ttlMs: 3 * 60_000,
            })
          : null;
      renderPendingDeltas();
      btn.disabled = true;
      btn.textContent = "Closing on L1…";
      try {
        const closed = await walletTx.run(`Closing ${id} on L1`, () => appWallet.closePositionOnL1(id));
        closeRefusedMap.delete(id);
        pendingDeltas.updateAmount(pendingId, { stable: 0, long: 0 });
        renderPendingDeltas();
        showToast(
          `⛓ Closed ${id} cooperatively on L1: ${closed.userPayoutSats.toLocaleString()} sats arriving in Bitcoin Vault (fee ${closed.minerFeeSats} sats)`,
          7000
        );
        await refresh();
      } catch (e) {
        reportCaught(e, "group");
        pendingDeltas.remove(pendingId);
        renderPendingDeltas();
        if (e?.noIndependentSpot) {
          showToast("No live BTC price of your own yet to check the LP's close price — nothing was signed. Try again in a moment.", 6000);
          renderPositions();
          return;
        }
        closeRefusedMap.set(id, { at: Date.now(), reason: e?.message || "L1 close failed" });
        openExitDrawers.add(id);
        showToast(
          `Close on L1 refused/failed (${e.message}) — ⚡ Force Exit DLC on L1 (Nostracles) is now unlocked below.`,
          6500
        );
        renderPositions();
      }
    };
  });

  container.querySelectorAll("[data-refresh-l1]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-refresh-l1");
      const pos = loadPositions()[id];
      if (!pos) return;
      btn.disabled = true;
      await appWallet.checkOnchainContracts().catch(() => {});
      const csv = await appWallet.getCsvStatus(pos.vtxoTxid, ownExitDelaySecs(pos)).catch(() => null);
      if (csv) l1CsvCache.set(pos.vtxoTxid, csv);
      renderPositions();
    };
  });

  container.querySelectorAll("[data-refund-l1]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-refund-l1");
      if (walletBusyGuard()) return;
      if (!window.confirm("Send the pre-signed refund at the price of your last roll to Bitcoin?\n\nIt is the last way out, for when the Nostracles are gone. The app checks that first.")) {
        return;
      }
      btn.disabled = true;
      const origLabel = btn.textContent;
      btn.textContent = "Broadcasting…";
      try {
        const res = await walletTx.run(`Broadcasting L1 refund ${id}`, () =>
          appWallet.broadcastL1Refund(id).catch((e) => {
            if (!e?.oraclesAnswer) throw e;
            const anyway = window.confirm(
              `${e.oraclesAnswer} Nostracles of this contract still work, and ${e.oraclesNeeded} are enough. Force Exit settles at today's price.\n\nThis refund pays the old price of your last roll instead, and cannot be undone. Only go on if Force Exit keeps failing.\n\nSend the refund anyway?`
            );
            if (!anyway) return null;
            return appWallet.broadcastL1Refund(id, { evenIfOraclesAnswer: true });
          })
        );
        if (!res) {
          btn.disabled = false;
          btn.textContent = origLabel;
          return;
        }
        showToast(
          `⏱ L1 refund broadcast for ${id}: ${String(res.txid || "").slice(0, 14)}…`,
          8000
        );
        await refresh();
      } catch (e) {
        reportCaught(e, "group");
        btn.disabled = false;
        btn.textContent = origLabel;
        showToast(`L1 refund failed: ${e.message}`, 7000);
      }
    };
  });

  container.querySelectorAll("[data-dispute-ark]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-dispute-ark");
      const pos = loadPositions()[id];
      if (!window.confirm("Force close this v5 DLC directly on Ark via k-of-n Nostracles (0 L1 fee, pays into Spending BTC)?")) return;
      const cur = (pos?.currency || activeCurrency || "USD").toUpperCase();
      const spot = spots[cur] || pos?.openSpotPrice || pos?.openSpotUsd || 60_000;
      const estSats = pos ? estimatePositionSats(pos, spot) : 0;
      const pNotional = Number(pos?.notional ?? pos?.notionalUsd ?? 0);
      const pendingId =
        estSats > 0
          ? pendingDeltas.add({
              deltas: pos?.side === "long" ? { long: -estSats, spending: estSats } : { stable: -pNotional, spending: estSats },
              baseline: currentTierBalances(),
              sticky: false,
            })
          : null;
      renderPendingDeltas();
      btn.disabled = true;
      const origLabel = btn.textContent;
      btn.textContent = "Settling on Ark…";
      try {
        const res = await walletTx.run(`Force closing ${id} on Ark`, () =>
          appWallet.forceOffchainDisputeExit(id, spots[cur] || spots.USD || null)
        );
        const waitMsg = blindExitWaitMessage(res);
        if (waitMsg) {
          showToast(waitMsg, 9000);
          btn.disabled = false;
          btn.textContent = origLabel;
          renderPositions();
          return;
        }
        closeRefusedMap.delete(id);
        showToast(
          `⚡ ${res.signedCount}/${res.totalOracles} Nostracles settled ${id} offchain on Ark: +${res.userPayoutSats.toLocaleString()} sats in Spending BTC`,
          7000
        );
        await refresh();
      } catch (e) {
        reportCaught(e, "group");
        if (await settleGonePosition(id, e)) return;
        const latestPos = loadPositions()[id];
        const unlockedV6 = Number(latestPos?.disputeManifest?.manifest_version || 1) >= 6 && !latestPos?.pendingBlindExit;
        showToast(
          unlockedV6
            ? `Offchain Nostracle exit failed (${e.message}) — retry in a moment, or Exit from Ark to L1 in Step 1.`
            : `Offchain Nostracle exit failed (${e.message}) — you can still Exit from Ark to L1 in Step 1 using the same locked price.`,
          7500
        );
        btn.disabled = false;
        btn.textContent = origLabel;
      } finally {
        pendingDeltas.remove(pendingId);
        renderPendingDeltas();
      }
    };
  });

  container.querySelectorAll("[data-blind-settle]").forEach((btn) => {
    btn.onclick = () => {
      const id = btn.getAttribute("data-blind-settle");
      const st = blindSettleState.get(id);
      if (st) {
        st.attempts = 0;
        st.nextAt = 0;
      }
      settleBlindExit(id);
    };
  });

  container.querySelectorAll("[data-dispute]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-dispute");
      const pos = loadPositions()[id];
      const msg = pos?.onchain
        ? "Close this L1 Position via the k-of-n Nostracle quorum (pays out to your Bitcoin Vault)?"
        : "Sign a forced DLC dispute exit with k-of-n Nostracles via NIP-17?\n\nNote: For current v4 contracts, the signed payout settles on Bitcoin L1 after Step 1 (Exit from Ark) + CSV delay.";
      if (!window.confirm(msg)) return;
      const cur = (pos?.currency || activeCurrency || "USD").toUpperCase();
      const spot = spots[cur] || pos?.openSpotPrice || pos?.openSpotUsd || 60_000;
      const estSats = pos?.onchain ? estimatePositionSats(pos, spot) : 0;
      const pNotional = Number(pos?.notional ?? pos?.notionalUsd ?? 0);
      const pendingId =
        pos?.onchain && estSats > 0
          ? pendingDeltas.add({
              deltas: pos.side === "long" ? { long: -estSats, vault: estSats } : { stable: -pNotional, vault: estSats },
              baseline: currentTierBalances(),
              sticky: true,
              ttlMs: 3 * 60_000,
            })
          : null;
      if (pendingId) renderPendingDeltas();
      btn.disabled = true;
      const origLabel = btn.textContent;
      btn.textContent = "Signing…";
      try {
        const res = await appWallet.forceDisputeExit(id, spots[cur] || spots.USD || null);
        const waitMsg = blindExitWaitMessage(res);
        if (waitMsg) {
          if (pendingId) {
            pendingDeltas.remove(pendingId);
            renderPendingDeltas();
          }
          showToast(waitMsg, 9000);
          btn.disabled = false;
          btn.textContent = origLabel;
          renderPositions();
          return;
        }
        if (pendingId) {
          if (!res?.broadcastTxid) pendingDeltas.remove(pendingId);
          else pendingDeltas.updateAmount(pendingId, { stable: 0, long: 0 });
          renderPendingDeltas();
        }
        await navigator.clipboard?.writeText(res.rawTxHex).catch(() => {});
        showToast(
          res.broadcastTxid
            ? `⚡ ${res.signedCount}/${res.totalOracles} Nostracles signed! Broadcasted: ${res.broadcastTxid.slice(0, 14)}…`
            : res.broadcastError
              ? `⚡ ${res.signedCount}/${res.totalOracles} signed (copied). Broadcast deferred: ${res.broadcastError}`
              : `⚡ ${res.signedCount}/${res.totalOracles} signed! Payout: ${res.userPayoutSats.toLocaleString()} sats (unroll to L1 first to broadcast; raw tx copied)`,
          8000
        );
        await appWallet.checkOnchainContracts().catch(() => {});
        renderPositions();
      } catch (e) {
        reportCaught(e, "main");
        if (pendingId) {
          pendingDeltas.remove(pendingId);
          renderPendingDeltas();
        }
        showToast(`Dispute exit failed: ${e.message}`, 6000);
        btn.disabled = false;
        btn.textContent = origLabel;
      }
    };
  });

  container.querySelectorAll("[data-recover]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-recover");
      if (walletBusyGuard()) return;
      autoRecoverer.reset("lock:" + id);
      btn.disabled = true;
      btn.textContent = "Recovering…";
      try {
        const r = await walletTx.run(`Recovering ${id}`, () => appWallet.recoverStuckLock(id));
        showToast(
          r.status === "already-final" ? `✓ ${id} is already final on Arkade` : `✓ Recovered ${id}: the lock is now final on Arkade`,
          6000
        );
        await refresh();
      } catch (e) {
        reportCaught(e, "main");
        showToast(`Recover failed: ${e.message}`, 8000);
        btn.disabled = false;
        btn.textContent = "Recover lock";
      }
    };
  });

  container.querySelectorAll("[data-renew-cover]").forEach((btn) => {
    btn.onclick = () => renewCoverNow(btn.getAttribute("data-renew-cover"), btn);
  });

  container.querySelectorAll("[data-close]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-close");
      if (walletBusyGuard({ mayQueue: true })) return;
      const prepared = closePreparer.take(id);
      const p = loadPositions()[id];
      const pCur = (p?.currency || activeCurrency || "USD").toUpperCase();
      const pSpot = spots[pCur] || p?.openSpotPrice || p?.openSpotUsd || 60_000;
      const estSats = p
        ? estimatePositionSats(p, pSpot)
        : 0;
      const pNotional = Number(p?.notional ?? p?.notionalUsd ?? 0);
      const pendingId =
        estSats > 0
          ? pendingDeltas.add({
              deltas:
                p?.side === "long"
                  ? { long: -estSats, spending: estSats }
                  : { stable: -pNotional, spending: estSats },
              baseline: currentTierBalances(),
              sticky: false,
            })
          : null;
      renderPendingDeltas();
      btn.disabled = true;
      btn.textContent = "Closing…";
      const steps = { onSent: showConfirming, onRestart: showRestarted };
      let syncing = false;
      try {
        const closed = await runWithStatus(`Closing ${id}`, (onStatus, onSafe) =>
          runOwnPayoutOp(
            () =>
              appWallet.closePosition(id, {
                onStatus,
                prepared,
                nowSpot: shownSpot(pCur),
                ...steps,
                onSafeToClose: () => onSafe(id),
              }),
            (r) => r?.userPayoutSats
          )
        );
        closeRefusedMap.delete(id);
        showToast(closedToastText(id, closed), 8000);
        syncing = true;
        showResultThenSync(pendingId);
      } catch (e) {
        reportCaught(e, "main");
        if (await settleGonePosition(id, e)) return;
        if (e?.noIndependentSpot) {
          showToast("No live BTC price of your own yet to check the LP's close price — nothing was signed. Try again in a moment.", 6000);
          renderPositions();
          return;
        }
        if (e?.spotMismatch && e.spotMismatch.diffPct <= 2.0 && promptSpotMismatchOverride(e.spotMismatch)) {
          try {
            const overridePct = Math.min(2.0, Number((e.spotMismatch.diffPct + 0.05).toFixed(2)));
            const closed = await runWithStatus(`Closing ${id}`, (onStatus, onSafe) =>
              runOwnPayoutOp(
                () =>
                  appWallet.closePosition(id, {
                    maxDriftPct: overridePct,
                    onStatus,
                    ...steps,
                    onSafeToClose: () => onSafe(id),
                  }),
                (r) => r?.userPayoutSats
              )
            );
            closeRefusedMap.delete(id);
            showToast(closedToastText(id, closed), 8000);
            syncing = true;
            showResultThenSync(pendingId);
            return;
          } catch (retryErr) {
            e = retryErr;
          }
        }
        safeToClose.delete(id); // it did not happen: no "you can close the app"
        closeRefusedMap.set(id, { at: Date.now(), reason: e?.message || "Close failed" });
        openExitDrawers.add(id);
        showToast(
          e?.spotMismatch
            ? `Cancelled: price differs by ${e.spotMismatch.diffPct.toFixed(2)}% (> ${e.spotMismatch.limitPct}% warning threshold) — adjust in Settings or use Force Exit.`
            : e?.code === "CHECKPOINT_IN_FLIGHT"
              ? e.message
              : `Close refused/failed (${e.message}) — ⚡ Force Exit DLC is now unlocked in Emergency / L1.`,
          6500
        );
        renderPositions();
        const pos = loadPositions()[id];
        if (pos?.vtxoTxid) {
          ensureUnrollPlan(`${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`, "position", id).then(() => {
            if (openExitDrawers.has(id)) renderPositions();
          });
        }
      } finally {
        if (!syncing) {
          pendingDeltas.remove(pendingId);
          renderPendingDeltas();
        }
      }
    };
  });

  container.querySelectorAll("[data-wt]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-wt");
      btn.disabled = true;
      try {
        const pkg = await appWallet.exportWatchtowerPackage(id);
        const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: "application/json" });
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = `watchtower-${id}.json`;
        a.click();
        showToast(`Exported ${pkg.unroll_txs.length}-hop watchtower JSON (${pkg.payouts?.length || 0} adaptor payouts)`);
      } catch (e) {
        reportCaught(e, "main");
        showToast(`Export failed: ${e.message}`, 5000);
      } finally {
        btn.disabled = false;
      }
    };
  });

  container.querySelectorAll("[data-setup-wt]").forEach((btn) => {
    btn.onclick = () => {
      $("settings-panel").classList.remove("hidden");
      $("wt-pubkey-input").focus();
      $("settings-panel").scrollIntoView({ behavior: "smooth" });
    };
  });

  container.querySelectorAll("[data-wt-nip17]").forEach((btn) => {
    btn.onclick = async () => {
      const id = btn.getAttribute("data-wt-nip17");
      btn.disabled = true;
      btn.textContent = "Syncing…";
      try {
        const res = await appWallet.registerWithWatchtower(id);
        showToast(`Sent ${res.unrollHops}-hop package to the Watchtower; it confirms within a few minutes`);
        await refresh();
      } catch (e) {
        reportCaught(e, "main");
        showToast(`Watchtower sync failed: ${e.message}`, 5000);
        btn.disabled = false;
        btn.textContent = "🛡 Sync to Watchtower";
      }
    };
  });
}

function buildUnifiedReceiveUri() {
  if (!lastVaultAddr) return "";
  if (receiveContext === "vault") {
    return `bitcoin:${lastVaultAddr}`;
  }
  const params = new URLSearchParams();
  if (activeLnAmountSats > 0) {
    params.set("amount", (activeLnAmountSats / 1e8).toFixed(8).replace(/0+$/, "").replace(/\.$/, ""));
  }
  if (lastArkAddr) params.set("ark", lastArkAddr);
  if (activeLnInvoice) params.set("lightning", activeLnInvoice);
  const qs = params.toString();
  return qs ? `bitcoin:${lastVaultAddr}?${qs}` : `bitcoin:${lastVaultAddr}`;
}

async function renderReceiveQr() {
  const uri = buildUnifiedReceiveUri();
  const canvas = $("recv-qr-canvas");
  if ($("unified-uri")) $("unified-uri").textContent = uri || "—";
  if (canvas && uri) {
    try {
      await QRCode.toCanvas(canvas, uri, { width: 192, margin: 1, errorCorrectionLevel: "M" });
    } catch {}
  }
  refreshNearbyBeacon();
}

let nearbyRecv = null;
let nearbyBroadcastSeq = 0;
let stopNearbyListen = null;
let nearbyScanOpen = false;
let nearbyScanSeq = 0;
let nearbyGeoInFlight = false;
const nearbyFoundPeers = new Map();
const nearbyPendingLookups = new Set();
let nearbyScanState = {
  sound: { state: "idle", text: "", count: 0 },
  geo: { state: "idle", text: "", count: 0 },
  code: { state: "idle", text: "" },
  soundMultiCount: 0,
};

function resetNearbyScanState() {
  nearbyScanState = {
    sound: { state: "idle", text: "", count: 0 },
    geo: { state: "idle", text: "", count: 0 },
    code: { state: "idle", text: "" },
    soundMultiCount: 0,
  };
}

function syncNearbyModeRow() {
  $("send-nearby-mode-row")?.classList.toggle("hidden", isNearbyAutoLocationEnabled());
}

function updateNearbyScanStatus() {
  const el = $("send-nearby-status");
  if (!el) return;
  const hasGeoPeers = [...nearbyFoundPeers.values()].some((p) => p.via === "geo");
  el.textContent = formatNearbyScanStatus({
    ...nearbyScanState,
    peerCount: nearbyFoundPeers.size,
    hasGeoPeers,
  });
}

function makePeerAvatarEl(peer) {
  const label = (peer.name || "U").trim().charAt(0).toUpperCase() || "U";
  if (peer.picture) {
    const img = document.createElement("img");
    img.className = "nearby-avatar";
    img.src = peer.picture;
    img.alt = "";
    img.onerror = () => {
      const sp = document.createElement("span");
      sp.className = "nearby-avatar";
      sp.textContent = label;
      img.replaceWith(sp);
    };
    return img;
  }
  const sp = document.createElement("span");
  sp.className = "nearby-avatar";
  sp.textContent = label;
  return sp;
}

function makePeerInfoEl(peer) {
  const wrap = document.createElement("span");
  wrap.className = "nearby-peer-info";
  const top = document.createElement("span");
  top.className = "nearby-peer-name";
  top.textContent = peer.name || "Nearby User";
  if (peer.verified) {
    // Proves only that this npub signed the address: anyone who heard the code can sign a card
    // of their own. What identifies the receiver is the npub, checked against their screen.
    const v = document.createElement("span");
    v.className = "nearby-verified";
    v.textContent = "✓ signed";
    v.title = "The address is signed by this npub. Compare the npub with the receiver's screen before paying.";
    top.appendChild(v);
  }
  const np = document.createElement("span");
  np.className = "nearby-peer-npub";
  np.textContent = nearbyFingerprint(peer.npub);
  wrap.append(top, np);
  return wrap;
}

const followingSet = new Set();
const followerSet = new Set();
const contactProfiles = new Map();
const incomingPayRequests = new Map(); // senderPubHex -> payRequest payload
const contactVerifiedUris = new Map(); // senderPubHex -> latest verified URI
const connectFoundPeers = new Map();
let contactsLoaded = false;
let contactsLoading = false;
let contactsMainTab = "all";
let contactsSendTab = "all";
let contactsRecvTab = "all";
let pendingAddrWaiter = null; // { pubHex, atMs, inline? }
let inlineContactSend = null; // { pubHex, denom, rawInput, isMax, busy, askingAddr, statusText }
let contactMsgSub = null;
let stopConnectScan = null;
let stopConnectListen = null;
let connectBroadcast = null;
let connectListenActive = false;

function stopContactConnectActivity() {
  stopConnectScan?.();
  stopConnectScan = null;
  stopConnectListen?.();
  stopConnectListen = null;
  connectListenActive = false;
  if ($("connect-listen-btn")) $("connect-listen-btn").textContent = "🎤 Listen (Sound)";
  if ($("connect-listen-status")) $("connect-listen-status").classList.add("hidden");
  $("connect-scan-video-box")?.classList.add("hidden");
  if ($("connect-scan-btn")) $("connect-scan-btn").textContent = "📷 Scan QR";
  if (connectBroadcast) {
    connectBroadcast = null;
    if ($("connect-sound-btn")) {
      $("connect-sound-btn").textContent = "🔊 Sound broadcast";
      $("connect-sound-btn").classList.remove("primary");
      $("connect-sound-btn").classList.add("secondary");
    }
    if ($("connect-geo-btn")) {
      $("connect-geo-btn").textContent = "⚠ Reckless — location broadcast";
      $("connect-geo-btn").classList.remove("primary");
      $("connect-geo-btn").classList.add("secondary");
    }
    $("connect-broadcast-box")?.classList.add("hidden");
  }
}

function renderContactsHeaderBadge() {
  const btn = $("contacts-btn");
  if (!btn) return;
  const reqCount = incomingPayRequests.size;
  btn.textContent = reqCount > 0 ? `👥 Contacts (${reqCount})` : "👥 Contacts";
  btn.classList.toggle("has-badge", reqCount > 0);
}

function currentMergedContacts() {
  const myPub = (appWallet?.authIdentity?.pubHex || appWallet?.nostrKey?.pubHex || "").toLowerCase();
  return mergeContactLists({
    myPubHex: myPub,
    followingPubs: followingSet,
    followerPubs: followerSet,
    profilesByPub: contactProfiles,
    payRequestsByPub: incomingPayRequests,
    verifiedUrisByPub: contactVerifiedUris,
  });
}

function makeContactBadgesEl(c) {
  const wrap = document.createElement("span");
  wrap.className = "contact-badges";
  const addBadge = (text, cls = "") => {
    const sp = document.createElement("span");
    sp.className = `contact-badge${cls ? ` ${cls}` : ""}`;
    sp.textContent = text;
    wrap.appendChild(sp);
  };
  if (c.isMutual) addBadge("Mutual", "mutual");
  else {
    if (c.isFollowing) addBadge("Following");
    if (c.isFollower) addBadge("Follower");
  }
  if (c.payRequest) {
    const amt = c.payRequest.amountSats > 0 ? `${c.payRequest.amountSats.toLocaleString()} sats` : "address ready";
    addBadge(`💸 Request: ${amt}`, "req");
  } else if (c.verifiedUri) {
    addBadge("✓ address", "mutual");
  }
  return wrap;
}

function renderAllContactLists() {
  renderContactsHeaderBadge();
  const allContacts = currentMergedContacts();

  // 1. Main Contacts panel list
  const mainListEl = $("contacts-list");
  if (mainListEl) {
    const filtered = filterContacts(allContacts, {
      tab: contactsMainTab,
      query: $("contacts-search-input")?.value || "",
    });
    const summaryEl = $("contacts-summary");
    if (summaryEl) {
      summaryEl.textContent = contactsLoading
        ? "Loading Following & Followers from Nostr relays…"
        : `${followingSet.size} following · ${followerSet.size} followers (${allContacts.length} total)`;
    }
    mainListEl.textContent = "";
    if (filtered.length === 0) {
      const empty = document.createElement("div");
      empty.className = "empty";
      empty.textContent = contactsLoading
        ? "Fetching Nostr contacts…"
        : allContacts.length === 0
        ? "No contacts yet. Tap '+ Connect (npub)' to add someone by QR, sound, or location."
        : "No contacts match that filter.";
      mainListEl.appendChild(empty);
    } else {
      for (const c of filtered) {
        const row = document.createElement("div");
        row.className = `contact-row${c.payRequest ? " has-req" : ""}`;
        const info = document.createElement("span");
        info.className = "nearby-peer-info";
        const nm = document.createElement("span");
        nm.className = "nearby-peer-name";
        nm.textContent = c.name || nearbyFingerprint(c.npub);
        const sub = document.createElement("span");
        sub.className = "nearby-peer-npub";
        sub.textContent = c.nip05 ? `${c.nip05} · ${nearbyFingerprint(c.npub)}` : nearbyFingerprint(c.npub);
        info.append(nm, sub, makeContactBadgesEl(c));

        const actions = document.createElement("span");
        actions.className = "contact-actions";
        const isInlineOpen = inlineContactSend?.pubHex === c.pubHex;
        const sendBtn = document.createElement("button");
        sendBtn.type = "button";
        sendBtn.className = `btn small ${isInlineOpen ? "secondary" : "primary"}`;
        sendBtn.textContent = isInlineOpen ? "Close" : "Send";
        sendBtn.onclick = () => toggleInlineContactSend(c);
        const recvBtn = document.createElement("button");
        recvBtn.type = "button";
        recvBtn.className = "btn small secondary";
        recvBtn.textContent = "Request";
        recvBtn.title = "Send a private NIP-17 payment request to this contact";
        recvBtn.onclick = () => requestPaymentFromContact(c);
        actions.append(sendBtn, recvBtn);

        if (!c.isFollowing) {
          const flwBtn = document.createElement("button");
          flwBtn.type = "button";
          flwBtn.className = "btn small secondary";
          flwBtn.textContent = "Follow";
          flwBtn.onclick = async () => {
            flwBtn.disabled = true;
            await followContactPubkey(c.pubHex, { name: c.name });
          };
          actions.appendChild(flwBtn);
        }

        row.append(makePeerAvatarEl({ name: c.name || c.npub, picture: c.picture }), info, actions);
        mainListEl.appendChild(row);
        if (isInlineOpen) {
          mainListEl.appendChild(buildInlineContactSendEl(c));
        }
      }
    }
  }

  // 2. Send panel contact picker
  const sendListEl = $("send-contact-list");
  const sendReqEl = $("send-contact-requests");
  if (sendListEl && sendReqEl) {
    const filtered = filterContacts(allContacts, {
      tab: contactsSendTab,
      query: $("send-contact-search")?.value || "",
    });
    const statusEl = $("send-contact-status");
    if (statusEl) {
      statusEl.textContent = contactsLoading
        ? "Loading Following & Followers…"
        : filtered.length > 0
        ? "Tap a contact to fill or request their verified payment address:"
        : "No contacts found — tap '+ Connect' to follow someone's npub.";
    }
    sendReqEl.textContent = "";
    sendListEl.textContent = "";
    for (const c of filtered) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `nearby-peer-card${c.payRequest ? " has-req" : ""}`;
      const info = document.createElement("span");
      info.className = "nearby-peer-info";
      const nm = document.createElement("span");
      nm.className = "nearby-peer-name";
      nm.textContent = c.name || nearbyFingerprint(c.npub);
      const np = document.createElement("span");
      np.className = "nearby-peer-npub";
      np.textContent = nearbyFingerprint(c.npub);
      info.append(nm, np, makeContactBadgesEl(c));
      const tag = document.createElement("span");
      tag.className = "nearby-via-tag";
      tag.textContent = c.payRequest || c.verifiedUri ? "✓ ready" : "ask via NIP-17";
      btn.append(makePeerAvatarEl({ name: c.name || c.npub, picture: c.picture }), info, tag);
      btn.onclick = () => sendToSelectedContact(c, { inPlace: true });
      (c.payRequest ? sendReqEl : sendListEl).appendChild(btn);
    }
  }

  // 3. Receive panel contact picker
  const recvListEl = $("recv-contact-list");
  if (recvListEl) {
    const filtered = filterContacts(allContacts, {
      tab: contactsRecvTab,
      query: $("recv-contact-search")?.value || "",
    });
    const statusEl = $("recv-contact-status");
    if (statusEl) {
      statusEl.textContent = contactsLoading
        ? "Loading Following & Followers…"
        : filtered.length > 0
        ? "Tap a contact to send your private BIP-21 payment request:"
        : "No contacts found — tap '+ Connect' to add someone first.";
    }
    recvListEl.textContent = "";
    for (const c of filtered) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "nearby-peer-card";
      const info = document.createElement("span");
      info.className = "nearby-peer-info";
      const nm = document.createElement("span");
      nm.className = "nearby-peer-name";
      nm.textContent = c.name || nearbyFingerprint(c.npub);
      const np = document.createElement("span");
      np.className = "nearby-peer-npub";
      np.textContent = nearbyFingerprint(c.npub);
      info.append(nm, np, makeContactBadgesEl(c));
      const tag = document.createElement("span");
      tag.className = "nearby-via-tag";
      tag.textContent = "📤 Send request";
      btn.append(makePeerAvatarEl({ name: c.name || c.npub, picture: c.picture }), info, tag);
      btn.onclick = () => requestPaymentFromContact(c);
      recvListEl.appendChild(btn);
    }
  }
}

async function refreshContacts({ silent = false } = {}) {
  const id = appWallet?.authIdentity || appWallet?.nostrKey;
  if (!id?.pubHex || contactsLoading) return;
  contactsLoading = true;
  renderAllContactLists();
  try {
    const relays = getNostrRelays();
    const [fl, followers] = await Promise.all([
      fetchFollowListEvent(id.pubHex, relays, 4000).catch(() => ({ following: [] })),
      fetchFollowersPubkeys(id.pubHex, relays, 4000).catch(() => []),
    ]);
    followingSet.clear();
    for (const pk of fl.following || []) followingSet.add(pk);
    followerSet.clear();
    for (const pk of followers || []) followerSet.add(pk);

    const allPubs = [...new Set([...followingSet, ...followerSet, ...incomingPayRequests.keys()])];
    const profMap = await fetchProfilesBatch(allPubs, relays, 4000).catch(() => new Map());
    for (const [pk, prof] of profMap.entries()) contactProfiles.set(pk, prof);
    contactsLoaded = true;
  } catch (err) {
    reportCaught(err, "refreshContacts");
    if (!silent) showToast(`Could not load Nostr contacts: ${err?.message || err}`, 4000);
  } finally {
    contactsLoading = false;
    renderAllContactLists();
  }
}

async function followContactPubkey(targetPubHex, { name = "", relayHint = "" } = {}) {
  const id = appWallet?.authIdentity || appWallet?.nostrKey;
  const cleanTarget = String(targetPubHex || "").trim().toLowerCase();
  if (!id?.pubHex) {
    showToast("Sign in with Nostr first", 3500);
    return false;
  }
  if (cleanTarget === id.pubHex.toLowerCase()) {
    showToast("You cannot follow yourself", 3500);
    return false;
  }
  try {
    const relays = getNostrRelays();
    const res = await publishFollowUpdate(id, cleanTarget, {
      action: "follow",
      relays,
      relayHint,
      confirmNewList: async ({ answered }) =>
        window.confirm(
          `No Nostr follow list was found for your npub (${answered} relay${answered === 1 ? "" : "s"} answered).\n\n` +
            "If you already follow people from another Nostr app, cancel: continuing replaces that list " +
            "with a new list holding only this contact.\n\n" +
            "Continue only if this npub has never followed anyone."
        ),
    });
    if (res.cancelled) {
      showToast("Follow cancelled — your follow list was not changed", 4500);
      return false;
    }
    for (const pk of res.following || []) followingSet.add(pk);
    followingSet.add(cleanTarget);
    if (!contactProfiles.has(cleanTarget)) {
      const batch = await fetchProfilesBatch([cleanTarget], relays, 3000).catch(() => new Map());
      const p = batch.get(cleanTarget);
      if (p) contactProfiles.set(cleanTarget, p);
      else if (name) contactProfiles.set(cleanTarget, { name });
    }
    if (res.changed) {
      if (canMessageContacts()) {
        sendContactMessage(
          contactIdentity(),
          cleanTarget,
          buildConnectHelloPayload({
            name: nostrProfile?.name || "",
            picture: nostrProfile?.picture || "",
          }),
          relays
        ).catch(() => {});
      }
      showToast(`🤝 Connected & followed ${name || nearbyFingerprint(pubkeyHexToNpub(cleanTarget))}`, 4500);
    } else {
      showToast(`Already following ${name || nearbyFingerprint(pubkeyHexToNpub(cleanTarget))}`, 3500);
    }
    renderAllContactLists();
    return true;
  } catch (err) {
    reportCaught(err, "followContactPubkey");
    showToast(`Follow failed: ${err?.message || err}`, 5000);
    return false;
  }
}

function buildContactUriNow(amountSats = 0) {
  if (!lastVaultAddr) return "";
  const params = new URLSearchParams();
  if (amountSats > 0) {
    params.set("amount", (amountSats / 1e8).toFixed(8).replace(/0+$/, "").replace(/\.$/, ""));
  }
  if (lastArkAddr) params.set("ark", lastArkAddr);
  if (activeLnInvoice && amountSats <= 0) params.set("lightning", activeLnInvoice);
  const qs = params.toString();
  return qs ? `bitcoin:${lastVaultAddr}?${qs}` : `bitcoin:${lastVaultAddr}`;
}

const CONNECT_GEO_WARNING =
  "Location broadcast shows who you are to anyone nearby — and in practice to anyone.\n\n" +
  "For about 15 minutes, your npub, name and picture are published together with your area (a cell of about 1 km). " +
  "The beacon is encrypted only with that area and the time, which anyone can try for every area.\n\n" +
  "Use QR or Sound to connect without sharing your location. Continue?";

const CONTACT_MESSAGES_NEED_LOGIN = "Log in to send messages to contacts.";

/**
 * The identity contact messages are sent and read with. An nsec login writes from its npub key; an
 * extension login writes from its seed-derived inbox key, which it announces once (see contacts.js).
 */
function contactIdentity() {
  const id = appWallet?.authIdentity;
  if (id?.pubHex) return id;
  const k = appWallet?.nostrKey;
  return k?.pubHex ? { mode: "local", pubHex: k.pubHex, rpcKey: k } : null;
}

function canMessageContacts() {
  return Boolean(contactSenderKey(contactIdentity()));
}

async function requestPaymentFromContact(contact) {
  if (!canMessageContacts()) {
    showToast(CONTACT_MESSAGES_NEED_LOGIN, 5000);
    return;
  }
  const customAmt = Number($("recv-contact-amt-input")?.value || 0);
  const amtSats = customAmt > 0 ? Math.round(customAmt) : 0;
  const uri = buildContactUriNow(amtSats);
  if (!uri) {
    showToast("Receive address not ready yet", 3500);
    return;
  }
  const net = String(appWallet?.info?.network || "mutinynet").toLowerCase();
  try {
    const payload = buildContactPayRequestPayload({
      uri,
      amountSats: amtSats,
      currency: activeCurrency,
      network: net,
      name: nostrProfile?.name || "",
      picture: nostrProfile?.picture || "",
    });
    await sendContactMessage(contactIdentity(), contact.pubHex, payload, getNostrRelays());
    showToast(
      `📤 Sent encrypted payment request to ${contact.name || nearbyFingerprint(contact.npub)}`,
      5000
    );
  } catch (err) {
    reportCaught(err, "requestPaymentFromContact");
    showToast(`Failed to send request: ${err?.message || err}`, 5000);
  }
}

let contactListenerGeneration = 0;

function startContactMessageListener() {
  contactMsgSub?.close?.();
  contactMsgSub = null;
  const identity = contactIdentity();
  const myKeys = contactReceiveKeys(identity);
  if (myKeys.length === 0) return;
  const expectedNetwork = String(appWallet?.info?.network || "mutinynet").toLowerCase();
  // An extension login announces its inbox once, so contacts can reach it (one signature prompt).
  // When no relay answered, look again a little later rather than leaving the inbox unannounced.
  const listenerGeneration = ++contactListenerGeneration;
  const announce = (attempt) =>
    ensureContactInboxAnnounced(identity, getNostrRelays())
      .then((res) => {
        if (res === "unavailable" && attempt < 4 && listenerGeneration === contactListenerGeneration) {
          setTimeout(() => announce(attempt + 1), 30000);
        }
      })
      .catch((err) => console.warn("Contact inbox announcement failed:", err?.message || err));
  announce(1);

  contactMsgSub = subscribeContactMessages({
    myKeys,
    relays: getNostrRelays(),
    expectedNetwork,
    onMessage: (msg) => {
      if (msg.name || msg.picture) {
        const prev = contactProfiles.get(msg.senderPubHex) || {};
        contactProfiles.set(msg.senderPubHex, {
          ...prev,
          name: msg.name || prev.name || "",
          picture: msg.picture || prev.picture || "",
        });
      }
      if (msg.type === CONTACT_MSG_PAY_REQUEST) {
        incomingPayRequests.set(msg.senderPubHex, msg);
        contactVerifiedUris.set(msg.senderPubHex, msg.uri);
        if (
          inlineContactSend?.pubHex === msg.senderPubHex &&
          !inlineContactSend.rawInput &&
          msg.amountSats > 0
        ) {
          const sp = spots[activeCurrency] || spots.USD || 0;
          inlineContactSend.rawInput =
            inlineContactSend.denom === "fiat" && sp > 0
              ? convertContactAmount({ amount: msg.amountSats, fromDenom: "sats", spot: sp })
              : String(msg.amountSats);
          inlineContactSend.askingAddr = false;
          inlineContactSend.statusText = "";
        }
        renderAllContactLists();
        const who = msg.name || contactProfiles.get(msg.senderPubHex)?.name || nearbyFingerprint(msg.senderNpub);
        const amtText = msg.amountSats > 0 ? ` (${msg.amountSats.toLocaleString()} sats)` : "";
        showToast(`💸 Payment request from ${who}${amtText} — open Contacts or Send`, 6500);
      } else if (msg.type === CONTACT_MSG_ADDR_RESPONSE) {
        contactVerifiedUris.set(msg.senderPubHex, msg.uri);
        if (inlineContactSend?.pubHex === msg.senderPubHex) {
          if (pendingAddrWaiter?.pubHex === msg.senderPubHex) pendingAddrWaiter = null;
          inlineContactSend.askingAddr = false;
          inlineContactSend.statusText = "";
          renderAllContactLists();
          showToast(`✅ Received verified address from ${msg.name || nearbyFingerprint(msg.senderNpub)}`, 4000);
          return;
        }
        renderAllContactLists();
        if (pendingAddrWaiter && pendingAddrWaiter.pubHex === msg.senderPubHex && !$("send-panel")?.classList.contains("hidden")) {
          pendingAddrWaiter = null;
          $("send-contacts-box")?.classList.add("hidden");
          if ($("send-contact-btn")) $("send-contact-btn").textContent = "👤 Send to contact";
          const prof = contactProfiles.get(msg.senderPubHex) || {};
          applySelectedContactToSend(
            {
              pubHex: msg.senderPubHex,
              npub: msg.senderNpub,
              name: msg.name || prof.name || "",
              picture: msg.picture || prof.picture || "",
            },
            msg.uri
          );
          showToast(`✅ Received verified address from ${msg.name || nearbyFingerprint(msg.senderNpub)}`, 4000);
        }
      } else if (msg.type === CONTACT_MSG_ADDR_REQUEST) {
        // Privacy guard: auto-share receive address ONLY with contacts the user already follows.
        if (followingSet.has(msg.senderPubHex)) {
          const uri = buildContactUriNow(0);
          if (uri) {
            const resp = buildContactAddrResponsePayload({
              uri,
              network: expectedNetwork,
              name: nostrProfile?.name || "",
              picture: nostrProfile?.picture || "",
            });
            sendContactMessage(identity, msg.senderPubHex, resp, getNostrRelays()).catch(() => {});
          }
        } else {
          const who = msg.name || nearbyFingerprint(msg.senderNpub);
          showToast(`👤 ${who} asked for your address — use Contacts or Receive from contact to reply`, 5500);
        }
      } else if (msg.type === CONTACT_MSG_CONNECT_HELLO) {
        followerSet.add(msg.senderPubHex);
        renderAllContactLists();
        const who = msg.name || nearbyFingerprint(msg.senderNpub);
        showToast(`🤝 ${who} followed/connected with you on Nostr`, 5000);
      }
    },
  });
}

let applySelectedContactToSend = () => {};
let sendToSelectedContact = () => {};
let toggleInlineContactSend = () => {};
let buildInlineContactSendEl = () => document.createElement("div");

function renderSelectedNearbyPeer(peer) {
  const box = $("send-selected-peer");
  if (!box) return;
  box.textContent = "";
  if (!peer) {
    box.classList.add("hidden");
    return;
  }
  const clr = document.createElement("button");
  clr.type = "button";
  clr.className = "close-x";
  clr.setAttribute("aria-label", "Clear recipient");
  clr.textContent = "✕";
  clr.onclick = () => renderSelectedNearbyPeer(null);
  const myPub = (appWallet?.authIdentity?.pubHex || appWallet?.nostrKey?.pubHex || "").toLowerCase();
  const peerPub = String(peer.pubHex || "").trim().toLowerCase();
  if (peerPub && peerPub !== myPub && !followingSet.has(peerPub)) {
    const flw = document.createElement("button");
    flw.type = "button";
    flw.className = "btn small secondary";
    flw.textContent = "+ Follow";
    flw.title = "Add this contact to your Nostr follow list (NIP-02)";
    flw.onclick = async () => {
      flw.disabled = true;
      await followContactPubkey(peerPub, { name: peer.name || "" });
      renderSelectedNearbyPeer(peer);
    };
    box.append(makePeerAvatarEl(peer), makePeerInfoEl(peer), flw, clr);
  } else {
    box.append(makePeerAvatarEl(peer), makePeerInfoEl(peer), clr);
  }
  box.classList.remove("hidden");
}

function renderNearbyPeers({ onSelect } = {}) {
  const list = $("send-nearby-list");
  if (!list) return;
  list.textContent = "";
  for (const peer of sortNearbyPeers(nearbyFoundPeers.values())) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "nearby-peer-card";
    const viaTag = document.createElement("span");
    viaTag.className = "nearby-via-tag";
    viaTag.textContent = peer.via === "geo" ? "📍 nearby" : "🔊 sound";
    btn.append(makePeerAvatarEl(peer), makePeerInfoEl(peer), viaTag);
    btn.onclick = () => onSelect?.(peer);
    list.appendChild(btn);
  }
}

function buildActiveNearbyEvent(cur, uri, id) {
  const common = {
    uri,
    pubHex: id.pubHex,
    privHex: id.privHex || null,
    name: nostrProfile?.name || "",
    picture: nostrProfile?.picture || "",
    network: appWallet?.info?.network || "mutinynet",
    ephemeralKey: cur.ephemeralKey,
  };
  return cur.mode === "geo"
    ? buildGeoNearbyEvent({ geohash: cur.geohash, slot: cur.slot, ...common })
    : buildNearbyEvent(cur.token, common);
}

function refreshNearbyBeacon() {
  if (!nearbyRecv || nearbyRecv.stopped || !appWallet) return;
  const uri = buildUnifiedReceiveUri();
  if (!uri || uri === nearbyRecv.lastUri) return;
  const id = appWallet.authIdentity || appWallet.nostrKey;
  if (!id?.pubHex) return;
  nearbyRecv.lastUri = uri;
  const built = buildActiveNearbyEvent(nearbyRecv, uri, id);
  publishNearbyEvent(built.event, getNostrRelays()).catch(() => {});
}

const RECV_SOUND_IDLE = "🔊 Sound based — local broadcast";
const RECV_SOUND_ACTIVE = "⏹ Stop local broadcast";
const RECV_GEO_IDLE = "⚠ Reckless — disclose your location to the whole world";
const RECV_GEO_ACTIVE = "⏹ Stop location broadcast";

function setNearbyRecvBtnState(id, active, idleLabel, activeLabel) {
  const btn = $(id);
  if (!btn) return;
  btn.disabled = false;
  btn.textContent = active ? activeLabel : idleLabel;
  btn.classList.toggle("primary", active);
  btn.classList.toggle("secondary", !active);
}

/** The receiver's npub as a payer's card shows it, to compare before they pay. */
function showRecvFingerprint(pubHex) {
  const el = $("recv-nearby-fp");
  if (!el) return;
  el.textContent = "";
  if (!pubHex) return;
  const label = document.createElement("span");
  label.textContent = "Payers must see this npub on your card: ";
  const fp = document.createElement("code");
  fp.textContent = nearbyFingerprint(pubkeyHexToNpub(pubHex));
  el.append(label, fp);
}

function stopNearbyBroadcast() {
  nearbyBroadcastSeq++;
  setNearbyRecvBtnState("recv-nearby-btn", false, RECV_SOUND_IDLE, RECV_SOUND_ACTIVE);
  setNearbyRecvBtnState("recv-geo-btn", false, RECV_GEO_IDLE, RECV_GEO_ACTIVE);
  $("recv-nearby-box")?.classList.add("hidden");
  if (!nearbyRecv) return;
  const cur = nearbyRecv;
  nearbyRecv = null;
  cur.stopped = true;
  clearTimeout(cur.playTimer);
  clearTimeout(cur.expiryTimer);
  try { cur.audioCtx?.close(); } catch {}
  try {
    const clr =
      cur.mode === "geo"
        ? buildGeoNearbyEvent({ geohash: cur.geohash, slot: cur.slot, ephemeralKey: cur.ephemeralKey, clear: true })
        : buildNearbyEvent(cur.token, { ephemeralKey: cur.ephemeralKey, clear: true });
    publishNearbyEvent(clr.event, getNostrRelays()).catch(() => {});
  } catch {}
}

async function startNearbyBroadcast() {
  if (nearbyRecv?.mode === "sound") {
    stopNearbyBroadcast();
    return;
  }
  stopNearbyBroadcast();
  const uri = buildUnifiedReceiveUri();
  if (!uri) {
    showToast("Address not ready yet", 3000);
    return;
  }
  const id = appWallet?.authIdentity || appWallet?.nostrKey;
  if (!id?.pubHex) {
    showToast("Wallet not ready", 3000);
    return;
  }
  const token = generateNearbyToken();
  const code = formatNearbyCode(token);
  const AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
  const audioCtx = AudioCtx ? new AudioCtx() : null;
  const built = buildNearbyEvent(token, {
    uri,
    pubHex: id.pubHex,
    privHex: id.privHex || null,
    name: nostrProfile?.name || "",
    picture: nostrProfile?.picture || "",
    network: appWallet?.info?.network || "mutinynet",
  });
  nearbyRecv = {
    mode: "sound",
    token,
    ephemeralKey: built.ephemeralKey,
    lastUri: uri,
    playTimer: null,
    expiryTimer: null,
    audioCtx,
    stopped: false,
  };
  setNearbyRecvBtnState("recv-nearby-btn", true, RECV_SOUND_IDLE, RECV_SOUND_ACTIVE);
  $("recv-nearby-code-row")?.classList.remove("hidden");
  if ($("recv-nearby-code")) $("recv-nearby-code").textContent = code;
  if ($("recv-nearby-status")) $("recv-nearby-status").textContent = "🔊 Broadcasting encrypted beacon via sound…";
  showRecvFingerprint(id.pubHex);
  $("recv-nearby-box")?.classList.remove("hidden");

  publishNearbyEvent(built.event, getNostrRelays())
    .then((res) => {
      if (!nearbyRecv || nearbyRecv.token !== token) return;
      const accepted = res.filter((r) => r.ok).length;
      if ($("recv-nearby-status")) {
        $("recv-nearby-status").textContent =
          accepted > 0
            ? `🔊 Broadcasting nearby via sound (${accepted}/${res.length} relays, auto-stops in 3m)`
            : "⚠ Could not publish beacon to Nostr relays — check connection";
      }
    })
    .catch(() => {});

  const schedulePlay = (delayMs) => {
    if (!nearbyRecv || nearbyRecv.stopped) return;
    nearbyRecv.playTimer = setTimeout(async () => {
      if (!nearbyRecv || nearbyRecv.stopped || !nearbyRecv.audioCtx) return;
      try { await playAcousticToken(nearbyRecv.token, nearbyRecv.audioCtx); } catch {}
      const jitter = Math.round((Math.random() - 0.5) * 500);
      schedulePlay(2600 + jitter);
    }, delayMs);
  };
  if (audioCtx) {
    playAcousticToken(token, audioCtx).catch(() => {});
    schedulePlay(2600);
  }
  nearbyRecv.expiryTimer = setTimeout(() => {
    if (nearbyRecv?.token === token) {
      stopNearbyBroadcast();
      showToast("Pay Nearby broadcast ended (3m timeout)", 4000);
    }
  }, NEARBY_TTL_SECS * 1000);
}

async function startGeoBroadcast() {
  if (nearbyRecv?.mode === "geo") {
    stopNearbyBroadcast();
    return;
  }
  stopNearbyBroadcast();
  const mySeq = nearbyBroadcastSeq;
  const uri = buildUnifiedReceiveUri();
  if (!uri) {
    showToast("Address not ready yet", 3000);
    return;
  }
  const id = appWallet?.authIdentity || appWallet?.nostrKey;
  if (!id?.pubHex) {
    showToast("Wallet not ready", 3000);
    return;
  }
  const btn = $("recv-geo-btn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Locating…";
  }
  $("recv-nearby-code-row")?.classList.add("hidden");
  if ($("recv-nearby-status")) $("recv-nearby-status").textContent = "📍 Reading your location…";
  showRecvFingerprint(id.pubHex);
  $("recv-nearby-box")?.classList.remove("hidden");

  try {
    const { lat, lon } = await getBrowserLocation();
    if (mySeq !== nearbyBroadcastSeq) return;
    const latestUri = buildUnifiedReceiveUri() || uri;
    const built = buildGeoNearbyEvent({
      lat,
      lon,
      uri: latestUri,
      pubHex: id.pubHex,
      privHex: id.privHex || null,
      name: nostrProfile?.name || "",
      picture: nostrProfile?.picture || "",
      network: appWallet?.info?.network || "mutinynet",
    });
    nearbyRecv = {
      mode: "geo",
      geohash: built.geohash,
      slot: built.slot,
      ephemeralKey: built.ephemeralKey,
      lastUri: latestUri,
      playTimer: null,
      expiryTimer: null,
      audioCtx: null,
      stopped: false,
    };
    setNearbyRecvBtnState("recv-geo-btn", true, RECV_GEO_IDLE, RECV_GEO_ACTIVE);
    if ($("recv-nearby-status")) {
      $("recv-nearby-status").textContent = "⚠ Publishing temporary-key location beacon for nearby senders…";
    }
    publishNearbyEvent(built.event, getNostrRelays())
      .then((res) => {
        if (!nearbyRecv || nearbyRecv.ephemeralKey.pubHex !== built.ephemeralKey.pubHex) return;
        const accepted = res.filter((r) => r.ok).length;
        if ($("recv-nearby-status")) {
          $("recv-nearby-status").textContent =
            accepted > 0
              ? `⚠ Reckless location broadcast active (~1 km, temporary key, ${accepted}/${res.length} relays, auto-stops in 15m)`
              : "⚠ Could not publish beacon to Nostr relays — check connection";
        }
      })
      .catch(() => {});

    nearbyRecv.expiryTimer = setTimeout(() => {
      if (nearbyRecv?.ephemeralKey?.pubHex === built.ephemeralKey.pubHex) {
        stopNearbyBroadcast();
        showToast("Location Nearby broadcast ended (15m timeout)", 4000);
      }
    }, NEARBY_GEO_TTL_SECS * 1000);
  } catch (err) {
    if (mySeq !== nearbyBroadcastSeq) return;
    setNearbyRecvBtnState("recv-geo-btn", false, RECV_GEO_IDLE, RECV_GEO_ACTIVE);
    if ($("recv-nearby-status")) $("recv-nearby-status").textContent = geoErrorText(err);
  }
}

function stopNearbyScan() {
  nearbyScanOpen = false;
  nearbyScanSeq++;
  nearbyGeoInFlight = false;
  stopNearbyListen?.();
  stopNearbyListen = null;
  resetNearbyScanState();
  const geoBtn = $("send-nearby-geo-btn");
  if (geoBtn) {
    geoBtn.disabled = false;
    geoBtn.textContent = "📍 Location";
  }
  $("send-nearby")?.classList.add("hidden");
  if ($("send-nearby-btn")) $("send-nearby-btn").textContent = "📡 Find receiver nearby";
}

function parseBip21Input(raw) {
  const s = String(raw || "").trim();
  if (!/^bitcoin:/i.test(s)) return null;
  const withoutScheme = s.replace(/^bitcoin:/i, "");
  const [l1Addr, queryStr = ""] = withoutScheme.split("?");
  const params = new URLSearchParams(queryStr);
  const ark = params.get("ark") || "";
  const lightning = params.get("lightning") || "";
  const amountBtc = Number(params.get("amount") || 0);
  const amountSats = amountBtc > 0 ? Math.round(amountBtc * 1e8) : 0;
  return { l1Addr: l1Addr.trim(), ark: ark.trim(), lightning: lightning.trim(), amountSats };
}

function detectSendMode(raw, source = sendSource) {
  const bip21 = parseBip21Input(raw);
  if (bip21) {
    if (source === "vault") {
      return bip21.l1Addr
        ? { mode: "vault-l1", target: bip21.l1Addr, amountSats: bip21.amountSats, label: "🏦 Vault Onchain (BIP-21)", cls: "pill best" }
        : { mode: "invalid", target: "", label: "No L1 address in BIP-21", cls: "pill err" };
    }
    if (bip21.ark) {
      return { mode: "ark", target: bip21.ark, amountSats: bip21.amountSats, label: "⚡ BIP-21 → Arkade (0 fee)", cls: "pill ok" };
    }
    if (bip21.lightning) {
      return { mode: "ln", target: bip21.lightning, amountSats: bip21.amountSats, label: "⚡ BIP-21 → Lightning", cls: "pill ok" };
    }
    if (bip21.l1Addr) {
      return { mode: "l1", target: bip21.l1Addr, amountSats: bip21.amountSats, label: "⛓ BIP-21 → Bitcoin L1", cls: "pill best" };
    }
  }
  const a = String(raw || "").trim().toLowerCase().replace(/^lightning:/, "");
  if (!a) return { mode: "none", target: "", label: "Enter address or invoice", cls: "pill muted-pill" };
  if (source === "vault") {
    if (a.startsWith("tb1") || a.startsWith("bc1") || a.startsWith("m") || a.startsWith("n") || a.startsWith("2")) {
      return { mode: "vault-l1", target: String(raw).trim(), label: "🏦 Vault Onchain (0 timelock)", cls: "pill best" };
    }
    if (a.startsWith("lnbc") || a.startsWith("lntb") || a.startsWith("lntbs") || a.startsWith("tark1") || a.startsWith("ark1")) {
      return { mode: "needs-spending", target: String(raw).trim(), label: "⚡ Requires Spending Wallet", cls: "pill best" };
    }
    return { mode: "invalid", target: "", label: "Unknown address", cls: "pill err" };
  }
  if (a.startsWith("lnbc") || a.startsWith("lntb") || a.startsWith("lntbs")) {
    return { mode: "ln", target: a, label: "⚡ Lightning (Boltz swap)", cls: "pill ok" };
  }
  if (a.startsWith("tark1") || a.startsWith("ark1")) {
    return { mode: "ark", target: String(raw).trim(), label: "⚡ Instant Arkade (0 fee)", cls: "pill ok" };
  }
  if (a.startsWith("tb1") || a.startsWith("bc1") || a.startsWith("m") || a.startsWith("n") || a.startsWith("2")) {
    return { mode: "l1", target: String(raw).trim(), label: "⛓ Bitcoin Onchain (L1)", cls: "pill best" };
  }
  return { mode: "invalid", target: "", label: "Unknown address", cls: "pill err" };
}

function getSendAmountSats() {
  const raw = Number($("send-sats-input")?.value || 0);
  if (sendSource === "stable") {
    const sp = spots[activeCurrency] || spots.USD || 60000;
    return sp > 0 && raw > 0 ? Math.round((raw / sp) * 1e8) : 0;
  }
  return Math.floor(raw);
}

function updateSendUi() {
  const raw = $("send-addr-input").value;
  const info = detectSendMode(raw);
  const pill = $("send-mode-pill");
  const satsInp = $("send-sats-input");
  const sp = spots[activeCurrency] || spots.USD || 0;
  const isStable = sendSource === "stable";

  if (info.mode === "ln" && appWallet) {
    try {
      const dec = appWallet.decodeLightningInvoice(info.target || raw);
      if (dec.amountSats > 0) {
        satsInp.value =
          isStable && sp > 0 ? ((dec.amountSats / 1e8) * sp).toFixed(2) : dec.amountSats;
        satsInp.readOnly = true;
      } else {
        satsInp.readOnly = false;
      }
    } catch {
      satsInp.readOnly = false;
    }
  } else {
    satsInp.readOnly = false;
    if (info.amountSats > 0 && !satsInp.value) {
      satsInp.value =
        isStable && sp > 0 ? ((info.amountSats / 1e8) * sp).toFixed(2) : info.amountSats;
    }
  }

  pill.textContent = info.label;
  pill.className = info.cls;
  renderSendFromChoice();
  const sats = getSendAmountSats();
  const rawAmt = Number(satsInp.value || 0);
  if (isStable) {
    $("send-fiat-est").textContent = sats > 0 ? `≈ ${sats.toLocaleString()} sats` : "";
  } else {
    $("send-fiat-est").textContent =
      sats > 0 && sp > 0 ? `≈ ${fmtFiat((sats / 1e8) * sp, activeCurrency)}` : "";
  }

  // Live source-aware availability + one-click top-up hints from Vault / Spending / USD backed by BTC
  const bar = $("send-avail-bar");
  if (!bar) return;
  const parts = [];
  if (info.mode === "needs-spending") {
    bar.className = "roll-hint";
    parts.push(
      `⚡ Lightning &amp; Arkade payments send from <strong>Spending</strong> (Available: <strong>${lastAvailSats.toLocaleString()} sats</strong>) ` +
        `<button class="link-btn warn" data-send-action="switch-spending">Switch to Spending →</button>`
    );
    if (lastVaultSats > 0) {
      parts.push(
        `Vault (L1): ${lastVaultSats.toLocaleString()} sats <button class="link-btn" data-send-action="vault-to-spending">Move to Spending →</button>`
      );
    }
    if (lastPeggedSats > 0) {
      parts.push(
        `${activeCurrency} backed by BTC: ≈ ${lastPeggedSats.toLocaleString()} sats <button class="link-btn" data-send-action="open-positions">Release to sats →</button>`
      );
    }
    bar.innerHTML = parts.join("<br/>");
  } else if (sendSource === "stable") {
    const sendable = fiatSendable();
    const short = rawAmt > sendable + 0.005;
    bar.className = short ? "roll-hint" : "roll-hint good";
    parts.push(
      `🛡 Available: <strong>${fmtFiat(sendable, activeCurrency)}</strong> ${activeCurrency} backed by BTC` +
        (short ? ` <span class="accent-red">(need ${fmtFiat(rawAmt - sendable, activeCurrency)} more)</span>` : "")
    );
    parts.push(
      `<span class="muted">The balance goes down by exactly what you send${info.mode === "ln" ? ", swap fee included" : ""}.</span>`
    );
    let previewAmt = rawAmt;
    if (info.mode === "ln" && sats > 0 && sp > 0) {
      loadLnFees();
      previewAmt = Math.round((lnLeaving(sats) / 1e8) * sp * 100) / 100;
    }
    const preview = fiatSendPreview(previewAmt, { margin: info.mode === "ln" ? lnMargin(previewAmt) : 0 });
    if (preview) parts.push(preview);
    bar.innerHTML = parts.join("<br/>");
  } else if (sendSource === "vault") {
    const short = sats > lastVaultSats;
    bar.className = short ? "roll-hint" : "roll-hint good";
    parts.push(
      `🏦 Available in <strong>Bitcoin Vault (L1)</strong>: <strong>${lastVaultSats.toLocaleString()} sats</strong>` +
        (short ? ` <span class="accent-red">(need ${(sats - lastVaultSats).toLocaleString()} more sats)</span>` : "")
    );
    if ((short || lastVaultSats === 0) && lastAvailSats > 0) {
      parts.push(
        `Spending (Arkade) has <strong>${lastAvailSats.toLocaleString()} sats</strong> — <button class="link-btn warn" data-send-action="spending-to-vault">Move to Vault</button> or <button class="link-btn" data-send-action="switch-spending">Send from Spending</button>`
      );
    }
    if ((short || lastVaultSats === 0) && lastPeggedSats > 0) {
      parts.push(
        `${activeCurrency} backed by BTC has <strong>≈ ${lastPeggedSats.toLocaleString()} sats</strong> — <button class="link-btn" data-send-action="open-positions">Close position first</button>`
      );
    }
    bar.innerHTML = parts.join("<br/>");
  } else {
    const short = sats > lastAvailSats;
    bar.className = short ? "roll-hint" : "roll-hint good";
    parts.push(
      `⚡ Available in <strong>Spending</strong>: <strong>${lastAvailSats.toLocaleString()} sats</strong>` +
        (short ? ` <span class="accent-red">(need ${(sats - lastAvailSats).toLocaleString()} more sats)</span>` : "")
    );
    if ((short || lastAvailSats === 0) && lastVaultSats > 0) {
      parts.push(
        `Vault (L1) has <strong>${lastVaultSats.toLocaleString()} sats</strong> — <button class="link-btn warn" data-send-action="vault-to-spending">Move from Vault first →</button>`
      );
    }
    if ((short || lastAvailSats === 0) && lastPeggedSats > 0) {
      parts.push(
        `${activeCurrency} backed by BTC has <strong>≈ ${lastPeggedSats.toLocaleString()} sats</strong> — <button class="link-btn warn" data-send-action="open-positions">Release ${activeCurrency} backed by BTC to sats →</button>`
      );
    }
    bar.innerHTML = parts.join("<br/>");
  }

  bar.querySelectorAll("[data-send-action]").forEach((btn) => {
    btn.onclick = () => {
      const act = btn.getAttribute("data-send-action");
      if (act === "switch-spending") {
        sendSource = "spending";
        $("send-heading").textContent = "Send from Spending";
        $("send-addr-label").innerHTML =
          "Recipient (<code>bitcoin:…</code> BIP-21, <code>lntbs…</code> Lightning, <code>tark1…</code> instant, or <code>tb1…</code> L1)";
        updateSendUi();
      } else if (act === "vault-to-spending") {
        $("btn-vault-up")?.click();
      } else if (act === "spending-to-vault") {
        $("btn-vault-down")?.click();
      } else if (act === "open-positions") {
        $("send-panel").classList.add("hidden");
        if ($("positions-body")?.classList.contains("hidden")) {
          document.querySelector('[data-collapse="positions-body"]')?.click();
        }
        showPositionGroup("pos-group-fiat");
      }
    };
  });
}

let lnInfoLoaded = false;
let activeLnUnsub = null;

async function loadLightningFeeHint() {
  if (lnInfoLoaded || !appWallet) return;
  lnInfoLoaded = true;
  const hint = $("ln-fee-hint");
  if (!hint) return;
  hint.textContent = "· loading Boltz fees…";
  const info = await appWallet.getLightningInfo();
  if (info.available && info.fees) {
    const revPct = info.fees.reverse?.percentage ?? info.fees.percentage;
    const min = info.limits?.min;
    const max = info.limits?.max;
    const parts = [];
    if (revPct !== undefined) parts.push(`${revPct}% fee`);
    if (min && max) parts.push(`${Number(min).toLocaleString()}–${Number(max).toLocaleString()} sats`);
    hint.textContent = parts.length ? `· ${parts.join(" · ")}` : "";
  } else {
    hint.textContent = "· Boltz Mutinynet offline";
    lnInfoLoaded = false;
  }
}

const LS_SHOW_ROLLS = "p2pfiat_show_rolls";
let lastHistory = [];

function escapeHtml(v) {
  return String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** Live spot per currency with the time it was read, for pricing transactions as they happen. */
const spotQuotes = {};
function noteSpot(cur, price) {
  const v = Number(price);
  if (!(v > 0)) return;
  liveSpot.recordLp({ currency: cur, price: v });
  applyLiveSpot(cur);
}

/** Spot from the public feeds, only used to price a transaction (not shown as the spot). */
async function fetchPublicQuote(cur) {
  const res = await fetchSpotReadings(cur, {
    browserOnly: true,
    timeoutMs: GUARD_SOURCE_TIMEOUT_MS,
  });
  if (res.price > 0) spotQuotes[cur] = { price: res.price, at: Date.now() };
}

/** Store the current price with transactions that just happened, then redraw. */
async function priceRecentTxs() {
  if (!needsPrice(loadActivity(), lastHistory)) return;
  await Promise.all(
    ["USD", "EUR"]
      .filter((c) => !spotQuotes[c] || Date.now() - spotQuotes[c].at > 60_000)
      .map((c) => fetchPublicQuote(c).catch(() => {}))
  );
  const log = loadActivity();
  if (stampPrices(log, lastHistory, spotQuotes)) {
    saveActivity(log);
    renderHistory(lastHistory);
  }
}

function isMainnetNet() {
  const net = String(appWallet?.info?.network || getArkServerConfig().network || "mutinynet").toLowerCase();
  return net === "bitcoin" || net === "mainnet";
}

function txLinkHtml(txid, label, { l1 = false } = {}) {
  if (!/^[0-9a-f]{64}$/i.test(String(txid || ""))) return "";
  const base = l1
    ? isMainnetNet() ? "https://mempool.space/tx/" : "https://mutinynet.com/tx/"
    : isMainnetNet() ? "https://arkade.space/tx/" : "https://explorer.mutinynet.arkade.sh/tx/";
  return `<a class="tx-link" href="${base}${txid}" target="_blank" rel="noopener noreferrer" title="${l1 ? "View on Bitcoin Explorer" : "View on Arkade Explorer"}">${label} ↗</a>`;
}

function fmtTxWhen(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { day: "numeric", month: "short" })} ${time}`;
}

function fmtAgo(secs) {
  if (secs < 3600) return `${Math.max(1, Math.round(secs / 60))}m`;
  if (secs < 86_400) return `${Math.round(secs / 3600)}h`;
  return `${Math.round(secs / 86_400)}d`;
}

function activityLabel(entry, isRecv) {
  const cur = entry?.currency || "USD";
  const isLong = entry?.side === "long";
  if (entry?.kind === "open") return { text: isLong ? "🚀 sats → 2× Long BTC" : `⇄ sats → ${cur}`, cls: "accent-green" };
  if (entry?.kind === "roll") {
    return { text: `↻ Rolled ${isLong ? "2× Long BTC" : cur}${entry.roll ? ` #${entry.roll}` : ""}`, cls: "accent-green" };
  }
  if (entry?.kind === "close") return { text: isLong ? "🚀 2× Long BTC → sats" : `⇄ ${cur} → sats`, cls: "accent-green" };
  return isRecv ? { text: "↓ Received", cls: "accent-green" } : { text: "↑ Sent", cls: "" };
}

function renderHistory(txs) {
  lastHistory = Array.isArray(txs) ? txs : [];
  const showRolls = localStorage.getItem(LS_SHOW_ROLLS) === "1";
  const { rows, rollCount } = buildActivityRows({ txs: lastHistory, log: loadActivity(), showRolls, limit: 50 });
  $("show-rolls").checked = showRolls;
  $("show-rolls-label").textContent = rollCount > 0 ? `Show rolls (${rollCount})` : "Show rolls";
  $("tx-count").textContent = `${rows.length} recent`;
  const box = $("tx-list");
  if (rows.length === 0) {
    box.innerHTML = `<div class="empty">No Arkade transactions yet.</div>`;
    return;
  }
  const wasOlderOpen = Boolean(box.querySelector(".activity-older")?.open);
  const renderRow = ({ id, tx, entry, at }) => {
    const isRecv = tx ? String(tx.type || "").toUpperCase().includes("RECEIVED") : Number(entry?.paidSats) > 0;
    const amt = tx ? Number(tx.amount || 0) : Number(entry?.paidSats || 0);
    const label = activityLabel(entry, isRecv);
    const px = priceAt(entry, activeCurrency);
    const priceText = px ? `${curSym(px.currency)}${px.price.toLocaleString()}` : "";
    const priceTitle = `Value at the time of the transaction: 1 BTC = ${priceText}`;
    const amountHtml =
      tx || amt > 0
        ? `<strong class="${isRecv ? "accent-green" : ""}">${isRecv ? "+" : "-"}${amt.toLocaleString()} sats</strong>` +
          (px ? `<div class="muted" title="${priceTitle}">≈ ${fmtFiat((amt / 1e8) * px.price, px.currency)}</div>` : "")
        : `<strong>${fmtFiat(Number(entry?.notional || 0), entry?.currency || "USD")}</strong>` +
          (px ? `<div class="muted" title="${priceTitle}">at ${priceText}</div>` : "");
    const onL1 = Boolean(tx && !tx.key?.arkTxid && !tx.key?.commitmentTxid);
    const short = `<code>${escapeHtml(id.slice(0, 10))}…</code>`;
    const txidHtml = id ? `<div class="muted">${txLinkHtml(id, short, { l1: onL1 }) || short}</div>` : "";
    const when = fmtTxWhen(at);
    const state = tx ? (tx.settled ? "settled" : "preconfirmed") : amt > 0 ? "yield paid out" : "no sats moved";
    return `
      <div class="tx-row">
        <div>
          <strong class="${label.cls}">${escapeHtml(label.text)}</strong>
          <span class="muted">${state}${when ? ` · ${when}` : ""}</span>
        </div>
        <div style="text-align:right">
          ${amountHtml}
          ${txidHtml}
        </div>
      </div>`;
  };
  const { recent, older } = splitRecentActivityRows(rows, 5);
  const recentHtml = recent.map(renderRow).join("");
  const olderHtml = older.length
    ? `<details class="pos-closed activity-older"${wasOlderOpen ? " open" : ""}>
        <summary>Older activity (${older.length})</summary>
        <div class="positions-list" style="margin-top:8px">${older.map(renderRow).join("")}</div>
      </details>`
    : "";
  box.innerHTML = recentHtml + olderHtml;
}

/** The transactions behind a position: its contract coin, and its close or forced exit. */
function positionTxLinksHtml(p) {
  const rolls = Number(p.rollCount || 0);
  const links = [
    txLinkHtml(p.vtxoTxid, rolls > 0 ? "Latest roll" : "Lock"),
    rolls > 0 ? txLinkHtml(p.prevVtxoTxid, rolls === 1 ? "Lock" : "Previous roll") : "",
    txLinkHtml(p.closeTxid, p.settledOnchain ? "Forced exit" : "Close", p.settledOnchain ? { l1: true } : undefined),
    txLinkHtml(p.disputeBroadcastTxid === p.closeTxid ? null : p.disputeBroadcastTxid, "Forced exit", { l1: true }),
  ].filter(Boolean);
  return links.length ? `<br/>Transactions: ${links.join(" · ")}` : "";
}

// The contract coins on Arkade: { vtxoTxid: { expiresAt, swept, steps } }. Read every 10 minutes, and
// sooner (at most every 30 s) when an open position's coin is not in it yet.
let contractCoins = {};
let contractExpiryAt = 0;
async function refreshContractExpiry() {
  if (!appWallet) return;
  const openList = Object.values(loadPositions()).filter((p) => p.status === "open" && p.vtxoTxid);
  const missing = openList.some((p) => !p.onchain && !contractCoins[p.vtxoTxid]);
  const hasL1 = openList.some((p) => p.onchain || p.l1Exit?.stage === "unrolling");
  if (Date.now() - contractExpiryAt < (missing || hasL1 ? 30_000 : 10 * 60_000)) return;
  contractExpiryAt = Date.now();
  try {
    contractCoins = await appWallet.contractCoins();
    await appWallet.checkOnchainContracts().catch(() => {});
    const updatedOpen = Object.values(loadPositions()).filter((p) => p.status === "open" && p.onchain && p.vtxoTxid);
    await Promise.all(
      updatedOpen.map(async (p) => {
        const csv = await appWallet.getCsvStatus(p.vtxoTxid, ownExitDelaySecs(p)).catch(() => null);
        if (csv) l1CsvCache.set(p.vtxoTxid, csv);
      })
    );
    renderPositions();
    renderStuckTxs();
  } catch {} // next time
}

const EXPIRY_WARN_MS = 2 * 86_400_000;
/** A renewal needs both sides at once: an LP is always there, another user only with the app open. */
const otherSideThere = (p) => (isP2pPosition(p) ? "the other side's app is open too" : "the LP is online");
const otherSide = (p) => (isP2pPosition(p) ? "the other side" : "the LP");

function contractExpiryHtml(p) {
  if (p.onchain) {
    const times = l1CloseTimes(p, l1CsvCache.get(p.vtxoTxid));
    return `<br/><span style="color:var(--accent)">⛓ ${escapeHtml(l1PositionText(p, times, { fmt: fmtTxWhen }))}</span>`;
  }
  const coin = contractCoins[p.vtxoTxid];
  const exiting = autoExitText(p);
  if (exiting && !coin?.swept) return `<br/><span class="accent-red">⚠ ${escapeHtml(exiting)}</span>`;
  if (!coin) return "";
  if (coin.swept) {
    return `<br/><span class="accent-red">⚠ The Arkade operator swept this contract's coin: it cannot be rolled or closed the usual way. You and ${otherSide(p)} can still recover it together, through an Arkade batch${appWallet?.needsPayout(p) ? "" : `; the app does that by itself while it is open and ${otherSideThere(p)}`}.</span>${renewHtml(p, coin)}`;
  }
  const at = coin.expiresAt;
  const keyState = contractKeyState(p);
  if (keyState === "closed") {
    return `<br/><span class="accent-red">⚠ Arkade has a new key and no longer signs for this contract. Nothing is lost: it goes to Bitcoin before ${fmtTxWhen(at.getTime())} and can be closed there. To do that now: ⚡ Emergency / L1, step 1.</span>`;
  }
  const exit = coin.steps ? ` · exit takes ${coin.steps} transaction${coin.steps === 1 ? "" : "s"}` : "";
  const left = at.getTime() - Date.now();
  const when = `${fmtTxWhen(at.getTime())} (${left > 0 ? fmtTimeLeft(Math.floor(left / 1000)) : "expired"})`;
  if (keyState === "old" && left >= EXPIRY_WARN_MS) {
    const until = keyCutoffAt(p);
    return `<br/><span>Arkade has a new key. The app moves this contract to it by itself, while it is open and ${otherSideThere(p)}${until ? `, before ${fmtTxWhen(until * 1000)}` : ""}. The position does not change.</span>${renewHtml(p, coin)}`;
  }
  return left < EXPIRY_WARN_MS
    ? `<br/><span class="accent-red">⚠ Arkade coin expires ${when}. The app renews it while it is open and ${otherSideThere(p)}.${exit}</span>${renewHtml(p, coin)}`
    : `<br/><span title="After this the Arkade operator may sweep the contract coin">Arkade coin valid until ${when}${exit}</span>${renewHtml(p, coin)}`;
}

// Renewing a contract coin for 7 new days (see renew.js). The app does it by itself, while it is
// open, for every position with less than 5 days left, and as soon as it is free (from about a day
// old) when its exit takes many transactions.
const LS_RENEW_TRIES = "p2pfiat_renew_tries"; // { [positionId]: { at, text, early } } of the last failure
function renewTries() {
  try {
    return JSON.parse(localStorage.getItem(LS_RENEW_TRIES) || "{}") || {};
  } catch {
    return {};
  }
}
function noteRenewTry(id, failure, early = false) {
  const tries = renewTries();
  if (failure) tries[id] = { at: Date.now(), text: String(failure).slice(0, 200), early };
  else delete tries[id];
  localStorage.setItem(LS_RENEW_TRIES, JSON.stringify(tries));
}

function renewHtml(p, coin) {
  const left = (coin.expiresAt.getTime() - Date.now()) / 1000;
  const possible = coin.swept || (left > 0 && left < FREE_REFRESH_SECS);
  if (p.status !== "open" || (hasLegacyDisputeLeaf(p) && !coin.swept)) return "";
  const last = renewTries()[p.positionId];
  const lastHtml = last ? `<br/><span class="muted">Last try failed ${fmtTxWhen(last.at)}: ${escapeHtml(plainError(last.text))}</span>` : "";
  if (!possible) {
    // too deep for the watchtower and not free yet: the user may pay the Arkade fee now
    if (p.onchain || !manualAnchorOffer(coin, { lpUserPaid: lpTakesUserPaidAnchor(p) })) return "";
    const fee = Math.ceil(Number(p.totalCollateralSats || 0) * 0.002);
    return (
      ` <button class="link-btn" data-anchor="${p.positionId}" title="Takes the contract coin through the next Arkade batch together with the LP, so that an exit takes one to three steps and your watchtower can protect it. You pay the Arkade fee, about 0.2% of the contract, from Spending. Takes up to a minute; keep this tab open.">Put in a batch now (about ${fee.toLocaleString()} sats)</button>` +
      lastHtml
    );
  }
  return (
    ` <button class="link-btn" data-renew="${p.positionId}" title="Takes the contract coin through an Arkade batch together with ${otherSide(p)}: 7 new days, nothing else changes. Takes up to a minute; keep this tab open.">${coin.swept ? (appWallet?.needsPayout(p) ? "Recover and pay out" : "Recover") : "Renew for 7 days"}</button>` +
    lastHtml
  );
}

/** A swept contract that Arkade cannot handle any more: paid out at the price of now. */
async function recoverPayoutNow(id) {
  const p = loadPositions()[id];
  const cur = (p.currency || "USD").toUpperCase();
  if (!confirm(`This closes the position: your share is paid to your Spending wallet at the BTC/${cur} price of now. Go on?`)) return;
  const spot = spots[cur] || p?.openSpotPrice || p?.openSpotUsd || 60_000;
  const estSats = p ? estimatePositionSats(p, spot) : 0;
  const pNotional = Number(p?.notional ?? p?.notionalUsd ?? 0);
  const pendingId =
    estSats > 0
      ? pendingDeltas.add({
          deltas: p?.side === "long" ? { long: -estSats, spending: estSats } : { stable: -pNotional, spending: estSats },
          baseline: currentTierBalances(),
          sticky: false,
        })
      : null;
  renderPendingDeltas();
  showToast(`Recovering ${id}: keep this tab open, it takes up to a minute…`, 6000);
  try {
    const closed = await walletTx.run(`Recovering ${id}`, () => appWallet.recoverPayout(id, { relays: positionLpTarget(p).relays }));
    noteRenewTry(id, null);
    showToast(`⚡ ${id} recovered: ${Number(closed.userPayoutSats).toLocaleString()} sats paid to Spending`, 7000);
  } catch (err) {
    reportCaught(err, "recoverPayoutNow");
    noteRenewTry(id, err?.message || err, Boolean(err?.beforeBatch));
    const unsure = Boolean(loadPositions()[id]?.pendingPayout);
    showToast(`⚠ ${id} not recovered: ${err?.message || err}. ${unsure ? "Checking what Arkade did with it…" : "Nothing changed."}`, 8000);
  }
  contractExpiryAt = 0;
  await refreshContractExpiry();
  await refresh();
  pendingDeltas.remove(pendingId);
  renderPendingDeltas();
}

async function renewPositionNow(id, { auto = false, allowPaid = false, userPays = false, reason = "renew" } = {}) {
  if (contractCoins[loadPositions()[id]?.vtxoTxid]?.swept && appWallet.needsPayout(loadPositions()[id])) return recoverPayoutNow(id);
  const isBatchAtOpen = reason === "batch-at-open";
  const recovering = Boolean(contractCoins[loadPositions()[id]?.vtxoTxid]?.swept);
  showToast(
    isBatchAtOpen
      ? `Anchoring ${id} in an Arkade batch (${userPays ? "you pay the Arkade fee" : "0 fee for you"})…`
      : `${recovering ? "Recovering the swept contract coin of" : "Renewing"} ${id}: keep this tab open, it takes up to a minute…`,
    6000
  );
  try {
    const p = loadPositions()[id];
    await runWithStatus(
      isBatchAtOpen ? `Anchoring ${id} in batch` : `${recovering ? "Recovering" : "Renewing"} ${id}`,
      (onStatus) => appWallet.renewPosition(id, { relays: positionLpTarget(p).relays, allowPaid, userPays, onStatus }),
      { card: id }
    );
    noteRenewTry(id, null);
    showToast(
      isBatchAtOpen
        ? `⚡ ${id} anchored in Arkade batch (7-day unilateral exit)`
        : recovering
          ? `⚡ ${id} recovered: a new contract coin for 7 days`
          : `⚡ ${id} renewed for 7 days`,
      6000
    );
  } catch (err) {
    reportCaught(err, "renewPositionNow");
    if (await settleGonePosition(id, err)) return;
    if (isTransientRenewRelayError(err)) {
      if (auto) {
        console.warn(`[renew] ${id} deferred (no Nostr relay):`, err?.message || err);
        return;
      }
      showToast(
        `⚠ ${id} not renewed: ${err?.message || err}. The position is unchanged — check your connection and try again.`,
        8000
      );
    } else {
      noteRenewTry(id, err?.message || err, Boolean(err?.beforeBatch));
      const unsure = Boolean(loadPositions()[id]?.pendingRenew);
      if (isBatchAtOpen && !unsure) {
        console.warn(`[batch-at-open] ${id} deferred:`, err?.message || err);
        showToast(`⚠ ${id} stays preconfirmed for now (will retry batching): ${err?.message || err}`, 6000);
      } else {
        showToast(
          `⚠ ${id} not renewed: ${err?.message || err}. ${unsure ? "Checking what Arkade did with it…" : "The position is unchanged."}`,
          8000
        );
      }
    }
  }
  contractExpiryAt = 0;
  await refreshContractExpiry();
  await refresh();
}

let renewInFlight = false;
/** True when the LP of `p` said in its last health answer that it pays the batch-at-open fee. */
function lpSponsorsBatchAtOpen(p) {
  const t = positionLpTarget(p);
  const want = [t.pubkey, t.url].filter(Boolean).map((k) => String(k).toLowerCase());
  for (const [key, entry] of lastLpHealthOk) {
    if (want.includes(String(key).toLowerCase())) return entry?.health?.batchAtOpen === true;
  }
  return false;
}

/** True when the LP of `p` takes a user's own coin for the Arkade fee of anchoring (next batch). */
function lpTakesUserPaidAnchor(p) {
  const t = positionLpTarget(p);
  const want = [t.pubkey, t.url].filter(Boolean).map((k) => String(k).toLowerCase());
  for (const [key, entry] of lastLpHealthOk) {
    if (want.includes(String(key).toLowerCase())) return lpOpenModes(entry?.health).includes("next-batch") && Array.isArray(entry?.health?.openModes);
  }
  return false;
}

/**
 * True when the app may pay to anchor the contract coin of `p` for its watchtower: there is one that
 * takes this position, and Spending holds more than the Arkade fee (0.2% of the coins it takes).
 */
function payToProtect(p) {
  return autoPaidAnchorEnabled() && Boolean(getWatchtowerPubkey()) && watchtowerCanProtect(p) && lastAvailSats > Math.ceil(Number(p.totalCollateralSats) * 0.0025);
}

/** The watchtower has this position, but an exit of its coin takes more steps than it can pay for. */
function notProtectedYetHtml(p) {
  const coin = contractCoins[p.vtxoTxid];
  const soon = Boolean(anchorPlanFor(p)) || renewDue(coin.expiresAt, coin.steps);
  const byHand = !soon && manualAnchorOffer(coin, { lpUserPaid: lpTakesUserPaidAnchor(p) });
  return (
    `<span class="accent-red" title="An exit of this coin takes ${coin.steps} Bitcoin transactions; the watchtower can pay for about ${WATCHTOWER_MAX_STEPS}. A coin from a fresh Arkade batch takes one to three.">⏳ Not protected yet (${coin.steps} exit steps)</span> ` +
    `<span class="muted">${soon ? "The app puts the coin in an Arkade batch; keep it open while the LP is online." : byHand ? "The app puts the coin in an Arkade batch once that is free. To do it now and pay the fee, use the button at the Arkade coin line." : "The app puts the coin in an Arkade batch once that is free, within about a day. Open the app again then."}</span>`
  );
}

/** When and how the contract coin of `p` is anchored in a batch now (see open-modes.js), or null. */
function anchorPlanFor(p) {
  return anchorNow(p, contractCoins[p.vtxoTxid], {
    lpSponsors: lpSponsorsBatchAtOpen(p),
    lpUserPaid: lpTakesUserPaidAnchor(p),
    protect: payToProtect(p),
  });
}

function scheduleBatchAtOpen(pos) {
  if (!pos?.positionId || !appWallet || hasLegacyDisputeLeaf(pos)) return;
  // a strict open's coin is born in a batch: there is nothing to anchor
  if (pos.openMode === "strict" || contractCoins[pos.vtxoTxid]?.isPreconfirmed === false) return;
  const userPays = pos.openMode === "next-batch" && !lpSponsorsBatchAtOpen(pos) && lpTakesUserPaidAnchor(pos);
  if (!lpSponsorsBatchAtOpen(pos) && !userPays) return;
  const id = pos.positionId;
  setTimeout(() => {
    if (!appWallet || renewInFlight || walletTx.busy()) return;
    const cur = loadPositions()[id];
    if (!cur || cur.status !== "open" || cur.pendingDispute || cur.onchain) return;
    renewInFlight = true;
    renewPositionNow(id, { auto: true, allowPaid: true, userPays, reason: "batch-at-open" })
      .catch(() => {})
      .finally(() => {
        renewInFlight = false;
      });
  }, 1500);
}

/** What Arkade asks to renew the contract coin of `p` now. */
function renewFeeSatsOf(p, coin) {
  try {
    return estimateRenewIntentFeeSats(appWallet?.info, coin, [], [{ scriptHex: p.contractPkScriptHex, amount: Number(p.totalCollateralSats) }]);
  } catch {
    return Infinity;
  }
}

/**
 * The other side of a P2P position asks this app to renew its coin now: only this app can start that.
 * It does when that is free and useful, as it would by itself a little later.
 */
async function onRenewWanted(id) {
  const no = (why) => ({ ok: false, why });
  if (renewInFlight || walletTx.busy()) return no("the other side's app is busy; it is asked again later");
  if (!contractCoins[loadPositions()[id]?.vtxoTxid]) {
    contractExpiryAt = 0;
    await refreshContractExpiry();
  }
  const p = loadPositions()[id];
  const coin = contractCoins[p?.vtxoTxid];
  if (!coin) return no("the other side's app does not see the contract coin on Arkade");
  if (coin.swept && appWallet.needsPayout(p)) return no("this contract can only be paid out, which closes the position");
  if (!coin.swept && exitUnderway(p)) return no("the coin is being moved to Bitcoin");
  if (!renewalKind(p, { wanted: true })) return no("the coin does not need it yet, or cannot be renewed any more");
  const tries = renewTries();
  // the last try failed because this very side could not be reached: it can now
  if (tries[id]?.early && Date.now() - tries[id].at > 60_000) delete tries[id];
  if (!mayRetryRenew(tries, id)) return no("a renewal failed a short while ago; the app tries again within half an hour");
  if (renewInFlight || walletTx.busy()) return no("the other side's app is busy; it is asked again later");
  renewInFlight = true;
  renewPositionNow(id, { auto: true, reason: coin.swept ? "recover" : "renew" })
    .catch(() => {})
    .finally(() => (renewInFlight = false));
  return { ok: true };
}

/** What the app does now by itself with the contract coin of `p` (see autoRenewal). */
function renewalKind(p, { wanted = false } = {}) {
  const coin = contractCoins[p.vtxoTxid];
  return autoRenewal(p, coin, {
    payoutOnly: Boolean(coin?.swept) && appWallet.needsPayout(p),
    legacy: hasLegacyDisputeLeaf(p),
    anchored: !coin?.swept && Boolean(anchorPlanFor(p)),
    keyState: contractKeyState(p),
    free: Boolean(coin?.coin) && renewFeeSatsOf(p, coin.coin) === 0,
    wanted,
  });
}

async function checkRenewals() {
  if (!appWallet || renewInFlight || walletTx.busy()) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const tries = renewTries();
  // A swept coin is recovered here too: free, and nothing about the position changes.
  const due = Object.values(loadPositions())
    .filter((p) => mayRetryRenew(tries, p.positionId) && renewalKind(p))
    // one that keeps failing must not hold up the others: the longest untried first, then by expiry
    .sort(
      (a, b) =>
        (tries[a.positionId]?.at || 0) - (tries[b.positionId]?.at || 0) ||
        contractCoins[a.vtxoTxid].expiresAt - contractCoins[b.vtxoTxid].expiresAt
    )[0];
  if (!due) return;
  renewInFlight = true;
  try {
    const target = positionLpTarget(due);
    if (target.preferNip17 || (!target.url && target.pubkey)) {
      const openRelays = await appWallet.ensureNip17Connected(target.relays).catch(() => 0);
      if (openRelays === 0) {
        console.warn(`[renew] ${due.positionId} deferred: no Nostr relay connected yet`);
        return;
      }
    }
    const anchor = renewalKind(due) === "recover" ? null : anchorPlanFor(due);
    await renewPositionNow(due.positionId, {
      auto: true,
      allowPaid: Boolean(anchor?.allowPaid),
      userPays: Boolean(anchor?.userPays),
      reason: anchor ? anchor.reason : renewalKind(due),
    }); // one at a time: others may want the wallet too
  } finally {
    renewInFlight = false;
  }
}

// ---- A contract coin that is not renewed in time goes onchain by itself (see auto-unroll.js)

/** What the user reads about the app's own exit of the coin of `p`, or "". */
function autoExitText(p) {
  const e = autoExitOf(p);
  const late = e?.late ? lateExitText(e.state, e) : "";
  if (late) return late;
  const sats = (n) => Number(n || 0).toLocaleString();
  switch (e?.state) {
    case "unrolling":
    case "retry":
      return `This contract's coin was not renewed in time, so the app is moving it to Bitcoin (${Number(e.steps || 0)} transaction${Number(e.steps || 0) === 1 ? "" : "s"} so far). Keep the app open. The position itself does not change.`;
    case "funding":
      return "This contract's coin must go to Bitcoin before it expires. The app is moving sats from Spending to your Bitcoin Vault to pay the network fees. Keep the app open.";
    case "no_funds":
      return `This contract's coin must go to Bitcoin before it expires, and the network fees cannot be paid from Spending. Send about ${sats(e.needSats)} sats onchain to your Bitcoin Vault: ${e.address}`;
    case "too_costly":
      return `This contract's coin expires soon. Moving it to Bitcoin costs about ${sats(e.costSats)} sats, more than half of your share, so the app does not do that by itself.`;
    case "locked":
      return "This contract's coin expires soon, and a roll or close that the other side did not finish holds it. If that is not finished within about 10 minutes, the app moves the contract to Bitcoin. Keep the app open.";
    case "unsure":
      return "This contract's coin expires soon, but Arkade is offline and an earlier transaction may have spent it already.";
    default:
      return "";
  }
}

async function bringLatePayout(id) {
  const before = loadPositions()[id]?.latePayout?.state;
  renewInFlight = true;
  try {
    const res = await walletTx.run(`Moving the payout of ${id} to Bitcoin`, () => appWallet.latePayoutStep(id));
    if (res.state !== before) showToast(`⛓ ${id}: ${lateExitText(res.state, res)}`, 9000);
  } catch (err) {
    reportCaught(err, "bringLatePayout");
    console.warn(`[auto-exit] payout of ${id}:`, err?.message || err);
  } finally {
    renewInFlight = false;
  }
  renderPositions();
}

/** Once a minute: one step for one position. */
async function checkAutoUnrolls() {
  if (!appWallet || renewInFlight || walletTx.busy()) return;
  if (typeof navigator !== "undefined" && navigator.onLine === false) return;
  const tries = renewTries();
  const due = nextAutoUnroll(
    Object.values(loadPositions()).filter((p) => {
      const coin = contractCoins[p.vtxoTxid];
      return autoUnrollDue(p, {
        expiresAt: coin ? coin.expiresAt.getTime() / 1000 : appWallet.cachedCoinExpiry(p),
        swept: Boolean(coin?.swept),
        watched: watchtowerWillExit(p, getWatchtowerPubkey(), coin?.steps),
        lastTryAt: Number(tries[p.positionId]?.at || 0) / 1000,
        legacy: hasLegacyDisputeLeaf(p),
        noRenewal: contractKeyState(p) === "closed",
      }).due;
    })
  );
  // the payout of a close that the LP finished on Bitcoin: in turn with the others
  const payout = appWallet.latePayoutsDue()[0];
  if (payout && (!due || Number(payout.latePayout.at || 0) <= Number(autoExitOf(due)?.at || 0))) return bringLatePayout(payout.positionId);
  if (!due) return;
  const id = due.positionId;
  const before = autoExitText(due);
  renewInFlight = true; // no renewal of a coin that is leaving
  try {
    const spot = Number(spots[String(due.currency || "USD").toUpperCase()] || due.openSpotPrice || due.openSpotUsd || 0);
    const share = spot > 0 ? estimatePositionSats(due, spot) : 0;
    const res = await walletTx.run(`Moving ${id} to Bitcoin`, () =>
      appWallet.autoUnrollStep(id, { maxCostSats: Math.floor(share * AUTO_UNROLL_MAX_COST) })
    );
    const now = loadPositions()[id];
    if (res.state === "onchain") {
      showToast(`⛓ ${id} is on Bitcoin now${res.late ? ", with the new contract" : ": its coin was not renewed in time. The position itself did not change"}.`, 9000);
      contractExpiryAt = 0;
      await refreshContractExpiry();
    } else if (now && autoExitText(now) && autoExitText(now) !== before) {
      showToast(`⚠ ${id}: ${autoExitText(now)}`, 9000);
    }
  } catch (err) {
    reportCaught(err, "checkAutoUnrolls");
    console.warn(`[auto-exit] ${id}:`, err?.message || err);
  } finally {
    renewInFlight = false;
  }
  renderPositions();
}

// ---- A send from the fiat wallet that still has positions to close or open (see fiat-send.js)

/** Positions a fiat send may use, always-online LPs before P2P peers: expiring within 4h, then lowest yield. */
function fiatSendPositions() {
  const nowSecs = Math.floor(Date.now() / 1000);
  return Object.values(loadPositions())
    .filter((p) => canFundSend(p) && !hasLegacyDisputeLeaf(p))
    .map((p) => {
      const secsLeft = Number(p.lastRolledAt || p.openedAt || nowSecs) + Number(p.termSecs || 86_400) - nowSecs;
      return {
        p,
        p2p: isP2pPosition(p) ? 1 : 0,
        soon: secsLeft <= 4 * 3600 ? 0 : 1,
        secsLeft,
        apr: Number(p.fundingRateBpsPerDay ?? 3),
      };
    })
    .sort((a, b) => a.p2p - b.p2p || a.soon - b.soon || a.apr - b.apr || a.secsLeft - b.secsLeft)
    .map((x) => x.p);
}

/** What a send from the fiat wallet can use, in the active currency (excluding forced exits and longs). */
function fiatSendable() {
  const spot = spots[activeCurrency];
  return fiatSendPositions().reduce((sum, p) => {
    const cur = (p.currency || "USD").toUpperCase();
    const rate = cur === activeCurrency ? 1 : spot > 0 && spots[cur] > 0 ? spot / spots[cur] : 0;
    return sum + Number(p.notional ?? p.notionalUsd ?? 0) * rate;
  }, 0);
}

// Swap fees of a Lightning payment, for the amount that leaves the wallet
let lnFees = null;
let lnFeesAt = 0;
async function loadLnFees() {
  if (Date.now() - lnFeesAt < 5 * 60_000) return lnFees;
  lnFeesAt = Date.now();
  lnFees = (await appWallet.getLightningInfo()).fees?.submarine || null;
  if (lnFees && !$("send-panel").classList.contains("hidden")) updateSendUi();
  return lnFees;
}
const lnLeaving = (sats) =>
  lnFees ? Math.ceil(sats * (1 + Number(lnFees.percentage || 0) / 100)) + Number(lnFees.minerFees || 0) : Math.ceil(sats * 1.01);
const lnMargin = (fiat) => Math.max(0.02, Math.ceil(fiat) / 100);

/** The fiat positions on Bitcoin, in the chosen currency: part of the balance, but it cannot be sent. */
function onBitcoinFiat() {
  const spot = spots[activeCurrency] || 0;
  return Object.values(loadPositions())
    .filter((p) => p?.status === "open" && p.onchain && p.side !== "long")
    .reduce((sum, p) => {
      const cur = (p.currency || "USD").toUpperCase();
      const rate = cur === activeCurrency ? 1 : spots[cur] > 0 ? spot / spots[cur] : 0;
      return sum + (Number(p.notional ?? p.notionalUsd ?? 0) + computeAccruedInterestUsd(p, Date.now())) * rate;
    }, 0);
}

function planSendFromFiat(debit, { first = null, without = new Set(), margin = 0 } = {}) {
  const spot = spots[activeCurrency];
  return planFiatSend({
    positions: fiatSendPositions().filter((p) => !without.has(p.lpPubkey || p.lpPubHex || p.lpUrl)),
    debit,
    currency: activeCurrency,
    rate: (other) => (spot > 0 && spots[other] > 0 ? spot / spots[other] : 0),
    first,
    margin,
    onBitcoin: onBitcoinFiat(),
  });
}

const fiatPositionText = (p) =>
  `${fmtFiat(p.notional ?? p.notionalUsd, p.currency || "USD")} · ${p.lpName || "LP"} · ${fmtYield(Number(p.fundingRateBpsPerDay ?? 3))}`;

/** The list "Take it from": automatic, or a position the user picks. */
function renderSendFromChoice() {
  const wrap = $("send-from-wrap");
  const list = sendSource === "stable" ? fiatSendPositions() : [];
  wrap.classList.toggle("hidden", list.length < 2);
  const select = $("send-from-position");
  const options =
    `<option value="">Automatic (recommended)</option>` +
    list.map((p) => `<option value="${escapeHtml(p.positionId)}">${escapeHtml(fiatPositionText(p))}</option>`).join("");
  if (select.dataset.options === options) return;
  const picked = select.value;
  select.dataset.options = options;
  select.innerHTML = options;
  select.value = list.some((p) => p.positionId === picked) ? picked : "";
}

/** What sending `debit` will do to the positions, in words. */
function fiatSendPreview(debit, { margin = 0 } = {}) {
  if (!(debit > 0)) return "";
  try {
    const plan = planSendFromFiat(debit, { first: $("send-from-position").value || null, margin });
    const map = loadPositions();
    const closes = plan.close.map((x) => escapeHtml(fiatPositionText(map[x.positionId]))).join(" and ");
    const rest = restToOpen(plan, plan.debit);
    const again = rest.length ? coverTarget(plan.from, rest[0])?.offer : null;
    const cost = again ? (coverCostBps(again) * rest.reduce((s, n) => s + n, 0)) / 10_000 : 0;
    return (
      `↻ Releases ${closes}` +
      (rest.length ? `, then locks ${rest.map((n) => fmtFiat(n, plan.from.currency)).join(" + ")} again.` : ".") +
      (again ? ` The other side is then locked for ${Math.round(again.termSecs / 86_400)} days; the opening fee is ${cost < 0.01 ? `less than ${fmtFiat(0.01, plan.from.currency)}` : `about ${fmtFiat(cost, plan.from.currency)}`}.` : "") +
      (rest.length && !again ? ` <span class="accent-red">No LP offer locks the other side for that now, so it cannot be sent this way yet.</span>` : "") +
      (rest.length && lastAvailSats < 100
        ? ` <span class="muted">Spending is empty, so the opening fee can make that up to ${fmtFiat(rest.reduce((s, n) => s + slackOf(n), 0), plan.from.currency)} less.</span>`
        : "")
    );
  } catch (err) {
    reportCaught(err, "fiatSendPreview");
    return `<span class="accent-red">${escapeHtml(err.message)}</span>`;
  }
}

// Offers that just failed to open a renewed position: the next try takes another one, if there is
const coverFailedOffers = new Set();
/**
 * Where the app opens a stable position by itself, or opens `pos` again: the best LP within `limits`, or
 * null (see pickCoverOffer). `dearer`: the best one beyond them, which only the user can accept.
 */
function coverTarget(pos, notional, { offerKey = null, limits = RENEW_COVER_LIMITS, dearer = false } = {}) {
  const offer = (dearer ? pickDearerOffer : pickCoverOffer)(
    orderBook.getOffers({ pair: `BTC-${(pos.currency || "USD").toUpperCase()}`, side: "short", notionalFiat: notional }),
    { pos, approved: getEffectiveNostraclePool(), offerKey, limits, failed: coverFailedOffers, keyOf: offerKeyOf }
  );
  return (
    offer && {
      ...offerTarget(offer),
      lpName: "", // as above
      termSecs: Number(offer.termSecs || 86_400),
      longLock: offer.longLock === true,
      limits: dearer ? agreedCoverLimits(offer) : limitsFor(offer, limits),
      dearer,
      offer,
      acceptOracles: false,
    }
  );
}

/**
 * The same, but just after the app starts the offers and their proof of funds are not in yet: up to
 * 12 s, or 3 s when there is a dearer one, as offers come in together.
 */
async function awaitCoverTarget(pos, notional, opts = {}) {
  for (let i = 0; ; i++) {
    const target = coverTarget(pos, notional, opts);
    if (target || i >= 24 || (i >= 6 && coverTarget(pos, notional, { ...opts, dearer: true }))) return target;
    await new Promise((r) => setTimeout(r, 500));
  }
}

const dearerText = (offer, amount, cur, limits) => dearerCoverText({ offer, amount, limits, fmt: (v) => fmtFiat(v, cur), rate: fmtYield });

/**
 * Before the user's own try to open again what was closed for a renewal: when all offers cost more than
 * was agreed, the user sees the best one first. False when they do not want it.
 */
function agreeToDearerCover(record) {
  const { from, parts } = record;
  const limits = from.limits || RENEW_COVER_LIMITS;
  if (loadPositions()[from.positionId]?.status === "open" || coverTarget(from, parts[0], { limits })) return true;
  const target = coverTarget(from, parts[0], { limits, dearer: true });
  if (!target) return true;
  if (!confirm(`Open ${fmtFiat(parts[0], from.currency)} again?\n\n${dearerText(target.offer, parts[0], from.currency, limits)}.\n\nIf you do not take it, this amount stays in bitcoin and the app keeps looking for a better offer.`)) return false;
  saveFiatSend(fiatOwner(), { ...record, from: { ...from, limits: target.limits, offerKey: offerKeyOf(target.offer) } });
  return true;
}

/**
 * The most sats the new position may take, once what the close of `positionId` paid is in Spending.
 * Without that wait it would be opened with whatever little else is there.
 */
async function releasedForCover(positionId) {
  const released = Number(loadPositions()[positionId]?.userPayoutSats);
  if (!(released > 0)) throw new Error("It is not known yet what closing released; trying again later");
  for (let i = 0; i < 12; i++) {
    const sum = (await appWallet.freeCoins()).reduce((s, v) => s + Number(v.value), 0);
    if (sum >= released * 0.99) return coverMaxSats(released);
    await new Promise((r) => setTimeout(r, 1_000));
  }
  throw new Error("The released bitcoin is not in Spending");
}

/** The same for an amount that must be locked now: what was received, or the rest of a payment (`from`). */
function autoLockTarget(from, notional) {
  const target = coverTarget(from, notional);
  if (!target) throw new Error(`No LP offer now that locks the other side for ${fmtFiat(notional, from.currency)} at ${RENEW_COVER_LIMITS.maxFeeBps / 100}% or less`);
  return target;
}

const fiatOwner = () => appWallet?.userKey?.pubHex || null;

/** Marks the error of a step that needs the signature of the other side (see coverProblem). */
function byOtherSide(err) {
  if (arkOnlineState && err && typeof err === "object") err.otherSide = true;
  throw err;
}

/** The wallet as fiat-send.js sees it. `needSats`: what the payment takes. */
function fiatSendWallet(btn, needSats = 0) {
  const owner = fiatOwner();
  return {
    positions: loadPositions,
    confirmClosed: (id) => appWallet.confirmClosedPosition(id),
    save: (record) => {
      saveFiatSend(owner, record);
      renderFiatSendPending();
    },
    // a coin of a position just closed takes a moment to appear
    coins: async () => {
      for (let i = 0; i < 12; i++) {
        const coins = await appWallet.freeCoins();
        if (coins.reduce((sum, v) => sum + Number(v.value), 0) >= needSats) return coins.map(({ txid, vout }) => ({ txid, vout }));
        await new Promise((r) => setTimeout(r, 1_000));
      }
      throw new Error("The released bitcoin is not in Spending yet, or not enough for this payment; nothing was sent");
    },
    close: async (id) => {
      if (btn) btn.textContent = "Releasing the position…";
      const progress = startCloseStatus(id);
      try {
        await runOwnPayoutOp(() => appWallet.closePosition(id, { onStatus: progress.set }), (r) => r?.userPayoutSats).catch(byOtherSide);
        renderFiatSendPending();
      } finally {
        progress.stop();
      }
    },
    open: async ({ notional, minNotional, currency, from, tag }) => {
      if (btn) btn.textContent = `Locking the other ${fmtFiat(notional, currency)}…`;
      const limits = from.limits || RENEW_COVER_LIMITS;
      const target = from.cover ? await awaitCoverTarget(from, notional, { offerKey: from.offerKey, limits }) : (await awaitCoverTarget(from, notional)) || autoLockTarget(from, notional);
      if (!target) {
        const dear = coverTarget(from, notional, { limits, dearer: true });
        throw new Error(dear ? `${dearerText(dear.offer, notional, currency, limits)}. Tap Finish now to decide` : `No live LP offer available to open ${fmtFiat(notional, currency)} again`);
      }
      const maxSats = from.cover ? await releasedForCover(from.positionId) : Infinity;
      const progress = startTxStatus();
      const pos = await appWallet
        .openPosition(notional, target, target.lpName, currency, "short", {
          autoCover: from.autoCover,
          renewLeftPct: from.renewLeftPct,
          fiatSendTag: tag,
          minNotional,
          maxSats,
          onStatus: progress.set,
        })
        .catch((err) => {
          if (from.cover) coverFailedOffers.add(offerKeyOf(target.offer));
          throw err;
        })
        .finally(() => progress.stop());
      scheduleBatchAtOpen(pos);
      return pos;
    },
  };
}

let fiatSendError = "";
function renderFiatSendPending(error) {
  const el = $("fiat-send-pending");
  if (!el) return;
  if (error !== undefined) fiatSendError = plainError(error || "");
  const record = loadFiatSend(fiatOwner());
  const kind = pendingKind(record);
  // while the send itself runs there is nothing to tell; a renewal says why the balance is gone for a moment
  const busy = walletTx.busy();
  const between = Boolean(record?.cover) && loadPositions()[record.from.positionId]?.status !== "open";
  const show = Boolean(kind) && kind !== "running" && (!busy || between);
  el.classList.toggle("hidden", !show);
  if (!show) return;
  const amount = fmtFiat(record.debit, record.currency);
  el.innerHTML = kind === "settle" || kind === "putback"
    ? `⏳ ${record.cover ? `The ${record.term ? "term" : "protection"} of ${fmtFiat(record.parts[0], record.currency)} is being renewed${between ? ": its position is closed, the new one is not open yet. Until then this amount is in bitcoin" : ""}. ${busy ? "Keep the app open." : "The app keeps trying."}` : kind === "settle" && record.debit > 0 ? `${amount} was sent; your ${record.currency} balance is not up to date yet.` : "A position closed for a send that did not happen is not locked again yet."}` +
      (fiatSendError ? ` <span class="muted">${escapeHtml(fiatSendError)}</span>` : "") +
      (busy ? "" : `<br/><button class="link-btn warn" data-fiat-send="retry">Finish now</button> <button class="link-btn" data-fiat-send="drop">Stop trying</button>`)
    : `⚠ A send of ${amount} was interrupted. Check Recent Activity: did the money leave? The app looks too; when it did not, this goes away by itself.` +
      `<br/><button class="link-btn warn" data-fiat-send="paid">Yes, lower my balance</button> <button class="link-btn" data-fiat-send="unpaid">No, keep my balance</button>`;
  el.querySelectorAll("[data-fiat-send]").forEach((b) => {
    b.onclick = () => answerFiatSend(b.getAttribute("data-fiat-send"));
  });
}

async function answerFiatSend(answer) {
  if (walletBusyGuard()) return;
  if (answer === "drop" && !confirm("Stop trying? Your positions and Spending bitcoin stay as they are now.")) return;
  const owner = fiatOwner();
  try {
    await withFiatSendLock(async () => {
      const record = loadFiatSend(owner);
      if (!record) return;
      if (answer === "drop") saveFiatSend(owner, null);
      if (answer === "retry" && record.cover && !agreeToDearerCover(record)) answer = "";
      if (answer === "paid" || answer === "unpaid") {
        saveFiatSend(owner, resolveInterrupted(record, answer === "paid", loadPositions()));
      }
    });
  } catch (err) {
    reportCaught(err, "answerFiatSend");
    return showToast(err.message, 4000);
  }
  renderFiatSendPending(answer ? "" : undefined); // not taken: the reason stays
  if (answer && answer !== "drop") finishFiatSend();
}

let fiatSendInFlight = false;
async function finishFiatSend() {
  const owner = fiatOwner();
  const todo = () => pendingKind(loadFiatSend(owner));
  if (!owner || fiatSendInFlight || walletTx.busy() || !["settle", "putback", "check"].includes(todo())) {
    return renderFiatSendPending();
  }
  fiatSendInFlight = true;
  fiatSendError = ""; // of the try before this one
  let failure = "";
  let done = false;
  try {
    await withFiatSendLock(() =>
      walletTx.run(loadFiatSend(owner)?.cover ? "Finishing a renewal" : "Finishing a send", async () => {
        // read again: another tab may have finished it meanwhile
        let record = loadFiatSend(owner);
        const kind = pendingKind(record);
        if (kind === "putback" || (kind === "check" && (await appWallet.noneSpent(record.coins)))) {
          record = resolveInterrupted(record, false, loadPositions());
          saveFiatSend(owner, record);
        }
        if (record && pendingKind(record) === "settle") await (record.cover ? resumeCover : settleFiatSend)(record, fiatSendWallet());
        done = !loadFiatSend(owner);
      })
    );
  } catch (err) {
    reportCaught(err, "todo");
    failure = err?.message || String(err);
  } finally {
    fiatSendInFlight = false;
  }
  renderFiatSendPending(failure);
  if (done) await refresh();
}

/** Whether the app can close `p` together with the other side, and so renew its protection. */
function canRenewCover(p) {
  return !hasLegacyDisputeLeaf(p) && !p.pendingBlindExit && !p.pendingRenew && !p.pendingClose && !p.pendingPayout && !p.checkpointInFlight && !p.l1Exit?.stage;
}

const coverDuePositions = () =>
  Object.values(loadPositions()).filter((p) => p?.status === "open" && canRenewCover(p) && coverRenewalDue(p, spots[(p.currency || "USD").toUpperCase()]));

/** What the stable positions are worth whose protection should be renewed now, in the chosen currency; 0: none. */
function coverDueFiat() {
  const spot = spots[activeCurrency] || 0;
  return coverDuePositions()
    .reduce((sum, p) => sum + Number(p.notional ?? p.notionalUsd) * (spot / spots[(p.currency || "USD").toUpperCase()]), 0);
}

let coverRenewing = null; // the position a tap is renewing; the cards are drawn again meanwhile
let coverStep = ""; // what its button says
const coverFalls = new Map(); // positionId -> what the app saw and tried since BTC fell (see auto-cover.js)

/** For the card, before the user taps: that every offer now costs more than usual, or "". */
function onlyDearerText(p) {
  const notional = Number(p.notional ?? p.notionalUsd);
  const target = coverTarget(p, notional) ? null : coverTarget(p, notional, { dearer: true });
  return target ? `${dearerText(target.offer, notional, p.currency || "USD")}. You see all of it before you decide.` : "";
}

/** Under the fall on the card: what the app does about it, and what the user can do. */
function coverActionsHtml(p) {
  const id = escapeHtml(p.positionId);
  const state = coverFalls.get(p.positionId);
  const refused = state?.problem?.kind === "refused";
  const off = arkOnlineState && !coverRenewing ? "" : "disabled";
  const text = coverRenewing === p.positionId ? "" : autoCoverText(state, { auto: autoCoverOn(p) }) || onlyDearerText(p);
  return (
    (text ? `<div style="margin-top:6px">${escapeHtml(text)}</div>` : "") +
    `<div class="action-row" style="margin-top:6px;flex-wrap:wrap"><button class="btn primary small" data-renew-cover="${id}" ${off}>${coverRenewing === p.positionId ? coverStep : refused ? "Try again" : "Renew protection"}</button>` +
    (refused
      ? `<button class="btn danger small" data-cover-exit="${id}" ${off} title="Opens ⚡ Emergency with the forced exit through the Nostracles, which you start there">Use the Nostracles…</button>` +
        `<button class="btn secondary small" data-cover-keep="${id}" ${off}>Leave it</button>`
      : "") +
    `</div>`
  );
}

let renewSliding = false; // a slider on a card is being dragged
const termTries = new Map(); // positionId -> { triedAt, problem } of the last try to renew its term

/** The best offer for a new term of `p` that the app takes by itself, or null. */
const termOffer = (p) => coverTarget(p, Number(p.notional ?? p.notionalUsd), { limits: TERM_LIMITS })?.offer || null;

/** On the card: whether and when the app renews this position before its term ends. */
function termRenewHtml(p, nowSecs) {
  const [id, pct] = [escapeHtml(p.positionId), renewLeftOf(p)];
  if (!termEndOf(p)) return "";
  const off = arkOnlineState && !coverRenewing && canRenewCover(p) ? "" : "disabled";
  return `<div class="renew-term">
      <div class="order-line">
        <label class="autoroll-toggle" title="A new term is a new contract: the app closes this position and opens it again at the price of that moment, with the best offer of then. Only when its yield pays the opening fee back and that is at most 2%, and only when the other side signs along. When not, the position stays open and you decide.">
          <input type="checkbox" data-renew-on="${id}" ${pct ? "checked" : ""} />
          <span>Renew before the term ends</span>
        </label>
        ${termRenewalText(p, termTries.get(p.positionId), nowSecs) ? "" : `<button class="link-btn" data-renew-term="${id}" ${off}>${coverRenewing === p.positionId ? coverStep : "Renew now"}</button>`}
      </div>
      ${
        !pct
          ? `<div class="order-note">${NO_RENEWAL_TEXT}</div>`
          : !termOver(p, nowSecs)
            ? `<div class="order-slider">${renewSliderHtml(`data-renew-left="${id}"`, pct)}</div>`
            : ""
      }
    </div>`;
}

/** On the card once it is time: what the app does about it, and what the user can do. */
function termActionsHtml(p, nowSecs) {
  const state = termTries.get(p.positionId);
  const text = termRenewalText(p, state, nowSecs);
  if (!text) return "";
  const id = escapeHtml(p.positionId);
  const off = arkOnlineState && !coverRenewing ? "" : "disabled";
  return (
    `<div class="roll-hint">${termOver(p, nowSecs) || termNeedsUser(state) ? "⚠ " : "↻ "}${escapeHtml(text)}` +
    `<div class="action-row" style="margin-top:6px;flex-wrap:wrap"><button class="btn primary small" data-renew-term="${id}" ${off}>${coverRenewing === p.positionId ? coverStep : state?.problem ? "Try again" : "Renew now"}</button></div></div>`
  );
}

/** The user's choice for one position: renew with this much of the term left, in %, or 0. */
function setRenewLeft(id, pct) {
  const map = loadPositions();
  if (!map[id]) return;
  map[id].renewLeftPct = pct;
  savePositions(map);
  termTries.delete(id);
  renderPositions();
  updateWalletView();
}

/** The switch of one position, or the user's choice to leave it as it is. */
function setAutoCover(id, on) {
  const map = loadPositions();
  if (!map[id]) return;
  map[id].autoCover = Boolean(on);
  savePositions(map);
  coverFalls.delete(id);
  coverLookAt.clear();
  renderPositions();
  updateWalletView();
}

/** The user's tap on "Renew protection", or on "Renew now" for a new `term`. */
async function renewCoverNow(id, btn, { term = false } = {}) {
  if (coverRenewing || walletBusyGuard()) return;
  if (loadFiatSend(fiatOwner())) return showToast("Something else of this wallet is not finished yet (see above the balance)", 5000);
  btn.textContent = "Checking…";
  btn.disabled = true;
  await renewCoverOf(id, { term });
}

/**
 * A new long for position `id` at the price of now (see renew-cover.js). After a tap the user
 * confirms it first; `autoSpot` is the price at which the app starts it by itself. `term`: it is for a
 * new term (see term-renewal.js), with limits and a switch of its own.
 */
async function renewCoverOf(id, { autoSpot = 0, term = false } = {}) {
  const owner = fiatOwner();
  const isOn = (p) => (term ? renewLeftOf(p) > 0 : autoCoverOn(p));
  const usualLimits = term ? TERM_LIMITS : RENEW_COVER_LIMITS;
  const tries = term ? termTries : coverFalls;
  coverRenewing = id;
  coverStep = "Checking…";
  try {
    const p = loadPositions()[id];
    const cur = (p.currency || "USD").toUpperCase();
    const notional = Number(p.notional ?? p.notionalUsd);
    const kept = "Your position stays as it is";
    const spot = autoSpot || (await fetchGuardSpot(cur, p)).spot;
    if (!(spot > 0)) throw new Error(`No live BTC price of your own yet. ${kept}`);
    // before anything moves: the new LP answers with a quote for what will be opened
    coverFailedOffers.clear();
    const quoted = async (value) => {
      const first = (find) =>
        firstQuote({
          find,
          quote: (target) => appWallet.checkedQuote(value, target, cur, "short"),
          keyOf: (target) => offerKeyOf(target.offer),
          failed: coverFailedOffers,
        });
      let failure = new Error(`No LP offers to take the other side now. ${kept}`);
      const usual = await first(() => awaitCoverTarget(p, value, { limits: usualLimits })).catch((err) => {
        if (autoSpot || err?.noIndependentSpot) throw err;
        failure = err;
      });
      if (usual) return usual;
      const dearer = () => coverTarget(p, value, { limits: usualLimits, dearer: true });
      const dear = dearer();
      if (dear && autoSpot) throw Object.assign(new Error(dearerText(dear.offer, value, cur, usualLimits)), { coverDearer: true });
      const found = dear && (await first(async () => dearer()));
      if (!found) throw failure;
      return found;
    };
    let { target, quote } = await quoted(notional);
    const amount = coverAmount({
      notional,
      quote,
      releasedSats: userEquitySats(p, spot, Math.floor(Date.now() / 1000)),
      spendingSats: (await appWallet.freeCoins()).reduce((sum, v) => sum + Number(v.value), 0),
    });
    if (autoSpot && needsAsking(amount, notional)) {
      const err = new Error(`What closing releases now buys about ${fmtFiat(amount, cur)}, not ${fmtFiat(notional, cur)}`);
      throw Object.assign(err, { coverSmaller: true });
    }
    if (amount < MIN_NOTIONAL) throw new Error(`What closing releases is too little to open again. ${kept}`);
    if (amount < notional) ({ target, quote } = await quoted(amount));
    const oneStep = canTopUp(p, target.offer, amount);
    if (autoSpot) {
      if (!isOn(loadPositions()[id])) return; // switched off meanwhile
      if (walletTx.busy()) {
        const state = tries.get(id); // the user goes first; again at the next look
        if (state) tries.set(id, { ...state, triedAt: 0 });
        return;
      }
    } else {
      const text = coverConfirmText({ pos: p, amount, oneStep, term, dearer: target.dearer, offer: target.offer, quote, spot, sym: curSym(cur), fmt: (v) => fmtFiat(v, cur), rate: fmtYield });
      if (!confirm(text)) return;
    }
    coverStep = "Renewing…";
    renderPositions();
    const record = coverRecord(p, {
      amount,
      offerKey: offerKeyOf(target.offer),
      limits: target.dearer ? confirmedCoverLimits(quote, target.offer) : term ? quotedTermLimits(quote, target.offer) : null,
      term,
      autoCover: autoCoverOn(p),
    });
    const smaller = await withFiatSendLock(() =>
      runWithStatus(term ? `Renewing the term of ${id}` : `Renewing the protection of ${id}`, async (onStatus) => {
        // another tab, or a transaction that went first, may have changed it meanwhile
        const now = loadPositions()[id];
        // (a renewal in one transaction keeps the position, and gives it another coin)
        if (now?.status !== "open" || now.vtxoTxid !== p.vtxoTxid || !canRenewCover(now) || loadFiatSend(owner) || (autoSpot && !isOn(now))) {
          throw new Error("This position changed meanwhile");
        }
        // The coin that is released lives as long as the contract's. Renewing it is done while the
        // position still protects, not after the close.
        const coin = contractCoins[now.vtxoTxid];
        if (coin && !outlivesTerm(coin, coinTermSecs(target))) {
          onStatus("Renewing the contract's coin first: it expires too soon for the new term…");
          await appWallet.renewPosition(id, { relays: positionLpTarget(now).relays, onStatus }).catch(byOtherSide);
        }
        const topped =
          oneStep &&
          (await topUpFirst(id, {
            topUp: () => appWallet.topUpPosition(id, { minRateBps: Number(quote.fundingRateBpsPerDay), termSecs: target.termSecs, relays: target.relays, onStatus }),
            positions: loadPositions,
            onRefused: (err) => {
              console.warn(`[cover] ${id}: not in one transaction: ${err.message}`);
              onStatus("The other side did not sign along; closing and opening again in two steps…");
            },
          }));
        return topped ? 0 : renewCover(record, fiatSendWallet());
      })
    );
    coverFalls.delete(id);
    termTries.delete(id);
    const renewed = fmtFiat(amount - smaller, cur);
    showToast(
      term
        ? `${autoSpot ? "The term was ending, so the app renewed it" : "Term renewed"}: the other side of ${renewed} is locked for ${spanText(target.termSecs)}.`
        : `${autoSpot ? "BTC fell 25%, so the app renewed your protection" : "Protection renewed"}: ${renewed} is covered about 50% down from here again.`,
      8000
    );
    await refresh();
  } catch (err) {
    const half = loadFiatSend(owner)?.cover;
    const now = loadPositions()[id];
    const closed = half && now?.status === "closed";
    if (autoSpot && !half && !isOn(now)) return; // switched off meanwhile: nothing to tell
    const problem = coverProblem(err, Date.now(), tries.get(id)?.problem);
    if (!half && now?.status === "open" && !now.checkpointInFlight && (!term || termRenewalDue(now) || termOver(now)) && (autoSpot || problem.unclear || problem.kind === "refused")) {
      const state = tries.get(id) || { firstAt: problem.at, lastAt: problem.at };
      tries.set(id, { ...state, triedAt: problem.at, problem });
      if (autoSpot) {
        console.warn(`[${term ? "term" : "auto-cover"}] ${id}: ${problem.kind}: ${problem.text}`);
        const p = loadPositions()[id];
        if (problem.kind === "refused" && state.problem?.kind !== "refused") {
          showToast(`⚠ The other side did not sign the renewal of ${fmtFiat(p.notional ?? p.notionalUsd, p.currency)}. Your position is still open; see its card for what you can do.`, 9000);
        }
        return;
      }
    }
    reportCaught(err, "renewCoverNow");
    showToast(
      closed
        ? `Closed, but not opened again yet: ${err.message}. The app keeps trying.`
        : half
          ? `The renewal is not finished yet: ${err.message}`
          : err?.code === "CHECKPOINT_IN_FLIGHT"
            ? err.message // half done in one transaction; the app finishes it
            : `Not renewed: ${err.message}`,
      9000
    );
    renderFiatSendPending(half ? err.message : "");
  } finally {
    coverRenewing = null;
    renderPositions();
    updateWalletView();
  }
}

const coverLookAt = new Map(); // currency -> when the app asks its price again
let coverLooking = false;
/** Renew the protection of positions whose switch is on, once BTC stays down 25% (see auto-cover.js). */
async function checkCoverRenewals() {
  const busy = () => coverRenewing || walletTx.busy() || Boolean(loadFiatSend(fiatOwner()));
  if (!appWallet || !arkOnlineState || coverLooking || busy()) return;
  const curOf = (p) => (p.currency || "USD").toUpperCase();
  const mine = (cur) => Object.values(loadPositions()).filter((p) => autoCoverOn(p) && canFundSend(p) && canRenewCover(p) && (!cur || curOf(p) === cur));
  coverLooking = true;
  try {
    for (const cur of new Set(mine().map(curOf))) {
      if (Date.now() < (coverLookAt.get(cur) || 0)) continue;
      const spot = autoCoverSpot(await fetchSpotReadings(cur, { browserOnly: true, timeoutMs: GUARD_SOURCE_TIMEOUT_MS }).catch(() => null));
      if (!spot) continue; // no price of our own: asked again in a minute
      noteSpot(cur, spot);
      const nowMs = Date.now();
      let near = false;
      for (const p of mine(cur)) {
        const state = noteFall(coverFalls.get(p.positionId), p, spot, nowMs);
        if (state) coverFalls.set(p.positionId, state);
        else coverFalls.delete(p.positionId);
        near ||= coverFallPct(p, spot) >= AUTO_COVER.nearPct;
      }
      // a little less than the timer's minute, or every second look would come too early
      coverLookAt.set(cur, nowMs + (near ? AUTO_COVER.nearLookMs : AUTO_COVER.lookMs) - 5_000);
      const next = mine(cur).find((p) => mayAutoCover(coverFalls.get(p.positionId), nowMs));
      if (next && !busy()) return await renewCoverOf(next.positionId, { autoSpot: spot }); // the next one in a minute, at the price of then
    }
  } catch (err) {
    reportCaught(err, "checkCoverRenewals");
  } finally {
    coverLooking = false;
  }
}

/** Renew positions before their term ends, at the moment their user chose (see term-renewal.js). */
async function checkTermRenewals() {
  const busy = () => coverRenewing || walletTx.busy() || Boolean(loadFiatSend(fiatOwner()));
  if (!appWallet || !arkOnlineState || coverLooking || busy()) return;
  const nowMs = Date.now();
  const due = Object.values(loadPositions()).filter(
    (p) => termRenewalDue(p, Math.floor(nowMs / 1000)) && canRenewCover(p) && mayRenewTerm(termTries.get(p.positionId), nowMs)
  );
  const curOf = (p) => (p.currency || "USD").toUpperCase();
  coverLooking = true;
  try {
    for (const cur of new Set(due.map(curOf))) {
      const spot = autoCoverSpot(await fetchSpotReadings(cur, { browserOnly: true, timeoutMs: GUARD_SOURCE_TIMEOUT_MS }).catch(() => null));
      if (busy()) return;
      if (!spot) continue; // no price of our own: again in a minute
      noteSpot(cur, spot);
      // after a fall it is renewed for that reason, which brings a new term too
      const next = due.find((p) => curOf(p) === cur && !(autoCoverOn(p) && coverRenewalDue(p, spot)));
      if (next) return await renewCoverOf(next.positionId, { autoSpot: spot, term: true }); // the others in a minute
    }
  } catch (err) {
    reportCaught(err, "checkTermRenewals");
  } finally {
    coverLooking = false;
  }
}

/** One after the other: side by side, a look at a falling price would keep the other from ever starting. */
async function checkOwnRenewals() {
  await checkCoverRenewals();
  await checkTermRenewals();
}

/** The Nostracles this position committed to when it was opened, with their relay status. */
function positionOraclesHtml(p) {
  const oracles = (p.oracleQuorum?.oracles || []).filter((o) => /^[0-9a-f]{64}$/i.test(String(o?.pubkey || "")));
  if (oracles.length === 0) return "";
  const pool = getEffectiveNostraclePool();
  const threshold = Number(p.oracleQuorum.threshold || 0);
  const states = oracles.map((o) => oracleSeenState(nostracleRep[o.pubkey.toLowerCase()]));
  const items = oracles.map((o, i) => {
    const pk = o.pubkey.toLowerCase();
    const npub = pubkeyHexToNpub(pk);
    const name = escapeHtml(pool.find((x) => x.pubkey === pk)?.name || o.name || shortNpub(npub));
    const { state, ageSecs } = states[i];
    const dot =
      state === "seen"
        ? `<span class="accent-green">●</span>`
        : state === "quiet"
        ? `<span class="accent-red">○</span>`
        : `<span class="muted">?</span>`;
    const last = ageSecs !== null ? `last seen ${fmtAgo(ageSecs)} ago` : "not seen yet";
    const seen = state === "unknown" ? `${last}; not every relay has answered` : last;
    return `${dot} <a class="tx-link" href="${nostrProfileUrl(npub)}" target="_blank" rel="noopener noreferrer" title="${name}: ${seen}">${name} ↗</a>`;
  });
  // quiet only when every relay answered; an unknown oracle never counts as down
  const possible = states.filter((x) => x.state !== "quiet").length;
  const tooFew = possible < threshold;
  return (
    `<br/>Nostracles (${threshold || "?"} of ${oracles.length}): ${items.join(" · ")}` +
    (tooFew ? `<br/><span class="accent-red">⚠ Only ${possible} active on the relays, ${threshold} needed for a forced exit</span>` : "")
  );
}

let autoOnboardInFlight = false;
let resumingSteps = false;
// A roll or close left half done is tried again at most this often (each try waits on the LP)
const CHECKPOINT_RESUME_RETRY_MS = 5 * 60_000;
const checkpointResumeLastAttempt = new Map();

/**
 * Finish rolls and closes whose step 1 reached Arkade but whose last step never reached the LP:
 * until then the contract coin is locked and nothing else (roll, renew, close, exit) can use it.
 */
async function resumeHalfDoneSteps(nowMs) {
  for (const p of positionsToResume(loadPositions(), Math.floor(nowMs / 1000))) {
    const last = checkpointResumeLastAttempt.get(p.positionId) || 0;
    if (nowMs - last < CHECKPOINT_RESUME_RETRY_MS) continue;
    if (walletTx.busy()) return; // the user started something: next check
    checkpointResumeLastAttempt.set(p.positionId, nowMs);
    try {
      const r = await walletTx.run(`Finishing ${p.positionId}`, async () => {
        // Late (past the normal step 2) it is signed only against an independent price. One clock
        // reading decides both whether to fetch that price and whether the wallet asks for it.
        const at = Date.now();
        let nowSpot = null;
        if (at - Number(p.checkpointInFlight.startedAt || 0) * 1000 > STALE_FINISH_AFTER_MS) {
          nowSpot = (await fetchGuardSpot((p.currency || "USD").toUpperCase(), p)).spot;
        }
        return appWallet.resumeCheckpointInFlight(p.positionId, { nowSpot, nowMs: at });
      });
      checkpointResumeLastAttempt.delete(p.positionId);
      if (r === "cleared") {
        finishFiatSend(); // a renewal that was waiting for this close is over, and says so no more
        const what = p.checkpointInFlight.kind === "roll" ? "roll" : "close";
        showToast(`⚠ Your ${what} of ${p.positionId} did not happen: it never reached Arkade. The position is still open.`, 9000);
        await refresh();
      }
      if (r === "final" || r === "finished") {
        const what = p.checkpointInFlight.kind === "roll" ? "roll" : "close";
        showToast(`✓ Finished the ${what} of ${p.positionId} that was left half done`, 6000);
        await refresh();
        finishFiatSend(); // it may be the close of a send or a renewal: open again now, not a minute later
      }
    } catch (err) {
      // a price limit doing its job is no bug
      if (err?.code === "STALE_FINISH_REFUSED" || /against the LP since this/.test(String(err?.message || ""))) {
        console.warn(`[resume] ${p.positionId}: ${err.message}`);
      } else {
        reportCaught(err, "resumeHalfDoneSteps");
      }
      renderPositions(); // shows that it has not happened
    }
  }
}

/** Move the coin of an open that did not happen, so the LP's copy of the signature is worthless. */
/** What to say after an open; `pending` when Arkade does not show the contract yet. */
function openedText(pos, side, cur) {
  const amount = fmtFiat(pos.notional ?? pos.notionalUsd, cur);
  if (pos.status === "pending") {
    return `⏳ Not confirmed on Arkade yet: ${side === "long" ? `the 2× Long of ${amount}` : `${amount} ${cur}`} via ${pos.lpName} is not active until it is.`;
  }
  return side === "long" ? `Opened 2× Long BTC (${amount} margin) via ${pos.lpName}` : `Locked ${amount} ${cur} via ${pos.lpName}`;
}

let securingCoins = false;
async function secureSignedCoins() {
  if (!appWallet || securingCoins || !arkOnlineState || walletTx.busy() || !appWallet.signedCoinsDue().length) return;
  securingCoins = true;
  try {
    // looked up first: nothing is greyed out when there is nothing to move
    if (!(await appWallet.movableSignedCoins()).length || walletTx.busy()) return;
    const moved = await walletTx.run("Securing your coin", () => appWallet.voidSignedCoins());
    if (!moved) return;
    showToast(
      "A position was not opened. Your coin was moved to a new one, so the signature the LP still has is worthless.",
      9000
    );
    await refresh();
  } catch (err) {
    reportCaught(err, "secureSignedCoins");
  } finally {
    securingCoins = false;
  }
}

// A v6 (blind oracle) forced exit has two phases. Phase 1 locks the coin to a price slot at most
// ~11 min ahead; Phase 2 settles at that slot's price. While the app is open it shows a countdown
// on the position and runs Phase 2 by itself, retrying a few times; "Settle now" tries at once.
const BLIND_AUTO_ATTEMPTS = 5;
const blindSettleState = new Map(); // positionId -> { running, attempts, nextAt }

function blindExitBannerHtml(p) {
  const c = blindExitCountdown(p.pendingBlindExit);
  if (!c) return "";
  const at = new Date(c.slot * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const locked = (p.pendingBlindExit.locks || []).length;
  const mode = p.pendingBlindExit.disputeMode === "ark" ? "on Ark" : "on L1";
  if (p.refusedCloseTxid) {
    return `<div class="autoroll-status warn">
      ⚠ <strong>Bitcoin refuses the closing transaction</strong>, most likely because the network fees rose. The app sends it
      again every few minutes. You can also close at spot with the other side.
      <button class="link-btn" data-blind-settle="${p.positionId}">Try now</button>
    </div>`;
  }
  if (p.pendingBlindExit.disputeMode === "ark" && arkExitClosed(p)) {
    return `<div class="autoroll-status warn">
      ⚠ <strong>Arkade no longer signs for this contract</strong>, so the forced exit settles on Bitcoin, at the price of ${at}.
      Take the contract there first: ⚡ Emergency / L1, step 1.
    </div>`;
  }
  return `<div class="autoroll-status warn" data-blind-banner="${p.positionId}">
      ⏳ <strong>Forced exit ${mode} requested: keep this app open.</strong>
      ${locked} Nostracle${locked === 1 ? "" : "s"} locked the price of ${at}. It settles by itself in
      <strong data-blind-countdown="${p.positionId}">${c.due ? "0:00" : c.label}</strong>.
      <button class="link-btn" data-blind-settle="${p.positionId}" ${c.slotPassed ? "" : "disabled"}>Settle now</button>
    </div>`;
}

async function settleBlindExit(id) {
  const st = blindSettleState.get(id) || { running: false, attempts: 0, nextAt: 0 };
  blindSettleState.set(id, st);
  const pos = loadPositions()[id];
  const pending = pos?.pendingBlindExit;
  if (st.running || !pending || pos.status !== "open" || pos.disputeBroadcastTxid || !appWallet) return;
  st.running = true;
  const btn = document.querySelector(`[data-blind-settle="${id}"]`);
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Settling…";
  }
  const cur = (pos.currency || activeCurrency || "USD").toUpperCase();
  const spot = spots[cur] || spots.USD || null;
  try {
    // asked for on Arkade, but the coin went to Bitcoin since: it settles there
    const onArk = pending.disputeMode === "ark" && !pos.onchain;
    const res =
      onArk
        ? await walletTx.run(`Force closing ${id} on Ark`, () => appWallet.forceOffchainDisputeExit(id, spot))
        : await appWallet.forceDisputeExit(id, spot);
    if (res?.status === "waiting_slot") {
      // A new slot was locked (the old one was never priced): show its countdown.
      st.attempts = 0;
      renderPositions();
      return;
    }
    if (pos.onchain && !res.broadcastTxid) throw new Error(res.broadcastError || "the closing transaction was not sent");
    blindSettleState.delete(id);
    closeRefusedMap.delete(id);
    showToast(
      onArk
        ? `⚡ ${res.signedCount}/${res.totalOracles} Nostracles settled ${id} on Ark: +${Number(res.userPayoutSats || 0).toLocaleString()} sats in Spending BTC`
        : res.broadcastTxid
          ? `⚡ ${res.signedCount}/${res.totalOracles} Nostracles signed ${id}. Broadcast: ${res.broadcastTxid.slice(0, 14)}…`
          : `⚡ ${res.signedCount}/${res.totalOracles} Nostracles signed ${id}: unroll to L1 first to broadcast`,
      8000
    );
    await refresh();
  } catch (e) {
    reportCaught(e, "settleBlindExit");
    if (await settleGonePosition(id, e)) {
      blindSettleState.delete(id);
      return;
    }
    st.attempts += 1;
    st.nextAt = Date.now() + 60_000;
    showToast(
      `Settling the forced exit of ${id} failed (${e.message}). ${st.attempts < BLIND_AUTO_ATTEMPTS ? "Trying again in a minute." : "Press Settle now to try again."}`,
      7500
    );
  } finally {
    st.running = false;
    const b = document.querySelector(`[data-blind-settle="${id}"]`);
    if (b) {
      b.disabled = false;
      b.textContent = "Settle now";
    }
  }
}

function tickBlindExits() {
  if (!document.querySelector("[data-blind-banner]")) return;
  const now = Math.floor(Date.now() / 1000);
  for (const p of Object.values(loadPositions())) {
    if (p?.status !== "open" || !p.pendingBlindExit || p.disputeBroadcastTxid) continue;
    const c = blindExitCountdown(p.pendingBlindExit, now);
    if (!c) continue;
    const st = blindSettleState.get(p.positionId);
    const el = document.querySelector(`[data-blind-countdown="${p.positionId}"]`);
    if (el) el.textContent = c.label;
    const btn = document.querySelector(`[data-blind-settle="${p.positionId}"]`);
    if (btn && c.slotPassed && btn.disabled && !st?.running) btn.disabled = false;
    // Bitcoin refuses it until the delay is over; one it refused after that is sent again by itself
    const noArk = p.pendingBlindExit.disputeMode === "ark" && arkExitClosed(p); // it settles once on Bitcoin
    const waits = noArk || p.refusedCloseTxid || (p.onchain && !l1CsvCache.get(p.vtxoTxid)?.ready);
    if (c.due && !waits && !st?.running && (st?.attempts || 0) < BLIND_AUTO_ATTEMPTS && Date.now() >= (st?.nextAt || 0)) {
      settleBlindExit(p.positionId);
    }
  }
}

function positionLpTarget(p) {
  let offers = [];
  try {
    offers = orderBook.getOffers({});
  } catch {}
  return {
    url: p.lpUrl || (p.lpTransport === "nostr-nip17" ? "" : getLpUrl()),
    pubkey: p.lpPubkey || p.lpPubHex || null,
    preferNip17: p.lpTransport === "nostr-nip17",
    lpName: p.lpName || "LP",
    relays: lpRelaysFromOffers(offers, p.lpPubkey || p.lpPubHex),
  };
}

// The LP of each open position is asked for its health every minute, so the "LP online/offline"
// badge and the Force Exit buttons follow an LP that stops or comes back within a minute.
// Before, the state was only refreshed on load, on actions and on ↻ Check LP.
let lpCheckRunning = false;
async function checkOpenPositionLps() {
  if (lpCheckRunning || !appWallet) return;
  lpCheckRunning = true;
  try {
    const byLp = new Map();
    for (const p of Object.values(loadPositions())) {
      const pk = String(p?.lpPubkey || p?.lpPubHex || "").trim().toLowerCase();
      if (p?.status === "open" && pk && !byLp.has(pk)) byLp.set(pk, p);
    }
    let changed = false;
    await Promise.all(
      [...byLp].map(async ([pk, p]) => {
        let online;
        try {
          await appWallet.fetchLpHealth(positionLpTarget(p));
          online = true;
        } catch (err) {
          // no relay reached from here: leave the LP's state as it was
          if (lpHealthFailureVerdict(err) === "unknown") return;
          online = false;
        }
        if (lpOnlineMap.get(pk)?.online !== online) changed = true;
        lpOnlineMap.set(pk, { online, checkedAt: Date.now() });
      })
    );
    if (changed) renderPositions();
  } finally {
    lpCheckRunning = false;
  }
}

// The price check of a renewal needs a FRESH spot: `spots` is only filled at load and on user actions.
// It must also be INDEPENDENT of the position's LP, else that LP is checked against itself: the median
// of other order-book LPs' /health and public exchange feeds.

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function fetchGuardSpot(cur, p) {
  let offers = [];
  try {
    offers = orderBook.getOffers({});
  } catch {}
  const own = positionLpTarget(p);
  const peers = peerSpotTargets(offers, own);
  const peerJobs = peers.map(async (t) => {
    const health = await withTimeout(appWallet.fetchLpHealth(t), GUARD_SOURCE_TIMEOUT_MS, `${t.lpName} health`);
    return { name: t.lpName, spot: spotFromHealth(health, cur) };
  });
  const [peerSettled, publicRes] = await Promise.all([
    Promise.allSettled(peerJobs),
    fetchSpotReadings(cur, { browserOnly: true, timeoutMs: GUARD_SOURCE_TIMEOUT_MS }).catch(() => null),
  ]);
  const independent = [
    ...peerSettled.filter((s) => s.status === "fulfilled").map((s) => s.value),
    ...(publicRes?.readings || []).map((r) => ({ name: r.name, spot: r.price })),
  ];

  // No independent source: wait for the next retry rather than check the LP against itself.
  const guard = chooseGuardSpot({ independent });
  if (!guard) {
    const lastErr = peerSettled.find((s) => s.status === "rejected")?.reason || null;
    console.warn(`[guard price] ${p.positionId}: no independent ${cur} spot${lastErr?.message ? ` (${lastErr.message})` : ""}`);
    throw new Error(NO_INDEPENDENT_SPOT_TEXT);
  }
  noteSpot(cur, guard.spot);
  return guard;
}

/** A roll or close that was left half done goes on (rolls are of before every long was locked). */
async function checkHalfDoneSteps() {
  if (!appWallet || resumingSteps || walletTx.busy()) return;
  const nowMs = Date.now();
  if (!positionsToResume(loadPositions(), Math.floor(nowMs / 1000)).length) return;
  resumingSteps = true;
  try {
    await resumeHalfDoneSteps(nowMs);
  } finally {
    resumingSteps = false;
  }
}
let autoOnboardFailed = false;
let incomingPollTimer = null;

function setIncomingBanner(html, show = true) {
  const el = $("incoming-banner");
  if (!el) return;
  if (!show) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }
  el.innerHTML = html;
  el.classList.remove("hidden");
  const retryBtn = el.querySelector("[data-retry-onboard]");
  if (retryBtn) {
    retryBtn.onclick = () => {
      autoOnboardFailed = false;
      refresh();
    };
  }
}

async function triggerAutoOnboard(confirmedSats) {
  if (autoOnboardInFlight || !appWallet) return;
  autoOnboardInFlight = true;
  autoOnboardFailed = false;
  syncBoardingPendingDelta(confirmedSats);
  setIncomingBanner(
    `<span>⏳ Incoming Bitcoin deposit (<strong>+${confirmedSats.toLocaleString()} sats</strong>) — finalizing to your wallet…</span>`
  );
  try {
    await appWallet.onboard((ev) => {
      if (ev?.type) {
        setIncomingBanner(
          `<span>⏳ Finalizing Bitcoin deposit (<strong>+${confirmedSats.toLocaleString()} sats</strong>) · ${ev.type}…</span>`
        );
      }
    });
    const toStable =
      isStableAutoReceiveActive() &&
      Boolean(
        resolveIncomingPendingDeltas({
          sats: confirmedSats,
          autoStabilize: true,
          spotPrice: currentSpotForPending(),
        }).stable
      );
    setIncomingBanner("", false);
    autoOnboardInFlight = false;
    if (toStable && triggerStableAutoCheck) {
      autoStabilizeInFlightSats = Math.max(autoStabilizeInFlightSats, confirmedSats);
      pendingDeltas.remove("incoming-boarding");
      renderCachedBalancesToDom();
      triggerStableAutoCheck();
    } else {
      showToast(`+${confirmedSats.toLocaleString()} sats credited to your Available BTC`);
      await refresh();
      if (lastBoardingTotalSats === 0) {
        pendingDeltas.remove("incoming-boarding");
        renderPendingDeltas();
      }
    }
  } catch (e) {
    reportCaught(e, "triggerAutoOnboard");
    autoOnboardFailed = true;
    autoOnboardInFlight = false;
    if (lastBoardingTotalSats > 0) syncBoardingPendingDelta(lastBoardingTotalSats);
    else {
      pendingDeltas.remove("incoming-boarding");
      renderPendingDeltas();
    }
    setIncomingBanner(
      `<span>⚠ Incoming deposit (+${confirmedSats.toLocaleString()} sats) paused: ${e.message}</span> <button class="link-btn warn" data-retry-onboard="1">Retry</button>`
    );
  }
}

let wtAutoSyncBusy = false;
async function autoSyncWatchtower() {
  if (wtAutoSyncBusy || !appWallet) return;
  const wtPub = getWatchtowerPubkey();
  if (!wtPub) return;
  const pending = Object.values(loadPositions()).filter(
    (p) =>
      p.status === "open" &&
      watchtowerCanProtect(p) &&
      watchtowerSyncDue(p, wtPub)
  );
  appWallet.onWatchtowerReply = () => renderPositions();
  if (pending.length === 0) return;
  wtAutoSyncBusy = true;
  try {
    let syncedAny = false;
    for (const p of pending) {
      try {
        await appWallet.registerWithWatchtower(p.positionId, wtPub);
        syncedAny = true;
      } catch {
        // Keep manual Retry link if watchtower/relays are temporarily unreachable
      }
    }
    if (syncedAny) renderPositions();
  } finally {
    wtAutoSyncBusy = false;
  }
}

const lpHealthInFlight = new Map(); // lpKey -> Promise<boolean>
const lastLpHealthOk = new Map(); // lpKey -> { health, atMs }
const LP_HEALTH_FRESH_MS = 10_000;

function applyLpStatusPillUi({ selected, health = null, checking = false } = {}) {
  const pill = $("lp-status");
  if (!pill) return;
  const pk = String(selected?.pubkey || "").trim().toLowerCase();
  const orderBookHasOffer = Boolean(
    pk && orderBook?.getOffers?.().some((o) => String(o?.pubkey || "").toLowerCase() === pk)
  );
  const res = resolveLpStatusPill({
    selected,
    health,
    orderBookHasOffer,
    lpOnlineEntry: pk ? lpOnlineMap.get(pk) : null,
    checking,
    fallbackText:
      orderBook.getOffers().length && !takeableOffers().length
        ? "No offer locks the long side now"
        : noLiveOfferText({ answered: orderBook.relaysAnswered, lastSeen: orderBook.getLastSeenLp() }),
  });
  pill.textContent = res.text;
  pill.className = res.cls;
}

/** True when the selected LP's last health check succeeded and no later check failed. */
function selectedLpAnswered() {
  const sel = getSelectedLp();
  const key = sel?.pubkey || sel?.url;
  const ok = key ? lastLpHealthOk.get(key) : null;
  if (!ok) return false;
  const pk = String(sel?.pubkey || "").trim().toLowerCase();
  const entry = pk ? lpOnlineMap.get(pk) : null;
  return !(entry?.online === false && Number(entry.checkedAt || 0) > ok.atMs);
}

let lpHealthRetryTimer = null;
function scheduleLpHealthRetry() {
  if (lpHealthRetryTimer) return;
  lpHealthRetryTimer = setTimeout(() => {
    lpHealthRetryTimer = null;
    refreshSelectedLpHealth().catch(() => {});
  }, 3_000);
}

async function refreshSelectedLpHealth({ force = false } = {}) {
  if (!appWallet) return false;
  const selected = getSelectedLp();
  if (!selected?.url && !selected?.pubkey) {
    applyLpStatusPillUi({ selected });
    if ($("open-btn")) $("open-btn").disabled = true;
    return false;
  }
  const key = selected.pubkey || selected.url;
  const pk = String(selected.pubkey || "").trim().toLowerCase();
  const cached = lastLpHealthOk.get(key);
  if (!force && cached && Date.now() - cached.atMs < LP_HEALTH_FRESH_MS) {
    applyLpStatusPillUi({ selected, health: cached.health, checking: false });
    if ($("open-btn")) $("open-btn").disabled = !arkOnlineState;
    return true;
  }
  if (lpHealthInFlight.has(key)) return lpHealthInFlight.get(key);

  applyLpStatusPillUi({ selected, health: cached?.health || null, checking: true });
  // The order book may pick another LP while this check runs (e.g. the fallback LP before the
  // first offers arrive): then its result must not overwrite the new LP's status.
  const stillSelected = () => {
    const now = getSelectedLp();
    return (now?.pubkey || now?.url) === key;
  };

  const task = (async () => {
    let lpOk = false;
    try {
      const health = await appWallet.fetchLpHealth(selected);
      lastLpHealthOk.set(key, { health, atMs: Date.now() });
      if (health.oracleQuorum?.oracles?.length) renderNostracles(health.oracleQuorum);
      noteSpot("USD", health.spotUsd);
      noteSpot("EUR", health.spotEur);
      const prevOnline = pk ? lpOnlineMap.get(pk)?.online : undefined;
      if (pk) lpOnlineMap.set(pk, { online: true, checkedAt: Date.now() });
      if (stillSelected()) applyLpStatusPillUi({ selected, health, checking: false });
      if (prevOnline !== true) renderPositions();
      lpOk = true;
      const lpSyncKey = `${appWallet.userKey?.pubHex || ""}:${key}`;
      if (!syncedLpKeys.has(lpSyncKey)) {
        syncedLpKeys.add(lpSyncKey);
        appWallet
          .syncPositionsFromLp(selected)
          .then((syncRes) => {
            if (syncRes?.closedIds?.length > 0) {
              renderPositions();
              refresh().catch(() => {});
              showToast(
                `✓ ${syncRes.closedIds.length} position${syncRes.closedIds.length === 1 ? " was" : "s were"} already closed (from another device or after a lost reply); Arkade shows the payout in your wallet`,
                8000
              );
            }
            if (syncRes?.recoveredCount > 0) {
              renderPositions();
              tickInterest();
              showToast(
                `↻ Recovered ${syncRes.recoveredCount} open position${syncRes.recoveredCount === 1 ? "" : "s"} from ${health.lpName || "the other side"}`,
                6000
              );
            }
          })
          .catch(() => {
            syncedLpKeys.delete(lpSyncKey);
          });
      }
    } catch (err) {
      lpOk = false;
      if (lpHealthFailureVerdict(err) === "unknown") {
        // No relay reached yet (typical right after load): the LP is not known to be offline.
        // Keep "checking…" and ask again shortly.
        if (stillSelected()) applyLpStatusPillUi({ selected, health: null, checking: true });
        scheduleLpHealthRetry();
      } else {
        const prevOnline = pk ? lpOnlineMap.get(pk)?.online : undefined;
        if (pk) lpOnlineMap.set(pk, { online: false, checkedAt: Date.now() });
        const was = stillSelected();
        if (was) applyLpStatusPillUi({ selected, health: null, checking: false });
        if (prevOnline !== false) renderPositions();
        renderOrderBook();
        // the app now uses another offer, if there is one whose maker may answer
        const next = was ? getSelectedLp() : {};
        if (next.pubkey && next.pubkey !== selected.pubkey && answersNow(next.offer) !== false) fetchQuoteUi();
      }
    } finally {
      lpHealthInFlight.delete(key);
      if ($("open-btn") && stillSelected()) $("open-btn").disabled = !lpOk || !arkOnlineState;
    }
    return lpOk;
  })();

  lpHealthInFlight.set(key, task);
  return task;
}

async function refresh() {
  if (!appWallet) return;
  try {
    // Probe LP health in parallel with Arkade/Esplora so slow chain calls never delay LP status.
    const lpHealthPromise = refreshSelectedLpHealth();
    const [arkSt, addrs, bal, vaultBal, history, vtxos] = await Promise.all([
      appWallet.checkArkStatus(),
      appWallet.getAddresses(),
      appWallet.getBalance(),
      appWallet.getVaultBalance(),
      appWallet.getTransactionHistory(),
      appWallet.wallet?.getVtxos?.().catch(() => null),
    ]);
    if (Array.isArray(vtxos)) {
      knownVtxoOutpoints.clear();
      for (const v of vtxos) {
        if (v?.txid) knownVtxoOutpoints.add(`${v.txid}:${Number(v.vout || 0)}`);
      }
    }
    updateArkStatusUi(arkSt?.online);
    if (arkSt?.online) {
      appWallet
        .cacheUnrollDataForWallet()
        .then((r) => {
          if (!r?.listed) return; // else a coin turned out to be onchain: show its claim button now
          updateArkStatusUi(arkOnlineState);
          if (!$("spending-l1-exit-panel")?.classList.contains("hidden")) return renderSpendingL1Panel();
        })
        .catch(() => {});
    }
    const activity = loadActivity();
    if (recordPositions(activity, loadPositions())) saveActivity(activity);
    renderHistory(history);
    priceRecentTxs().catch(() => {});
    lastArkAddr = addrs.arkAddress;
    lastVaultAddr = addrs.vaultAddress;
    $("ark-addr").textContent = addrs.arkAddress;
    $("vault-addr").textContent = addrs.vaultAddress;
    renderReceiveQr();
    lastAvailSats = Number(bal.available || 0);
    noteAvailable(lastAvailSats);
    if (!vaultBal?.error) {
      lastVaultSats = Number(vaultBal.total || 0);
      lastVaultUnconfirmedSats = Number(vaultBal.unconfirmed || 0);
    }
    renderCachedBalancesToDom();
    const boardingConfirmed = Number(bal.boarding?.confirmed || 0);
    const boardingTotal = Number(bal.boarding?.total || 0);
    syncBoardingPendingDelta(boardingTotal);
    pendingDeltas.reconcile(currentTierBalances(), Date.now(), {
      liveArkRefresh: !bal?.offline,
      boardingTotalSats: boardingTotal,
      autoOnboardInFlight,
    });
    renderPendingDeltas();
    tickInterest();
    saveCurrentBalanceSnapshot();

    if (boardingConfirmed > 0) {
      if (!autoOnboardInFlight && !autoOnboardFailed) {
        triggerAutoOnboard(boardingConfirmed);
      }
    } else if (boardingTotal > 0) {
      autoOnboardFailed = false;
      setIncomingBanner(
        `<span>⏳ Incoming Bitcoin deposit (<strong>+${boardingTotal.toLocaleString()} sats</strong>) — waiting for 1 confirmation…</span>`
      );
      if (!incomingPollTimer) {
        incomingPollTimer = setTimeout(() => {
          incomingPollTimer = null;
          refresh();
        }, 15_000);
      }
    } else {
      autoOnboardFailed = false;
      if (incomingPollTimer) {
        clearTimeout(incomingPollTimer);
        incomingPollTimer = null;
      }
      if (!autoOnboardInFlight) setIncomingBanner("", false);
    }

    // Reconcile any locally checkpointed pending positions directly against the Arkade indexer
    // (100% LP-independent: works even if the LP is offline after finalizing).
    if (!openPositionsVerified) {
      openPositionsVerified = true;
      await appWallet.verifyOpenPositionsOnArkade().catch(() => ({ reverted: 0 }));
      stuckTxs = await appWallet.findStuckTransactions().catch(() => []);
      renderStuckTxs();
    }
    await appWallet.settleRenewals().catch(() => 0);
    await appWallet.settlePeerCloses().catch(() => 0);
    await appWallet.releaseClosedCoins().catch(() => 0);
    const pendingRes = await appWallet.reconcilePendingPositions().catch(() => ({ promotedCount: 0 }));
    if (pendingRes?.promotedCount > 0) {
      showToast(
        `✓ Confirmed ${pendingRes.promotedCount} pending position${pendingRes.promotedCount === 1 ? "" : "s"} on Arkade`,
        5500
      );
    }

    const selected = getSelectedLp();
    const lpOk = await lpHealthPromise;

    if (selected?.pubkey) {
      refreshLpStatusFeed(selected).catch(() => {});
    }
    renderPositions();
    renderStuckTxs();
    tickInterest();
    pendingDeltas.reconcile(currentTierBalances(), Date.now(), {
      liveArkRefresh: !bal?.offline,
      boardingTotalSats: boardingTotal,
      autoOnboardInFlight,
    });
    renderPendingDeltas();
    saveCurrentBalanceSnapshot();
    refreshContractExpiry();
    autoSyncWatchtower();
    triggerAutoRecovery();
    secureSignedCoins();
    // lpOk is the check this refresh waited for; a newer one may have answered since
    $("open-btn").disabled = !(lpOk || selectedLpAnswered()) || !arkOnlineState;
    if (!$("spending-l1-exit-panel")?.classList.contains("hidden")) {
      renderSpendingL1Panel();
    }
    renderEmergencyL1Summary();
  } catch (e) {
    reportCaught(e, "refresh");
    showToast(`Sync error: ${e.message}`, 4500);
  }
}

let quoteReqSeq = 0;

async function fetchQuoteUi() {
  const reqSeq = ++quoteReqSeq;
  prepareOpenSoon();
  const amt = getActiveTradeNotionalFiat();
  if (amt <= 0) return;
  const selected = getSelectedLp();
  if (!selected.url && !selected.pubkey) {
    $("quote-box").textContent = noOfferText();
    return;
  }
  const cur = activeCurrency;
  const side = activeSide;
  const sym = curSym(cur);
  $("quote-box").textContent = `Fetching live ${side === "long" ? "2× Long BTC" : cur} quote…`;
  try {
    const q = await appWallet.requestQuote(amt, selected, cur, side);
    if (reqSeq !== quoteReqSeq) return;
    if (selected?.pubkey) {
      lpOnlineMap.set(String(selected.pubkey).toLowerCase(), { online: true, checkedAt: Date.now() });
      applyLpStatusPillUi({ selected, health: lastLpHealthOk.get(selected.pubkey || selected.url)?.health || null });
    }
    const sp = Number(q.spotPrice ?? q.spotUsd);
    const funding = q.fundingRateBpsPerDay ?? (side === "long" ? -3 : 3);
    const liqLine =
      side === "long"
        ? ` · <strong>2× Leverage</strong> · Liq: <strong>${sym}${liquidationPriceOf(q, sp).toLocaleString()}</strong>`
        : "";
    const notionalFiat = Number(q.notional ?? q.notionalUsd ?? (side === "long" ? (amt / 1e8) * sp : amt));
    // the fee that the offer shows, which the open is checked against
    const p2pPrice =
      selected.offer?.longLock === true
        ? priceP2pQuote({ side, notional: notionalFiat, spotPrice: sp, spreadBps: offerFeeBps(selected.offer, side) })
        : null;
    const effEntry = Number(p2pPrice?.effectiveSpot ?? q.effectiveSpotUsd ?? sp);
    const spreadBps = p2pPrice ? p2pPrice.spreadBps : Math.max(0, Number(q.spreadBps ?? 0)); // below 0: the user gets it
    const spreadPct = (Math.abs(spreadBps) / 100).toFixed(2);
    const fmtSmallFiat = (v) => {
      const abs = Math.abs(v);
      const dec = abs > 0 && abs < 0.01 ? 4 : abs < 0.1 ? 3 : 2;
      return `${v < 0 ? "-" : ""}${sym}${abs.toFixed(dec)}`;
    };
    const walletSpot = Number(spots[cur] || 0);
    const warnLimitPct = effectiveSpotDriftPct(loadPriceNegotiation(), 2.0);
    const driftCost =
      walletSpot > 0
        ? computeSpotDriftCost({
            notionalFiat,
            proposedSpot: sp,
            walletSpot,
            side,
            action: "open",
          })
        : null;
    const exceededWarning = Boolean(driftCost && driftCost.diffPct > warnLimitPct + 1e-9);
    if (!exceededWarning) {
      noteSpot(cur, sp);
      $("spot-pill").textContent = `BTC ${sym}${sp.toLocaleString()}`;
    }
    const mismatchBanner = exceededWarning
      ? `<br/><span class="accent-red">⚠ <strong>Price warning:</strong> offer ${sym}${sp.toLocaleString()} vs wallet ${sym}${walletSpot.toLocaleString()} (${driftCost.diffPct.toFixed(2)}% &gt; ${warnLimitPct}% threshold · ~${fmtSmallFiat(driftCost?.impliedCostFiat || 0)} impact)</span> <button type="button" class="link-btn" id="quote-open-price-settings">⚙ Change ${warnLimitPct}% in Settings</button>`
      : "";
    const termSecs = Number(q.termSecs ?? selected.termSecs ?? 86400);
    const termLabel = (q.longLock && lockedTermText(termSecs)) || fmtTermShort(termSecs);
    const entryFeeFiat = notionalFiat * (spreadBps / 10_000);
    const termYieldFiat = notionalFiat * (funding / 10_000) * (termSecs / 86_400);
    const netTermFiat = termYieldFiat - entryFeeFiat;
    const breakEvenDays =
      side === "short" && funding > 0 && spreadBps > 0 ? Math.ceil(spreadBps / funding) : null;
    const netHint =
      side === "short"
        ? netTermFiat >= 0
          ? `<span class="accent-green"><strong>+${fmtSmallFiat(netTermFiat)} net</strong></span>`
          : `<span style="color:var(--accent)"><strong>${fmtSmallFiat(netTermFiat)} net</strong>${
              breakEvenDays ? ` (break-even ~${breakEvenDays}d)` : ""
            }</span>`
        : netTermFiat > 0
          ? `<span class="accent-green"><strong>+${fmtSmallFiat(netTermFiat)} net</strong> over ${termLabel}</span>`
          : `<span class="accent-red"><strong>${fmtSmallFiat(netTermFiat)}</strong> total cost over ${termLabel}</span>`;
    const v7Fees = describeV7Fees(q, { notionalFiat, fmtFiat: fmtSmallFiat });
    const v7FeeHtml = v7Fees.length
      ? `<div class="v7-fees"><strong>Contract fees</strong>${v7Fees
          .map(
            (f) =>
              `<div>${escapeHtml(f.label)}: <strong>${escapeHtml(f.value)}</strong><br/><span class="muted">${escapeHtml(f.note)}</span></div>`,
          )
          .join("")}</div>`
      : "";
    $("quote-box").innerHTML = `
      Entry: <strong>${sym}${effEntry.toLocaleString()}</strong> · Term: <strong>${termLabel}</strong>${liqLine}<br/>
      ${q.longLock ? `<span class="warn">🔒 ${side === "long" ? `You cannot close this long for ${termLabel}; the other side can close at any time.` : `The other side is locked for ${termLabel}; you can close at any time.`}</span><br/>` : ""}
      ${spreadBps < 0 ? "Opening fee you get" : "Entry fee"}: <strong>${fmtSmallFiat(Math.abs(entryFeeFiat))}</strong> (${spreadPct}%) · <span class="${funding >= 0 ? "accent-green" : "accent-red"}"><strong>${fmtYield(funding)}</strong></span><br/>
      ${termLabel} ${side === "long" ? "funding" : "yield"}: <strong class="${termYieldFiat >= 0 ? "accent-green" : "accent-red"}">${termYieldFiat >= 0 ? "+" : ""}${fmtSmallFiat(termYieldFiat)}</strong> · ${netHint}<br/>
      <span class="muted">Your margin: ${q.userCollateralSats.toLocaleString()} sats · Other side: ${q.lpCollateralSats.toLocaleString()} sats</span>${v7FeeHtml}${mismatchBanner}
    `;
    $("quote-open-price-settings")?.addEventListener("click", openPriceNegotiationSettings);
  } catch (e) {
    reportCaught(e, "fmtSmallFiat");
    if (reqSeq !== quoteReqSeq) return;
    $("quote-box").textContent = `Quote error: ${plainError(e.message)}`;
  }
}

const clearAmountChips = () => document.querySelectorAll(".chip[data-usd]").forEach((c) => c.classList.remove("active"));

function applyCurrencyUi() {
  const sym = curSym();
  const isLong = activeSide === "long";
  document.querySelectorAll(".cur-btn").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-cur") === activeCurrency);
  });
  document.querySelectorAll(".side-btn[data-side]").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-side") === activeSide);
  });
  if ($("side-short")) $("side-short").textContent = `🛡 ${activeCurrency} backed by BTC`;
  $("lock-heading").innerHTML = `<span class="caret">▸</span> ${
    isLong ? `Open 2× Long BTC (${activeCurrency} Margin)` : `Lock ${activeCurrency} Value`
  }`;
  $("open-btn").textContent = isLong ? `Open 2× Long BTC` : `Lock ${activeCurrency} Now`;
  if ($("pegged-label")) $("pegged-label").textContent = `🛡 ${activeCurrency} backed by BTC`;
  const toFiatBtn = $("btn-to-fiat");
  if (toFiatBtn) {
    const lbl = toFiatBtn.querySelector(".bridge-label");
    if (lbl) lbl.textContent = `To ${activeCurrency}`;
    else toFiatBtn.textContent = `↑ To ${activeCurrency}`;
  }
  const longPresets = [2000, 5000, 10000, 25000];
  document.querySelectorAll(".chip[data-usd]").forEach((c, idx) => {
    if (isLong) {
      const satsVal = longPresets[idx] || 5000;
      c.setAttribute("data-sats", String(satsVal));
      c.textContent = `${satsVal / 1000}k`;
    } else {
      c.textContent = `${sym}${c.getAttribute("data-usd")}`;
    }
  });
  const inp = $("usd-input");
  if (inp) {
    inp.step = isLong ? "500" : "1";
    inp.min = isLong ? "1000" : "1";
    inp.placeholder = isLong ? "sats" : activeCurrency;
    const activeChip = document.querySelector(".chip[data-usd].active");
    if (activeChip) {
      inp.value = isLong
        ? activeChip.getAttribute("data-sats") || "5000"
        : activeChip.getAttribute("data-usd") || "2";
    }
  }
  const activeRes = liveSpot.getSpot(activeCurrency);
  const sp = activeRes.price > 0 ? activeRes.price : spots[activeCurrency];
  if ($("spot-pill")) {
    if (sp) $("spot-pill").textContent = `BTC ${sym}${sp.toLocaleString()}`;
    $("spot-pill").title = activeRes.tooltip || "";
  }
  renderSpotLight();
}

async function boot() {
  renderSpotLight();
  initPwaInstallPrompt({ showToast });
  $("relays-input").value = getSavedNostrRelays().join(", ");
  $("relay-topup").checked = isRelayTopUpEnabled();
  if ($("nearby-auto-geo")) $("nearby-auto-geo").checked = isNearbyAutoLocationEnabled();
  syncNearbyModeRow();
  $("wt-pubkey-input").value = getWatchtowerPubkey();
  const initialArkCfg = getArkServerConfig();
  // offers of another network (Mutinynet LPs on a mainnet wallet, say) cannot be traded here
  orderBook.setNetwork(initialArkCfg.network);
  if ($("ark-preset-select")) $("ark-preset-select").value = initialArkCfg.presetId || "custom";
  if ($("ark-url-input")) $("ark-url-input").value = initialArkCfg.arkUrl;
  if ($("esplora-url-input")) $("esplora-url-input").value = initialArkCfg.esploraUrl;
  if ($("network-badge")) {
    $("network-badge").textContent = networkBadgeLabel(initialArkCfg.network, initialArkCfg.arkUrl);
  }
  renderEmergencyL1Summary();
  // a check is between its start and its finally (stableRecvBusy is also cleared by stopping)
  let stableRecvChecking = false;
  function stopStableAutoReceive() {
    if (stableRecvPollTimer) {
      clearInterval(stableRecvPollTimer);
      stableRecvPollTimer = null;
    }
    stableRecvBusy = false;
    // a running check releases them itself when it ends
    if (!stableRecvChecking) releaseAutoStabilizeHold();
  }

  async function checkStableAutoReceiveNow() {
    if (stableRecvBusy || !appWallet || $("deposit-panel").classList.contains("hidden") || receiveContext !== "stable") {
      if ($("deposit-panel").classList.contains("hidden") || receiveContext !== "stable") stopStableAutoReceive();
      return;
    }
    const banner = $("stable-recv-banner");
    const cur = activeCurrency;
    stableRecvBusy = true;
    stableRecvChecking = true;
    try {
      if (ownPayoutOpsInFlight > 0 || walletTx.busy()) return; // another transaction runs
      const bal = await appWallet.getBalance();
      const curAvail = Number(bal.available || 0);
      noteAvailable(curAvail);
      const deltaSats = curAvail - stableRecvBaselineSats;
      if (deltaSats >= 1_000) {
        const sp = spots[cur] || spots.USD || 60000;
        const deltaFiat = Number(((deltaSats / 1e8) * sp).toFixed(2));
        if (deltaFiat >= 1) {
          const selected = autoLockTarget({ currency: cur }, deltaFiat);
          autoStabilizeInFlightSats = deltaSats;
          pendingDeltas.remove("incoming-boarding");
          pendingDeltas.upsert("incoming-receive", {
            deltas: { stable: deltaFiat },
            baseline: currentTierBalances(),
            sticky: false,
          });
          renderCachedBalancesToDom();
          renderPendingDeltas();
          banner.innerHTML = `⏳ Received <strong>+${deltaSats.toLocaleString()} sats</strong> — auto-locking <strong>${fmtFiat(deltaFiat, cur)} backed by BTC</strong>…`;
          // the banner shows each step of the open, at least every 10 s with the time elapsed
          const progress = closeProgress(
            (text) => {
              banner.textContent = `⏳ Auto-locking ${fmtFiat(deltaFiat, cur)}: ${text}`;
            },
            { everyMs: 10_000 }
          );
          const pos = await walletTx
            .run(`Auto-Stabilize ${fmtFiat(deltaFiat, cur)}`, () =>
              appWallet.openPosition(deltaFiat, selected, selected.lpName, cur, "short", { onStatus: progress.set })
            )
            .finally(() => progress.stop());
          scheduleBatchAtOpen(pos);
          stableRecvBaselineSats = Number((await appWallet.getBalance()).available || 0);
          lastSeenAvailSats = stableRecvBaselineSats;
          autoStabilizeInFlightSats = 0;
          banner.innerHTML = `✅ Received +${deltaSats.toLocaleString()} sats → Auto-locked <strong>${fmtFiat(pos.notional ?? pos.notionalUsd, cur)} backed by BTC</strong>!`;
          showToast(`🛡 Auto-stabilized +${deltaSats.toLocaleString()} sats into ${fmtFiat(deltaFiat, cur)} backed by BTC!`, 5500);
          await refresh();
          pendingDeltas.remove("incoming-receive");
          renderPendingDeltas();
        } else {
          releaseAutoStabilizeHold();
        }
      } else {
        releaseAutoStabilizeHold();
      }
    } catch (e) {
      reportCaught(e, "checkStableAutoReceiveNow");
      autoStabilizeInFlightSats = 0;
      pendingDeltas.remove("incoming-receive");
      renderPendingDeltas();
      banner.innerHTML = `⚠ Auto-Stabilize paused: ${escapeHtml(plainError(e.message))} (your sats are safe in Spending BTC).`;
      await refresh().catch(() => {});
    } finally {
      stableRecvChecking = false;
      stableRecvBusy = false;
      const stillReceiving = !$("deposit-panel").classList.contains("hidden") && receiveContext === "stable";
      if (!stillReceiving) {
        releaseAutoStabilizeHold();
      } else if (autoStabilizeInFlightSats > 0) {
        // nothing was locked this time (another transaction ran, or too little): show it again
        autoStabilizeInFlightSats = 0;
        renderCachedBalancesToDom();
      }
    }
  }
  triggerStableAutoCheck = checkStableAutoReceiveNow;

  function startStableAutoReceive() {
    stopStableAutoReceive();
    stableRecvBaselineSats = lastAvailSats;
    lastSeenAvailSats = lastAvailSats;
    const banner = $("stable-recv-banner");
    const cur = activeCurrency;
    const sym = curSym(cur);
    banner.innerHTML = `🛡 <strong>Auto-Stabilize ON</strong> — incoming sats (≥ ${sym}1) will automatically lock into <strong>${cur} backed by BTC</strong> (keep this tab open).`;
    banner.classList.remove("hidden");

    stableRecvPollTimer = setInterval(checkStableAutoReceiveNow, 2_000);
  }

  function openReceivePanel(ctx) {
    stopNearbyScan();
    const panel = $("deposit-panel");
    if (!panel.classList.contains("hidden") && receiveContext === ctx) {
      panel.classList.add("hidden");
      stopStableAutoReceive();
      stopNearbyBroadcast();
      syncBoardingPendingDelta(lastBoardingTotalSats);
      return;
    }
    receiveContext = ctx;
    $("send-panel").classList.add("hidden");
    $("vault-panel").classList.add("hidden");
    $("spending-l1-exit-panel")?.classList.add("hidden");
    const isVault = ctx === "vault";
    const isStable = ctx === "stable";
    $("recv-heading").textContent = isVault
      ? "Receive to Bitcoin Vault (Onchain L1)"
      : isStable
      ? `Receive ${activeCurrency} backed by BTC (Auto-Stabilize)`
      : "Receive Bitcoin (Unified BIP-21 QR)";
    $("recv-qr-caption").textContent = isVault
      ? "Pure onchain Bitcoin L1 (0 timelock — never expires)"
      : isStable
      ? `1 Unified QR: incoming Arkade or Lightning sats auto-lock into ${activeCurrency} backed by BTC`
      : "1 Unified QR: works with Arkade, Lightning & Bitcoin L1 wallets";
    const net = String(appWallet?.info?.network || "mutinynet").toLowerCase();
    const isMainnet = net === "bitcoin" || net === "mainnet";
    const showBoltzLn = isMainnet && !isVault;
    $("recv-ln-section").classList.toggle("hidden", !showBoltzLn);
    if (showBoltzLn) loadLightningFeeHint();
    $("recv-ark-section").classList.toggle("hidden", isVault);
    if (isStable) {
      startStableAutoReceive();
    } else {
      stopStableAutoReceive();
      $("stable-recv-banner").classList.add("hidden");
    }
    syncBoardingPendingDelta(lastBoardingTotalSats);
    const slot = $(isVault ? "vault-drawer-slot" : isStable ? "stable-drawer-slot" : "spending-drawer-slot");
    if (slot) slot.appendChild(panel);
    panel.classList.remove("hidden");
    reveal(panel);
    renderReceiveQr();
    // Boltz Lightning VHTLC is only shown on Bitcoin mainnet (handled above)
  }

  $("deposit-toggle").onclick = () => openReceivePanel("spending");
  $("vault-recv-toggle").onclick = () => openReceivePanel("vault");
  $("stable-recv-toggle").onclick = () => openReceivePanel("stable");
  $("recv-nearby-btn").onclick = () => startNearbyBroadcast();
  $("recv-geo-btn").onclick = () => startGeoBroadcast();
  if ($("recv-contact-btn")) {
    $("recv-contact-btn").onclick = () => {
      const box = $("recv-contacts-box");
      if (!box) return;
      const willOpen = box.classList.contains("hidden");
      box.classList.toggle("hidden", !willOpen);
      $("recv-contact-btn").textContent = willOpen ? "✕ Close contacts" : "👤 Receive from contact";
      if (willOpen) {
        if (!contactsLoaded) refreshContacts({ silent: true });
        renderAllContactLists();
      }
    };
  }
  document.querySelectorAll("[data-recv-ctab]").forEach((btn) => {
    btn.onclick = () => {
      contactsRecvTab = btn.getAttribute("data-recv-ctab") || "all";
      document.querySelectorAll("[data-recv-ctab]").forEach((b) =>
        b.classList.toggle("active", b === btn)
      );
      renderAllContactLists();
    };
  });
  if ($("recv-contact-search")) $("recv-contact-search").oninput = () => renderAllContactLists();

  function updateVaultPanelUi() {
    const isToArk = vaultDirection === "vault-to-ark";
    $("vault-heading").textContent = isToArk ? "Vault (L1) → Spending" : "Spending → Vault (L1)";
    $("vault-dir-note").textContent = isToArk
      ? `Available in Vault (L1): ${lastVaultSats.toLocaleString()} sats. Moves to Arkade Spending (auto-credited after 1 block).`
      : `Available in Spending (Arkade): ${lastAvailSats.toLocaleString()} sats. Offboards to your pure L1 Bitcoin Vault (0 timelock).`;
    $("vault-unilateral-row")?.classList.toggle("hidden", isToArk);
    const sats = Number($("vault-sats-input").value || 0);
    const sp = spots[activeCurrency] || spots.USD || 0;
    $("vault-fiat-est").textContent =
      sats > 0 && sp > 0 ? `≈ ${fmtFiat((sats / 1e8) * sp, activeCurrency)}` : "";
  }

  $("open-spending-l1-btn")?.addEventListener("click", () => openSpendingL1ExitPanel());
  $("spending-l1-exit-toggle")?.addEventListener("click", () => {
    const panel = $("spending-l1-exit-panel");
    if (panel && !panel.classList.contains("hidden")) panel.classList.add("hidden");
    else openSpendingL1ExitPanel();
  });

  document.querySelectorAll("[data-close-panel]").forEach((btn) => {
    btn.onclick = () => {
      const targetId = btn.getAttribute("data-close-panel");
      if (targetId && $(targetId)) $(targetId).classList.add("hidden");
      if (targetId === "deposit-panel") {
        stopStableAutoReceive();
        stopNearbyBroadcast();
        $("recv-contacts-box")?.classList.add("hidden");
        if ($("recv-contact-btn")) $("recv-contact-btn").textContent = "👤 Receive from contact";
        syncBoardingPendingDelta(lastBoardingTotalSats);
      }
      if (targetId === "send-panel") {
        stopNearbyScan();
        pendingAddrWaiter = null;
        $("send-contacts-box")?.classList.add("hidden");
        if ($("send-contact-btn")) $("send-contact-btn").textContent = "👤 Send to contact";
      }
      if (targetId === "contacts-panel") stopContactConnectActivity();
      if (targetId === "orderbook-drawer") renderOrderBook();
    };
  });

  function setSectionOpen(bodyId, open) {
    const body = $(bodyId);
    const head = document.querySelector(`[data-collapse="${bodyId}"]`);
    if (!body) return;
    body.classList.toggle("hidden", !open);
    head?.classList.toggle("open", open);
    if (open && bodyId === "lock-body") prepareOpenSoon({ chosen: false });
  }

  function toggleSection(bodyId) {
    const body = $(bodyId);
    if (!body) return false;
    const willOpen = body.classList.contains("hidden");
    setSectionOpen(bodyId, willOpen);
    return willOpen;
  }

  document.querySelectorAll("[data-collapse]").forEach((head) => {
    head.onclick = (e) => {
      if (e?.target?.closest?.("label, input, button, a")) return;
      toggleSection(head.getAttribute("data-collapse"));
    };
  });

  $("btn-to-fiat").onclick = () => {
    const opened = toggleSection("lock-body");
    if (opened) {
      $("lock-card")?.scrollIntoView({ behavior: "smooth", block: "center" });
      $("usd-input")?.focus();
    }
  };
  $("btn-to-sats").onclick = () => {
    setSectionOpen("positions-body", true); // where fiat is turned back into sats
    showPositionGroup("pos-group-fiat");
  };
  $("advanced-toggle").onclick = () => setAdvanced(!advancedOpen);
  $("simple-hint").onclick = () => {
    const warn = $("simple-hint").classList.contains("warn");
    setAdvanced(true);
    if (warn) {
      setSectionOpen("positions-body", true);
      const renew = document.querySelector("[data-renew-cover]");
      reveal(renew);
      if (renew) renew.scrollIntoView({ behavior: "smooth", block: "center" });
      else $("positions-card").scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };
  setAdvanced(advancedOpen);
  if ($("long-manage-btn")) {
    $("long-manage-btn").onclick = () => {
      if ($("long-manage-btn").dataset.mode === "open-long") {
        // Switch Lock card to 2x Long BTC, open it, and scroll into view.
        const longTab = $("side-long");
        if (longTab && activeSide !== "long") {
          longTab.click();
        }
        setSectionOpen("lock-body", true);
        $("lock-card")?.scrollIntoView({ behavior: "smooth", block: "center" });
        $("usd-input")?.focus();
        return;
      }
      setSectionOpen("positions-body", true);
      showPositionGroup("pos-group-long");
    };
  }

  function openVaultPanel(direction) {
    stopNearbyBroadcast();
    stopNearbyScan();
    const panel = $("vault-panel");
    if (!panel.classList.contains("hidden") && vaultDirection === direction) {
      panel.classList.add("hidden");
      return;
    }
    vaultDirection = direction;
    vaultIsMax = false;
    $("vault-sats-input").value = "";
    $("deposit-panel").classList.add("hidden");
    $("send-panel").classList.add("hidden");
    $("spending-l1-exit-panel")?.classList.add("hidden");
    const bridgeSlot = $("bridge-drawer-slot");
    if (bridgeSlot) bridgeSlot.appendChild(panel);
    panel.classList.remove("hidden");
    reveal(panel);
    updateVaultPanelUi();
  }

  $("btn-vault-up").onclick = () => openVaultPanel("vault-to-ark");
  $("btn-vault-down").onclick = () => openVaultPanel("ark-to-vault");
  $("vault-cancel-btn").onclick = () => $("vault-panel").classList.add("hidden");
  $("vault-sats-input").oninput = () => {
    vaultIsMax = false;
    updateVaultPanelUi();
  };
  document.querySelectorAll(".vault-pct").forEach((btn) => {
    btn.onclick = () => {
      const pct = Number(btn.getAttribute("data-vpct"));
      const src = vaultDirection === "vault-to-ark" ? lastVaultSats : lastAvailSats;
      vaultIsMax = pct >= 1 && vaultDirection === "vault-to-ark";
      const val = Math.floor(src * pct);
      $("vault-sats-input").value = val > 0 ? val : "";
      updateVaultPanelUi();
    };
  });
  $("vault-submit-btn").onclick = async () => {
    const sats = Math.floor(Number($("vault-sats-input").value || 0));
    const isToArk = vaultDirection === "vault-to-ark";
    const src = isToArk ? lastVaultSats : lastAvailSats;
    if (!vaultIsMax && (sats <= 0 || sats > src)) {
      showToast(`Enter an amount between 600 and ${src.toLocaleString()} sats`, 4000);
      return;
    }
    const btn = $("vault-submit-btn");
    const transferAmt = isToArk && vaultIsMax ? lastVaultSats : sats;
    const pendingId = pendingDeltas.add({
      deltas: isToArk
        ? { vault: -transferAmt, spending: transferAmt }
        : { spending: -transferAmt, vault: transferAmt },
      baseline: currentTierBalances(),
      sticky: true,
      ttlMs: isToArk ? 30 * 60_000 : 3 * 60_000,
      clearWhenNoBoarding: isToArk,
    });
    renderPendingDeltas();
    btn.disabled = true;
    btn.textContent = isToArk ? "Broadcasting L1 tx…" : "Moving to L1 Vault…";
    try {
      if (isToArk) {
        const res = await appWallet.moveVaultToArkade(vaultIsMax ? "max" : sats);
        showToast(
          `Moved ${res.amountSats.toLocaleString()} sats toward Spending (fee ${res.feeSats} sats · auto-credited after 1 conf)`,
          5500
        );
      } else {
        const txid = await appWallet.moveArkadeToVault(sats, (ev) => {
          if (ev?.type) btn.textContent = `Batch: ${ev.type}`;
        });
        pendingDeltas.updateAmount(pendingId, { spending: 0 });
        renderPendingDeltas();
        showToast(`Moved ${sats.toLocaleString()} sats to Bitcoin Vault L1 (${String(txid).slice(0, 10)}…)`, 5500);
      }
      $("vault-sats-input").value = "";
      vaultIsMax = false;
      $("vault-panel").classList.add("hidden");
      await refresh();
    } catch (e) {
      reportCaught(e, "#vault-submit-btn");
      pendingDeltas.remove(pendingId);
      renderPendingDeltas();
      showToast(`Transfer failed: ${e.message}`, 5000);
    } finally {
      btn.disabled = false;
      btn.textContent = "Transfer Now";
    }
  };
  document.querySelectorAll(".ln-preset").forEach((btn) => {
    btn.onclick = () => {
      $("ln-amount-input").value = btn.getAttribute("data-ln-sats");
    };
  });
  $("ln-create-btn").onclick = async () => {
    const sats = Math.floor(Number($("ln-amount-input").value || 0));
    if (sats <= 0) {
      showToast("Enter an amount in sats");
      return;
    }
    const btn = $("ln-create-btn");
    btn.disabled = true;
    btn.textContent = "Creating…";
    try {
      const res = await appWallet.createLightningInvoice(sats);
      activeLnInvoice = res.invoice;
      activeLnAmountSats = sats;
      $("ln-invoice-text").textContent = res.invoice;
      $("ln-invoice-box").classList.remove("hidden");
      $("ln-invoice-status").textContent = `⏳ Waiting for payment of ${sats.toLocaleString()} sats…`;
      renderReceiveQr();
      showToast("Lightning invoice added to Unified QR — auto-claims when paid!");

      if (activeLnUnsub) {
        try { activeLnUnsub(); } catch {}
        activeLnUnsub = null;
      }
      const swaps = await appWallet.getSwaps();
      const mgr = swaps.getSwapManager?.();
      const invoiceForStable = isStableAutoReceiveActive();
      const invoiceKey = res.pendingSwap?.id ? `incoming-ln-${res.pendingSwap.id}` : "incoming-ln";
      if (mgr && res.pendingSwap?.id) {
        activeLnUnsub = mgr.subscribeToSwapUpdates(res.pendingSwap.id, async (swap) => {
          const st = swap?.status || "";
          $("ln-invoice-status").textContent = `Swap status: ${st}`;
          const autoStab = invoiceForStable || isStableAutoReceiveActive();
          const inFlightStatuses = new Set([
            "transaction.mempool",
            "transaction.confirmed",
            "transaction.lockup",
            "invoice.paid",
            "transaction.claimed",
            "invoice.settled",
          ]);
          const failedStatuses = new Set([
            "invoice.expired",
            "swap.expired",
            "transaction.failed",
            "transaction.refunded",
            "invoice.failedToPay",
          ]);
          if (inFlightStatuses.has(st)) {
            const deltas = resolveIncomingPendingDeltas({
              sats,
              autoStabilize: autoStab,
              spotPrice: currentSpotForPending(),
            });
            if (autoStab && deltas.stable) {
              pendingDeltas.upsert("incoming-receive", {
                deltas,
                baseline: currentTierBalances(),
                sticky: false,
                ttlMs: 5 * 60_000,
              });
            } else {
              pendingDeltas.upsert(invoiceKey, {
                deltas,
                baseline: currentTierBalances(),
                sticky: true,
                ttlMs: 5 * 60_000,
              });
            }
            renderPendingDeltas();
          } else if (failedStatuses.has(st)) {
            pendingDeltas.remove(invoiceKey);
            if (autoStab && !autoStabilizeInFlightSats) pendingDeltas.remove("incoming-receive");
            renderPendingDeltas();
          }
          if (st === "invoice.settled" || st === "transaction.claimed") {
            $("ln-invoice-status").textContent = `✅ Paid! +${sats.toLocaleString()} sats added to Available BTC`;
            const deltas = resolveIncomingPendingDeltas({
              sats,
              autoStabilize: autoStab,
              spotPrice: currentSpotForPending(),
            });
            if (autoStab && deltas.stable && triggerStableAutoCheck) {
              autoStabilizeInFlightSats = Math.max(autoStabilizeInFlightSats, sats);
              pendingDeltas.remove(invoiceKey);
              renderCachedBalancesToDom();
              triggerStableAutoCheck();
            } else {
              showToast(`⚡ Received +${sats.toLocaleString()} sats via Lightning!`);
              await refresh();
              pendingDeltas.remove(invoiceKey);
              renderPendingDeltas();
            }
          }
        });
      }
    } catch (e) {
      reportCaught(e, "#ln-create-btn");
      showToast(`Lightning invoice failed: ${e.message}`, 5000);
    } finally {
      btn.disabled = false;
      btn.textContent = "Create Invoice";
    }
  };
  async function sendFromFiatWallet({ info, targetAddr, pay, btn }) {
    const owner = fiatOwner();
    if (loadFiatSend(owner)) throw new Error("An earlier send from this wallet is not finished yet (see above the balance)");
    const cur = activeCurrency;
    const oldSpot = spots[cur];
    const typed = Math.round(Number($("send-sats-input").value || 0) * 100) / 100;
    const first = $("send-from-position").value || null;

    // the price shown can be hours old, and it decides how many sats the amount is
    btn.textContent = "Checking the price…";
    const [sample] = fiatSendPositions();
    if (!sample) throw new Error(`The ${cur} wallet has no position that can be released now`);
    const spot = (await fetchGuardSpot(cur, sample)).spot;
    const others = new Set(fiatSendPositions().map((p) => (p.currency || "USD").toUpperCase()).filter((o) => o !== cur));
    for (const other of others) await fetchGuardSpot(other, sample).catch(() => {});

    // sats that leave the wallet; a Lightning swap adds its fee to the invoice
    let paying = Math.round((typed / spot) * 1e8);
    let debit = typed;
    let margin = 0;
    const asked = Number(info.amountSats || 0);
    if (info.mode === "ln") {
      await loadLnFees();
      paying = appWallet.decodeLightningInvoice(targetAddr).amountSats || paying;
      debit = Math.round((lnLeaving(paying) / 1e8) * spot * 100) / 100;
      margin = lnMargin(debit);
    } else if (asked > 0 && typed.toFixed(2) === ((asked / 1e8) * oldSpot).toFixed(2)) {
      // the recipient asked for sats: exactly those, at their value now
      paying = asked;
      debit = Math.round((asked / 1e8) * spot * 100) / 100;
    }
    let leaving = info.mode === "ln" ? lnLeaving(paying) : paying;
    const available = Number((await appWallet.getBalance()).available || 0);

    // before anything moves: the LPs that must close and re-open have to answer. Choosing by
    // itself, the app passes over an LP that does not.
    btn.textContent = "Checking the LP…";
    const without = new Set();
    const answered = new Set();
    let plan = planSendFromFiat(debit, { first, margin });
    for (let i = 0; i < plan.close.length; i++) {
      const p = loadPositions()[plan.close[i].positionId];
      const key = p.lpPubkey || p.lpPubHex || p.lpUrl;
      if (answered.has(key)) continue;
      try {
        await appWallet.fetchLpHealth(positionLpTarget(p));
        answered.add(key);
      } catch {
        const silent = new Error(`${p.lpName || "The LP"} does not answer, so its position cannot be released now`);
        if (first === p.positionId) throw silent;
        without.add(key);
        try {
          plan = planSendFromFiat(debit, { first, without, margin });
        } catch {
          throw silent;
        }
        i = -1;
      }
    }
    const nowSecs = Math.floor(Date.now() / 1000);
    const released = plan.close.reduce((sum, { positionId }) => {
      const p = loadPositions()[positionId];
      const pCur = (p.currency || "USD").toUpperCase();
      return sum + userEquitySats(p, pCur === cur ? spot : spots[pCur], nowSecs);
    }, 0);
    // an L1 payment also costs a fee on the coins it uses (0.2%)
    if (info.mode === "l1") leaving += Math.ceil(0.002 * (available >= leaving ? available : available + released));
    const spendingCovers = available >= leaving;
    if (available + released < leaving) throw new Error("This position does not release enough for the payment; choose a larger one");
    let needed = 0;
    for (const part of restToOpen(plan, plan.debit)) {
      const q = await appWallet.checkedQuote(part, autoLockTarget(plan.from, part), plan.from.currency, "short");
      needed += Number(q.userCollateralSats);
    }
    // _quoteForCoins may open 0.5% less; keep some of that for a price that moves meanwhile
    const missing = Math.ceil(needed * 0.997 - (available + released - leaving));
    if (missing > 0) {
      throw new Error(`Spending has about ${missing} sats too few to lock the rest again (the opening fee). Add bitcoin to Spending, or send the whole position`);
    }

    const result = await sendFromFiat({
      plan,
      spendingCovers,
      send: async (coins) => {
        try {
          return await pay(paying);
        } catch (err) {
          // Arkade marks a coin as spent as soon as the payment is submitted. A batch (L1) can
          // still finish after an error, so there it is checked later.
          if (info.mode !== "l1") {
            await new Promise((r) => setTimeout(r, 3_000));
            err.notSent = await appWallet.noneSpent(coins).catch(() => false);
          }
          throw err;
        }
      },
      // Lightning: what the swap really took; otherwise exactly the amount entered
      debitOf: (sent) => (info.mode === "ln" && sent?.amount ? (Number(sent.amount) / 1e8) * spot : 0),
      wallet: fiatSendWallet(btn, leaving),
    });
    if (!result.settled) {
      showToast(`Sent, but the ${cur} balance is not lowered yet: ${result.error?.message}. The app retries.`, 9000);
    } else {
      const kept = result.short || result.inSpending;
      showToast(
        `Sent. Your ${cur} backed by BTC is ${fmtFiat(result.debit, cur)} lower` +
          (kept > 0 ? `; another ${fmtFiat(kept, plan.from.currency)} could not be locked again and is in Spending.` : "."),
        kept > 0 ? 9000 : 6000
      );
    }
    renderFiatSendPending(result.error?.message);
  }

  // Scanning a QR code into the recipient field; nothing is sent by it
  let stopSendScan = null;
  const scanBtn = $("send-scan-btn");
  function useScannedText(text) {
    renderSelectedNearbyPeer(null);
    const amount = $("send-sats-input");
    const info = detectSendMode(text);
    // an amount from an earlier code does not belong to this one
    if (info.mode === "ln" || info.amountSats > 0 || amount.readOnly) {
      amount.value = "";
      amount.readOnly = false;
      sendIsMax = false;
    }
    $("send-addr-input").value = text;
    updateSendUi();
    if (info.mode === "invalid") showToast("That QR code holds no address or invoice this wallet can pay", 4000);
  }
  scanBtn.classList.toggle("hidden", !navigator.mediaDevices?.getUserMedia);
  scanBtn.onclick = () => {
    stopNearbyScan();
    if (stopSendScan) return stopSendScan();
    $("send-scan").classList.remove("hidden");
    scanBtn.textContent = "✕ Stop";
    stopSendScan = startQrScan($("send-scan-video"), {
      onText: useScannedText,
      onError: (err) => showToast(cameraErrorText(err), 6000),
      onStop: () => {
        stopSendScan = null;
        $("send-scan").classList.add("hidden");
        scanBtn.textContent = "📷 Scan QR";
      },
    });
  };

  function selectNearbyPeer(peer) {
    stopNearbyScan();
    useScannedText(peer.uri);
    renderSelectedNearbyPeer(peer);
    if (!$("send-sats-input").readOnly) $("send-sats-input").focus();
  }

  async function lookupNearbyToken(tokenBytes, { fromCode = false } = {}) {
    const mySeq = nearbyScanSeq;
    const tHex = Array.from(tokenBytes, (b) => b.toString(16).padStart(2, "0")).join("");
    if (!fromCode && nearbyPendingLookups.has(tHex)) return;
    nearbyPendingLookups.add(tHex);
    if (fromCode) {
      nearbyScanState.code = { state: "fetching", text: "" };
    } else {
      nearbyScanState.code = { state: "idle", text: "" };
      nearbyScanState.sound = { state: "fetching", text: "", count: nearbyScanState.sound.count };
    }
    updateNearbyScanStatus();
    try {
      const expectedNetwork = String(appWallet?.info?.network || "mutinynet").toLowerCase();
      const peers = await fetchNearbyBeacons(tokenBytes, { relays: getNostrRelays(), expectedNetwork });
      if (!nearbyScanOpen || mySeq !== nearbyScanSeq) return;
      if (peers.length === 0) {
        if (fromCode) {
          nearbyScanState.code = { state: "empty", text: "No active receiver found for that code." };
        } else {
          nearbyScanState.sound = { state: "empty", text: "", count: 0 };
        }
        updateNearbyScanStatus();
        return;
      }
      mergeNearbyPeers(nearbyFoundPeers, peers);
      nearbyScanState.code = { state: "idle", text: "" };
      if (peers.length > 1) {
        nearbyScanState.soundMultiCount = Math.max(nearbyScanState.soundMultiCount, peers.length);
      }
      nearbyScanState.sound = { state: "found", text: "", count: peers.length };
      renderNearbyPeers({ onSelect: selectNearbyPeer });
      updateNearbyScanStatus();
    } finally {
      nearbyPendingLookups.delete(tHex);
    }
  }

  function startSoundListen() {
    const mySeq = nearbyScanSeq;
    stopNearbyListen?.();
    stopNearbyListen = null;
    nearbyScanState.sound = { state: "listening", text: "", count: 0 };
    updateNearbyScanStatus();
    stopNearbyListen = startAcousticListen({
      onToken: (tok) => {
        if (nearbyScanOpen && mySeq === nearbyScanSeq) lookupNearbyToken(tok).catch(() => {});
      },
      onError: (err) => {
        if (!nearbyScanOpen || mySeq !== nearbyScanSeq) return;
        nearbyScanState.sound = { state: "error", text: micErrorText(err), count: 0 };
        updateNearbyScanStatus();
      },
    });
  }

  async function scanGeoNearby() {
    if (!nearbyScanOpen || nearbyGeoInFlight) return;
    const mySeq = nearbyScanSeq;
    nearbyGeoInFlight = true;
    const geoBtn = $("send-nearby-geo-btn");
    if (geoBtn) {
      geoBtn.disabled = true;
      geoBtn.textContent = "Locating…";
    }
    nearbyScanState.geo = { state: "searching", text: "", count: 0 };
    updateNearbyScanStatus();
    try {
      const { lat, lon } = await getBrowserLocation();
      if (!nearbyScanOpen || mySeq !== nearbyScanSeq) return;
      const expectedNetwork = String(appWallet?.info?.network || "mutinynet").toLowerCase();
      const peers = await fetchGeoNearbyBeacons({
        lat,
        lon,
        relays: getNostrRelays(),
        expectedNetwork,
      });
      if (!nearbyScanOpen || mySeq !== nearbyScanSeq) return;
      mergeNearbyPeers(nearbyFoundPeers, peers);
      renderNearbyPeers({ onSelect: selectNearbyPeer });
      nearbyScanState.geo =
        peers.length > 0
          ? { state: "found", text: "", count: peers.length }
          : { state: "empty", text: "", count: 0 };
      updateNearbyScanStatus();
    } catch (err) {
      if (!nearbyScanOpen || mySeq !== nearbyScanSeq) return;
      nearbyScanState.geo = { state: "error", text: geoErrorText(err), count: 0 };
      updateNearbyScanStatus();
    } finally {
      if (mySeq === nearbyScanSeq) {
        nearbyGeoInFlight = false;
        if (geoBtn) {
          geoBtn.disabled = false;
          geoBtn.textContent = "📍 Location";
        }
      }
    }
  }

  $("send-nearby-btn").onclick = () => {
    if (nearbyScanOpen) return stopNearbyScan();
    stopSendScan?.();
    nearbyScanSeq++;
    nearbyGeoInFlight = false;
    resetNearbyScanState();
    nearbyScanOpen = true;
    nearbyFoundPeers.clear();
    renderNearbyPeers({ onSelect: selectNearbyPeer });
    if ($("send-nearby-code")) $("send-nearby-code").value = "";
    $("send-nearby").classList.remove("hidden");
    $("send-nearby-btn").textContent = "✕ Stop";
    const autoGeo = isNearbyAutoLocationEnabled();
    syncNearbyModeRow();
    startSoundListen();
    if (autoGeo) scanGeoNearby();
  };
  $("send-nearby-sound-btn").onclick = () => {
    if (nearbyScanOpen) startSoundListen();
  };
  $("send-nearby-geo-btn").onclick = () => scanGeoNearby();

  const findByCode = () => {
    const tok = parseNearbyCode($("send-nearby-code")?.value);
    if (!tok) {
      nearbyScanState.code = { state: "error", text: "Enter an 8-character code (e.g. 7K9M-2P4X)." };
      updateNearbyScanStatus();
      return;
    }
    lookupNearbyToken(tok, { fromCode: true }).catch(() => {});
  };
  $("send-nearby-code-btn").onclick = findByCode;
  $("send-nearby-code").onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      findByCode();
    }
  };

  // ── Contacts (Following / Followers) & npub Connect (QR / Sound / Reckless) ──
  applySelectedContactToSend = (c, uri) => {
    useScannedText(uri);
    renderSelectedNearbyPeer({
      pubHex: c.pubHex,
      npub: c.npub,
      name: c.name || nearbyFingerprint(c.npub),
      picture: c.picture || "",
      verified: true,
    });
    if (!$("send-sats-input").readOnly) $("send-sats-input").focus();
  };

  sendToSelectedContact = async (c, { inPlace = false } = {}) => {
    if (!inPlace || $("send-panel")?.classList.contains("hidden")) {
      $("contacts-panel")?.classList.add("hidden");
      stopContactConnectActivity();
      openSendPanel("spending");
    }
    stopSendScan?.();
    stopNearbyScan();

    const cachedReq = incomingPayRequests.get(c.pubHex);
    const readyUri = cachedReq?.uri || contactVerifiedUris.get(c.pubHex) || "";
    if (readyUri) {
      $("send-contacts-box")?.classList.add("hidden");
      if ($("send-contact-btn")) $("send-contact-btn").textContent = "👤 Send to contact";
      applySelectedContactToSend(c, readyUri);
      if (cachedReq?.amountSats > 0 && !$("send-sats-input").value) {
        $("send-sats-input").value = String(cachedReq.amountSats);
        updateSendUi();
      }
      return;
    }

    if (!canMessageContacts()) {
      showToast(CONTACT_MESSAGES_NEED_LOGIN, 5000);
      return;
    }
    const net = String(appWallet?.info?.network || "mutinynet").toLowerCase();
    pendingAddrWaiter = { pubHex: c.pubHex, atMs: Date.now() };
    if ($("send-contact-status")) {
      $("send-contact-status").textContent = `⏳ Asked ${c.name || nearbyFingerprint(c.npub)} for their address via NIP-17…`;
    }
    try {
      await sendContactMessage(
        contactIdentity(),
        c.pubHex,
        buildContactAddrRequestPayload({ network: net, name: nostrProfile?.name || "" }),
        getNostrRelays()
      );
      showToast(
        `⏳ Requested address from ${c.name || nearbyFingerprint(c.npub)} via NIP-17`,
        4500
      );
    } catch (err) {
      reportCaught(err, "#send-nearby-code-btn");
      pendingAddrWaiter = null;
      showToast(`Address request failed: ${err?.message || err}`, 4500);
    }
  };

  async function requestContactAddrForInline(c) {
    if (!canMessageContacts()) {
      if (inlineContactSend?.pubHex === c.pubHex) {
        inlineContactSend.askingAddr = false;
        inlineContactSend.statusText = CONTACT_MESSAGES_NEED_LOGIN;
        renderAllContactLists();
      }
      showToast(CONTACT_MESSAGES_NEED_LOGIN, 5000);
      return;
    }
    const net = String(appWallet?.info?.network || "mutinynet").toLowerCase();
    pendingAddrWaiter = { pubHex: c.pubHex, atMs: Date.now(), inline: true };
    if (inlineContactSend?.pubHex === c.pubHex) {
      inlineContactSend.askingAddr = true;
      inlineContactSend.statusText = `⏳ Waiting for ${c.name || nearbyFingerprint(c.npub)}'s address via NIP-17…`;
      renderAllContactLists();
    }
    try {
      await sendContactMessage(
        contactIdentity(),
        c.pubHex,
        buildContactAddrRequestPayload({ network: net, name: nostrProfile?.name || "" }),
        getNostrRelays()
      );
      showToast(`⏳ Requested address from ${c.name || nearbyFingerprint(c.npub)} via NIP-17`, 4500);
    } catch (err) {
      reportCaught(err, "requestContactAddrForInline");
      if (pendingAddrWaiter?.pubHex === c.pubHex) pendingAddrWaiter = null;
      if (inlineContactSend?.pubHex === c.pubHex) {
        inlineContactSend.askingAddr = false;
        inlineContactSend.statusText = `⚠ Address request failed: ${plainError(err?.message || err)}`;
        renderAllContactLists();
      }
      showToast(`Address request failed: ${err?.message || err}`, 4500);
    }
  }

  toggleInlineContactSend = (c) => {
    stopSendScan?.();
    stopNearbyScan();
    if (inlineContactSend?.pubHex === c.pubHex) {
      if (inlineContactSend.busy) return;
      inlineContactSend = null;
      if (pendingAddrWaiter?.inline && pendingAddrWaiter.pubHex === c.pubHex) pendingAddrWaiter = null;
      renderAllContactLists();
      return;
    }

    const cachedReq = incomingPayRequests.get(c.pubHex);
    const readyUri = cachedReq?.uri || contactVerifiedUris.get(c.pubHex) || "";
    const cur = activeCurrency;
    const sp = spots[cur] || 0;
    let denom = sp > 0 ? "fiat" : "sats";
    let rawInput = "";
    if (cachedReq?.amountSats > 0) {
      denom = "sats";
      rawInput = String(cachedReq.amountSats);
    } else if (readyUri && appWallet) {
      const info = detectSendMode(readyUri, "spending");
      if (info.mode === "ln" && info.target) {
        try {
          const lnAmt = Number(appWallet.decodeLightningInvoice(info.target).amountSats || 0);
          if (lnAmt > 0) {
            denom = "sats";
            rawInput = String(lnAmt);
          }
        } catch {}
      }
    }

    inlineContactSend = {
      pubHex: c.pubHex,
      denom,
      rawInput,
      isMax: false,
      busy: false,
      askingAddr: false,
      statusText: "",
    };
    renderAllContactLists();
    if (!readyUri) {
      requestContactAddrForInline(c);
    } else {
      setTimeout(() => {
        const inp = $("contact-inline-amt-input");
        if (inp && !inp.readOnly) inp.focus();
      }, 0);
    }
  };

  // What Spending can pay itself: an L1 send also pays a fee of about 0.2% (as in sendFromFiatWallet).
  function spendableForContactSend(availSats, mode) {
    const avail = Math.max(0, Number(availSats) || 0);
    return mode === "l1" ? Math.max(0, avail - Math.ceil(0.002 * avail)) : avail;
  }

  async function executeInlineContactSend(c, sendBtn) {
    const st = inlineContactSend;
    if (!st || st.pubHex !== c.pubHex || st.busy) return;
    const cachedReq = incomingPayRequests.get(c.pubHex);
    const readyUri = cachedReq?.uri || contactVerifiedUris.get(c.pubHex) || "";
    if (!readyUri) {
      showToast("Waiting for a verified payment address from this contact", 4000);
      return;
    }
    const info = detectSendMode(readyUri, "spending");
    const targetAddr = info.target || readyUri;
    if (info.mode !== "ark" && info.mode !== "l1" && info.mode !== "ln") {
      showToast("Unsupported payment address returned by contact", 4000);
      return;
    }

    const cur = activeCurrency;
    const plan = planCombinedContactSend({
      rawAmount: st.rawInput,
      denom: st.denom,
      isMax: st.isMax,
      availSats: spendableForContactSend(displayedAvailSats(), info.mode),
      positions: fiatSendPositions(),
      currency: cur,
      spots,
      userEquitySats,
      minSats: info.mode === "ln" ? 1 : 350,
      mode: info.mode,
    });
    if (!plan.ok) {
      showToast(plan.error, 4000);
      return;
    }
    if (walletBusyGuard()) return;

    const sendDeltaMap =
      plan.source === "combined"
        ? {
            ...(plan.spendingSats > 0 ? { spending: -plan.spendingSats } : {}),
            ...(plan.stableDebitFiat > 0 ? { stable: -Math.round(plan.stableDebitFiat * 100) / 100 } : {}),
          }
        : { spending: -plan.payingSats };

    const sendPendingId = pendingDeltas.add({
      deltas: sendDeltaMap,
      baseline: currentTierBalances(),
      sticky: false,
    });
    renderPendingDeltas();
    st.busy = true;
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.textContent = "Sending…";
    }

    try {
      await walletTx.run("Sending", async () => {
        const pay = async (paySats) => {
          if (sendBtn) {
            sendBtn.textContent =
              info.mode === "ln"
                ? "Paying Lightning…"
                : info.mode === "ark"
                ? "Sending on Arkade…"
                : "Sending to Bitcoin L1…";
          }
          if (info.mode === "ln") {
            const res = await appWallet.payLightningInvoice(targetAddr);
            showToast(`⚡ Lightning invoice paid! (${String(res.txid || res.preimage || "").slice(0, 10)}…)`, 5000);
            return res;
          }
          const txid =
            info.mode === "ark"
              ? await appWallet.sendArk(targetAddr, paySats)
              : await appWallet.offboardToL1(targetAddr, paySats, (ev) => {
                  if (ev?.type && sendBtn) sendBtn.textContent = `Batch: ${ev.type}`;
                });
          showToast(
            info.mode === "ark"
              ? `Sent ${paySats.toLocaleString()} sats on Arkade (${String(txid).slice(0, 10)}…)`
              : `Sent ${paySats.toLocaleString()} sats to Bitcoin L1 (${String(txid).slice(0, 10)}…)`
          );
          return { txid };
        };

        if (plan.source === "spending") {
          await pay(plan.payingSats);
        } else {
          await withFiatSendLock(async () => {
            const owner = fiatOwner();
            if (loadFiatSend(owner)) {
              throw new Error("An earlier send from this wallet is not finished yet (see above the balance)");
            }
            const allPositions = fiatSendPositions();
            if (!allPositions.length) {
              throw new Error(`The ${cur} wallet has no position that can be released now`);
            }
            if (sendBtn) sendBtn.textContent = "Checking the price…";
            const [sample] = allPositions;
            const freshSpot = (await fetchGuardSpot(cur, sample)).spot;
            const freshSpots = { ...spots, [cur]: freshSpot };
            const others = new Set(allPositions.map((p) => (p.currency || "USD").toUpperCase()).filter((o) => o !== cur));
            for (const other of others) {
              try {
                const g = await fetchGuardSpot(other, sample);
                if (g?.spot > 0) freshSpots[other] = g.spot;
              } catch {}
            }

            const freshAvailRaw = Number((await appWallet.getBalance()).available || 0);
            const freshAvail = Math.max(0, freshAvailRaw - autoStabilizeInFlightSats);

            let lnFixedSats = 0;
            if (info.mode === "ln") {
              await loadLnFees();
              try {
                lnFixedSats = Number(appWallet.decodeLightningInvoice(targetAddr).amountSats || 0);
              } catch {}
            }
            const basePayingSats = info.mode === "ln" && lnFixedSats > 0 ? lnFixedSats : plan.payingSats;
            const targetPlanSats = info.mode === "ln" ? lnLeaving(basePayingSats) : basePayingSats;

            // Spending alone pays only when it also covers the L1 fee (as in sendFromFiatWallet).
            const directLeaving =
              info.mode === "l1" ? targetPlanSats + Math.ceil(0.002 * freshAvail) : targetPlanSats;
            if (freshAvail >= directLeaving) {
              await pay(basePayingSats);
              return;
            }

            if (sendBtn) sendBtn.textContent = "Checking the LP…";
            const estShortfallFiat = Math.max(0, ((targetPlanSats - freshAvail) / 1e8) * freshSpot);
            const margin = info.mode === "ln" ? lnMargin(estShortfallFiat) : 0;
            const without = new Set();
            const answered = new Set();
            let freshPlan = null;

            while (true) {
              const pool = allPositions.filter((p) => !without.has(p.lpPubkey || p.lpPubHex || p.lpUrl));
              const candidate = planCombinedContactSend({
                rawAmount: String(targetPlanSats),
                denom: "sats",
                isMax: false,
                availSats: spendableForContactSend(freshAvail, info.mode),
                positions: pool,
                currency: cur,
                spots: freshSpots,
                userEquitySats,
                minSats: info.mode === "ln" ? 1 : 350,
                margin,
                mode: info.mode,
              });
              if (!candidate.ok) throw new Error(candidate.error);
              freshPlan = candidate;
              if (!candidate.fiatPlan) break;

              let retry = false;
              for (const x of candidate.fiatPlan.close) {
                const p = loadPositions()[x.positionId];
                const key = p.lpPubkey || p.lpPubHex || p.lpUrl;
                if (answered.has(key)) continue;
                try {
                  await appWallet.fetchLpHealth(positionLpTarget(p));
                  answered.add(key);
                } catch {
                  without.add(key);
                  retry = true;
                  break;
                }
              }
              if (!retry) break;
            }

            if (!freshPlan?.fiatPlan) {
              await pay(basePayingSats);
              return;
            }

            const nowSecs = Math.floor(Date.now() / 1000);
            const released = freshPlan.fiatPlan.close.reduce((sum, { positionId }) => {
              const p = loadPositions()[positionId];
              const pCur = (p.currency || "USD").toUpperCase();
              return sum + userEquitySats(p, pCur === cur ? freshSpot : freshSpots[pCur], nowSecs);
            }, 0);
            let leaving = targetPlanSats;
            if (info.mode === "l1") {
              leaving += Math.ceil(0.002 * (freshAvail >= leaving ? freshAvail : freshAvail + released));
            }
            if (freshAvail + released < leaving) {
              throw new Error("Combined Spending + Stable balance is not enough for this payment (including fees)");
            }
            let needed = 0;
            for (const part of restToOpen(freshPlan.fiatPlan, freshPlan.fiatPlan.debit)) {
              const q = await appWallet.checkedQuote(
                part,
                autoLockTarget(freshPlan.fiatPlan.from, part),
                freshPlan.fiatPlan.from.currency,
                "short"
              );
              needed += Number(q.userCollateralSats);
            }
            const missing = Math.ceil(needed * 0.997 - (freshAvail + released - leaving));
            if (missing > 0) {
              throw new Error(
                `Spending has about ${missing} sats too few to lock the rest again (the opening fee). Lower the amount slightly or send Max`
              );
            }
            const maxClosedFiat = freshPlan.fiatPlan.close.reduce((sum, { positionId }) => {
              const p = loadPositions()[positionId];
              const pCur = (p.currency || "USD").toUpperCase();
              const rate = pCur === cur ? 1 : freshSpot > 0 && freshSpots[pCur] > 0 ? freshSpot / freshSpots[pCur] : 0;
              return sum + Number(p.notional ?? p.notionalUsd ?? 0) * rate;
            }, 0);

            const result = await sendFromFiat({
              plan: freshPlan.fiatPlan,
              spendingCovers: false,
              send: async (coins) => {
                try {
                  return await pay(basePayingSats);
                } catch (err) {
                  if (info.mode !== "l1") {
                    await new Promise((r) => setTimeout(r, 3_000));
                    err.notSent = await appWallet.noneSpent(coins).catch(() => false);
                  }
                  throw err;
                }
              },
              debitOf: (sent) =>
                info.mode === "ln" && sent?.amount
                  ? computeCombinedLnDebit({
                      actualPaidSats: Number(sent.amount),
                      availSats: freshAvail,
                      spot: freshSpot,
                      maxClosedFiat,
                      fallbackDebit: freshPlan.fiatPlan.debit,
                    })
                  : 0,
              wallet: fiatSendWallet(sendBtn, leaving),
            });

            if (!result.settled) {
              showToast(`Sent, but your ${cur} balance is not lowered yet: ${result.error?.message}. The app retries.`, 9000);
            } else {
              const kept = result.short || result.inSpending;
              showToast(
                `Sent ${basePayingSats.toLocaleString()} sats. Your ${cur} Stable is ${fmtFiat(result.debit, cur)} lower` +
                  (kept > 0 ? `; another ${fmtFiat(kept, freshPlan.fiatPlan.from.currency)} stays in Spending.` : "."),
                kept > 0 ? 9000 : 6000
              );
            }
          });
        }

        inlineContactSend = null;
        renderAllContactLists();
        await refresh();
      });
    } catch (e) {
      reportCaught(e, "pay");
      pendingDeltas.remove(sendPendingId);
      renderPendingDeltas();
      showToast(`Send failed: ${e.message}`, 5000);
    } finally {
      if (inlineContactSend) inlineContactSend.busy = false;
      pendingDeltas.remove(sendPendingId);
      renderPendingDeltas();
      renderAllContactLists();
    }
  }

  buildInlineContactSendEl = (c) => {
    const st = inlineContactSend;
    const cur = activeCurrency;
    const sym = curSym();
    const sp = spots[cur] || 0;
    const cachedReq = incomingPayRequests.get(c.pubHex);
    const readyUri = cachedReq?.uri || contactVerifiedUris.get(c.pubHex) || "";
    const info = readyUri ? detectSendMode(readyUri, "spending") : { mode: "none", target: "" };

    let lnFixedSats = 0;
    if (info.mode === "ln" && info.target && appWallet) {
      try {
        lnFixedSats = Number(appWallet.decodeLightningInvoice(info.target).amountSats || 0);
      } catch {}
    }
    if (lnFixedSats > 0) {
      st.rawInput =
        st.denom === "fiat" && sp > 0
          ? convertContactAmount({ amount: lnFixedSats, fromDenom: "sats", spot: sp })
          : String(lnFixedSats);
    }

    const wrap = document.createElement("div");
    wrap.className = "contact-inline-send";

    const bal = computeCombinedBalance({
      availSats: displayedAvailSats(),
      positions: fiatSendPositions(),
      currency: cur,
      spots,
      userEquitySats,
    });

    // 1. Header row: address status + Fiat/Sats toggle
    const head = document.createElement("div");
    head.className = "contact-inline-head";

    const addrStatus = document.createElement("div");
    addrStatus.className = "contact-inline-addr";
    if (readyUri) {
      const via = info.mode === "ln" ? "Lightning" : info.mode === "l1" ? "Bitcoin L1" : "Arkade";
      addrStatus.textContent = `✓ Verified ${via} address ready`;
      addrStatus.classList.add("ready");
    } else {
      const msg = document.createElement("span");
      msg.textContent = st.statusText || "⏳ Waiting for verified address via NIP-17…";
      addrStatus.appendChild(msg);
      if (canMessageContacts()) {
        const askAgainBtn = document.createElement("button");
        askAgainBtn.type = "button";
        askAgainBtn.className = "link-btn";
        askAgainBtn.textContent = "Ask again";
        askAgainBtn.disabled = st.busy;
        askAgainBtn.onclick = () => requestContactAddrForInline(c);
        addrStatus.append(" ", askAgainBtn);
      }
    }

    const denomToggle = document.createElement("div");
    denomToggle.className = "contact-inline-denom";
    const fiatBtn = document.createElement("button");
    fiatBtn.type = "button";
    fiatBtn.className = `contact-denom-btn${st.denom === "fiat" ? " active" : ""}`;
    fiatBtn.textContent = `${sym} ${cur}`;
    fiatBtn.disabled = !(sp > 0) || st.busy;
    const satsBtn = document.createElement("button");
    satsBtn.type = "button";
    satsBtn.className = `contact-denom-btn${st.denom === "sats" ? " active" : ""}`;
    satsBtn.textContent = "sats";
    satsBtn.disabled = st.busy;
    denomToggle.append(fiatBtn, satsBtn);
    head.append(addrStatus, denomToggle);

    // 2. Combined balance line
    const balLine = document.createElement("div");
    balLine.className = "contact-inline-balance";
    const maxText =
      sp > 0
        ? `Max: ${fmtFiat(bal.maxFiat, cur)} (${bal.maxSats.toLocaleString()} sats)`
        : `Max: ${bal.maxSats.toLocaleString()} sats`;
    const partsText =
      bal.stableSats > 0
        ? `Spending ${bal.availSats.toLocaleString()} sats + ${cur} Stable ${fmtFiat(bal.stableFiat, cur)}`
        : `Spending ${bal.availSats.toLocaleString()} sats`;
    balLine.textContent = `${maxText} · ${partsText}`;

    // 3. Amount input + percentage chips
    const inputRow = document.createElement("div");
    inputRow.className = "contact-inline-input-row";
    const amtInp = document.createElement("input");
    amtInp.id = "contact-inline-amt-input";
    amtInp.className = "contact-inline-input";
    amtInp.type = "number";
    amtInp.min = "0";
    amtInp.inputMode = "decimal";
    amtInp.readOnly = lnFixedSats > 0;
    amtInp.disabled = st.busy;

    const chips = document.createElement("div");
    chips.className = "contact-inline-chips";
    for (const [label, pct] of [
      ["25%", 0.25],
      ["50%", 0.5],
      ["Max", 1],
    ]) {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "btn small secondary";
      chip.textContent = label;
      chip.disabled = lnFixedSats > 0 || st.busy || bal.maxSats <= 0;
      chip.onclick = () => {
        if (lnFixedSats > 0 || st.busy) return;
        st.isMax = pct >= 1;
        if (st.denom === "fiat" && sp > 0) {
          const val = pct >= 1 ? bal.maxFiat : Math.floor(bal.maxFiat * pct * 100 + 1e-6) / 100;
          st.rawInput = val > 0 ? val.toFixed(2) : "";
        } else {
          const val = pct >= 1 ? bal.maxSats : Math.floor(bal.maxSats * pct);
          st.rawInput = val > 0 ? String(val) : "";
        }
        amtInp.value = st.rawInput;
        syncInlinePreview();
      };
      chips.appendChild(chip);
    }
    inputRow.append(amtInp, chips);

    // 4. Preview / route / validation line
    const preview = document.createElement("div");
    preview.className = "contact-inline-preview";

    // 5. Actions row
    const actions = document.createElement("div");
    actions.className = "contact-inline-actions";
    const sendNowBtn = document.createElement("button");
    sendNowBtn.type = "button";
    sendNowBtn.className = "btn small primary";
    sendNowBtn.textContent = st.busy ? "Sending…" : "Send Now";
    sendNowBtn.onclick = () => executeInlineContactSend(c, sendNowBtn);

    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn small secondary";
    cancelBtn.textContent = "Cancel";
    cancelBtn.disabled = st.busy;
    cancelBtn.onclick = () => toggleInlineContactSend(c);
    actions.append(sendNowBtn, cancelBtn);

    const syncInputAttrs = () => {
      const isFiat = st.denom === "fiat";
      fiatBtn.classList.toggle("active", isFiat);
      satsBtn.classList.toggle("active", !isFiat);
      amtInp.step = isFiat ? "0.01" : "1";
      amtInp.placeholder = isFiat ? `Amount in ${cur} (e.g. 5.00)` : "Amount in sats (e.g. 5000)";
      amtInp.value = st.rawInput;
    };

    const syncInlinePreview = () => {
      const plan = planCombinedContactSend({
        rawAmount: st.rawInput,
        denom: st.denom,
        isMax: st.isMax,
        availSats: spendableForContactSend(displayedAvailSats(), info.mode),
        positions: fiatSendPositions(),
        currency: cur,
        spots,
        userEquitySats,
        minSats: info.mode === "ln" ? 1 : 350,
        mode: info.mode || "ark",
      });
      preview.classList.remove("error");
      if (!String(st.rawInput || "").trim() && !st.isMax) {
        preview.textContent = `Enter an amount in ${st.denom === "fiat" ? cur : "sats"} (Spending + ${cur} Stable combined).`;
        sendNowBtn.disabled = true;
        return;
      }
      if (!plan.ok) {
        preview.classList.add("error");
        preview.textContent = `⚠ ${plan.error}`;
        sendNowBtn.disabled = true;
        return;
      }
      const eq =
        st.denom === "fiat"
          ? `≈ ${plan.payingSats.toLocaleString()} sats`
          : sp > 0
          ? `≈ ${fmtFiat(plan.totalFiat, cur)}`
          : "";
      const route =
        plan.source === "spending"
          ? `Uses Spending BTC (${plan.spendingSats.toLocaleString()} sats)`
          : plan.spendingSats > 0
          ? `Uses ${plan.spendingSats.toLocaleString()} sats Spending + ~${fmtFiat(plan.stableDebitFiat, cur)} from ${cur} Stable`
          : `Uses ~${fmtFiat(plan.stableDebitFiat, cur)} from ${cur} Stable`;
      preview.textContent = eq ? `${eq} · ${route}` : route;
      sendNowBtn.disabled = !readyUri || st.busy;
    };

    const switchDenom = (newDenom) => {
      if (st.denom === newDenom || st.busy) return;
      if (newDenom === "fiat" && !(sp > 0)) return;
      if (st.isMax) {
        st.rawInput = newDenom === "fiat" ? bal.maxFiat.toFixed(2) : String(bal.maxSats);
      } else if (String(st.rawInput || "").trim()) {
        const conv = convertContactAmount({ amount: st.rawInput, fromDenom: st.denom, spot: sp });
        if (conv) st.rawInput = conv;
      }
      st.denom = newDenom;
      syncInputAttrs();
      syncInlinePreview();
      if (!amtInp.readOnly) amtInp.focus();
    };

    fiatBtn.onclick = () => switchDenom("fiat");
    satsBtn.onclick = () => switchDenom("sats");
    amtInp.oninput = () => {
      st.rawInput = amtInp.value;
      st.isMax = false;
      syncInlinePreview();
    };

    syncInputAttrs();
    syncInlinePreview();
    wrap.append(head, balLine, inputRow, preview, actions);
    return wrap;
  };

  const setContactsViewMode = async (mode) => {
    const isConnect = mode === "connect";
    $("contacts-tab-list")?.classList.toggle("active", !isConnect);
    $("contacts-tab-list")?.setAttribute("aria-selected", !isConnect ? "true" : "false");
    $("contacts-tab-connect")?.classList.toggle("active", isConnect);
    $("contacts-tab-connect")?.setAttribute("aria-selected", isConnect ? "true" : "false");
    $("contacts-list-view")?.classList.toggle("hidden", isConnect);
    $("contacts-connect-view")?.classList.toggle("hidden", !isConnect);
    if (!isConnect) {
      stopContactConnectActivity();
      renderAllContactLists();
      return;
    }
    const id = appWallet?.authIdentity || appWallet?.nostrKey;
    if (id?.npub) {
      if ($("connect-my-npub")) $("connect-my-npub").textContent = id.npub;
      const canvas = $("connect-qr-canvas");
      if (canvas) {
        try {
          await QRCode.toCanvas(canvas, `nostr:${id.npub}`, { width: 184, margin: 1, errorCorrectionLevel: "M" });
        } catch {}
      }
    }
  };

  const openContactsPanel = (mode = "list") => {
    stopSendScan?.();
    stopNearbyScan();
    stopNearbyBroadcast();
    const panel = $("contacts-panel");
    if (!panel) return;
    panel.classList.remove("hidden");
    reveal(panel);
    setContactsViewMode(mode);
    if (!contactsLoaded) refreshContacts({ silent: true });
    panel.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  $("contacts-btn")?.addEventListener("click", () => {
    const panel = $("contacts-panel");
    if (!panel) return;
    if (!panel.classList.contains("hidden")) {
      stopContactConnectActivity();
      panel.classList.add("hidden");
      return;
    }
    openContactsPanel("list");
  });
  $("contacts-refresh-btn")?.addEventListener("click", () => refreshContacts());
  $("contacts-tab-list")?.addEventListener("click", () => setContactsViewMode("list"));
  $("contacts-tab-connect")?.addEventListener("click", () => setContactsViewMode("connect"));
  $("send-contact-connect-btn")?.addEventListener("click", () => openContactsPanel("connect"));
  $("recv-contact-connect-btn")?.addEventListener("click", () => openContactsPanel("connect"));

  document.querySelectorAll("[data-main-ctab]").forEach((btn) => {
    btn.onclick = () => {
      contactsMainTab = btn.getAttribute("data-main-ctab") || "all";
      document.querySelectorAll("[data-main-ctab]").forEach((b) =>
        b.classList.toggle("active", b === btn)
      );
      renderAllContactLists();
    };
  });
  if ($("contacts-search-input")) $("contacts-search-input").oninput = () => renderAllContactLists();

  if ($("send-contact-btn")) {
    $("send-contact-btn").onclick = () => {
      const box = $("send-contacts-box");
      if (!box) return;
      const willOpen = box.classList.contains("hidden");
      if (willOpen) {
        stopSendScan?.();
        stopNearbyScan();
      }
      box.classList.toggle("hidden", !willOpen);
      $("send-contact-btn").textContent = willOpen ? "✕ Stop" : "👤 Send to contact";
      if (willOpen) {
        if (!contactsLoaded) refreshContacts({ silent: true });
        renderAllContactLists();
      }
    };
  }
  document.querySelectorAll("[data-send-ctab]").forEach((btn) => {
    btn.onclick = () => {
      contactsSendTab = btn.getAttribute("data-send-ctab") || "all";
      document.querySelectorAll("[data-send-ctab]").forEach((b) =>
        b.classList.toggle("active", b === btn)
      );
      renderAllContactLists();
    };
  });
  if ($("send-contact-search")) $("send-contact-search").oninput = () => renderAllContactLists();

  const renderConnectFoundPeers = () => {
    const list = $("connect-found-list");
    if (!list) return;
    list.textContent = "";
    const myPub = (appWallet?.authIdentity?.pubHex || appWallet?.nostrKey?.pubHex || "").toLowerCase();
    for (const peer of connectFoundPeers.values()) {
      if (peer.pubHex === myPub) continue;
      const row = document.createElement("div");
      row.className = "contact-row";
      const via = peer.via === "geo" ? "📍 location" : peer.via === "qr" ? "📷 QR" : "🔊 sound";
      const info = makePeerInfoEl({ ...peer, name: peer.name || "Nostr User" });
      const tag = document.createElement("span");
      tag.className = "contact-badge";
      tag.textContent = via;
      info.appendChild(tag);
      const btn = document.createElement("button");
      btn.type = "button";
      const already = followingSet.has(peer.pubHex);
      btn.className = `btn small ${already ? "secondary" : "primary"}`;
      btn.textContent = already ? "✓ Following" : "+ Follow";
      btn.disabled = already;
      btn.onclick = async () => {
        btn.disabled = true;
        const ok = await followContactPubkey(peer.pubHex, {
          name: peer.name || "",
          relayHint: peer.relayHint || "",
        });
        if (ok) renderConnectFoundPeers();
        else btn.disabled = false;
      };
      row.append(makePeerAvatarEl(peer), info, btn);
      list.appendChild(row);
    }
  };

  $("connect-sound-btn")?.addEventListener("click", async () => {
    if (connectBroadcast?.mode === "sound") {
      stopContactConnectActivity();
      return;
    }
    stopContactConnectActivity();
    const id = appWallet?.authIdentity || appWallet?.nostrKey;
    if (!id?.pubHex) return;
    const token = generateNearbyToken();
    const code = formatNearbyCode(token);
    const built = buildConnectBeacon(token, {
      pubHex: id.pubHex,
      privHex: id.privHex || null,
      name: nostrProfile?.name || "",
      picture: nostrProfile?.picture || "",
    });
    connectBroadcast = { mode: "sound", token };
    const btn = $("connect-sound-btn");
    if (btn) {
      btn.textContent = "⏹ Stop sound broadcast";
      btn.classList.replace("secondary", "primary");
    }
    if ($("connect-broadcast-code")) $("connect-broadcast-code").textContent = code;
    $("connect-broadcast-code-row")?.classList.remove("hidden");
    if ($("connect-broadcast-status")) $("connect-broadcast-status").textContent = "🔊 Broadcasting npub via sound…";
    $("connect-broadcast-box")?.classList.remove("hidden");
    try {
      await Promise.all([
        publishConnectBeacon(built.event, getNostrRelays()),
        playAcousticToken(token).catch(() => {}),
      ]);
      if (connectBroadcast?.mode === "sound" && $("connect-broadcast-status")) {
        $("connect-broadcast-status").textContent = `🔊 Broadcast live for 3 min — or share code ${code}.`;
      }
    } catch (err) {
      reportCaught(err, "renderConnectFoundPeers");
      if ($("connect-broadcast-status")) {
        $("connect-broadcast-status").textContent = `⚠ Connect broadcast failed: ${err?.message || err}`;
      }
    }
  });

  $("connect-geo-btn")?.addEventListener("click", async () => {
    if (connectBroadcast?.mode === "geo") {
      stopContactConnectActivity();
      return;
    }
    stopContactConnectActivity();
    const id = appWallet?.authIdentity || appWallet?.nostrKey;
    if (!id?.pubHex) return;
    if (!window.confirm(CONNECT_GEO_WARNING)) return;
    const btn = $("connect-geo-btn");
    if (btn) {
      btn.textContent = "⏹ Stop location broadcast";
      btn.classList.replace("secondary", "primary");
    }
    $("connect-broadcast-code-row")?.classList.add("hidden");
    if ($("connect-broadcast-status")) $("connect-broadcast-status").textContent = "📍 Reading your location…";
    $("connect-broadcast-box")?.classList.remove("hidden");
    try {
      const { lat, lon } = await getBrowserLocation();
      const built = buildGeoConnectBeacon({
        lat,
        lon,
        pubHex: id.pubHex,
        privHex: id.privHex || null,
        name: nostrProfile?.name || "",
        picture: nostrProfile?.picture || "",
      });
      connectBroadcast = { mode: "geo" };
      await publishConnectBeacon(built.event, getNostrRelays());
      if (connectBroadcast?.mode === "geo" && $("connect-broadcast-status")) {
        $("connect-broadcast-status").textContent = "⚠ Location Connect beacon active for ~15 min.";
      }
    } catch (err) {
      stopContactConnectActivity();
      if ($("connect-broadcast-status")) {
        $("connect-broadcast-status").textContent = geoErrorText(err);
      }
      $("connect-broadcast-box")?.classList.remove("hidden");
    }
  });

  $("connect-listen-btn")?.addEventListener("click", () => {
    if (connectListenActive) {
      stopContactConnectActivity();
      return;
    }
    stopContactConnectActivity();
    connectListenActive = true;
    const btn = $("connect-listen-btn");
    if (btn) btn.textContent = "⏹ Stop listening";
    const status = $("connect-listen-status");
    if (status) {
      status.textContent = "🎤 Listening for Connect sound…";
      status.classList.remove("hidden");
    }
    stopConnectListen = startAcousticListen({
      onToken: async (tok) => {
        if (!connectListenActive) return;
        const peers = await fetchConnectBeacons(tok, { relays: getNostrRelays() }).catch(() => []);
        if (!connectListenActive) return;
        for (const p of peers) connectFoundPeers.set(p.pubHex, p);
        renderConnectFoundPeers();
        if (peers.length > 0 && status) {
          status.textContent = `Found ${peers.length} Nostr contact(s) — tap Follow below.`;
        }
      },
      onError: (err) => {
        if (status) status.textContent = micErrorText(err);
      },
    });
  });

  $("connect-geo-scan-btn")?.addEventListener("click", async () => {
    const status = $("connect-listen-status");
    const btn = $("connect-geo-scan-btn");
    if (btn) {
      btn.disabled = true;
      btn.textContent = "📍 Searching…";
    }
    if (status) {
      status.textContent = "📍 Searching nearby Connect beacons…";
      status.classList.remove("hidden");
    }
    try {
      const { lat, lon } = await getBrowserLocation();
      const peers = await fetchGeoConnectBeacons({ lat, lon, relays: getNostrRelays() });
      for (const p of peers) connectFoundPeers.set(p.pubHex, p);
      renderConnectFoundPeers();
      if (status) {
        status.textContent =
          peers.length > 0 ? `Found ${peers.length} nearby Nostr contact(s).` : "No nearby Connect beacons found right now.";
      }
    } catch (err) {
      if (status) status.textContent = geoErrorText(err);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = "📍 Nearby (Location)";
      }
    }
  });

  const lookupConnectCode = async () => {
    const tok = parseNearbyCode($("connect-code-input")?.value);
    const status = $("connect-listen-status");
    if (!tok) {
      if (status) {
        status.textContent = "Enter an 8-character Connect code (e.g. 7K9M-2P4X).";
        status.classList.remove("hidden");
      }
      return;
    }
    if (status) {
      status.textContent = "Looking up Connect beacon…";
      status.classList.remove("hidden");
    }
    const peers = await fetchConnectBeacons(tok, { relays: getNostrRelays() }).catch(() => []);
    for (const p of peers) connectFoundPeers.set(p.pubHex, p);
    renderConnectFoundPeers();
    if (status) {
      status.textContent =
        peers.length > 0 ? `Found ${peers.length} Nostr contact(s) — tap Follow.` : "No Connect beacon found for that code.";
    }
  };
  $("connect-code-btn")?.addEventListener("click", lookupConnectCode);
  $("connect-code-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      lookupConnectCode();
    }
  });

  $("connect-scan-btn")?.addEventListener("click", () => {
    if (stopConnectScan) {
      stopConnectScan();
      return;
    }
    stopSendScan?.();
    const box = $("connect-scan-video-box");
    const video = $("connect-scan-video");
    const btn = $("connect-scan-btn");
    if (!box || !video || !btn) return;
    box.classList.remove("hidden");
    btn.textContent = "Stop Camera";
    stopConnectScan = startQrScan({
      video,
      onResult: async (raw) => {
        const parsed = parseNostrPubkeyInput(raw);
        if (!parsed) {
          showToast("Scanned QR is not a valid Nostr npub1… / nprofile1…", 4000);
          return;
        }
        connectFoundPeers.set(parsed.pubHex, {
          pubHex: parsed.pubHex,
          npub: parsed.npub,
          name: "",
          picture: "",
          verified: true,
          via: "qr",
          relayHint: parsed.relays[0] || "",
        });
        renderConnectFoundPeers();
        const profMap = await fetchProfilesBatch([parsed.pubHex], getNostrRelays(), 2500).catch(() => new Map());
        const prof = profMap.get(parsed.pubHex);
        if (prof) {
          connectFoundPeers.set(parsed.pubHex, {
            ...connectFoundPeers.get(parsed.pubHex),
            name: prof.name || "",
            picture: prof.picture || "",
          });
          renderConnectFoundPeers();
        }
        showToast(`📷 Scanned ${prof?.name || nearbyFingerprint(parsed.npub)} — tap Follow`, 4500);
      },
      onError: (err) => showToast(cameraErrorText(err), 6000),
      onStop: () => {
        stopConnectScan = null;
        box.classList.add("hidden");
        btn.textContent = "📷 Scan QR";
      },
    });
  });

  $("connect-follow-btn")?.addEventListener("click", async () => {
    const inp = $("connect-npub-input");
    const parsed = parseNostrPubkeyInput(inp?.value);
    if (!parsed) {
      showToast("Enter a valid npub1…, nprofile1…, or 64-hex pubkey", 4000);
      return;
    }
    const ok = await followContactPubkey(parsed.pubHex, { relayHint: parsed.relays[0] || "" });
    if (ok && inp) inp.value = "";
  });

  function openSendPanel(source) {
    stopSendScan?.();
    stopNearbyScan();
    stopNearbyBroadcast();
    renderSelectedNearbyPeer(null);
    const panel = $("send-panel");
    if (!panel.classList.contains("hidden") && sendSource === source) {
      panel.classList.add("hidden");
      return;
    }
    sendSource = source;
    sendIsMax = false;
    $("deposit-panel").classList.add("hidden");
    $("vault-panel").classList.add("hidden");
    $("spending-l1-exit-panel")?.classList.add("hidden");
    stopStableAutoReceive();
    const isVault = source === "vault";
    const isStable = source === "stable";
    $("send-heading").textContent = isVault
      ? "Send from Bitcoin Vault (Onchain L1)"
      : isStable
      ? `Send from ${activeCurrency} backed by BTC`
      : "Send from Spending";
    $("send-addr-label").innerHTML = isVault
      ? "Recipient Bitcoin L1 Address (<code>tb1…</code> or <code>bitcoin:…</code>)"
      : "Recipient (<code>bitcoin:…</code> BIP-21, <code>lntbs…</code> Lightning, <code>tark1…</code> instant, or <code>tb1…</code> L1)";
    $("send-addr-input").placeholder = isVault ? "tb1… or bitcoin:…" : "bitcoin:…, lntbs…, tark1… or tb1…";
    const satsInp = $("send-sats-input");
    satsInp.value = "";
    satsInp.readOnly = false;
    if (isStable) {
      $("send-amt-label").textContent = `Amount (${activeCurrency})`;
      satsInp.step = "0.01";
      satsInp.min = "0.10";
      satsInp.placeholder = "e.g. 2.50";
    } else {
      $("send-amt-label").textContent = "Amount (sats)";
      satsInp.step = "100";
      satsInp.min = "350";
      satsInp.placeholder = "e.g. 2000";
    }
    $("send-from-position").value = "";
    const slot = $(isVault ? "vault-drawer-slot" : isStable ? "stable-drawer-slot" : "spending-drawer-slot");
    if (slot) slot.appendChild(panel);
    panel.classList.remove("hidden");
    reveal(panel);
    updateSendUi();
  }

  $("send-toggle").onclick = () => openSendPanel("spending");
  $("vault-send-toggle").onclick = () => openSendPanel("vault");
  $("stable-send-toggle").onclick = () => openSendPanel("stable");
  $("send-cancel-btn").onclick = () => {
    stopNearbyScan();
    renderSelectedNearbyPeer(null);
    $("send-panel").classList.add("hidden");
  };
  $("send-addr-input").oninput = () => {
    renderSelectedNearbyPeer(null);
    updateSendUi();
  };
  $("send-from-position").onchange = updateSendUi;
  $("send-sats-input").oninput = () => {
    sendIsMax = false;
    updateSendUi();
  };

  document.querySelectorAll(".send-pct").forEach((btn) => {
    btn.onclick = () => {
      if ($("send-sats-input").readOnly) return;
      const pct = Number(btn.getAttribute("data-pct"));
      if (sendSource === "stable") {
        const val = Math.floor(fiatSendable() * pct * 100 + 1e-6) / 100;
        $("send-sats-input").value = val > 0 ? val.toFixed(2) : "";
      } else {
        const srcBal = sendSource === "vault" ? lastVaultSats : lastAvailSats;
        sendIsMax = sendSource === "vault" && pct >= 1;
        const val = Math.floor(srcBal * pct);
        $("send-sats-input").value = val > 0 ? val : "";
      }
      updateSendUi();
    };
  });

  $("send-submit-btn").onclick = async () => {
    const addr = $("send-addr-input").value.trim();
    const sats = getSendAmountSats();
    const info = detectSendMode(addr);
    const targetAddr = info.target || addr;
    if (info.mode !== "ark" && info.mode !== "l1" && info.mode !== "ln" && info.mode !== "vault-l1") {
      showToast(
        sendSource === "vault"
          ? "Enter a valid Bitcoin L1 address (tb1…)"
          : "Enter a valid BIP-21 URI, Lightning invoice, tark1… (Arkade), or tb1… (Bitcoin L1) address",
        4000
      );
      return;
    }
    const maxBal =
      sendSource === "vault"
        ? lastVaultSats
        : sendSource === "stable"
        ? Infinity // checked against the fiat balance by planFiatSend
        : lastAvailSats;
    if (info.mode !== "ln" && !sendIsMax && (sats <= 0 || sats > maxBal)) {
      showToast(`Enter an amount between 1 and ${maxBal.toLocaleString()} sats`, 4000);
      return;
    }
    if (walletBusyGuard()) return;
    const btn = $("send-submit-btn");
    const sendSticky = info.mode === "vault-l1";
    const spSend = spots[activeCurrency] || spots.USD || 60_000;
    let effectiveSats = info.mode === "vault-l1" && sendIsMax ? lastVaultSats : sats;
    if (info.mode === "ln" && effectiveSats <= 0 && appWallet) {
      try {
        effectiveSats = Number(appWallet.decodeLightningInvoice(targetAddr).amountSats || 0);
      } catch {}
    }
    const typedFiat = sendSource === "stable" ? Number($("send-sats-input")?.value || 0) : 0;
    const sendDeltaMap =
      info.mode === "vault-l1"
        ? { vault: -effectiveSats }
        : sendSource === "stable"
        ? {
            stable: -(
              typedFiat > 0
                ? Math.round(typedFiat * 100) / 100
                : effectiveSats > 0
                ? Number(((effectiveSats / 1e8) * spSend).toFixed(2))
                : 0
            ),
          }
        : { spending: -effectiveSats };
    const sendPendingId = pendingDeltas.add({
      deltas: sendDeltaMap,
      baseline: currentTierBalances(),
      sticky: sendSticky,
    });
    renderPendingDeltas();
    btn.disabled = true;
    try {
      await walletTx.run("Sending", async () => {
      const pay = async (sats) => {
        btn.textContent =
          info.mode === "vault-l1"
            ? "Broadcasting L1 tx…"
            : info.mode === "ln"
            ? "Paying Lightning…"
            : info.mode === "ark"
            ? "Sending on Arkade…"
            : "Sending to Bitcoin L1…";

        if (info.mode === "vault-l1") {
          const res = await appWallet.sendFromVault(targetAddr, sendIsMax ? "max" : sats);
          showToast(
            `Sent ${res.amountSats.toLocaleString()} sats from Vault L1 (fee ${res.feeSats} sats · ${res.txid.slice(0, 10)}…)`,
            5500
          );
          return res;
        }
        if (info.mode === "ln") {
          const res = await appWallet.payLightningInvoice(targetAddr);
          showToast(`⚡ Lightning invoice paid! (${String(res.txid || res.preimage || "").slice(0, 10)}…)`, 5000);
          return res;
        }
        const txid =
          info.mode === "ark"
            ? await appWallet.sendArk(targetAddr, sats)
            : await appWallet.offboardToL1(targetAddr, sats, (ev) => {
                if (ev?.type) btn.textContent = `Batch: ${ev.type}`;
              });
        showToast(
          info.mode === "ark"
            ? `Sent ${sats.toLocaleString()} sats on Arkade (${String(txid).slice(0, 10)}…)`
            : `Sent ${sats.toLocaleString()} sats to Bitcoin L1 (${String(txid).slice(0, 10)}…)`
        );
        return { txid };
      };

      if (sendSource === "stable") await withFiatSendLock(() => sendFromFiatWallet({ info, targetAddr, pay, btn }));
      else await pay(sats);

      $("send-addr-input").value = "";
      $("send-sats-input").value = "";
      $("send-sats-input").readOnly = false;
      sendIsMax = false;
      stopNearbyScan();
      renderSelectedNearbyPeer(null);
      $("send-panel").classList.add("hidden");
      await refresh();
      });
    } catch (e) {
      reportCaught(e, "pay");
      pendingDeltas.remove(sendPendingId);
      renderPendingDeltas();
      showToast(`Send failed: ${e.message}`, 5000);
    } finally {
      if (!sendSticky) {
        pendingDeltas.remove(sendPendingId);
        renderPendingDeltas();
      }
      btn.disabled = false;
      btn.textContent = "Send Now";
    }
  };
  const openSettingsAt = ({ expandAdvanced = false, focusId = null, scrollTarget = null } = {}) => {
    const panel = $("settings-panel");
    if (!panel) return;
    panel.classList.remove("hidden");
    if (expandAdvanced && $("advanced-settings")) {
      $("advanced-settings").open = true;
      refreshNostracleReputation();
    }
    renderEmergencyL1Summary();
    (scrollTarget ? $(scrollTarget) : panel)?.scrollIntoView({ behavior: "smooth", block: "start" });
    if (focusId) $(focusId)?.focus();
  };

  $("settings-btn").onclick = () => {
    const panel = $("settings-panel");
    const willOpen = panel.classList.contains("hidden");
    panel.classList.toggle("hidden");
    if (willOpen) {
      renderEmergencyL1Summary();
      panel.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };
  if ($("ark-status-pill")) {
    $("ark-status-pill").onclick = () => openSettingsAt({ expandAdvanced: true, scrollTarget: "emergency-l1-box" });
  }
  if ($("offline-emergency-l1-btn")) {
    $("offline-emergency-l1-btn").onclick = () => openSettingsAt({ expandAdvanced: true, scrollTarget: "emergency-l1-box" });
  }
  if ($("offline-open-settings-btn")) {
    $("offline-open-settings-btn").onclick = () =>
      openSettingsAt({ expandAdvanced: true, focusId: "ark-url-input", scrollTarget: "ark-url-input" });
  }
  if ($("cleanup-coins-refresh")) $("cleanup-coins-refresh").onclick = () => renderCoinCleanup(true);
  if ($("cleanup-coins-btn")) {
    $("cleanup-coins-btn").onclick = async () => {
      if (walletBusyGuard()) return;
      const c = coinCleanupInfo;
      if (!c?.needed) return;
      const ok = window.confirm(
        c.freeNow
          ? `Renew your ${c.count} Spending coins as one coin in the next Arkade batch?\n\nFree. An exit to L1 then takes about ${c.stepsAfter} instead of ${c.stepsNow} L1 transactions.`
          : `Renew your ${c.count} Spending coins as one coin in the next Arkade batch?\n\nArkade fee: about ${c.renewFeeSats.toLocaleString("en-US")} sats, taken from your coins. Waiting until every coin has less than 6 days left makes it free.\nAn exit to L1 then takes about ${c.stepsAfter} instead of ${c.stepsNow} L1 transactions (saves ~${c.savingSats.toLocaleString("en-US")} sats at today's fee rate).`
      );
      if (!ok) return;
      const btn = $("cleanup-coins-btn");
      btn.disabled = true;
      const progress = startTxStatus();
      try {
        const r = await walletTx
          .run("Cleaning up Spending coins", () => appWallet.cleanupSpendingCoins({ onStatus: progress.set }))
          .finally(() => progress.stop());
        showToast(`🧹 ${r.count} Spending coins are now one coin in an Arkade batch, with a short exit to L1`, 7000);
        await refresh();
      } catch (e) {
        reportCaught(e, "cleanupSpendingCoins");
        showToast(`Clean-up failed: ${e?.message || e}. Your coins are unchanged.`, 7000);
      } finally {
        renderCoinCleanup(true);
      }
    };
  }
  if ($("settings-exit-spending-btn")) {
    $("settings-exit-spending-btn").onclick = async () => {
      $("settings-panel")?.classList.add("hidden");
      await openSpendingL1ExitPanel();
      $("spending-l1-exit-panel")?.scrollIntoView({ behavior: "smooth", block: "center" });
    };
  }
  if ($("settings-exit-positions-btn")) {
    $("settings-exit-positions-btn").onclick = async () => {
      $("settings-panel")?.classList.add("hidden");
      const openArkPos = Object.values(loadPositions()).filter((p) => p?.status === "open" && !p.onchain);
      if (openArkPos[0]?.positionId) {
        openExitDrawers.add(openArkPos[0].positionId);
        expandedPositions.add(openArkPos[0].positionId);
      }
      setSectionOpen("positions-body", true);
      reveal($("positions-card"));
      renderPositions();
      $("positions-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
      if (openArkPos[0]?.vtxoTxid) {
        const op = `${openArkPos[0].vtxoTxid}:${Number(openArkPos[0].vtxoVout || 0)}`;
        await ensureUnrollPlan(op, "position", openArkPos[0].positionId);
        renderPositions();
      }
    };
  }
  if ($("export-unroll-cache-btn")) {
    $("export-unroll-cache-btn").onclick = () => {
      const cfg = getArkServerConfig();
      const pkg = exportOfflineUnrollBackup({
        store: appWallet?.unrollStore,
        positions: loadPositions(),
        arkInfo: appWallet?.info || null,
        arkUrl: cfg.arkUrl,
      });
      const blob = new Blob([JSON.stringify(pkg, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `p2pfiat-emergency-l1-${getArkScope() || "mutinynet"}.json`;
      a.click();
      showToast(
        `Exported offline exit cache (${Object.keys(pkg.unrollStore?.spending || {}).length} Spending, ${pkg.openPositions.length} open DLCs)`,
        5000
      );
    };
  }
  if ($("import-unroll-cache-btn") && $("import-unroll-cache-file")) {
    $("import-unroll-cache-btn").onclick = () => $("import-unroll-cache-file")?.click();
    $("import-unroll-cache-file").onchange = async (ev) => {
      const file = ev.target?.files?.[0];
      ev.target.value = "";
      if (!file) return;
      try {
        if (!appWallet?.unrollStore) throw new Error("Wallet is not initialized yet");
        const txt = await file.text();
        // only coins of this wallet: its own Spending script, or an open position's contract
        const positionScripts = new Map(
          Object.values(loadPositions())
            .filter((p) => p?.status === "open" && p.vtxoTxid && p.contractPkScriptHex)
            .map((p) => [`${p.vtxoTxid}:${Number(p.vtxoVout || 0)}`, p.contractPkScriptHex])
        );
        const res = importOfflineUnrollBackup(appWallet.unrollStore, txt, {
          ownSpendingScriptHex: hex.encode(appWallet.userArkScript.pkScript),
          positionScripts,
        });
        renderEmergencyL1Summary();
        updateArkStatusUi(arkOnlineState);
        showToast(
          `Imported exit cache: +${res.spendingImported} Spending, +${res.positionsImported} positions, +${res.psbtsImported} virtual txs` +
            (res.rejected > 0 ? `; ${res.rejected} entr${res.rejected === 1 ? "y" : "ies"} skipped (not this wallet's coins, or incomplete)` : ""),
          6500
        );
      } catch (e) {
        reportCaught(e, "#import-unroll-cache-file");
        showToast(`Import failed: ${e.message}`, 5000);
      }
    };
  }
  if ($("scan-lost-positions-btn")) {
    $("scan-lost-positions-btn").onclick = async () => {
      const btn = $("scan-lost-positions-btn");
      if (!appWallet?.scanLostPositions) {
        showToast("Wallet is not initialized yet", 3500);
        return;
      }
      const extraRaw = $("scan-extra-pubkey")?.value?.trim() || "";
      const extra = extraRaw ? parseNostrPubkeyInput(extraRaw) : null;
      if (extraRaw && !extra) {
        showToast("Enter a valid npub1…, nprofile1… or 64-hex pubkey", 4000);
        return;
      }
      btn.disabled = true;
      btn.textContent = "🔍 Scanning…";
      try {
        const { counterparties, quorums } = collectScanInputs({
          offers: orderBook.getOffers({}),
          positions: Object.values(loadPositions()),
          extraPubkeys: extra ? [extra.pubHex] : [],
          poolQuorums: scanPoolQuorums(),
        });
        const res = await appWallet.scanLostPositions({ counterparties, quorums });
        const how = arkOnlineState
          ? `${res.checked.arkTxs} of your Ark txs and ${res.checked.scripts} contract scripts`
          : `${res.checked.esploraScripts} contract scripts on L1 (Arkade is offline)`;
        lastScanSummary =
          `Checked ${how}: ${res.found.length === 0 ? "no lost contract coins found" : `found ${res.found.length} contract coin${res.found.length === 1 ? "" : "s"}`}.` +
          (res.errors.length ? ` Some lookups failed: ${res.errors[0]}` : "");
        renderFoundContracts();
      } catch (e) {
        reportCaught(e, "#scan-lost-positions-btn");
        showToast(`Scan failed: ${e.message}`, 5000);
      } finally {
        btn.disabled = false;
        btn.textContent = "🔍 Scan";
      }
    };
  }
  if ($("nostr-backup-exit-cache-btn")) {
    $("nostr-backup-exit-cache-btn").onclick = async () => {
      const btn = $("nostr-backup-exit-cache-btn");
      if (!appWallet) {
        showToast("Wallet is not initialized yet", 3500);
        return;
      }
      btn.disabled = true;
      btn.textContent = "☁ Syncing…";
      try {
        const res = await backupExitCacheToNostr(appWallet, { force: true });
        if (res?.skipped) {
          showToast(`Exit cache sync skipped (${res.reason})`, 4500);
          return;
        }
        renderEmergencyL1Summary();
        const modeLabel = res.encoding === "gzip-b64" ? "gzip + NIP-44" : "NIP-44";
        showToast(
          `☁ Synced encrypted exit cache to Nostr (${formatByteSize(res.compressedBytes)} ${modeLabel}, ${res.chunkCount} event${res.chunkCount === 1 ? "" : "s"})`,
          5500
        );
      } catch (e) {
        reportCaught(e, "#nostr-backup-exit-cache-btn");
        showToast(`Nostr backup failed: ${e.message}`, 5000);
      } finally {
        btn.disabled = false;
        btn.textContent = "☁ Sync to Nostr";
      }
    };
  }
  if ($("nostr-restore-exit-cache-btn")) {
    $("nostr-restore-exit-cache-btn").onclick = async () => {
      const btn = $("nostr-restore-exit-cache-btn");
      if (!appWallet) {
        showToast("Wallet is not initialized yet", 3500);
        return;
      }
      btn.disabled = true;
      btn.textContent = "☁ Restoring…";
      try {
        const res = await restoreExitCacheFromNostr(appWallet);
        if (!res?.found) {
          showToast("No encrypted exit cache backup found on Nostr relays", 4500);
          return;
        }
        renderEmergencyL1Summary();
        updateArkStatusUi(arkOnlineState);
        showToast(
          `☁ Restored Nostr exit cache (${res.chunkCount} event${res.chunkCount === 1 ? "" : "s"}): ` +
            `+${res.spendingImported} Spending, +${res.positionsImported} positions, +${res.psbtsImported} virtual txs` +
            (res.rejected > 0 ? ` (${res.rejected} skipped)` : ""),
          6500
        );
      } catch (e) {
        reportCaught(e, "#nostr-restore-exit-cache-btn");
        showToast(`Nostr restore failed: ${e.message}`, 5000);
      } finally {
        btn.disabled = false;
        btn.textContent = "☁ Restore from Nostr";
      }
    };
  }
  $("nostr-pill").onclick = () => {
    const panel = $("settings-panel");
    panel.classList.remove("hidden");
    $("advanced-settings").open = true;
    refreshNostracleReputation();
    panel.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  $("advanced-settings").ontoggle = () => {
    if ($("advanced-settings").open) refreshNostracleReputation();
  };
  $("auto-paid-anchor").checked = autoPaidAnchorEnabled();
  $("auto-paid-anchor").onchange = () => {
    localStorage.setItem(LS_AUTO_PAID_ANCHOR, $("auto-paid-anchor").checked ? "1" : "0");
    refresh().catch(() => {});
  };
  $("bug-reports-toggle").checked = bugReportsEnabled();
  $("bug-reports-toggle").onchange = () => {
    localStorage.setItem(LS_BUG_REPORTS, $("bug-reports-toggle").checked ? "1" : "0");
  };
  $("bug-report-btn").onclick = async () => {
    const status = $("bug-report-status");
    if (!bugReportRecipientHex()) {
      status.textContent = "Bug reports are not set up in this build yet.";
      return;
    }
    const note = $("bug-report-note").value.trim();
    if (!note) {
      status.textContent = "Describe what went wrong first.";
      return;
    }
    $("bug-report-btn").disabled = true;
    status.textContent = "Sending…";
    try {
      await bugReporter.reportManual(note);
      $("bug-report-note").value = "";
      status.textContent = "Sent — thank you.";
    } catch (e) {
      status.textContent = `Could not send: ${plainError(e.message)}`;
    } finally {
      $("bug-report-btn").disabled = false;
    }
  };
  $("show-rolls").onchange = () => {
    localStorage.setItem(LS_SHOW_ROLLS, $("show-rolls").checked ? "1" : "0");
    renderHistory(lastHistory);
  };
  $("refresh-btn").onclick = async () => {
    await verifyOrderBookPof(true);
    renderOrderBook();
    refresh();
    fetchQuoteUi();
  };
  $("ob-auto-btn").onclick = () => {
    offerPick.clear();
    renderOrderBook();
    refresh();
    fetchQuoteUi();
    showToast("The app chooses the offer again");
  };

  document.querySelectorAll("[data-copy]").forEach((btn) => {
    btn.onclick = async () => {
      const txt = $(btn.getAttribute("data-copy")).textContent;
      await navigator.clipboard.writeText(txt);
      showToast("Copied to clipboard");
    };
  });

  const INVITE_APP_URL = "https://p2pfiat.github.io/";
  const INVITE_SHARE_TEXT = "Try p2pFiat — self-custody USD/EUR backed by BTC on Arkade";
  const inviteModal = $("invite-modal");
  const closeInviteModal = () => inviteModal?.classList.add("hidden");
  const openInviteModal = async () => {
    if (!inviteModal) return;
    if ($("invite-url-text")) $("invite-url-text").textContent = INVITE_APP_URL;
    const shareBtn = $("invite-share-btn");
    if (shareBtn) shareBtn.classList.toggle("hidden", typeof navigator?.share !== "function");
    inviteModal.classList.remove("hidden");
    const canvas = $("invite-qr-canvas");
    if (canvas) {
      try {
        await QRCode.toCanvas(canvas, INVITE_APP_URL, {
          width: 200,
          margin: 1,
          errorCorrectionLevel: "M",
        });
      } catch {}
    }
  };
  $("invite-open-btn")?.addEventListener("click", openInviteModal);
  $("invite-close-btn")?.addEventListener("click", closeInviteModal);
  $("invite-done-btn")?.addEventListener("click", closeInviteModal);
  inviteModal?.addEventListener("click", (e) => {
    if (e.target === inviteModal) closeInviteModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && inviteModal && !inviteModal.classList.contains("hidden")) {
      closeInviteModal();
    }
  });
  $("invite-share-btn")?.addEventListener("click", async () => {
    if (typeof navigator?.share !== "function") return;
    try {
      await navigator.share({ title: "p2pFiat", text: INVITE_SHARE_TEXT, url: INVITE_APP_URL });
    } catch (err) {
      reportCaught(err, "openInviteModal");
      if (err?.name !== "AbortError") showToast(`Share failed: ${err?.message || err}`, 3500);
    }
  });

  document.querySelectorAll(".chip[data-usd]").forEach((chip) => {
    chip.onclick = () => {
      clearAmountChips();
      chip.classList.add("active");
      offerPick.amountChanged();
      $("usd-input").value =
        activeSide === "long" ? chip.getAttribute("data-sats") || "5000" : chip.getAttribute("data-usd");
      renderOrderBook();
      fetchQuoteUi();
    };
  });

  // while typing already: the click on the button may follow at once
  $("usd-input").oninput = () => {
    clearAmountChips();
    offerPick.amountChanged();
    prepareOpenSoon();
  };
  $("usd-input").onchange = () => {
    renderOrderBook();
    fetchQuoteUi();
  };

  document.querySelectorAll(".cur-btn").forEach((btn) => {
    btn.onclick = () => {
      activeCurrency = btn.getAttribute("data-cur") || "USD";
      offerPick.clear();
      applyCurrencyUi();
      applyLiveSpot(activeCurrency);
      renderHistory(lastHistory);
      renderOrderBook();
      renderPendingDeltas();
      saveCurrentBalanceSnapshot();
      fetchQuoteUi();
    };
  });

  // BTC/Fiat toggle on the 2x Long BTC payoff chart (own class, so the currency
  // toggle above does not pick these up). Re-render via tickInterest().
  document.querySelectorAll("[data-chartcur]").forEach((btn) => {
    btn.onclick = () => {
      longChartMode = btn.getAttribute("data-chartcur") === "fiat" ? "fiat" : "btc";
      document
        .querySelectorAll("[data-chartcur]")
        .forEach((b) => b.classList.toggle("active", b.getAttribute("data-chartcur") === longChartMode));
      tickInterest();
    };
  });

  makeOrderForm = createMakeOrderForm({
    market: () => ({
      currency: activeCurrency,
      symbol: curSym(),
      spot: spots[activeCurrency] || spots.USD || 60000,
      offers: orderBook.getOffers({ pair: activePair() }),
      ownPubkey: appWallet?.nostrKey?.pubHex || "",
      renews: autoCoverNewPositions(),
      renewLeftPct: renewLeftNewPositions(),
    }),
    loadRates: (opts) => loadMarketRates({ storage: localStorage, ...opts }),
    onTake(offer, side, amount) {
      makeOrderForm.close();
      if (!isOrder(offer)) {
        const sp = spots[activeCurrency] || spots.USD || 60000;
        activeSide = side;
        clearAmountChips();
        applyCurrencyUi();
        if (amount > 0) $("usd-input").value = side === "long" ? Math.round((amount / sp) * 1e8) : amount;
      }
      pickOffer(offerKeyOf(offer), offer, amount);
      $("quote-box").scrollIntoView({ block: "center", behavior: "smooth" });
    },
  });

  document.querySelectorAll(".side-btn[data-side]").forEach((btn) => {
    btn.onclick = () => {
      const next = btn.getAttribute("data-side") === "long" ? "long" : "short";
      if (next !== activeSide) {
        offerPick.sideChanged();
        const sp = spots[activeCurrency] || spots.USD || 60000;
        const curVal = Number($("usd-input").value || 0);
        if (next === "long") {
          $("usd-input").value = sp > 0 && curVal > 0 ? Math.max(1000, Math.round((curVal / sp) * 1e8)) : 5000;
        } else {
          $("usd-input").value = sp > 0 && curVal > 0 ? Math.max(1, Math.round((curVal / 1e8) * sp)) : 2;
        }
      }
      activeSide = next;
      applyCurrencyUi();
      renderOrderBook();
      fetchQuoteUi();
    };
  });

  $("p2p-order-toggle").onclick = () => {
    if (makeOrderForm.isOpen()) return makeOrderForm.close();
    makeOrderForm.open({ amount: getActiveTradeNotionalFiat() || 5, side: activeSide });
  };

  $("p2p-publish-btn").onclick = async () => {
    const { error, ...order } = makeOrderForm.order();
    if (error) {
      showToast(error);
      return;
    }
    if (walletBusyGuard({ mayQueue: true })) return;
    if (order.longLock && order.side === "long" && !window.confirm(lockLongText(order.termSecs, order.currency))) return;
    const btn = $("p2p-publish-btn");
    btn.disabled = true;
    btn.textContent = "Publishing to Order Book…";
    combiner.reset(); // nothing is combined for another amount while the order is out
    try {
      // in the queue: a transaction that is still running may be using the coin for this order
      const res = await runWithStatus("Posting your order", (onStatus) =>
        runOwnPayoutOp(
          () => appWallet.postP2pOrder({ ...order, displayName: nostrProfile?.name || "", onOrderFilled, onStatus }),
          () => 0
        )
      );
      makeOrderForm.close();
      renderMyP2pOrderBanner();
      showToast(`P2P Order live on ${res.accepted}/${res.total} relays — keep tab open to match!`, 5000);
    } catch (e) {
      reportCaught(e, "#p2p-publish-btn");
      showToast(`Post order failed: ${e.message}`, 5000);
    } finally {
      btn.disabled = false;
      btn.textContent = "Publish Order";
    }
  };

  $("ob-rate-source").href = MARKET_SOURCE_URL;
  $("ob-toggle-btn").onclick = () => {
    $("orderbook-drawer").classList.toggle("hidden");
    renderOrderBook();
  };

  $("lock-autocover").checked = autoCoverNewPositions();
  $("lock-autocover").onchange = (e) => {
    setAutoCoverNewPositions(e.target.checked);
    makeOrderForm?.refresh(); // its rules say whether the app renews by itself
  };
  $("lock-renew-slide").innerHTML = renewSliderHtml(`id="lock-renew-left"`, lastRenewLeft());
  $("lock-renew-off").textContent = NO_RENEWAL_TEXT;
  const chooseRenewLeft = (pct) => {
    setRenewLeftNewPositions(pct);
    renderLockChoices();
    makeOrderForm?.refresh();
  };
  $("lock-renew-on").onchange = (e) => chooseRenewLeft(e.target.checked ? lastRenewLeft() : 0);
  $("lock-renew-left").oninput = (e) => chooseRenewLeft(RENEW_LEFT_STEPS[Number(e.target.value)]);
  renderLockChoices();
  {
    const sel = $("open-mode-select");
    const showDetail = () => ($("open-mode-detail").textContent = OPEN_MODE_TEXT[sel.value].detail);
    sel.innerHTML = OPEN_MODES.map((m) => `<option value="${m}">${OPEN_MODE_TEXT[m].label}</option>`).join("");
    sel.value = getOpenMode();
    showDetail();
    sel.onchange = () => {
      setOpenMode(sel.value);
      showDetail();
    };
  }

  // the second click of a double-click must not open another position
  const OPEN_AGAIN_MS = 3_000;
  let openSentAt = 0;
  let openClicks = 0;
  $("open-btn").onclick = async () => {
    const amt = getActiveTradeNotionalFiat();
    if (amt <= 0) return;
    if (Date.now() - openSentAt < OPEN_AGAIN_MS || walletBusyGuard({ mayQueue: true })) return;
    const click = ++openClicks;
    const resetOpenBtn = () => {
      if (click !== openClicks) return; // a later open uses the button now
      $("open-btn").disabled = false;
      applyCurrencyUi();
    };
    const selected = getSelectedLp();
    if (selected.longLock && activeSide === "long" && !window.confirm(lockLongText(selected.termSecs, activeCurrency))) return resetOpenBtn();
    const feeText = openFeeText(selected.offer, amt, curSym(), activeSide);
    if (feeText && !window.confirm(feeText)) return resetOpenBtn();
    const prepared = openPreparer.take(openPrepareKey(selected));
    combiner.reset(); // the user may well be done after this one: only for a new choice
    const cur = activeCurrency;
    const side = activeSide;
    const estSats =
      side === "long"
        ? Math.round(Number($("usd-input").value || 0))
        : Math.round((amt / (spots[cur] || spots.USD || 60_000)) * 1e8);
    const pendingId =
      estSats > 0
        ? pendingDeltas.add({
            deltas:
              side === "long"
                ? { spending: -estSats, long: estSats }
                : { spending: -estSats, stable: amt },
            baseline: currentTierBalances(),
            sticky: false,
          })
        : null;
    renderPendingDeltas();
    $("open-btn").disabled = true;
    $("open-btn").textContent = "Signing & Opening…";
    let resetTimer = null;
    const steps = {
      onSent: () => {
        showConfirming();
        openSentAt = Date.now();
        $("open-btn").textContent = "✓ Signed";
        resetTimer = setTimeout(resetOpenBtn, OPEN_AGAIN_MS);
      },
      onRestart: () => {
        clearTimeout(resetTimer);
        showRestarted();
        if (click !== openClicks) return;
        $("open-btn").disabled = true;
        $("open-btn").textContent = "Signing & Opening…";
      },
    };
    let syncing = false;
    try {
      const pos = await runWithStatus(`Locking ${fmtFiat(amt, cur)}`, (onStatus, onSafe) =>
        appWallet.openPosition(amt, selected, selected.lpName, cur, side, {
          onStatus,
          prepared,
          nowSpot: shownSpot(cur),
          ...steps,
          onSafeToClose: (opening) => onSafe(opening.positionId, { newContract: true }),
        })
      );
      showToast(openedText(pos, side, cur));
      scheduleBatchAtOpen(pos);
      syncing = true;
      showResultThenSync(pendingId);
    } catch (e) {
      reportCaught(e, "#open-btn");
      if (e?.spotMismatch && e.spotMismatch.diffPct <= 2.0 && promptSpotMismatchOverride(e.spotMismatch)) {
        try {
          const overridePct = Math.min(2.0, Number((e.spotMismatch.diffPct + 0.05).toFixed(2)));
          const pos = await runWithStatus(`Locking ${fmtFiat(amt, cur)}`, (onStatus, onSafe) =>
            appWallet.openPosition(amt, selected, selected.lpName, cur, side, {
              maxDriftPct: overridePct,
              onStatus,
              ...steps,
              onSafeToClose: (opening) => onSafe(opening.positionId, { newContract: true }),
            })
          );
          showToast(openedText(pos, side, cur));
          scheduleBatchAtOpen(pos);
          syncing = true;
          showResultThenSync(pendingId);
          return;
        } catch (retryErr) {
          e = retryErr;
        }
      }
      showToast(
        e?.spotMismatch
          ? `Cancelled: price differs by ${e.spotMismatch.diffPct.toFixed(2)}% (> ${e.spotMismatch.limitPct}% warning threshold) — adjust in Settings.`
          : `${e?.openOutcomeUnknown ? "⏳ Not confirmed yet" : "Open failed"}: ${e.message}`,
        e?.openOutcomeUnknown ? 12_000 : 6500
      );
      if (e?.openOutcomeUnknown) refresh().catch(() => {}); // shows it once Arkade has it
      // refused: move the coin now, not at the next round (after this transaction has ended)
      else setTimeout(secureSignedCoins, 1_000);
    } finally {
      if (!syncing) {
        pendingDeltas.remove(pendingId);
        renderPendingDeltas();
      }
      resetOpenBtn();
      prepareOpenSoon({ chosen: false });
    }
  };

  if ($("ark-preset-select")) {
    $("ark-preset-select").onchange = () => {
      const id = $("ark-preset-select").value;
      const preset = ARK_SERVER_PRESETS[id];
      if (preset) {
        $("ark-url-input").value = preset.arkUrl;
        $("esplora-url-input").value = preset.esploraUrl;
        if ($("ark-config-status")) {
          $("ark-config-status").textContent = `Preset selected: ${preset.label}. Click Test & Save to switch.`;
        }
      } else if ($("ark-config-status")) {
        $("ark-config-status").textContent = "Enter custom https:// (or localhost http://) Arkade & Esplora URLs.";
      }
    };
  }
  const syncCustomArkPreset = () => {
    const arkVal = ($("ark-url-input")?.value || "").trim().replace(/\/+$/, "");
    const espVal = ($("esplora-url-input")?.value || "").trim().replace(/\/+$/, "");
    const match = Object.entries(ARK_SERVER_PRESETS).find(
      ([, p]) => p.arkUrl === arkVal && p.esploraUrl === espVal
    );
    if ($("ark-preset-select")) $("ark-preset-select").value = match ? match[0] : "custom";
  };
  if ($("ark-url-input")) $("ark-url-input").oninput = syncCustomArkPreset;
  if ($("esplora-url-input")) $("esplora-url-input").oninput = syncCustomArkPreset;
  if ($("save-ark-btn")) {
    $("save-ark-btn").onclick = async () => {
      const btn = $("save-ark-btn");
      const statusEl = $("ark-config-status");
      const presetId = $("ark-preset-select")?.value || "custom";
      const rawArk = $("ark-url-input")?.value || "";
      const rawEsp = $("esplora-url-input")?.value || "";
      const curCfg = getArkServerConfig();
      btn.disabled = true;
      btn.textContent = "Testing…";
      if (statusEl) statusEl.textContent = "Checking Arkade /v1/info…";
      try {
        const probe = await probeArkServer(rawArk);
        if (!probe.ok) {
          const forceSave = window.confirm(
            `Could not reach ${probe.arkUrl || rawArk} (${probe.error}).\n\nSave and switch to this Arkade server anyway?`
          );
          if (!forceSave) {
            if (statusEl) statusEl.textContent = `Probe failed: ${probe.error}`;
            return;
          }
        }
        // real bitcoin and no p2pFiat infrastructure there yet: say so before switching
        const targetNetwork =
          (probe.ok && probe.network) || inferArkNetwork(rawArk, rawEsp);
        if (isMainnetNetwork(targetNetwork) && !isMainnetNetwork(curCfg.network) && !window.confirm(MAINNET_WARNING)) {
          if (statusEl) statusEl.textContent = "Switch cancelled — staying on current Arkade server.";
          return;
        }
        const openCount = Object.values(loadPositions()).filter((p) => p?.status === "open").length;
        const switchWarn = summarizeArkSwitchWarning({
          currentArkUrl: curCfg.arkUrl,
          nextArkUrl: probe.arkUrl || rawArk,
          openPositionsCount: openCount,
          spendingSats: lastAvailSats,
        });
        if (switchWarn && !window.confirm(switchWarn)) {
          if (statusEl) statusEl.textContent = "Switch cancelled — staying on current Arkade server.";
          return;
        }
        const saved = setArkServerConfig({
          presetId,
          arkUrl: rawArk,
          esploraUrl: rawEsp,
          network: probe.ok ? probe.network : undefined,
        });
        if ($("ark-preset-select")) $("ark-preset-select").value = saved.presetId;
        if ($("ark-url-input")) $("ark-url-input").value = saved.arkUrl;
        if ($("esplora-url-input")) $("esplora-url-input").value = saved.esploraUrl;
        if (statusEl) {
          statusEl.textContent = probe.ok
            ? `Connected (${saved.network}). Reloading wallet…`
            : `Saved ${saved.arkUrl}. Reloading wallet…`;
        }
        showToast(`Switched Arkade server to ${saved.arkUrl} — reloading…`, 3500);
        setTimeout(() => location.reload(), 450);
      } catch (e) {
        reportCaught(e, "#save-ark-btn");
        if (statusEl) statusEl.textContent = e.message;
        showToast(e.message, 4500);
      } finally {
        btn.disabled = false;
        btn.textContent = "Test & Save";
      }
    };
  }

  $("save-relays-btn").onclick = () => {
    try {
      const saved = setNostrRelays($("relays-input").value);
      $("relays-input").value = saved.join(", ");
      startOrderBookSubscription();
      startNostracleSpotSubscription();
      showToast(`Subscribed to ${saved.length} Nostr relays`);
    } catch (e) {
      reportCaught(e, "#save-relays-btn");
      showToast(e.message, 4000);
    }
  };

  $("iroh-toggle").checked = irohEnabled();
  $("iroh-toggle").onchange = () => setIrohEnabled($("iroh-toggle").checked);

  $("relay-topup").onchange = () => {
    setRelayTopUpEnabled($("relay-topup").checked);
    startOrderBookSubscription();
    startNostracleSpotSubscription();
  };

  if ($("nearby-auto-geo")) {
    $("nearby-auto-geo").onchange = () => {
      setNearbyAutoLocationEnabled($("nearby-auto-geo").checked);
      syncNearbyModeRow();
    };
  }

  $("save-wt-btn").onclick = () => {
    try {
      const saved = setWatchtowerPubkey($("wt-pubkey-input").value);
      $("wt-pubkey-input").value = saved;
      showToast(saved ? "Watchtower pubkey saved" : "Watchtower pubkey cleared");
    } catch (e) {
      reportCaught(e, "#save-wt-btn");
      showToast(e.message, 4000);
    }
  };

  if ($("stale-finish-pct")) {
    $("stale-finish-pct").value = String(loadStaleFinishMaxLossBps() / 100);
    $("save-stale-finish-btn")?.addEventListener("click", () => {
      const pct = Number($("stale-finish-pct").value);
      const bps = saveStaleFinishMaxLossBps(Number.isFinite(pct) ? pct * 100 : undefined);
      $("stale-finish-pct").value = String(bps / 100);
      showToast(`Late-finish limit saved: ${(bps / 100).toFixed(2)}%`);
    });
  }

  if ($("price-neg-pct")) {
    const syncPriceNegUi = () => {
      const curCfg = loadPriceNegotiation();
      $("price-neg-pct").value = String(curCfg.maxDiffPct);
    };
    const savePriceNegFromUi = () => {
      const saved = savePriceNegotiation({
        enabled: true,
        maxDiffPct: Number($("price-neg-pct").value),
      });
      $("price-neg-pct").value = String(saved.maxDiffPct);
      showToast(`Price warning threshold saved: ${saved.maxDiffPct}%`);
      fetchQuoteUi();
    };
    syncPriceNegUi();
    $("save-price-neg-btn")?.addEventListener("click", savePriceNegFromUi);
  }

  $("quorum-select").onchange = () => {
    const saved = setQuorumPreset($("quorum-select").value);
    renderNostracles();
    showToast(`Default Nostracle quorum set to ${saved}`);
  };

  $("add-nostracle-btn").onclick = () => {
    const keyVal = $("custom-nostracle-key").value;
    const nameVal = $("custom-nostracle-name").value;
    try {
      const added = addCustomNostracle(keyVal, nameVal);
      $("custom-nostracle-key").value = "";
      $("custom-nostracle-name").value = "";
      renderNostracles();
      refreshNostracleReputation();
      startNostracleSpotSubscription();
      showToast(`Added custom Nostracle: ${added.name}`);
    } catch (e) {
      reportCaught(e, "#add-nostracle-btn");
      showToast(e.message, 4500);
    }
  };

  $("reveal-backup-btn").onclick = () => {
    const inp = $("backup-key-input");
    const hidden = inp.type === "password";
    inp.type = hidden ? "text" : "password";
    $("reveal-backup-btn").textContent = hidden ? "Hide" : "Show";
  };

  $("copy-backup-btn").onclick = async () => {
    const val = $("backup-key-input").value;
    if (!val) return;
    await navigator.clipboard.writeText(val);
    showToast("Backup Key copied — store it offline and keep it private!");
  };

  $("header-nostr-login-btn").onclick = () => {
    if (hasNip07Extension()) {
      $("onboard-nip07-btn")?.click();
    } else {
      $("onboard-nsec-input")?.focus();
    }
  };

  $("onboard-nip07-btn").onclick = async () => {
    const btn = $("onboard-nip07-btn");
    btn.disabled = true;
    btn.textContent = "Connecting Nostr Extension…";
    try {
      const res = await loginWithNip07Extension(getNostrRelays());
      showToast(
        res.createdNew
          ? `⚡ Connected ${res.npub.slice(0, 12)}… & saved encrypted portable wallet seed to Nostr!`
          : `⚡ Restored portable Arkade + L1 Vault wallet for ${res.npub.slice(0, 12)}…!`,
        4500
      );
      setTimeout(() => location.reload(), 700);
    } catch (e) {
      reportCaught(e, "#onboard-nip07-btn");
      showToast(`Extension login failed: ${e.message}`, 5500);
      btn.disabled = false;
      btn.textContent = "⚡ Login with Nostr Extension (Alby / nos2x)";
    }
  };

  $("onboard-nsec-btn").onclick = async () => {
    const raw = $("onboard-nsec-input").value.trim();
    if (!raw) {
      showToast("Paste your nsec1… or 64-char hex Backup Key first");
      return;
    }
    const btn = $("onboard-nsec-btn");
    btn.disabled = true;
    btn.textContent = "Restoring…";
    try {
      const res = await restoreFromBackupKey(raw);
      $("onboard-nsec-input").value = "";
      showToast(
        res.restoredCloudSeed
          ? "Restored portable encrypted seed from Nostr — loading wallet…"
          : "Wallet restored from nsec — loading wallet…"
      );
      setTimeout(() => location.reload(), 600);
    } catch (e) {
      reportCaught(e, "#onboard-nsec-btn");
      showToast(`Invalid Backup Key: ${e.message}`, 4500);
      btn.disabled = false;
      btn.textContent = "Login";
    }
  };

  $("onboard-create-btn").onclick = () => {
    const { nostrAccount } = createFreshNostrWallet();
    $("onboard-choices").classList.add("hidden");
    $("onboard-created-step").classList.remove("hidden");
    $("onboard-new-nsec").value = nostrAccount.nsec;
    showToast("✨ New Nostr identity created — copy your nsec1… backup key!");
  };

  $("onboard-copy-nsec-btn").onclick = async () => {
    const val = $("onboard-new-nsec").value;
    if (!val) return;
    await navigator.clipboard.writeText(val);
    showToast("Secret nsec1… copied — store it offline and keep it private!");
  };

  $("onboard-enter-btn").onclick = () => {
    location.reload();
  };

  $("logout-btn").onclick = async () => {
    const isNip07 = appWallet?.authIdentity?.mode === "nip07";
    const ok = confirm(
      isNip07
        ? "Log out of Nostr Extension?\nYour encrypted wallet seed remains safely stored on Nostr for next login."
        : "Log out and clear this browser's wallet key?\n\nMake sure you have copied your Backup Key (nsec1…) first if you hold any funds!"
    );
    if (!ok) return;
    try {
      await appWallet?.wallet?.clear?.();
      await appWallet?.wallet?.dispose?.();
    } catch {}
    try {
      if (typeof indexedDB !== "undefined" && indexedDB.databases) {
        const dbs = await indexedDB.databases();
        for (const db of dbs) {
          if (db?.name) indexedDB.deleteDatabase(db.name);
        }
      }
    } catch {}
    stopIncomingFundsListener();
    stopLiveSpotStreams();
    liveSpot.reset();
    knownVtxoOutpoints.clear();
    pendingDeltas.clearAll();
    renderPendingDeltas();
    clearAllUnrollCaches(localStorage);
    clearExitCacheNostrMeta(localStorage);
    contactMsgSub?.close?.();
    inlineContactSend = null;
    stopContactConnectActivity();
    clearAllWalletAuth();
    showToast("Logged out — returning to sign-in…");
    setTimeout(() => location.reload(), 400);
  };

  $("publish-profile-btn").onclick = async () => {
    const name = $("nostr-name-input").value.trim();
    const picture = $("nostr-pic-input").value.trim();
    if (!name && !picture) {
      showToast("Enter a display name or photo URL first");
      return;
    }
    const btn = $("publish-profile-btn");
    btn.disabled = true;
    btn.textContent = "Saving…";
    try {
      const res = await publishNostrProfile(
        appWallet.authIdentity || appWallet.nostrKey,
        { name, picture },
        getNostrRelays()
      );
      nostrProfile = { ...(nostrProfile || {}), name, username: name, picture };
      renderNostrAccount();
      showToast(`Profile saved to ${res.accepted}/${res.total} relays`);
    } catch (e) {
      reportCaught(e, "#publish-profile-btn");
      showToast(`Save failed: ${e.message}`, 4500);
    } finally {
      btn.disabled = false;
      btn.textContent = "Save";
    }
  };

  $("upload-pic-btn").onclick = () => {
    $("nostr-pic-file")?.click();
  };

  $("nostr-pic-file").onchange = async () => {
    const fileInp = $("nostr-pic-file");
    const file = fileInp?.files?.[0];
    if (!file) return;
    fileInp.value = "";
    const account = appWallet?.authIdentity || appWallet?.nostrKey;
    if (!account) {
      showToast("Wallet not ready yet");
      return;
    }
    const uploadBtn = $("upload-pic-btn");
    const saveBtn = $("publish-profile-btn");
    const statusEl = $("pic-upload-status");
    uploadBtn.disabled = true;
    uploadBtn.textContent = "Uploading…";
    if (saveBtn) saveBtn.disabled = true;
    if (statusEl) statusEl.textContent = "Resizing & uploading to Blossom…";
    try {
      const { bytes, mimeType } = await prepareProfileImageFile(file);
      const up = await uploadToBlossomServers(bytes, {
        mimeType,
        nostrAccount: account,
        servers: BLOSSOM_SERVERS,
      });
      $("nostr-pic-input").value = up.url;
      const okHosts = up.succeeded.map((r) => new URL(r.server).host).join(" & ");
      const failNote = up.failed.length > 0 ? ` (${up.failed.length} failed)` : "";
      if (statusEl) statusEl.textContent = `Uploaded to ${okHosts}${failNote}`;

      const name = $("nostr-name-input").value.trim() || nostrProfile?.name || "";
      try {
        const res = await publishNostrProfile(account, { name, picture: up.url }, getNostrRelays());
        nostrProfile = { ...(nostrProfile || {}), name, username: name, picture: up.url };
        renderNostrAccount();
        showToast(`✓ Photo uploaded to ${okHosts} & saved (${res.accepted}/${res.total} relays)`, 5500);
      } catch (pubErr) {
        showToast(`Uploaded to ${okHosts}, click Save to retry profile publish (${pubErr.message})`, 6000);
      }
    } catch (e) {
      reportCaught(e, "#nostr-pic-file");
      if (statusEl) statusEl.textContent = `Upload failed: ${e.message}`;
      showToast(`Photo upload failed: ${e.message}`, 5000);
    } finally {
      uploadBtn.disabled = false;
      uploadBtn.textContent = "📷 Upload";
      if (saveBtn) saveBtn.disabled = false;
    }
  };

  $("reveal-key-btn").onclick = () => {
    const inp = $("privkey-input");
    const hidden = inp.type === "password";
    inp.type = hidden ? "text" : "password";
    $("reveal-key-btn").textContent = hidden ? "Hide" : "Show";
  };

  $("copy-key-btn").onclick = async () => {
    const val = $("privkey-input").value;
    if (!val) return;
    await navigator.clipboard.writeText(val);
    showToast("Raw Arkade Spending Key copied (read-only export)");
  };

  renderOrderBook();
  startOrderBookSubscription();

  // Do NOT auto-generate a ghost key before the user chooses how to sign in.
  if (!hasStoredAccount()) {
    $("onboarding-card").classList.remove("hidden");
    $("wallet-main").classList.add("hidden");
    $("refresh-btn").classList.add("hidden");
    $("settings-btn").classList.add("hidden");
    $("header-nostr-login-btn").classList.remove("hidden");
    return;
  }

  $("onboarding-card").classList.add("hidden");
  $("wallet-main").classList.remove("hidden");

  try {
    cachedAccountOwner = (getActiveIdentity()?.pubHex || "").toLowerCase();
  } catch {
    cachedAccountOwner = "";
  }
  const snap = loadBalanceSnapshot(localStorage, cachedAccountOwner, getArkScope());
  if (snap) {
    if (snap.currency === "EUR" || snap.currency === "USD") {
      activeCurrency = snap.currency;
      applyCurrencyUi();
    }
    lastAvailSats = snap.availSats;
    lastVaultSats = snap.vaultSats;
    lastVaultUnconfirmedSats = snap.vaultUnconfirmedSats;
    if (snap.spots.USD > 0) {
      liveSpot.recordCache({ currency: "USD", price: snap.spots.USD });
      applyLiveSpot("USD");
    }
    if (snap.spots.EUR > 0) {
      liveSpot.recordCache({ currency: "EUR", price: snap.spots.EUR });
      applyLiveSpot("EUR");
    }
    applyLiveSpot(activeCurrency);
    renderCachedBalancesToDom();
  }
  renderPositions();
  tickInterest();
  startPublicSpotBootstrap();
  startNostracleSpotSubscription();
  window.addEventListener("beforeunload", stopLiveSpotStreams);
  renderEmergencyL1Summary();

  try {
    appWallet = await BrowserP2pFiatWallet.create();
    // the server's own word on its network beats the saved setting
    if (appWallet?.info?.network) orderBook.setNetwork(appWallet.info.network);
  } catch (err) {
    reportCaught(err, "#copy-key-btn");
    updateArkStatusUi(false);
    showToast(`Could not reach Arkade (${err?.message || "offline"}) — check Settings → Server Settings`, 7000);
    return;
  }
  updateArkStatusUi(appWallet.arkOnline !== false);
  // Pre-warm NIP-17 relay socket & immediately check LP reachability before Arkade scans finish.
  appWallet.getNip17Peer?.()?.connect?.().catch(() => {});
  refreshSelectedLpHealth().catch(() => {});
  checkOpenPositionLps().catch(() => {});
  if (typeof appWallet?.wallet?.notifyIncomingFunds === "function") {
    appWallet.wallet
      .notifyIncomingFunds((funds) => {
        if (!funds) return;
        if (funds.type === "utxo") {
          const coins = Array.isArray(funds.coins) ? funds.coins : [];
          const incomingSats = coins.reduce((s, c) => s + Number(c?.value || 0), 0);
          const hasUnconfirmed = coins.some((c) => !c?.status?.confirmed);
          if (incomingSats > 0) {
            if (!autoOnboardInFlight && hasUnconfirmed) {
              syncBoardingPendingDelta(incomingSats);
            }
            scheduleIncomingRefresh(300);
          }
          return;
        }
        if (funds.type === "vtxo") {
          const newVtxos = Array.isArray(funds.newVtxos) ? funds.newVtxos : [];
          const spentVtxos = Array.isArray(funds.spentVtxos) ? funds.spentVtxos : [];
          const outpointOf = (v) => (v?.txid ? `${v.txid}:${Number(v.vout || 0)}` : "");
          const unseenNew =
            knownVtxoOutpoints.size > 0
              ? newVtxos.filter((v) => {
                  const op = outpointOf(v);
                  return op && !knownVtxoOutpoints.has(op);
                })
              : newVtxos;
          for (const v of unseenNew) {
            const op = outpointOf(v);
            if (op) knownVtxoOutpoints.add(op);
          }
          for (const v of spentVtxos) {
            const op = outpointOf(v);
            if (op) knownVtxoOutpoints.delete(op);
          }
          const added = unseenNew.reduce((s, v) => s + Number(v?.value || 0), 0);
          const spent = spentVtxos.reduce((s, v) => s + Number(v?.value || 0), 0);
          if (unseenNew.length === 0) {
            if (spent > 0) scheduleIncomingRefresh(250);
            return;
          }
          const netSats = added - spent;
          if (ownPayoutOpsInFlight > 0 || walletTx.busy()) return;
          if (!isStableAutoReceiveActive() && Date.now() - lastWalletTxEndedAtMs < 4_000) {
            scheduleIncomingRefresh(200);
            return;
          }
          if (netSats > 0) {
            if (isStableAutoReceiveActive()) {
              const deltas = resolveIncomingPendingDeltas({
                sats: netSats,
                autoStabilize: true,
                spotPrice: currentSpotForPending(),
              });
              if (deltas.stable) {
                autoStabilizeInFlightSats = Math.max(autoStabilizeInFlightSats, netSats);
                pendingDeltas.upsert("incoming-receive", {
                  deltas,
                  baseline: currentTierBalances(),
                  sticky: false,
                  ttlMs: 60_000,
                });
                renderCachedBalancesToDom();
                renderPendingDeltas();
                checkStableAutoReceiveNow();
                return;
              }
            }
            pendingDeltas.upsert("incoming-receive", {
              deltas: { spending: netSats },
              baseline: currentTierBalances(),
              sticky: false,
              clearOnArkRefresh: true,
              ttlMs: 15_000,
            });
            renderPendingDeltas();
            scheduleIncomingRefresh(200);
          } else if (spent > 0) {
            scheduleIncomingRefresh(300);
          }
        }
      })
      .then((unsub) => {
        incomingFundsUnsub = unsub;
      })
      .catch(() => {});
  }
  window.addEventListener("beforeunload", () => {
    stopIncomingFundsListener();
    contactMsgSub?.close?.();
  });
  appWallet.setApprovedOracles(getEffectiveNostraclePool);
  // manual rolls and closes are checked against the same independent price as auto-rolls
  appWallet.setSpotGuard((p) =>
    fetchGuardSpot((p.currency || "USD").toUpperCase(), p).then(
      (guard) => guard.spot,
      () => 0 // the wallet then refuses with its own message
    )
  );
  appWallet.setOwnSpot((cur) => {
    const own = liveSpot.getSpot(cur);
    return own.source === "own" ? own.price : 0;
  });
  $("privkey-input").value = appWallet.userKey.privHex;
  renderNostrAccount();
  refreshNostrProfile();
  appWallet.onP2pPositionClosed = (closed) => {
    showToast(
      `🤝 Peer closed P2P ${closed.positionId}: settled ${Number(closed.userPayoutSats || 0).toLocaleString()} sats at ${curSym(closed.currency || "USD")}${Number(closed.closeSpotUsd).toLocaleString()}`,
      6000
    );
    refresh().catch(() => {});
  };
  appWallet.onP2pPositionRenewed = (p) => {
    noteRenewTry(p.positionId, null);
    showToast(`⚡ ${p.positionId} renewed together with the other side: a new contract coin for 7 days`, 6000);
    contractExpiryAt = 0;
    refreshContractExpiry().then(refresh).catch(() => {});
  };
  appWallet.onRenewWanted = onRenewWanted;
  appWallet.ensureP2pCloseListener();
  appWallet.onMyOrderChanged = renderMyP2pOrderBanner;
  appWallet
    .resumeP2pOrder({ onOrderFilled })
    .catch((e) => console.warn("[my order] not resumed yet:", e?.message || e))
    .finally(renderMyP2pOrderBanner);
  startContactMessageListener();
  refreshContacts({ silent: true });
  restorePositionsFromNostr()
    .then(async (res) => {
      if (res?.restoredCount > 0) {
        renderPositions();
        tickInterest();
        showToast(`Restored ${res.restoredCount} position(s) from encrypted Nostr backup`, 5000);
      }
      const exitRes = await restoreExitCacheFromNostr(appWallet).catch(() => null);
      if (exitRes?.found && (exitRes.spendingImported > 0 || exitRes.positionsImported > 0 || exitRes.psbtsImported > 0)) {
        renderEmergencyL1Summary();
        updateArkStatusUi(arkOnlineState);
        showToast(
          `☁ Restored encrypted L1 exit cache (+${exitRes.spendingImported} Spending, +${exitRes.positionsImported} positions)`,
          5000
        );
      }
    })
    .catch(() => {});
  await refresh();

  // Mutinynet instant $10 USD backed by BTC onboarding:
  // 1. Request exact sats for $10 USD (+ small buffer) from LP-Home's testnet faucet.
  // 2. Wait for the instant Arkade VTXO to appear, then automatically co-sign & lock $10.00 USD backed by BTC!
  const runMutinynetOnboarding = async (banner, faucetFlag) => {
    pendingDeltas.upsert("welcome-faucet", {
      deltas: { stable: 10 },
      baseline: currentTierBalances(),
      sticky: false,
    });
    renderPendingDeltas();
    if (banner) {
      banner.innerHTML =
        "⏳ <strong>Pending $10.00 free Mutinynet USD backed by BTC…</strong> (1/2 receiving test sats from LP-Home)";
      banner.classList.remove("hidden");
    }
    const res = await appWallet.requestMutinynetFaucet();
    if (!res?.ok) {
      pendingDeltas.remove("welcome-faucet");
      renderPendingDeltas();
      banner?.classList.add("hidden");
      return;
    }
    const targetUsd = Number(res.targetUsd || 10);
    const faucetSats = Number(res.amountSats || 0);
    if (faucetSats > 0) {
      autoStabilizeInFlightSats = faucetSats;
    }
    pendingDeltas.upsert("welcome-faucet", {
      deltas: { stable: targetUsd },
      baseline: currentTierBalances(),
      sticky: false,
    });
    renderPendingDeltas();
    const minExpectedSats = Math.floor(Number(res.amountSats || 10_000) * 0.9);
    // Poll briefly until the Arkade indexer reflects the newly received VTXO
    for (let attempt = 0; attempt < 8; attempt++) {
      const vtxos = (await appWallet.wallet?.getVtxos().catch(() => [])) || [];
      if (vtxos.some((v) => Number(v.value || 0) >= minExpectedSats)) break;
      await new Promise((r) => setTimeout(r, 800));
    }

    if (banner) {
      banner.innerHTML =
        `⏳ <strong>Pending $${targetUsd.toFixed(2)} free Mutinynet USD backed by BTC…</strong> (2/2 locking into self-custody DLC)`;
    }
    try {
      // just after the start the offers may not be in yet
      const lpTarget = (await awaitCoverTarget({ currency: "USD" }, targetUsd)) || autoLockTarget({ currency: "USD" }, targetUsd);
      const welcomePos = await walletTx.run(`Locking $${targetUsd.toFixed(2)} welcome USD`, () =>
        appWallet.openPosition(targetUsd, lpTarget, lpTarget.lpName, "USD", "short")
      );
      autoStabilizeInFlightSats = 0;
      banner?.classList.add("hidden");
      showToast(`🎉 Welcome! Your $${targetUsd.toFixed(2)} self-custody USD backed by BTC is live and earning yield!`, 6500);
      scheduleBatchAtOpen(welcomePos);
      await refresh();
    } catch (lockErr) {
      autoStabilizeInFlightSats = 0;
      banner?.classList.add("hidden");
      showToast(
        `🎁 Received ${Number(res.amountSats).toLocaleString()} test sats! Auto-lock skipped (${lockErr?.message || "retry"}) — use ↓ To BTC / Sats, then ↑ To USD to lock $${targetUsd}.`,
        6500
      );
      await refresh();
    } finally {
      autoStabilizeInFlightSats = 0;
      pendingDeltas.remove("welcome-faucet");
      renderPendingDeltas();
    }
  };

  (async () => {
    try {
      const net = String(appWallet?.info?.network || "mutinynet").toLowerCase();
      const isMutinynet = net !== "bitcoin" && net !== "mainnet";
      const pubId = (appWallet?.authIdentity?.pubHex || appWallet?.nostrKey?.pubHex || "").toLowerCase();
      const faucetFlag = pubId ? `p2pfiat_faucet_requested_${pubId}` : "";
      const hasOpenPositions = Object.values(loadPositions()).some((p) => p?.status === "open");
      if (
        isMutinynet &&
        faucetFlag &&
        !localStorage.getItem(faucetFlag) &&
        lastAvailSats === 0 &&
        lastVaultSats === 0 &&
        !hasOpenPositions
      ) {
        const banner = $("faucet-pending-banner");
        const balNow = await appWallet.getBalance().catch(() => ({ boarding: 0, available: 0 }));
        if (Number(balNow.available || 0) > 0 || Number(balNow.boarding || 0) > 0) {
          banner?.classList.add("hidden");
          return;
        }
        localStorage.setItem(faucetFlag, "1");
        try {
          await runMutinynetOnboarding(banner, faucetFlag);
        } catch (err) {
          reportCaught(err, "runMutinynetOnboarding");
          localStorage.removeItem(faucetFlag);
          if (banner) {
            banner.innerHTML = `⚠ Free $10 USD delayed (${escapeHtml(plainError(err?.message || "no answer in time"))}) — <button id="faucet-retry-btn" class="btn small secondary" style="margin-left:6px">Retry $10 USD</button>`;
            $("faucet-retry-btn").onclick = async () => {
              localStorage.setItem(faucetFlag, "1");
              try {
                await runMutinynetOnboarding(banner, faucetFlag);
              } catch (e2) {
                localStorage.removeItem(faucetFlag);
                banner.innerHTML = `⚠ Faucet error: ${escapeHtml(plainError(e2?.message || "retry later"))}`;
              }
            };
          }
        }
      }
    } catch {}
  })();

  await verifyOrderBookPof(true);
  await fetchQuoteUi();

  // Renew coins through a batch before they expire or their exit chain gets long (free then).
  const autoRefreshCoins = async () => {
    if (walletTx.busy()) return;
    try {
      const reason = await walletTx.run("Renewing coins", () => appWallet.refreshCoins());
      if (reason) {
        showToast(`⚡ Coins renewed for 7 days (${reason})`, 5500);
        await refresh();
      }
    } catch (e) {
      reportCaught(e, "autoRefreshCoins");
      console.warn("[coins] not renewed:", e?.message || e);
    }
  };
  setTimeout(autoRefreshCoins, 30_000);
  setInterval(() => {
    if (document.visibilityState === "visible") autoRefreshCoins();
  }, 30 * 60_000);

  setTimeout(checkHalfDoneSteps, 12_000);
  // Nostracle status on the position cards
  setTimeout(refreshNostracleReputation, 3_000);
  setInterval(() => {
    if (document.visibilityState === "visible") refreshNostracleReputation();
  }, 10 * 60_000);
  setInterval(checkHalfDoneSteps, 60_000);
  setTimeout(checkOwnRenewals, 25_000);
  setInterval(checkOwnRenewals, 60_000);
  setInterval(secureSignedCoins, 60_000);
  setTimeout(checkRenewals, 20_000);
  renderFiatSendPending(); // an unfinished send is shown at once
  setTimeout(finishFiatSend, 15_000);
  setInterval(finishFiatSend, 60_000);
  setInterval(checkRenewals, 60_000);
  setInterval(keepMyOrder, 60_000);
  setInterval(checkAutoUnrolls, 60_000);
  setInterval(triggerAutoRecovery, 30_000);
  setInterval(tickBlindExits, 1_000);
  setInterval(() => {
    if (document.visibilityState === "visible") checkOpenPositionLps().catch(() => {});
  }, 60_000);

  // Battery-friendly 10s local interest ticker (pauses automatically when tab is hidden)
  setInterval(() => {
    if (document.visibilityState === "visible") tickInterest();
  }, 10_000);
  publicSpotTimer = setInterval(() => {
    if (document.visibilityState === "visible") startPublicSpotBootstrap();
  }, 60_000);
  let onlineRenewTimer = null;
  window.addEventListener("online", () => {
    if (onlineRenewTimer) clearTimeout(onlineRenewTimer);
    onlineRenewTimer = setTimeout(() => {
      onlineRenewTimer = null;
      checkRenewals();
    }, 5_000);
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      tickInterest();
      checkHalfDoneSteps();
      keepMyOrder(); // a phone stops the app while it is in the background
    } else {
      stopNearbyBroadcast();
      stopNearbyScan();
      stopContactConnectActivity();
    }
  });
}

boot();
