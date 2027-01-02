/**
 * Pure browser-native self-custody Arkade DLC wallet (no Node.js APIs).
 * Runs 100% client-side with `@arkade-os/sdk`, `@scure/btc-signer`, and `@noble/curves`.
 */

import {
  Wallet,
  SingleKey,
  OnchainWallet,
  Unroll,
  Ramps,
  RestArkProvider,
  RestIndexerProvider,
  DefaultVtxo,
  VtxoScript,
  Transaction,
  toXOnly,
  buildOffchainTx,
  MultisigTapscript,
  CSVMultisigTapscript,
  InMemoryWalletRepository,
  InMemoryContractRepository,
  verifyTapscriptSignatures,
  isArkError,
} from "@arkade-os/sdk";
import {
  ArkadeSwaps,
  decodeInvoice,
  getInvoiceSatoshis,
} from "@arkade-os/boltz-swap";
import * as btc from "@scure/btc-signer";
import { hex, base64, bech32 } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { coinsToRelease, watchtowerReleaseMessage, withSpentCoin } from "./watchtower-release.js";
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";

import {
  savedRelayList,
  withLegacyReadRelays,
  computeEventId,
  buildQuorumForPreset,
  DEFAULT_QUORUM_PRESET,
  isQuorumPresetAvailable,
  buildOrdersEvent, orderIdOf,
  publishOfferEvent,
} from "./offerbook.js";
import {
  Nip17Peer,
  getConversationKey,
  nip44Encrypt,
  nip44Decrypt,
} from "./nip17.js";
import { irohDirectFor, rememberIrohRoute } from "./iroh-transport.js";
import { BACKUP_RELAYS } from "./relay-pool.js";
import { computeKormirOutcomePoint, fetchSlotAttestationProofs, oraclesAnswering } from "./nostracle-client.js";
import {
  mergeRecoveredLpPositions,
  lpCoinPatch,
  recoveredRecordRefusal,
  recoveredCoinRefusal,
  recoveredRecord,
  buildPendingPosition,
  reconcilePendingPosition,
  spentByTx,
} from "./position-sync.js";
import {
  CLOSE_CONFIRM_INTERVAL_MS,
  CLOSE_CONFIRM_TRIES,
  CLOSE_PRICE_RETRY_MS,
  CLOSE_PRICE_TRIES,
  closedPositionFrom,
  closePayoutFromCoin,
  isLpNoPriceError,
  isPositionGoneError,
  checkpointInFlightRecord,
  pendingCloseRecord,
} from "./close-recovery.js";
import { batchEventText, cleanupPlan } from "./coin-cleanup.js";
import { lateRolledPosition, latePayoutOf, latePayoutsDue, lateStep } from "./late-step.js";
import { STALE_FINISH_AFTER_MS, loadStaleFinishMaxLossBps, staleFinishRefusal } from "./stale-finish.js";
import {
  coinsToCombine,
  combineAmount,
  finalizeOrFound,
  isRetryableOpenError,
  notEnoughText,
  OPEN_COIN_POLL_MS,
  OPEN_COIN_WAIT_MS,
  OPEN_RETRY_MS,
  openTries,
  isProposalGone,
  planOpenCoin,
} from "./open-recovery.js";
import { KEEP_OPEN_TEXT } from "./confirming.js";
import { forgetSignedCoin, loadSignedCoins, rememberSignedCoin, signedCoinDue } from "./signed-coins.js";
import {
  isP2pFeeBps,
  offerFeeBps,
  offerRateBps,
  sanitizeP2pSpreadBps,
  counterpartyPubHex,
  isP2pMaker,
  isP2pPosition,
  authorizeP2pCloseRequest,
  computeP2pCloseSplit,
  verifyP2pCloseFinalize,
  P2P_CLOSE_TTL_MS,
} from "./p2p-close.js";
import { BEING_FILLED, ORDER_REFRESH_SECS, ORDER_SHOWN_SECS, clearAllMyOrders, clearMyOrder, fillAlone, loadFills, loadMyOrder, saveFills, saveMyOrder } from "./my-order.js";
import { orderLeft, partsNow, pricePart, smallestPart } from "./order-parts.js";
import {
  checkTakerCoin,
  lockedContract,
  lockedOpenPapers,
  lockedOrderRefusal,
  lockedQuoteFields,
  p2pBackupWatchtowers,
} from "./p2p-open.js";
import { contractFields, withUserRefundSig, withUserSig } from "./contract-papers.js";
import { ExitEsploraProvider } from "./exit-esplora.js";
import {
  hasLegacyDisputeLeaf,
  LEGACY_POSITION_TEXT,
} from "./dispute-witness.js";
import {
  parsePendingTx,
  ownCheckpointIndex,
  signCheckpoint,
  hasValidSignatureFrom,
  checkpointOwnerKey,
  contributionOf,
} from "./pending-recovery.js";
import { createCoinReservations } from "./tx-queue.js";
import { assertPreparedRollStillValid } from "./roll-flow.js";
import { KEY_CLOSED_TEXT, arkExitClosed, contractKeyState, contractServerKey, movedSats, onScript, onServerKey, setServerKeys } from "./server-key.js";
import { chainHops, coinTermSecs, isLiveCoin, outlivesTerm, pickCoin, refreshPlan, secsLeft } from "./vtxo-refresh.js";
import { containsMarkup, stripMarkup } from "./markup.js";
import { autoRollNewPositions } from "./autoroll.js";
import { autoCoverNewPositions } from "./auto-cover.js";
import { renewLeftNewPositions } from "./term-renewal.js";
import { autoExitBegun, autoExitOf, chainExpiresAt, exitUnderway, FUND_RETRY_MS, unrollFunding } from "./auto-unroll.js";
import {
  checkStrictOpenProposal,
  getOpenMode,
  pickStrictUserCoin,
  normalizeOpenMode,
  openModeRefusal,
  openChange,
  pickAnchorFeeCoin,
  planUserPaidAnchor,
  strictOpenNeed,
} from "./open-modes.js";
import { checkQuoteOracles } from "./oracle-choice.js";
import {
  loadPriceNegotiation,
  savePriceNegotiation,
  effectiveSpotDriftPct,
  computeSpotDriftCost,
  MAX_PRICE_TOLERANCE_PCT,
} from "./price-negotiation.js";
export { loadPriceNegotiation, savePriceNegotiation, effectiveSpotDriftPct, computeSpotDriftCost };
import {
  SETTLE_MAX_DRIFT_PCT,
  accruedFiat,
  carriedAfterRoll,
  checkClosePayout,
  checkRefundPayout,
  checkRollSplit,
  checkSpotDrift,
  checkTopUpSplit,
} from "./settle-check.js";
import {
  checkManifest,
  checkOpenOutputs,
  checkSpends,
  checkQuote,
  quoteFeesExpected,
  checkRefundTx,
  checkKeptTerms,
  dropsBounty,
  refundDelaySecs,
  refundSequence,
  checkRollRate,
  computeRefundLockTime,
  computeRefundSplit,
  manifestSigValid,
  rollRateBase,
  manifestNotional,
  payoutScriptHex,
  MAX_CLOCK_SKEW_SECS,
} from "./contract-check.js";
import {
  LOCKED_NO_ROLL_TEXT,
  NO_LOCK_TEXT,
  UNLOCKED_NO_ROLL_TEXT,
  checkRenewedDelay,
  csvSequenceOf,
  lastDisputeDelaySecs,
  lockedUntil,
  longLockOf,
  partyExitDelaySecs,
} from "./long-lock.js";
import {
  RENEW_INTENT_SECS,
  RENEW_TIMEOUT_MS,
  attachSigs,
  buildBatchIntent,
  buildPendingLookup,
  buildRenewIntent,
  followBatch,
  estimateRenewIntentFeeSats,
  followRenewBatch,
  newTreeKey,
  psbtB64,
  renewBlocked,
  signScriptInputs,
  validateRenewFeePayer,
  withdrawIntent,
} from "./renew.js";
import { createRenewAnswerer } from "./renew-answer.js";
import { PEER_BATCH_CALL, PEER_CALL, PEER_READY_CALL, PEER_RENEW_TRIES, PEER_SUBMIT_CALL, isPeerSilent } from "./peer-wait.js";
import { LS_ACTIVITY, loadActivity, recordPositions, saveActivity } from "./activity.js";
import {
  buildContractScript,
  buildScanCandidates,
  loadFoundContracts,
  pruneFoundContracts,
  saveFoundContracts,
  scanForContractCoins,
} from "./position-scan.js";
import { acceptedBountyScripts, applyWatchtowerReply, backupWatchtowers, batchExpiresAt, bountyForCollateral, bountyScriptOf, firstExpiry, positionBountySats, setBountyNetwork, watchtowerBountyDue, watchtowerCanProtect, watchtowerSent, WATCHTOWER_MIN_BOUNTY_SATS } from "./watchtower-bounty.js";
import {
  MAX_MANIFEST_VERSION,
  computeBlindSlotPrice,
  computeDisputeManifestHash,
  DEFAULT_BLIND_SLOT_SECS,
  disputeLeafHashHex,
  disputeLeavesFromTapTree,
  exitConsentHash,
  nextBlindSlotEpoch,
} from "./dispute-manifest.js";
import {
  buildDisputeTx,
  collectDisputeSigs,
  keptDisputeMinerFeeSats,
  finalizeDisputeTx,
  buildOffchainDisputeTx,
  collectOffchainDisputeSigs,
  collectOffchainDisputeCkSigs,
  attachOffchainDisputeArkSigs,
  attachOffchainDisputeCkSigs,
  attachOffchainDisputeSigs,
  oraclesSigned,
  requestBlindExit,
  DISPUTE_RPC_TIMEOUT_MS,
} from "./dispute-exit.js";
import {
  verifyFinalArkTx,
  verifyServerSignedCheckpoint,
  serverCheckpointFor,
  deprecatedServerXOnlyKeys,
  verifyLpSignedLast,
  checkLpCoinSigners,
} from "./ark-tx-verify.js";
import { adaptorSign, newLink } from "./adaptor.js";
import {
  getOrCreateNostrAccount,
  getActiveIdentity,
  importNostrAccount,
  resetNostrAccount,
  logoutNip07Extension,
  tryDecryptCloudWalletSeedWithNsec,
  deriveArkadePrivKeyHexFromNsec,
  deriveVaultPrivKeyHexFromNsec,
} from "./nostr-account.js";
import {
  nonCommitmentTxids,
  estimateUnrollCostSats,
  csvMaturityStatus,
  findHarmedSiblings,
  createOfflineUnrollStore,
  clearAllUnrollCaches,
  toVirtualTxRepository,
  saveCachedArkInfo,
  loadCachedArkInfo,
  buildSpendingCsvSweepTx,
  exportOfflineUnrollBackup,
  importOfflineUnrollBackup,
} from "./l1-exit.js";
import { RESEND_CLOSE_MS } from "./l1-position.js";
import {
  publishExitCacheBackupToNostr,
  restoreExitCacheBackupFromNostr,
  loadExitCacheNostrMeta,
  saveExitCacheNostrMeta,
  clearExitCacheNostrMeta,
} from "./exit-cache-nostr.js";
import {
  buildCooperativeL1CloseTx,
  computeL1CloseFeeSats,
  finalizeCooperativeL1CloseTx,
  finalizeRefundTx,
  publishL1Close,
  verifyCooperativeL1CloseProposal,
} from "./l1-close.js";
import { clearAllBalanceSnapshots } from "./balance-cache.js";
import {
  DEFAULT_ARK_URL,
  DEFAULT_ESPLORA_URL,
  ARK_SERVER_PRESETS,
  loadArkServerConfig,
  saveArkServerConfig,
  arkServerScopeKey,
  scopedStorageKey,
  btcNetworkFor,
  arkAddressPrefixFor,
  probeArkServer,
} from "./ark-config.js";

export const ARK_URL = DEFAULT_ARK_URL;
export const ESPLORA_URL = DEFAULT_ESPLORA_URL;
export { ARK_SERVER_PRESETS, probeArkServer };

export function getArkServerConfig() {
  return loadArkServerConfig(localStorage);
}

export function setArkServerConfig(cfg) {
  return saveArkServerConfig(localStorage, cfg);
}

export function getArkUrl() {
  return getArkServerConfig().arkUrl;
}

export function getEsploraUrl() {
  return getArkServerConfig().esploraUrl;
}

export function getArkScope() {
  return arkServerScopeKey(getArkUrl());
}
const LEGACY_DEV_WATCHTOWER_PUBKEY =
  "08d19fed75e500fa6763db118b951a906c3ad7dfa98ace6d1c2c5bebde6e282d";
export const DEFAULT_WATCHTOWER_PUBKEY =
  "beb4bc21ac4e61d62dbcec51dbd8cfd7d45cd941cfb36258011eafe1b5fc8ffe";
export const DEFAULT_FAUCET_LP_PUBKEY =
  "577fcbd37606362e3c77273287a57c98c325de77e577fc77271c8e7c9ba504cd";

/** How long the app of a P2P maker waits for the other side's app to start the renewal it asked for. */
const RENEW_ASK_MS = 45_000;
/** From a step of this user's own exit on, the other side cannot start a renewal of that coin for this long. */
const LEAVING_MS = 10 * 60_000;
/** A P2P maker finishes an open only within this: the price is fixed from the proposal on. */
const P2P_OPEN_TTL_MS = 30_000;
/** When that app loses its connection to Arkade meanwhile: how often it tries, and how long after the proposal it may still send the open. */
const P2P_OPEN_TRIES = 5;
const P2P_OPEN_RETRY_MS = 3_000;
const PEER_CLOSE_SETTLE_MS = 60_000; // so long a close sent to Arkade may still arrive there
const P2P_OPEN_RESEND_MS = 60_000;

const LS_FINAL_ARK_TXS = "p2pfiat_final_ark_txs_v1"; // the last ark txs with all signatures
const LS_KEY = "p2pfiat_user_privkey_hex";
const LS_POSITIONS = "p2pfiat_user_positions";
const LS_LP_URL = "p2pfiat_lp_url";
const LS_RELAYS = "p2pfiat_nostr_relays";
const LS_RELAY_TOPUP = "p2pfiat_relay_topup";
const LS_WT_PUBKEY = "p2pfiat_watchtower_pubkey";
const LS_QUORUM_PRESET = "p2pfiat_quorum_preset";
const LS_CUSTOM_NOSTRACLES = "p2pfiat_custom_nostracles";

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = schnorr.Point.BASE;
const enc = new TextEncoder();
const NUMS_INTERNAL_KEY_HEX =
  "50929b74c1a04954b78b4b6035e97a5e078a5a0f28ec96d547bfee9ace803ac0";

function buildWatchtowerBountyScript(bountySpec, network = btc.TEST_NETWORK) {
  return bountyScriptOf(bountySpec, network);
}

function concatBytes(...arrays) {
  const len = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function taggedHash(tag, ...parts) {
  const th = nobleSha256(enc.encode(tag));
  return nobleSha256(concatBytes(th, th, ...parts));
}

function bytesToBigInt(b) {
  return BigInt("0x" + hex.encode(b));
}

function bigIntToBytes32(n) {
  const mod = ((n % N) + N) % N;
  return hex.decode(mod.toString(16).padStart(64, "0"));
}

function pointToXOnly(pt) {
  return hex.decode(pt.toAffine().x.toString(16).padStart(64, "0"));
}

function hasEvenY(pt) {
  return (pt.toAffine().y & 1n) === 0n;
}

export function keyFromHex(privHex) {
  let d = bytesToBigInt(hex.decode(privHex.trim()));
  let pt = G.multiply(d);
  if (!hasEvenY(pt)) {
    d = N - d;
    pt = G.multiply(d);
  }
  const pubXOnly = pointToXOnly(pt);
  return {
    d,
    privHex: hex.encode(bigIntToBytes32(d)),
    pubXOnly,
    pubHex: hex.encode(pubXOnly),
  };
}

export function randomEvenKeyHex() {
  while (true) {
    const priv = new Uint8Array(32);
    crypto.getRandomValues(priv);
    const d = bytesToBigInt(priv);
    if (d <= 0n || d >= N) continue;
    return keyFromHex(hex.encode(priv)).privHex;
  }
}

function schnorrSign(signer, msg32) {
  while (true) {
    const kBytes = new Uint8Array(32);
    crypto.getRandomValues(kBytes);
    const k = bytesToBigInt(kBytes);
    if (k <= 0n || k >= N) continue;
    const R = G.multiply(k);
    if (!hasEvenY(R)) continue;
    const rx = pointToXOnly(R);
    const e = bytesToBigInt(taggedHash("BIP0340/challenge", rx, signer.pubXOnly, msg32)) % N;
    const s = (k + e * signer.d) % N;
    const sig = new Uint8Array(64);
    sig.set(rx, 0);
    sig.set(bigIntToBytes32(s), 32);
    return sig;
  }
}

function deriveOutcomeAdaptorPoint(oraclePubXOnly, eventId, outcomeLabel) {
  const h = taggedHash(
    "p2pfiat/dlc-outcome",
    oraclePubXOnly,
    enc.encode(String(eventId)),
    enc.encode(String(outcomeLabel))
  );
  const scalar = (bytesToBigInt(h) % (N - 1n)) + 1n;
  return { scalar, point: G.multiply(scalar) };
}

function exitTxSighash(rawTxHex, contractPkScript, totalCollateralSats, exitScript) {
  const tx = btc.Transaction.fromRaw(hex.decode(rawTxHex), { allowUnknownInputs: true, allowUnknownOutputs: true });
  return tx.preimageWitnessV1(
    0,
    [contractPkScript],
    btc.SigHash.DEFAULT,
    [BigInt(totalCollateralSats)],
    -1,
    exitScript,
    0xc0
  );
}

function encodeVarBytes(b) {
  if (b.length < 0xfd) return Uint8Array.from([b.length, ...b]);
  if (b.length <= 0xffff) return Uint8Array.from([0xfd, b.length & 0xff, (b.length >> 8) & 0xff, ...b]);
  throw new Error("script too long");
}

function tapLeafHash(leafScript) {
  return taggedHash("TapLeaf", new Uint8Array([0xc0]), encodeVarBytes(leafScript));
}

function tapscriptSighash(psbtTx, inputIdx, prevScripts, prevAmounts, leafScript) {
  return psbtTx.preimageWitnessV1(inputIdx, prevScripts, btc.SigHash.DEFAULT, prevAmounts, -1, leafScript, 0xc0);
}

function attachTapscriptSig(psbtTx, inputIdx, pubXOnly, leafHash, sig) {
  const inp = psbtTx.getInput(inputIdx);
  const existing = inp.tapScriptSig ? [...inp.tapScriptSig] : [];
  existing.push([{ pubKey: pubXOnly, leafHash }, sig]);
  psbtTx.updateInput(inputIdx, { tapScriptSig: existing });
}

function combineTapscriptSigs(baseTx, otherTx) {
  const out = Transaction.fromPSBT(baseTx.toPSBT());
  for (let i = 0; i < out.inputsLength; i++) {
    const a = out.getInput(i).tapScriptSig || [];
    const b = otherTx.getInput(i).tapScriptSig || [];
    const seen = new Set(a.map(([k]) => `${hex.encode(k.pubKey)}:${hex.encode(k.leafHash)}`));
    const merged = [...a];
    for (const entry of b) {
      const id = `${hex.encode(entry[0].pubKey)}:${hex.encode(entry[0].leafHash)}`;
      if (!seen.has(id)) {
        merged.push(entry);
        seen.add(id);
      }
    }
    if (merged.length) out.updateInput(i, { tapScriptSig: merged });
  }
  return out;
}

function isLocalDevHost() {
  try {
    const host = String(globalThis?.location?.hostname || "").toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

export function getLpUrl() {
  const saved = (localStorage.getItem(LS_LP_URL) || "").trim();
  if (saved) return saved;
  // Only fall back to a local dev LP when the web app itself runs on localhost;
  // on public HTTPS origins (e.g. p2pfiat.github.io) fetching 127.0.0.1 triggers
  // Chrome's scary "Access other apps and services on this device" (PNA) prompt.
  return isLocalDevHost() ? "http://127.0.0.1:3456" : "";
}

export function setLpUrl(url) {
  const clean = String(url || "").trim().replace(/\/+$/, "");
  if (!clean) {
    localStorage.removeItem(LS_LP_URL);
    return;
  }
  localStorage.setItem(LS_LP_URL, clean);
}

// Backup relays that currently work (see relay-pool.js); used next to the saved ones, never saved.
let activeBackupRelays = [];
export function setActiveBackupRelays(urls) {
  activeBackupRelays = [...urls];
}

/** The relays in use: the saved list plus working backups. */
export function getNostrRelays() {
  return [...new Set([...getSavedNostrRelays(), ...activeBackupRelays])];
}

export function isRelayTopUpEnabled() {
  return localStorage.getItem(LS_RELAY_TOPUP) !== "0";
}

export function setRelayTopUpEnabled(on) {
  localStorage.setItem(LS_RELAY_TOPUP, on ? "1" : "0");
}

export function getSavedNostrRelays() {
  return savedRelayList(localStorage.getItem(LS_RELAYS));
}

export function setNostrRelays(relaysOrStr) {
  const list = Array.isArray(relaysOrStr)
    ? relaysOrStr
    : String(relaysOrStr || "")
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.startsWith("wss://") || s.startsWith("ws://"));
  if (list.length === 0) throw new Error("Provide at least one wss:// relay URL");
  localStorage.setItem(LS_RELAYS, list.join(","));
  return list;
}

let discoveredWatchtowers = [];

export function setDiscoveredWatchtowers(list) {
  discoveredWatchtowers = Array.isArray(list) ? list.filter((w) => /^[0-9a-f]{64}$/i.test(w?.pubkey || "")) : [];
}

export function getBackupWatchtowerPubkeys() {
  return discoveredWatchtowers.slice(1).map((w) => w.pubkey.toLowerCase());
}

/**
 * The backup watchtowers a new coin's bounty names next to `primary`: the other watchtowers of the
 * curated list, at most `MAX_BACKUP_WATCHTOWERS`. Each may claim the bounty a few blocks after the
 * primary, and steps in hours after it would have.
 */
export function getWatchtowerBackups(primary = getWatchtowerPubkey()) {
  return backupWatchtowers(primary, discoveredWatchtowers.map((w) => w.pubkey));
}

export function getWatchtowerPubkey() {
  const stored = localStorage.getItem(LS_WT_PUBKEY);
  if (stored === null || stored === LEGACY_DEV_WATCHTOWER_PUBKEY) {
    return discoveredWatchtowers[0]?.pubkey || DEFAULT_WATCHTOWER_PUBKEY;
  }
  return stored;
}

export function setWatchtowerPubkey(val) {
  const cleaned = String(val || "").trim();
  if (!cleaned) {
    localStorage.setItem(LS_WT_PUBKEY, "");
    return "";
  }
  if (!/^[0-9a-fA-F]{64}$/.test(cleaned)) {
    throw new Error("Watchtower pubkey must be 64-char hex x-only pubkey");
  }
  const lower = cleaned.toLowerCase();
  localStorage.setItem(LS_WT_PUBKEY, lower);
  return lower;
}

/** The saved quorum preset, or 2-of-3 when none is saved or too few Nostracles are live for it. */
export function getQuorumPreset() {
  const saved = localStorage.getItem(LS_QUORUM_PRESET) || DEFAULT_QUORUM_PRESET;
  return isQuorumPresetAvailable(saved) ? saved : DEFAULT_QUORUM_PRESET;
}

export function setQuorumPreset(preset) {
  const chosen = isQuorumPresetAvailable(preset) ? preset : DEFAULT_QUORUM_PRESET;
  localStorage.setItem(LS_QUORUM_PRESET, chosen);
  return chosen;
}

export function getCustomNostracles() {
  try {
    const arr = JSON.parse(localStorage.getItem(LS_CUSTOM_NOSTRACLES) || "[]");
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

export function addCustomNostracle(npubOrHex, name = "") {
  const raw = String(npubOrHex || "").trim();
  if (!raw) throw new Error("Enter a Nostracle npub1… or 64-char hex pubkey");
  let pubHex = "";
  if (raw.toLowerCase().startsWith("npub1")) {
    const dec = bech32.decode(raw.toLowerCase());
    if (dec.prefix !== "npub") throw new Error("Expected npub1… prefix");
    const bytes = new Uint8Array(bech32.fromWords(dec.words));
    if (bytes.length !== 32) throw new Error("Invalid npub length");
    pubHex = hex.encode(bytes);
  } else if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    pubHex = raw.toLowerCase();
  } else {
    throw new Error("Invalid Nostracle key (expected npub1… or 64-char hex)");
  }
  const npub = bech32.encode("npub", bech32.toWords(hex.decode(pubHex)));
  const list = getCustomNostracles().filter((o) => o.pubkey !== pubHex);
  const entry = {
    name: String(name || "").trim() || `Custom-${pubHex.slice(0, 6)}`,
    pubkey: pubHex,
    npub,
    custom: true,
  };
  list.unshift(entry);
  localStorage.setItem(LS_CUSTOM_NOSTRACLES, JSON.stringify(list));
  return entry;
}

export function removeCustomNostracle(pubHex) {
  const target = String(pubHex || "").trim().toLowerCase();
  const next = getCustomNostracles().filter((o) => o.pubkey !== target);
  localStorage.setItem(LS_CUSTOM_NOSTRACLES, JSON.stringify(next));
  return next;
}

const POSITIONS_BACKUP_D_TAG = "p2pfiat-positions-backup-v1";
let _posBackupTimer = null;

function positionsStorageKey() {
  return scopedStorageKey(LS_POSITIONS, getArkUrl());
}

function clearAllPositionBuckets() {
  const keys = [LS_POSITIONS];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(`${LS_POSITIONS}__`)) keys.push(k);
    }
  } catch {}
  for (const k of keys) {
    try {
      localStorage.removeItem(k);
    } catch {}
  }
}

export function loadPositions() {
  try {
    return JSON.parse(localStorage.getItem(positionsStorageKey()) || "{}");
  } catch {
    return {};
  }
}

export function savePositions(map, { skipNostrBackup = false } = {}) {
  localStorage.setItem(positionsStorageKey(), JSON.stringify(map));
  // a roll overwrites the previous transaction and price in the position, so log them now
  const activity = loadActivity();
  if (recordPositions(activity, map)) saveActivity(activity);
  if (!skipNostrBackup) {
    if (_posBackupTimer) clearTimeout(_posBackupTimer);
    _posBackupTimer = setTimeout(() => {
      _posBackupTimer = null;
      backupPositionsToNostr(map).catch(() => {});
    }, 1500);
  }
}

/**
 * Encrypt open & recent DLC position metadata to self using NIP-44 v2 (`nsec1...` -> `npub1...`)
 * and publish as a replaceable NIP-78 `kind: 30078` event so restoring `nsec1...` on a new
 * device recovers all open DLC contracts (including Leaf 2 dispute scripts & oracle quorum).
 */
export async function backupPositionsToNostr(map = loadPositions()) {
  const identity = getActiveIdentity();
  const acct = identity?.rpcKey;
  if (!acct?.privHex || !acct?.pubHex) return null;
  const entries = Object.values(map || {});
  const open = entries.filter((p) => p?.status === "open");
  const closed = entries
    .filter((p) => p?.status !== "open")
    .sort((a, b) => (b.closedAt || b.openedAt || 0) - (a.closedAt || a.openedAt || 0))
    .slice(0, 15);
  const compact = {};
  for (const p of [...open, ...closed]) {
    if (!p?.positionId) continue;
    compact[p.positionId] = p;
  }
  const plaintext = JSON.stringify({ v: 1, updatedAt: Math.floor(Date.now() / 1000), positions: compact });
  if (plaintext.length > 60_000) return null;
  const convKey = getConversationKey(hex.decode(acct.privHex), acct.pubHex);
  const encrypted = nip44Encrypt(plaintext, convKey);
  const unsigned = {
    pubkey: acct.pubHex,
    created_at: Math.floor(Date.now() / 1000),
    kind: 30078,
    tags: [["d", POSITIONS_BACKUP_D_TAG]],
    content: encrypted,
  };
  const id = computeEventId(unsigned);
  const sig = hex.encode(schnorr.sign(hex.decode(id), hex.decode(acct.privHex)));
  return publishOfferEvent({ ...unsigned, id, sig }, getNostrRelays());
}

/**
 * Fetch and decrypt the latest NIP-44 self-encrypted DLC position backup from Nostr relays,
 * merging any missing or newer positions into `localStorage`.
 */
export async function restorePositionsFromNostr(timeoutMs = 4000) {
  const identity = getActiveIdentity();
  const acct = identity?.rpcKey;
  if (!acct?.privHex || !acct?.pubHex) return { restoredCount: 0, totalCount: 0 };
  const relays = getNostrRelays();
  const readRelays = withLegacyReadRelays(relays);
  let latest = null;
  await Promise.all(
    readRelays.map(
      (relayUrl) =>
        new Promise((resolve) => {
          let ws;
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            try { ws?.close(); } catch {}
            resolve();
          };
          const timer = setTimeout(finish, timeoutMs);
          try {
            ws = new WebSocket(relayUrl);
            const subId = `pbk-${Math.random().toString(16).slice(2, 8)}`;
            ws.onopen = () => {
              ws.send(
                JSON.stringify([
                  "REQ",
                  subId,
                  { kinds: [30078], authors: [acct.pubHex], "#d": [POSITIONS_BACKUP_D_TAG], limit: 1 },
                ])
              );
            };
            ws.onmessage = (msg) => {
              try {
                const frame = JSON.parse(String(msg.data));
                if (frame[0] === "EVENT" && frame[2]) {
                  const ev = frame[2];
                  if (ev.kind !== 30078 || ev.pubkey !== acct.pubHex) return;
                  if (computeEventId(ev) !== ev.id) return;
                  if (!schnorr.verify(hex.decode(ev.sig), hex.decode(ev.id), hex.decode(ev.pubkey))) return;
                  if (!latest || ev.created_at > latest.created_at) latest = ev;
                } else if (frame[0] === "EOSE") {
                  clearTimeout(timer);
                  finish();
                }
              } catch {}
            };
            ws.onerror = () => { clearTimeout(timer); finish(); };
            ws.onclose = () => { clearTimeout(timer); finish(); };
          } catch {
            clearTimeout(timer);
            finish();
          }
        })
    )
  );
  if (!latest?.content) return { restoredCount: 0, totalCount: Object.keys(loadPositions()).length };

  const convKey = getConversationKey(hex.decode(acct.privHex), acct.pubHex);
  const parsed = JSON.parse(nip44Decrypt(latest.content, convKey));
  // Best-effort republish the already-signed positions backup event to the current relay set
  // so backups fetched from retired legacy relays self-migrate to the new defaults.
  if (latest.id && latest.sig) {
    publishOfferEvent(latest, relays).catch(() => {});
  }
  const remoteMap = parsed?.positions || {};
  const localMap = loadPositions();
  let restoredCount = 0;
  for (const [id, remotePos] of Object.entries(remoteMap)) {
    const localPos = localMap[id];
    if (!localPos) {
      localMap[id] = remotePos;
      restoredCount++;
    } else if (localPos.status === "open" && remotePos.status === "closed") {
      localMap[id] = remotePos;
      restoredCount++;
    } else if (coinNumber(remotePos) > coinNumber(localPos)) {
      localMap[id] = remotePos;
      restoredCount++;
    }
  }
  if (restoredCount > 0) savePositions(localMap, { skipNostrBackup: true });
  return { restoredCount, totalCount: Object.keys(localMap).length };
}

/** Counts up with every new contract coin of a position. */
const coinNumber = (p) => Number(p.rollCount || 0) + Number(p.renewCount || 0);

/**
 * Compress (gzip), NIP-44 self-encrypt, and upload the offline L1 exit cache to Nostr relays
 * (automatically chunked across replaceable `kind: 30078` events when needed).
 */
let exitCacheBackupInFlight = null;

export async function backupExitCacheToNostr(walletInstance, { force = false } = {}) {
  // one upload at a time: a second call while one runs would publish the same chunks twice
  if (exitCacheBackupInFlight) {
    if (!force) return { skipped: true, reason: "in-flight" };
    await exitCacheBackupInFlight.catch(() => {});
  }
  exitCacheBackupInFlight = backupExitCacheToNostrNow(walletInstance, { force });
  try {
    return await exitCacheBackupInFlight;
  } finally {
    exitCacheBackupInFlight = null;
  }
}

async function backupExitCacheToNostrNow(walletInstance, { force = false } = {}) {
  const identity = getActiveIdentity();
  const acct = identity?.rpcKey;
  if (!acct?.privHex || !acct?.pubHex) return { skipped: true, reason: "no-key" };
  if (!walletInstance?.unrollStore) return { skipped: true, reason: "no-store" };

  const storeState = walletInstance.unrollStore.read();
  const positions = loadPositions();
  const openPos = Object.values(positions).filter((p) => p?.status === "open");
  const hasItems =
    Object.keys(storeState?.spending || {}).length > 0 ||
    Object.keys(storeState?.positions || {}).length > 0 ||
    openPos.length > 0;
  // An empty cache is still published once something was backed up before, so coins that were
  // spent since do not come back as an offline balance on a restore.
  const arkScope = getArkScope();
  const hadBackup = Boolean(loadExitCacheNostrMeta(localStorage, acct.pubHex, arkScope));
  if (!hasItems && !force && !hadBackup) return { skipped: true, reason: "empty" };

  const cfg = getArkServerConfig();
  const pkg = exportOfflineUnrollBackup({
    store: walletInstance.unrollStore,
    positions,
    arkInfo: walletInstance.info || null,
    arkUrl: cfg.arkUrl,
  });

  return publishExitCacheBackupToNostr({
    backupObj: pkg,
    privHex: acct.privHex,
    pubHex: acct.pubHex,
    arkScope,
    relays: getNostrRelays(),
    storage: localStorage,
    force,
  });
}

/**
 * Fetch, verify, decrypt, and import the latest NIP-44 encrypted L1 exit cache from Nostr relays.
 * Entries still pass full `importOfflineUnrollBackup` script & PSBT chain checks before saving.
 */
export async function restoreExitCacheFromNostr(walletInstance, { timeoutMs = 4500 } = {}) {
  const identity = getActiveIdentity();
  const acct = identity?.rpcKey;
  if (!acct?.privHex || !acct?.pubHex) {
    return { found: false, spendingImported: 0, positionsImported: 0, psbtsImported: 0, rejected: 0 };
  }
  if (!walletInstance?.unrollStore) {
    return { found: false, spendingImported: 0, positionsImported: 0, psbtsImported: 0, rejected: 0 };
  }

  const arkScope = getArkScope();
  const res = await restoreExitCacheBackupFromNostr({
    privHex: acct.privHex,
    pubHex: acct.pubHex,
    arkScope,
    relays: getNostrRelays(),
    timeoutMs,
  });
  if (!res?.found || !res.backup) {
    return { found: false, spendingImported: 0, positionsImported: 0, psbtsImported: 0, rejected: 0 };
  }

  const positionScripts = new Map(
    Object.values(loadPositions())
      .filter((p) => p?.status === "open" && p.vtxoTxid && p.contractPkScriptHex)
      .map((p) => [`${p.vtxoTxid}:${Number(p.vtxoVout || 0)}`, p.contractPkScriptHex])
  );
  const ownSpendingScriptHex = walletInstance?.userArkScript?.pkScript
    ? hex.encode(walletInstance.userArkScript.pkScript)
    : "";

  const imp = importOfflineUnrollBackup(walletInstance.unrollStore, res.backup, {
    ownSpendingScriptHex,
    positionScripts,
  });

  saveExitCacheNostrMeta(localStorage, acct.pubHex, arkScope, {
    sha256: res.sha256,
    snapshotId: res.snapshotId,
    backedUpAt: res.createdAt || Math.floor(Date.now() / 1000),
    chunkCount: res.chunkCount,
    rawBytes: res.rawBytes,
    compressedBytes: res.compressedBytes,
    encoding: res.encoding,
  });

  return {
    found: true,
    ...imp,
    chunkCount: res.chunkCount,
    rawBytes: res.rawBytes,
    compressedBytes: res.compressedBytes,
  };
}

/** Return local serialized byte size and last Nostr backup metadata for the active exit cache. */
export function getExitCacheNostrStatus(walletInstance) {
  const key = walletInstance?.unrollStore?.key;
  let localBytes = 0;
  if (key && typeof localStorage !== "undefined") {
    try {
      const raw = localStorage.getItem(key) || "";
      localBytes = new TextEncoder().encode(raw).length;
    } catch {}
  }
  const acct = getActiveIdentity()?.rpcKey;
  const meta = acct?.pubHex ? loadExitCacheNostrMeta(localStorage, acct.pubHex, getArkScope()) : null;
  return { localBytes, meta };
}

export function getOrCreatePrivKeyHex(nostrAccount = null) {
  let k = localStorage.getItem(LS_KEY);
  if (!k) {
    const acct = nostrAccount || getOrCreateNostrAccount();
    k = deriveArkadePrivKeyHexFromNsec(acct.privHex);
    localStorage.setItem(LS_KEY, k);
  }
  return k;
}

export function importPrivKeyHex(privHex) {
  const normalized = keyFromHex(privHex).privHex;
  localStorage.setItem(LS_KEY, normalized);
  return normalized;
}

/**
 * Restore the entire wallet (both Nostr identity and derived Arkade/Vault keys)
 * from a single `nsec1...` (or 64-char hex) backup string.
 * Also checks Nostr relays for a NIP-44 encrypted portable wallet seed (`p2pfiat-wallet-seed-v1`)
 * in case the wallet was originally created via a NIP-07 browser extension.
 */
export async function restoreFromBackupKey(nsecOrHex) {
  logoutNip07Extension();
  clearAllPositionBuckets();
  clearAllMyOrders();
  localStorage.removeItem(LS_ACTIVITY);
  clearAllBalanceSnapshots(localStorage);
  clearAllUnrollCaches(localStorage);
  clearExitCacheNostrMeta(localStorage);
  const nostrAccount = importNostrAccount(nsecOrHex);
  const cloudSeed = await tryDecryptCloudWalletSeedWithNsec(nostrAccount, getNostrRelays());
  const effectiveSeed = cloudSeed || nostrAccount.privHex;
  const derivedArkHex = deriveArkadePrivKeyHexFromNsec(effectiveSeed);
  localStorage.setItem(LS_KEY, derivedArkHex);
  return { nostrAccount, arkPrivHex: derivedArkHex, restoredCloudSeed: Boolean(cloudSeed) };
}

/**
 * Create a brand-new Nostr identity (`nsec1...`) and deterministically derive its
 * unified Arkade Spending & Bitcoin L1 Vault keys (for users without an existing Nostr account).
 */
export function createFreshNostrWallet() {
  logoutNip07Extension();
  clearAllPositionBuckets();
  clearAllMyOrders();
  localStorage.removeItem(LS_ACTIVITY);
  clearAllBalanceSnapshots(localStorage);
  clearAllUnrollCaches(localStorage);
  clearExitCacheNostrMeta(localStorage);
  const nostrAccount = resetNostrAccount();
  const derivedArkHex = deriveArkadePrivKeyHexFromNsec(nostrAccount.privHex);
  localStorage.setItem(LS_KEY, derivedArkHex);
  return { nostrAccount, arkPrivHex: derivedArkHex };
}

async function postJson(url, body) {
  const r = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

// Waits before each retry of a two-step checkpoint call (see _sendCheckpointStep).
export const CHECKPOINT_STEP_RETRY_MS = [2_000, 5_000, 10_000];

/**
 * A one-step roll or close hands the LP both signatures before Arkade has accepted anything, so it
 * could keep them and send them at a price of its choosing.
 */
const ONE_STEP_TEXT =
  "This LP asks for both signatures at once, so it could hold them back and use them later. Nothing was signed. Exit through the Nostracles instead (⚡ Emergency / L1).";

/** Said when the LP did not finish a roll or close. */
const notDoneText = (what, why) =>
  `The ${what} has not happened: ${why}. Your position is still open and its coin is locked. ` +
  `The app keeps trying; you can also leave through the Nostracles yourself (⚡ Emergency / L1).`;

/** Tell the app how far an open or close is; a problem on screen must not stop the wallet. */
function tellApp(callback, ...args) {
  try {
    callback?.(...args);
  } catch (err) {
    console.warn(`[app] ${err?.message || err}`);
  }
}

const sameOutpoints = (a, b) =>
  Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((o, i) => o.txid === b[i].txid && o.vout === b[i].vout);

export class BrowserP2pFiatWallet {
  static async create() {
    const serverCfg = getArkServerConfig();
    const arkUrl = serverCfg.arkUrl;
    const esploraUrl = serverCfg.esploraUrl;
    const arkScope = arkServerScopeKey(arkUrl);

    const identity = getActiveIdentity();
    const seedHex = identity.walletSeedHex;
    const derivedArkHex = deriveArkadePrivKeyHexFromNsec(seedHex);
    const privHex =
      identity.mode === "nip07" ? derivedArkHex : getOrCreatePrivKeyHex(identity);
    const isLegacySeparateKey =
      identity.mode !== "nip07" && privHex.toLowerCase() !== derivedArkHex.toLowerCase();
    const userKey = keyFromHex(privHex);
    const vaultKey = keyFromHex(deriveVaultPrivKeyHexFromNsec(seedHex));
    const nostrKey = identity.rpcKey;
    const arkProvider = new RestArkProvider(arkUrl);
    const indexerProvider = new RestIndexerProvider(arkUrl);
    const onchainProvider = new ExitEsploraProvider(esploraUrl);

    let info;
    let arkOnline = false;
    try {
      info = await arkProvider.getInfo();
      arkOnline = Boolean(info?.signerPubkey);
      if (arkOnline) saveCachedArkInfo(localStorage, info, arkScope);
    } catch (err) {
      const cached = loadCachedArkInfo(localStorage, arkScope);
      if (!cached) throw err;
      info = cached;
      arkOnline = false;
    }
    const btcNet = btcNetworkFor(info.network || serverCfg.network, btc);
    const vaultPayment = btc.p2tr(vaultKey.pubXOnly, undefined, btcNet);
    const serverXOnly = toXOnly(hex.decode(info.signerPubkey));
    const exitDelaySecs = BigInt(info.unilateralExitDelay);

    let wallet = null;
    if (arkOnline) {
      try {
        wallet = await Wallet.create({
          identity: SingleKey.fromHex(userKey.privHex),
          arkProvider,
          indexerProvider,
          onchainProvider,
          settlementConfig: false,
          storage: {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
          },
        });
      } catch {
        arkOnline = false;
      }
    }
    const userArkScript = new DefaultVtxo.Script({
      pubKey: userKey.pubXOnly,
      serverPubKey: serverXOnly,
      csvTimelock: { type: "seconds", value: exitDelaySecs },
    });
    return new BrowserP2pFiatWallet({
      userKey,
      vaultKey,
      vaultPayment,
      nostrKey,
      authIdentity: identity,
      isLegacySeparateKey,
      wallet,
      arkOnline,
      arkUrl,
      esploraUrl,
      arkScope,
      btcNet,
      arkProvider,
      indexerProvider,
      esploraProvider: onchainProvider,
      info,
      serverXOnly,
      exitDelaySecs,
      userArkScript,
      unrollStore: createOfflineUnrollStore(localStorage, userKey.pubHex, arkScope),
    });
  }

  constructor(deps) {
    Object.assign(this, deps);
    // where a forced exit pays this user (the manifest's user_payout_script)
    const net = this.btcNet || btcNetworkFor(this.info?.network || getArkServerConfig().network, btc);
    this.btcNet = net;
    this.exitPayment = btc.p2tr(this.userKey.pubXOnly, undefined, net);
    setServerKeys(this.info);
    // Coins picked for a transaction in progress; never picked twice (see tx-queue.js).
    this._coins = createCoinReservations();
  }

  /** Arkade's answer to `/v1/info`. Its key may have changed while the app was open. */
  async _useServerInfo(info) {
    this.info = info;
    setServerKeys(info);
    const serverXOnly = toXOnly(hex.decode(info.signerPubkey));
    const exitDelaySecs = BigInt(info.unilateralExitDelay);
    const keyHex = hex.encode(serverXOnly);
    if (!this.serverXOnly || keyHex !== hex.encode(this.serverXOnly) || exitDelaySecs !== BigInt(this.exitDelaySecs)) {
      this.serverXOnly = serverXOnly;
      this.exitDelaySecs = exitDelaySecs;
      this.userArkScript = this._ownArkScript(serverXOnly);
    }
    // The SDK's wallet holds the key it started with. Without this it would keep giving out the old
    // address and not see what arrives on the new one. When it fails, the next check tries again.
    const walletKey = this.wallet?.arkServerPublicKey;
    if (walletKey && hex.encode(toXOnly(walletKey)) !== keyHex) await this.wallet.handleServerInfoChanged(info);
  }

  /** The script of this wallet's coins under the server key `serverXOnly`. */
  _ownArkScript(serverXOnly) {
    return new DefaultVtxo.Script({
      pubKey: this.userKey.pubXOnly,
      serverPubKey: serverXOnly,
      csvTimelock: { type: "seconds", value: BigInt(this.exitDelaySecs) },
    });
  }

  /** The server key that the coin `txid:vout` on Bitcoin was made with; the present one when unknown. */
  async _serverKeyOnBitcoin(txid, vout) {
    const former = deprecatedServerXOnlyKeys(this.info);
    if (!former.length) return this.serverXOnly;
    const res = await fetch(`${this.esploraUrl || getEsploraUrl()}/tx/${txid}`).catch(() => null);
    const tx = res?.ok ? await res.json().catch(() => null) : null;
    // guessing the key would only make a transaction that Bitcoin refuses
    if (!tx) throw new Error(`${txid.slice(0, 10)}… could not be read from Bitcoin; try again in a moment`);
    const script = String(tx?.vout?.[Number(vout || 0)]?.scriptpubkey || "").toLowerCase();
    return former.find((k) => hex.encode(this._ownArkScript(k).pkScript) === script) || this.serverXOnly;
  }

  /** Probe live Arkade server status and lazily initialize the SDK Wallet if it comes back online. */
  async checkArkStatus() {
    try {
      const info = await Promise.race([
        this.arkProvider.getInfo(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("Arkade timeout")), 6_000)),
      ]);
      if (!info?.signerPubkey) throw new Error("Invalid Arkade info");
      await this._useServerInfo(info);
      this.btcNet = btcNetworkFor(info.network || getArkServerConfig().network, btc);
      setBountyNetwork(info.network || getArkServerConfig().network); // the LP does the same
      saveCachedArkInfo(localStorage, info, this.arkScope || getArkScope());
      if (!this.wallet) {
        this.wallet = await Wallet.create({
          identity: SingleKey.fromHex(this.userKey.privHex),
          arkProvider: this.arkProvider,
          indexerProvider: this.indexerProvider,
          onchainProvider: this.esploraProvider,
          settlementConfig: false,
          storage: {
            walletRepository: new InMemoryWalletRepository(),
            contractRepository: new InMemoryContractRepository(),
          },
        });
      }
      this.arkOnline = true;
      return { online: true, info };
    } catch (err) {
      this.arkOnline = false;
      return { online: false, error: err?.message || "Arkade unreachable" };
    }
  }

  async getAddresses() {
    const hrp = arkAddressPrefixFor(this.info?.network || getArkServerConfig().network);
    const offlineArkAddress = this.userArkScript
      ? this.userArkScript.address(hrp, this.serverXOnly).encode()
      : "";
    let arkAddress = offlineArkAddress;
    let boardingAddress = "";
    if (this.wallet && this.arkOnline !== false) {
      try {
        arkAddress = (await this.wallet.getAddress()) || offlineArkAddress;
        boardingAddress = (await this.wallet.getBoardingAddress()) || "";
      } catch {
        // Keep deterministic offline Ark address when server is unreachable.
      }
    }
    return {
      arkAddress,
      boardingAddress,
      vaultAddress: this.vaultPayment.address,
    };
  }

  async getVaultBalance() {
    const address = this.vaultPayment.address;
    const esploraUrl = this.esploraUrl || getEsploraUrl();
    try {
      const at = async (payment, payout) => {
        const r = await fetch(`${esploraUrl}/address/${payment.address}/utxo`);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return (await r.json()).map((u) => ({ ...u, payout }));
      };
      // a forced exit pays to the key of the Spending wallet, onchain: part of the Vault from then on
      const utxos = (await Promise.all([at(this.vaultPayment, false), at(this.exitPayment, true)])).flat();
      let confirmed = 0;
      let unconfirmed = 0;
      for (const u of utxos) {
        const val = Number(u.value || 0);
        if (u.status?.confirmed) confirmed += val;
        else unconfirmed += val;
      }
      return { address, confirmed, unconfirmed, total: confirmed + unconfirmed, utxos };
    } catch {
      return { address, confirmed: 0, unconfirmed: 0, total: 0, utxos: [], error: true };
    }
  }

  /**
   * Spend directly from the single-key P2TR Bitcoin L1 Vault (0 timelock, no Arkade server needed).
   * Pass `amountSats = null` (or `'max'`) to sweep the full vault balance minus fee.
   */
  async sendFromVault(destAddress, amountSats = null, feeRateSatVb = 2) {
    const vb = await this.getVaultBalance();
    const utxos = (vb.utxos || []).slice().sort((a, b) => Number(b.value) - Number(a.value));
    if (utxos.length === 0) throw new Error("Bitcoin Vault (L1) is empty");

    const DUST = 546;
    const isMax = amountSats === null || amountSats === "max";
    const target = isMax ? 0 : Math.floor(Number(amountSats));
    if (!isMax && (!Number.isFinite(target) || target < DUST)) {
      throw new Error(`Amount must be at least ${DUST} sats`);
    }

    const selected = [];
    let totalIn = 0;
    let fee = 0;
    for (const u of utxos) {
      selected.push(u);
      totalIn += Number(u.value);
      const estVbytes = Math.ceil(11 + selected.length * 58 + (isMax ? 43 : 86));
      fee = Math.max(200, estVbytes * feeRateSatVb);
      if (!isMax && totalIn >= target + fee) break;
    }

    const sendAmt = isMax ? totalIn - fee : target;
    if (sendAmt < DUST) {
      throw new Error(`Vault balance (${totalIn} sats) too small after ~${fee} sat L1 fee`);
    }
    if (!isMax && totalIn < target + fee) {
      throw new Error(`Insufficient Vault balance (${totalIn} sats < ${target + fee} sats incl. fee)`);
    }

    const tx = new btc.Transaction();
    for (const u of selected) {
      tx.addInput({
        txid: u.txid,
        index: Number(u.vout),
        witnessUtxo: {
          script: (u.payout ? this.exitPayment : this.vaultPayment).script,
          amount: BigInt(u.value),
        },
        tapInternalKey: (u.payout ? this.userKey : this.vaultKey).pubXOnly,
      });
    }
    const btcNet = this.btcNet || btcNetworkFor(this.info?.network || getArkServerConfig().network, btc);
    tx.addOutputAddress(destAddress.trim(), BigInt(sendAmt), btcNet);
    const change = totalIn - sendAmt - fee;
    if (!isMax && change >= DUST) {
      tx.addOutputAddress(this.vaultPayment.address, BigInt(change), btcNet);
    }

    for (const [payout, key] of [[false, this.vaultKey], [true, this.userKey]]) {
      if (selected.some((u) => Boolean(u.payout) === payout)) tx.sign(hex.decode(key.privHex));
    }
    tx.finalize();
    const rawHex = hex.encode(tx.extract());

    const res = await fetch(`${this.esploraUrl || getEsploraUrl()}/tx`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: rawHex,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Broadcast failed: ${text || res.status}`);
    return { txid: text.trim(), amountSats: sendAmt, feeSats: fee };
  }

  /** Move a chosen amount (or 'max') from Bitcoin L1 Vault into Arkade Spending (auto-onboards after 1 conf). */
  async moveVaultToArkade(amountSats = null) {
    const boardingAddr = await this.wallet.getBoardingAddress();
    return this.sendFromVault(boardingAddr, amountSats);
  }

  /** Move a chosen amount from Arkade Spending into the pure L1 Bitcoin Vault (0 timelock). */
  /** `amountSats` from Spending to the Bitcoin Vault, or "all" of it, less the operator's fee. */
  async moveArkadeToVault(amountSats, onEvent) {
    if (amountSats === "all") return new Ramps(this.wallet).offboard(this.vaultPayment.address, this.info.fees, undefined, onEvent);
    return this.offboardToL1(this.vaultPayment.address, amountSats, onEvent);
  }

  async getBalance() {
    if (this.wallet && this.arkOnline !== false) {
      try {
        return await this.wallet.getBalance();
      } catch {
        // Fall through to cached offline VTXOs if Arkade fails.
      }
    }
    const cached = (this.unrollStore?.listSpending() || []).filter((v) => {
      const ex = this.unrollStore?.getSpendingExit(v.outpoint);
      return ex?.stage !== "claimed";
    });
    const avail = cached.reduce((s, v) => s + Number(v.value || 0), 0);
    return {
      available: avail,
      settled: 0,
      preconfirmed: avail,
      recoverable: 0,
      total: avail,
      boarding: { confirmed: 0, unconfirmed: 0, total: 0 },
      offline: true,
    };
  }

  async onboard(onEvent) {
    return new Ramps(this.wallet).onboard(this.info.fees, undefined, undefined, onEvent);
  }

  /**
   * This wallet's coins on Arkade that its transactions can spend: those under the key the server
   * has now. One that is still under a former key first moves (`moveCoinsToNewKey`).
   */
  async ownVtxos() {
    return onScript(await this.wallet.getVtxos(), this.userArkScript);
  }

  /**
   * Arkade has a new key: take the coins that are still under a former one along, with an ordinary
   * payment to this wallet itself. That is free. Returns how many sats moved.
   */
  async moveCoinsToNewKey(coins) {
    const left = coins.length - onScript(coins, this.userArkScript).length;
    return left ? movedSats(await (await this.wallet.getVtxoManager()).migrateDeprecatedSignerVtxos()) : 0;
  }

  /**
   * Renew this wallet's coins through a batch when they expire soon or their exit chain is long.
   * Returns the reason, or null when nothing was needed. Coins in use are not touched.
   */
  async refreshCoins() {
    if (!this.wallet || this.arkOnline === false || this._coins.size() > 0) return null;
    const coins = await this.wallet.getVtxos();
    if (await this.moveCoinsToNewKey(coins)) return "Arkade has a new key";
    const plan = refreshPlan(coins, { maxHops: await chainHops(this.indexerProvider, coins) });
    if (!plan) return null;
    const manager = await this.wallet.getVtxoManager();
    await manager.renewVtxos(undefined, { thresholdSeconds: plan.thresholdSeconds });
    return plan.reason;
  }

  /**
   * What cleaning up the Spending coins would cost and save (see coin-cleanup.js): the coins, the
   * L1 transactions their exits take now and after, the L1 fee rate, the Arkade fee to renew them
   * all now, and from when that renewal is free.
   */
  async spendingCleanupInfo() {
    if (!this.wallet || this.arkOnline === false) return null;
    const coins = await this.freeCoins();
    if (coins.length === 0) return cleanupPlan({ coins: [], stepsOf: () => 0, feeRate: 1, renewFeeSats: 0 });
    // exit steps per coin; a coin's chain never changes, so each is asked once
    this._cleanupSteps ??= new Map();
    const sample = coins.slice(0, 25);
    for (let i = 0; i < sample.length; i += 5) {
      await Promise.all(
        sample.slice(i, i + 5).map(async (c) => {
          const key = `${c.txid}:${c.vout}`;
          if (this._cleanupSteps.has(key)) return;
          const n = await chainHops(this.indexerProvider, [{ ...c, isPreconfirmed: true }], 1);
          if (n > 0) this._cleanupSteps.set(key, n);
        })
      );
    }
    const known = sample.map((c) => this._cleanupSteps.get(`${c.txid}:${c.vout}`)).filter(Boolean);
    const avg = known.length ? Math.round(known.reduce((a, b) => a + b, 0) / known.length) : 1;
    const stepsOf = (c) => this._cleanupSteps.get(`${c.txid}:${c.vout}`) || avg;
    const feeRate = Math.max(1, Number(await this.esploraProvider.getFeeRate().catch(() => 2)) || 2);
    const info = this.info || (await this.arkProvider.getInfo().catch(() => null));
    const total = coins.reduce((s, c) => s + Number(c.value), 0);
    let renewFeeSats = 0;
    try {
      renewFeeSats = estimateRenewIntentFeeSats(info, coins[0], coins.slice(1), [
        { scriptHex: hex.encode(this.userArkScript.pkScript), amount: total },
      ]);
    } catch {}
    return cleanupPlan({ coins, stepsOf, feeRate, renewFeeSats });
  }

  /**
   * Renew all free Spending coins in the next Arkade batch, as one new coin: a short exit to L1
   * and 7 new days. Arkade takes its fee from the coins (0 once they have less than ~6 days left).
   */
  async cleanupSpendingCoins({ onStatus = null } = {}) {
    const status = (text) => {
      try {
        onStatus?.(text);
      } catch {}
    };
    if (this.arkOnline === false) throw new Error("Arkade is offline; try again when it is back");
    if (this._coins.size() > 0) throw new Error("Another transaction is using your coins; try again when it is done");
    const before = await this.freeCoins();
    if (before.length === 0) throw new Error("There are no Spending coins to clean up");
    status(`Asking Arkade to renew your ${before.length} Spending coin${before.length === 1 ? "" : "s"} as one in its next batch…`);
    const manager = await this.wallet.getVtxoManager();
    const txid = await manager.renewVtxos(
      (evt) => {
        const text = batchEventText(evt);
        if (text) status(text);
      },
      // every coin: a batch coin lives 7 days, so 8 days takes them all
      { thresholdSeconds: 8 * 86_400 }
    );
    this._cleanupSteps?.clear();
    status("Done: your Spending is now one coin in an Arkade batch.");
    return { txid, count: before.length };
  }

  /**
   * The contract coins of open positions on Arkade: { vtxoTxid: { expiresAt, swept, steps } }, where
   * `steps` is how many transactions an exit takes (0: not known yet). Asked once per coin: a
   * coin's chain never changes.
   */
  async contractCoins() {
    if (this.arkOnline === false) return {};
    const open = Object.values(loadPositions()).filter((p) => p.status === "open" && p.vtxoTxid);
    const out = {};
    for (let i = 0; i < open.length; i += 20) {
      const part = open.slice(i, i + 20);
      const r = await this.indexerProvider.getVtxos({
        outpoints: part.map((p) => ({ txid: p.vtxoTxid, vout: Number(p.vtxoVout || 0) })),
      });
      for (const v of r?.vtxos || []) {
        if (v.expiresAt) {
          out[v.txid] = {
            expiresAt: v.expiresAt,
            swept: Boolean(v.isSwept),
            isPreconfirmed: Boolean(v.isPreconfirmed),
            steps: 0,
            coin: v,
          };
        }
      }
    }
    this._contractSteps ??= new Map();
    const live = Object.entries(out).filter(([, c]) => !c.swept && secsLeft(c.coin) > 0);
    for (let i = 0; i < live.length; i += 4) {
      await Promise.all(
        live.slice(i, i + 4).map(async ([txid, c]) => {
          if (!this._contractSteps.has(txid)) {
            const steps = await chainHops(this.indexerProvider, [{ ...c.coin, isPreconfirmed: true }]);
            if (steps > 0) this._contractSteps.set(txid, steps); // 0: no answer, ask again next time
          }
          c.steps = this._contractSteps.get(txid) ?? 0;
        })
      );
    }
    for (const c of Object.values(out)) delete c.coin;
    return out;
  }

  /**
   * Contracts that went onchain (via user L1 exit, LP, or watchtower). Works both online and offline
   * via Esplora so L1 positions still transition cleanly even when Arkade is down.
   */
  async checkOnchainContracts() {
    const open = Object.values(loadPositions()).filter((p) => p.status === "open" && p.vtxoTxid);
    const esploraUrl = this.esploraUrl || getEsploraUrl();
    const get = async (path) => {
      const res = await fetch(`${esploraUrl}${path}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    };
    const confirmedMap = new Map();

    if (this.arkOnline !== false) {
      for (let i = 0; i < open.length; i += 20) {
        const part = open.slice(i, i + 20);
        try {
          const r = await this.indexerProvider.getVtxos({
            outpoints: part.map((p) => ({ txid: p.vtxoTxid, vout: Number(p.vtxoVout || 0) })),
          });
          for (const v of (r?.vtxos || []).filter((x) => x.isUnrolled)) {
            confirmedMap.set(`${v.txid}:${Number(v.vout || 0)}`, null);
          }
        } catch {}
      }
    }

    // Direct Esplora status check when Ark is offline or user has an active L1 position / unroll.
    for (const p of open) {
      const op = `${p.vtxoTxid}:${Number(p.vtxoVout || 0)}`;
      if (confirmedMap.has(op)) continue;
      // a half-done roll or close: the LP can put the contract on Bitcoin and finish it there
      const active = Boolean(p.onchain || p.l1Exit?.stage === "unrolling" || p.checkpointInFlight?.ckB64);
      if (!active && this.arkOnline !== false) continue;
      // A confirmed coin stays confirmed: only its spend (below) still needs looking at
      if (p.onchain && p.onchainBlockTime) {
        confirmedMap.set(op, Number(p.onchainBlockTime));
        continue;
      }
      // Offline, a coin nobody is moving onchain rarely changes: look at it every 10 minutes, not
      // on every refresh, so many positions do not run into the explorer's rate limit
      if (!active) {
        this._offlineCheckedAt ||= new Map();
        if (Date.now() - (this._offlineCheckedAt.get(op) || 0) < OFFLINE_STATUS_EVERY_MS) continue;
        this._offlineCheckedAt.set(op, Date.now());
      }
      try {
        const st = await get(`/tx/${p.vtxoTxid}/status`);
        if (st?.confirmed) confirmedMap.set(op, Number(st.block_time || 0));
      } catch {}
    }

    let changed = false;
    for (const pos of open) {
      const vout = Number(pos.vtxoVout || 0);
      const op = `${pos.vtxoTxid}:${vout}`;
      if (!confirmedMap.has(op)) continue;
      let blockTime = confirmedMap.get(op);
      if (blockTime === null) {
        const st = await get(`/tx/${pos.vtxoTxid}/status`).catch(() => null);
        blockTime = st?.confirmed ? Number(st.block_time || 0) : 0;
      }
      const spend = await get(`/tx/${pos.vtxoTxid}/outspend/${vout}`);
      const tx = spend.spent && spend.status?.confirmed ? await get(`/tx/${spend.txid}`) : null;
      const resent = spend.spent ? null : await this._resendClose(pos, esploraUrl);
      const map = loadPositions();
      const cur = map[pos.positionId];
      if (!cur || cur.status !== "open" || cur.vtxoTxid !== pos.vtxoTxid) continue;
      const closeTxid = pos.disputeBroadcastTxid || pos.refusedCloseTxid;
      if (resent === "refused" && cur.disputeBroadcastTxid === closeTxid) {
        // The user may close with the other side now. The Nostracles sign no other transaction for
        // this coin, so they are not asked again: this one goes on being sent, for when fees fall.
        delete cur.disputeBroadcastTxid;
        cur.refusedCloseTxid = closeTxid;
        savePositions(map);
        changed = true;
      } else if (resent === "sent" && cur.refusedCloseTxid === closeTxid) {
        delete cur.refusedCloseTxid;
        cur.disputeBroadcastTxid = closeTxid;
        savePositions(map);
        changed = true;
      }
      if (!tx) {
        const nextBlockTime = blockTime || cur.onchainBlockTime || 0;
        const needExitUpdate = cur.l1Exit?.stage === "unrolling";
        if (cur.onchain && (!nextBlockTime || cur.onchainBlockTime === nextBlockTime) && !needExitUpdate) continue;
        cur.onchain = true;
        if (nextBlockTime) cur.onchainBlockTime = nextBlockTime;
        if (cur.l1Exit) {
          cur.l1Exit = { ...cur.l1Exit, stage: "waiting_csv", confirmedAt: cur.l1Exit.confirmedAt || Date.now() };
        }
      } else if (this._followLateStep(cur, spend)) {
        changed = true;
        continue;
      } else {
        const paid = (script) =>
          tx.vout.filter((o) => o.scriptpubkey === script).reduce((sum, o) => sum + Number(o.value), 0);
        const mine = hex.encode(this.exitPayment.script);
        const isUser = String(cur.userPubHex || "").toLowerCase() === this.userKey.pubHex.toLowerCase();
        const other = payoutScriptHex(isUser ? cur.lpPubHex || cur.lpPubkey : cur.userPubHex);
        Object.assign(cur, {
          status: "closed",
          settledOnchain: true,
          closedAt: Number(spend.status.block_time) || Math.floor(Date.now() / 1000),
          closeTxid: spend.txid,
          userPayoutSats: paid(mine), // each app's record calls its own share the user's
          lpPayoutSats: paid(other),
        });
      }
      savePositions(map);
      changed = true;
    }
    return changed;
  }

  /**
   * `spend` took the contract of `pos` on Bitcoin. When that is the checkpoint of a roll or close
   * that was left half done, the LP finished it there (see late-step.js): go on with the new contract,
   * or close with the agreed payout. The last transaction is the app's own to send: checkAutoUnrolls().
   */
  _followLateStep(pos, spend) {
    let kept = [];
    try {
      kept = JSON.parse(localStorage.getItem(LS_FINAL_ARK_TXS) || "[]");
    } catch {}
    const late = lateStep(pos, spend.txid, Array.isArray(kept) ? kept : []);
    if (!late) return false;
    const { step: fl, vout } = late;
    const entry = { outpoint: `${late.arkTxid}:${vout}`, txid: late.arkTxid, vout, value: late.payoutSats, chain: late.chain, psbtsByTxid: late.psbtsByTxid, cachedAt: Date.now() };
    const map = loadPositions();
    if (late.kind === "roll") {
      this.unrollStore?.upsertPosition({ ...entry, kind: "position", positionId: pos.positionId });
      map[pos.positionId] = lateRolledPosition(fl.rolled, late);
    } else {
      // a close signed before the Arkade server changed its key pays to the script with the former one
      const mine = [this.userArkScript, ...deprecatedServerXOnlyKeys(this.info).map((k) => this._ownArkScript(k))].map((x) => hex.encode(x.pkScript));
      const latePayout = latePayoutOf(late, mine);
      if (latePayout && this.unrollStore) {
        const vtxo = { ...entry, kind: "spending" };
        this.unrollStore.upsertSpending(vtxo);
        const { psbtsByTxid: _kept, ...coin } = vtxo;
        this.unrollStore.setSpendingExit(entry.outpoint, { stage: "unrolling", stepsDone: 0, vtxo: coin });
      }
      map[pos.positionId] = {
        ...this._closedByStep(pos, fl, Number(spend.status?.block_time) || Math.floor(Date.now() / 1000)),
        settledOnchain: true,
        ...(latePayout ? { latePayout } : {}),
      };
    }
    savePositions(map);
    backupExitCacheToNostr(this).catch(() => {});
    return true;
  }

  /** `pos` as closed by its half-done close `fl`, which went through. */
  _closedByStep(pos, fl, closedAt) {
    return closedPositionFrom(pos, {
      closeSpotUsd: fl.agreedSpot,
      ...(pos.pendingClose?.closeTxid === fl.arkTxid ? pos.pendingClose : {}),
      closeTxid: fl.arkTxid,
      userPayoutSats: Number(Transaction.fromPSBT(base64.decode(fl.signedArkTxB64)).getOutput(fl.vout || 0).amount),
      closedAt,
    });
  }

  /**
   * A closing transaction that left the mempool before a block took it is sent again, at most every
   * few minutes. Returns "sent", "refused" by the network, or null when it was not tried or not heard.
   */
  async _resendClose(pos, esploraUrl) {
    const txid = pos.disputeBroadcastTxid || pos.refusedCloseTxid;
    if (!txid) return null;
    if (!pos.lastDisputeTxHex) return "refused"; // nothing to send again
    this._closeSentAt ||= new Map();
    if (Date.now() - (this._closeSentAt.get(txid) || 0) < RESEND_CLOSE_MS) return null;
    this._closeSentAt.set(txid, Date.now());
    const res = await fetch(`${esploraUrl}/tx`, { method: "POST", body: pos.lastDisputeTxHex }).catch(() => null);
    if (res?.ok) return "sent";
    if (res?.status !== 400) return null; // out of reach or busy
    return /already/i.test(await res.text().catch(() => "")) ? "sent" : "refused";
  }

  /**
   * Request a one-time 20,000-sat instant Arkade onboarding grant on Mutinynet from LP-Home
   * straight to this wallet's `tark1…` Arkade address (~2s arrival, strictly Mutinynet only).
   */
  async requestMutinynetFaucet(lpPubHex = DEFAULT_FAUCET_LP_PUBKEY) {
    const net = String(this.info?.network || "mutinynet").toLowerCase();
    if (net === "bitcoin" || net === "mainnet") {
      return { skipped: true, reason: "mainnet" };
    }
    const arkAddress = await this.wallet.getAddress();
    const peer = this.getNip17Peer();
    if (peer.sockets.size === 0) {
      const ok = await peer.connect(6_000);
      if (ok === 0) throw new Error("Could not connect to Nostr relays for faucet request");
    }
    const res = await peer.request(lpPubHex, "faucet", { arkAddress }, 25_000);
    return { ...res, arkAddress, lpPubHex };
  }

  /** Instant offchain Arkade payment to a `tark1...` / `ark1...` address. */
  async sendArk(address, amountSats) {
    const sats = Math.floor(Number(amountSats));
    if (!Number.isFinite(sats) || sats <= 0) throw new Error("Amount must be > 0 sats");
    return this.wallet.send({ address: address.trim(), amount: sats });
  }

  /** Collaborative offboard from Arkade to a Mutinynet L1 `tb1...` address. */
  async offboardToL1(destinationAddress, amountSats, onEvent) {
    const sats = BigInt(Math.floor(Number(amountSats)));
    if (sats <= 0n) throw new Error("Amount must be > 0 sats");
    return new Ramps(this.wallet).offboard(
      destinationAddress.trim(),
      this.info.fees,
      sats,
      onEvent
    );
  }

  async getTransactionHistory() {
    if (!this.wallet || this.arkOnline === false) return [];
    try {
      return (await this.wallet.getTransactionHistory()) || [];
    } catch {
      return [];
    }
  }

  /** Lazily initialize Boltz Lightning swaps (VHTLC directly on Arkade). */
  async getSwaps(onSwapCompleted) {
    if (!this._swapsPromise) {
      this._swapsPromise = ArkadeSwaps.create({ wallet: this.wallet })
        .then((swaps) => {
          this.swaps = swaps;
          const mgr = swaps.getSwapManager?.();
          if (mgr && onSwapCompleted) {
            mgr.onSwapCompleted((swap) => onSwapCompleted(swap));
          }
          return swaps;
        })
        .catch((err) => {
          this._swapsPromise = null;
          throw err;
        });
    }
    return this._swapsPromise;
  }

  async getLightningInfo() {
    try {
      const swaps = await this.getSwaps();
      const [fees, limits] = await Promise.all([swaps.getFees(), swaps.getLimits()]);
      return { available: true, fees, limits };
    } catch (err) {
      return { available: false, error: err?.message || "Boltz swap service unavailable" };
    }
  }

  decodeLightningInvoice(invoice) {
    const clean = String(invoice || "").trim().replace(/^lightning:/i, "");
    const decoded = decodeInvoice(clean);
    const amountSats = getInvoiceSatoshis(clean);
    return { clean, decoded, amountSats };
  }

  /** Create a BOLT11 Lightning invoice that auto-claims directly into Arkade Available BTC. */
  async createLightningInvoice(amountSats, description = "p2pFiat wallet deposit") {
    const sats = Math.floor(Number(amountSats));
    if (!Number.isFinite(sats) || sats <= 0) throw new Error("Amount must be > 0 sats");
    const swaps = await this.getSwaps();
    return swaps.createLightningInvoice({ amount: sats, description });
  }

  /** Pay a BOLT11 Lightning invoice directly from Arkade Available BTC via Boltz VHTLC. */
  async payLightningInvoice(invoice) {
    const clean = String(invoice || "").trim().replace(/^lightning:/i, "");
    if (!clean) throw new Error("Empty Lightning invoice");
    const swaps = await this.getSwaps();
    return swaps.sendLightningPayment({ invoice: clean });
  }

  async verifyOrderBook(orderBook, opts = {}) {
    return orderBook.verifyOffersOnArkade({
      indexerProvider: this.indexerProvider,
      serverXOnly: this.serverXOnly,
      exitDelaySecs: this.exitDelaySecs,
      DefaultVtxo,
      ...opts,
    });
  }

  setNostrAccount(nostrKey) {
    this.nostrKey = nostrKey;
    this.nip17Peer?.close();
    this.nip17Peer = null;
  }

  getNip17Peer() {
    // Rebuilt only when the saved list changes: closing a peer loses replies still under way, so
    // relays added later (backups, an LP's own relays) go through ensureRelays instead.
    const saved = getSavedNostrRelays().join(",");
    if (
      !this.nip17Peer ||
      this._nip17SavedRelays !== saved ||
      this.nip17Peer.myKey?.pubHex !== this.nostrKey?.pubHex
    ) {
      this.nip17Peer?.close();
      this._nip17SavedRelays = saved;
      this.nip17Peer = new Nip17Peer(this.nostrKey, getNostrRelays(), {
        fallbackRelays: () => (isRelayTopUpEnabled() ? BACKUP_RELAYS : []),
        // iroh only to LPs whose signed offer named an iroh endpoint (never to oracles)
        directTransport: (pubHex) => irohDirectFor(pubHex),
        onRequest: (method, params, senderPubkey) =>
          this._handleP2pMakerRpc(method, params, senderPubkey),
        onMessage: (msg, sender) => {
          const map = loadPositions();
          const pos = applyWatchtowerReply(map, msg, sender);
          if (!pos) return;
          map[pos.positionId] = pos;
          savePositions(map);
          this.onWatchtowerReply?.(pos);
        },
      });
    }
    return this.nip17Peer;
  }

  /** Ensure the NIP-17 peer has at least one open relay (including backups if enabled). */
  async ensureNip17Connected(extraRelays = []) {
    if (!this.nostrKey) return 0;
    const peer = this.getNip17Peer();
    if (extraRelays?.length) await peer.ensureRelays(extraRelays);
    return peer.ensureConnected();
  }

  /** Ensure NIP-17 peer stays connected whenever this wallet holds a P2P contract (so peer can close early, or finish the open). */
  ensureP2pCloseListener() {
    if (!this.nostrKey?.privHex) return;
    const hasOpenP2p = Object.values(loadPositions()).some(
      (p) => (p?.status === "open" || p?.status === "pending") && isP2pPosition(p)
    );
    if (hasOpenP2p || this.activeP2pOrder) {
      this.getNip17Peer().connect().catch(() => {});
    }
  }

  /**
   * Publish a live P2P Maker Order (`kind: 38384`) from this browser wallet and
   * listen over NIP-17 for a peer Taker to match it directly. It is open for `expirySecs`, as long as
   * the app is (see keepP2pOrder). `spotPrice` is only what the order book shows: whoever takes the
   * order gets the price of that moment.
   */
  async postP2pOrder({
    side = "short",
    currency = "USD",
    notional = 5,
    minNotional = notional, // the smallest part that someone can take
    spotPrice = 60000,
    spreadBps = 0,
    fundingRateBpsPerDay = 3,
    termSecs = 86_400,
    expirySecs = 900,
    displayName = "",
    onOrderFilled = null,
    longLock = false, // the long side cannot leave before the end of the term (contract v9)
    onStatus = null,
  }) {
    const cur = String(currency || "USD").toUpperCase();
    const pair = `BTC-${cur}`;
    const makerSide = side === "long" ? "long" : "short";
    const takerSide = makerSide === "long" ? "short" : "long";
    const cleanSpread = sanitizeP2pSpreadBps(spreadBps);
    this._refuseUnlocked(longLock);
    if (!isP2pFeeBps(cleanSpread, { takerSide, longLock })) throw new Error("Only a long who is locked for the term can be paid an opening fee");
    if (longLock && takerSide === "long" && cleanSpread > 0) throw new Error("The opening fee goes from the short side to the long");
    if (!(Number(minNotional) > 0 && Number(minNotional) <= Number(notional))) throw new Error("The smallest part must be above 0 and at most the whole amount");
    const terms = { takerSide, notional: Number(notional), minNotional: Number(minNotional), spreadBps: cleanSpread, termSecs: Number(termSecs || 86_400), longLock: Boolean(longLock) };
    const priced = pricePart(terms, terms.notional, spotPrice);
    const requiredSats = priced.lpCollateralSats;
    const why = this._lockRefusal(terms, priced);
    if (why) throw new Error(why);
    await this._readyOrderCoin(requiredSats, { termSecs, longLock }, onStatus);
    const vtxos = (await this.ownVtxos()).filter((v) => isLiveCoin(v)); // no other can fill it
    const totalAvail = vtxos.reduce((s, v) => s + Number(v.value || 0), 0);
    // one coin fills a part: without one for all of it, it is shown for as much as the largest one covers
    const parts = partsNow(terms, { left: terms.notional, coinSats: this._largestOrderCoin(vtxos, terms), spotPrice, watchtowerPubHex: getWatchtowerPubkey() });
    if (parts.problem || totalAvail < requiredSats) {
      if (totalAvail >= requiredSats) throw new Error("Your Spending is split over small coins that cannot be combined right now; try again in a few minutes");
      throw new Error(`Need a spendable Arkade VTXO >= ${requiredSats.toLocaleString()} sats to post this order`);
    }

    const quorum = buildQuorumForPreset(getQuorumPreset());
    const lpName = displayName ? `${displayName} (P2P)` : "P2P Peer"; // only for who takes it: it is not in the order book
    const nowSecs = Math.floor(Date.now() / 1000);
    const ord = {
      ...terms,
      offerId: orderIdOf(hex.encode(crypto.getRandomValues(new Uint8Array(5)))),
      pair,
      currency: cur,
      makerSide,
      spotPrice: Number(spotPrice),
      parts, // what it can be taken for now
      makerFundingBps: Number(fundingRateBpsPerDay),
      takerFundingBps: -Number(fundingRateBpsPerDay),
      lpName,
      oracleQuorum: quorum,
      expiresAt: nowSecs + Number(expirySecs),
      checkedAt: nowSecs,
      onOrderFilled,
    };
    const event = this._orderEvent(ord, { availableSats: totalAvail });

    const peer = this.getNip17Peer();
    await peer.connect();
    const pub = await publishOfferEvent(event, getNostrRelays());
    if (pub.accepted === 0) {
      throw new Error("No Nostr relay accepted the P2P order event");
    }

    this._p2pQuotes = new Map();
    this._p2pPendingOpens = new Map();
    ord.id = event.id;
    ord.kept = saveMyOrder(ord, this.nostrKey.pubHex, getArkUrl());
    this.activeP2pOrder = ord;
    return { order: ord, event, ...pub };
  }

  /** An order is filled with one coin: combine first when none is large enough, renew one that ends too soon. */
  async _readyOrderCoin(need, terms, onStatus) {
    await this.combineAhead(
      { need, termSecs: coinTermSecs(terms) },
      { forOrder: true, onSend: () => tellApp(onStatus, "Combining your coins into one for this order…") }
    );
    if (!terms.longLock) return;
    const largest = Math.max(0, ...(await this.ownVtxos()).filter(isLiveCoin).map((v) => Number(v.value)));
    await this._renewForLockedTerm(Math.min(need, largest), terms); // a smaller coin can still fill a part
  }

  /** What the relays get: the order for a short while, or (`cancel`) the word that it is gone. */
  _orderEvent(ord, { availableSats = 0, cancel = false } = {}) {
    const now = Math.floor(Date.now() / 1000);
    const sign = ord.makerSide === "long" ? -1 : 1; // the order book has the rate that the short gets
    const order = {
      id: ord.offerId,
      takerSide: ord.takerSide,
      termSecs: ord.termSecs,
      fundingRateBpsPerDay: sign * ord.makerFundingBps + 0,
      lockFeeBps: -sign * ord.spreadBps + 0, // and the fee that the short gives
      minNotional: ord.parts?.min ?? smallestPart(ord),
      maxNotional: ord.parts?.max ?? ord.notional,
    };
    const event = buildOrdersEvent(this.nostrKey, {
      pair: ord.pair,
      network: this.info?.network,
      spotPrice: ord.spotPrice,
      orders: cancel ? [] : [order],
      availableLiquiditySats: availableSats,
      arkPubkey: this.userKey.pubHex,
      nip17Relays: getNostrRelays(),
      oracleQuorum: ord.oracleQuorum,
      ttlSecs: cancel ? ORDER_SHOWN_SECS : Math.max(60, Math.min(ORDER_SHOWN_SECS, ord.expiresAt - now)),
      createdAt: Math.max(now, (ord.sentAt || 0) + 1),
    });
    ord.sentAt = event.created_at;
    return event;
  }

  /** The order of this user that can be taken now, or null: also when another copy of the app filled or cancelled it. */
  liveP2pOrder() {
    const ord = this.activeP2pOrder;
    if (!ord) return null;
    const state = this._orderState(ord);
    if (state === "gone" || (state === "filled" && !this._p2pOpening)) {
      clearMyOrder(ord.id, getArkUrl());
      this.activeP2pOrder = null;
      return null;
    }
    return state === "free" || this._p2pOpening ? ord : null;
  }

  /**
   * "gone" (expired, or another copy of the app cancelled or replaced it), "free" (someone can take a part),
   * "filled" (nothing left to take), or "busy" (it depends on a part whose outcome is not known yet).
   */
  _orderState(ord) {
    const kept = ord.kept ? loadMyOrder(this.nostrKey.pubHex, getArkUrl()) : ord;
    if (Date.now() / 1000 > ord.expiresAt || kept?.id !== ord.id) return "gone";
    const { left, busy } = this.leftOfOrder(ord);
    return left >= smallestPart(ord) ? "free" : busy ? "busy" : "filled";
  }

  /** What is left of this user's order: { left, busy }, see orderLeft. */
  leftOfOrder(ord) {
    return orderLeft(ord, this._fillsOf(ord), loadPositions(), Math.floor(Date.now() / 1000));
  }

  _fillsOf(ord) {
    // `filling`: how an app of before 2027 noted a try to fill the whole of it
    const older = ord.filling ? [{ ...ord.filling, notional: ord.notional }] : [];
    return [...older, ...(ord.kept ? loadFills(ord.id, getArkUrl()) : ord.fills || [])];
  }

  /** Notes a try to fill a part, or (`done`) that it worked. False when the browser does not keep it. */
  _noteFill(ord, fill) {
    const fills = [...(ord.kept ? loadFills(ord.id, getArkUrl()) : ord.fills || []).filter((f) => f.positionId !== fill.positionId), fill];
    ord.fills = fills;
    // cancelled meanwhile, and perhaps replaced: the list that is kept now is of another order
    if (!ord.kept || loadMyOrder(this.nostrKey.pubHex, getArkUrl())?.id !== ord.id) return true;
    return saveFills(ord.id, fills, getArkUrl());
  }

  /** The order of this user while someone takes it and Arkade has not confirmed that yet, or null. */
  fillingP2pOrder() {
    const ord = this.activeP2pOrder;
    return ord && (this._p2pOpening || this._orderState(ord) === "busy") ? ord : null;
  }

  /** The app's own fresh price, `(currency) => price or 0`, to price this user's order with. */
  setOwnSpot(fn) {
    this._ownSpot = fn;
  }

  /** The BTC price of now, from this app's own sources; 0 without. */
  async _orderSpot({ currency }) {
    const own = Number(this._ownSpot?.(currency) || 0);
    if (own > 0) return own;
    const last = this._lastOrderSpot;
    if (last?.currency === currency && Date.now() - last.at < 20_000) return last.spot;
    const spot = await this._independentSpot({ currency, lpPubkey: this.nostrKey.pubHex, lpTransport: "nostr-nip17" });
    if (spot > 0) this._lastOrderSpot = { currency, spot, at: Date.now() };
    return spot;
  }

  /** Why the long side cannot be locked at this price and with the watchtower of now, or null. */
  _lockRefusal(ord, { totalCollateralSats }) {
    return ord.longLock ? lockedOrderRefusal({ ...ord, totalCollateralSats, watchtowerPubHex: getWatchtowerPubkey() }) : null;
  }

  /** The sats of the largest of `coins` that a part of the order can be filled with. */
  _largestOrderCoin(coins, ord) {
    const usable = (v) => isLiveCoin(v) && (!ord.longLock || (firstExpiry([v]) && outlivesTerm(v, coinTermSecs(ord))));
    return Math.max(0, ...coins.filter(usable).map((v) => Number(v.value)));
  }

  /**
   * What the order can be taken for at this price: { min, max }, or why it cannot be taken:
   * { problem: { text, coins } } (`coins`: readyP2pOrder may help).
   */
  async _orderParts(ord, spot) {
    if (!(spot > 0)) return { problem: { text: "this app has no recent BTC price" } };
    const coinSats = this._largestOrderCoin(await this.ownVtxos(), ord);
    const { left } = this.leftOfOrder(ord);
    return partsNow(ord, { left, coinSats, spotPrice: spot, watchtowerPubHex: getWatchtowerPubkey() });
  }

  /**
   * Keeps this user's order in the order book: the app calls it every minute. Every two minutes it is
   * sent again with the price of now, as an LP does. When it cannot be taken (`paused`: why) it leaves the order book,
   * until that is solved.
   */
  async keepP2pOrder() {
    const ord = this.liveP2pOrder();
    const due = ord && (ord.paused || Math.floor(Date.now() / 1000) - ord.checkedAt >= ORDER_REFRESH_SECS - 5);
    if (!due || this._p2pOpening || this._keeping) return;
    this._keeping = this._sendOrderAgain(ord);
    try {
      await this._keeping;
    } finally {
      this._keeping = null;
    }
  }

  async _sendOrderAgain(ord) {
    const spot = Math.round(await this._orderSpot(ord));
    const { problem = null, ...parts } = await this._orderParts(ord, spot);
    const coins = problem ? [] : await this.ownVtxos();
    // meanwhile it may be cancelled or taken
    if (this.liveP2pOrder() !== ord || this._p2pOpening) return;
    const shown = !ord.paused;
    ord.paused = problem;
    if (!problem) {
      ord.spotPrice = spot;
      ord.parts = parts;
      const availableSats = coins.reduce((sum, v) => sum + Number(v.value || 0), 0);
      const pub = await publishOfferEvent(this._orderEvent(ord, { availableSats }), getNostrRelays());
      if (pub.accepted > 0) ord.checkedAt = Math.floor(Date.now() / 1000); // else again in a minute
    } else if (shown) {
      await publishOfferEvent(this._orderEvent(ord, { cancel: true }), getNostrRelays());
    }
    this._saveOrder(ord);
  }

  /** Keeps the order as it is now, but never one that is gone. */
  _saveOrder(ord) {
    const kept = ord.kept && loadMyOrder(this.nostrKey.pubHex, getArkUrl());
    if (kept?.id === ord.id) saveMyOrder(ord, this.nostrKey.pubHex, getArkUrl());
  }

  /** Makes a coin ready for an order that is paused for the lack of one. Goes through the app's queue. */
  async readyP2pOrder(onStatus) {
    const ord = this.liveP2pOrder();
    const spot = ord ? await this._orderSpot(ord) : 0;
    if (!(spot > 0)) return;
    await this._readyOrderCoin(pricePart(ord, this.leftOfOrder(ord).left, spot).lpCollateralSats, ord, onStatus);
    await this.keepP2pOrder();
  }

  /** After a reload: goes on with the order that this browser kept. Returns it, or null. */
  async resumeP2pOrder({ onOrderFilled = null } = {}) {
    const ord = this.activeP2pOrder ? null : loadMyOrder(this.nostrKey?.pubHex, getArkUrl());
    if (ord && !ord.longLock) clearMyOrder(ord.id, getArkUrl()); // from before every long was locked
    if (!ord?.longLock) return null;
    this._p2pQuotes = new Map();
    this._p2pPendingOpens = new Map();
    // an order from before January 2027 has no id of its own
    this.activeP2pOrder = { offerId: orderIdOf(ord.id), ...ord, kept: true, checkedAt: 0, onOrderFilled };
    if (Date.now() / 1000 > ord.expiresAt) return this.liveP2pOrder(); // drops it
    await this.getNip17Peer().connect();
    await this.keepP2pOrder();
    return this.liveP2pOrder();
  }

  /** Renews this wallet's coins when none of `sats` or more lives long enough for a locked term. */
  async _renewForLockedTerm(sats, terms) {
    const lasts = async () =>
      (await this.ownVtxos()).some((v) => Number(v.value) >= sats && firstExpiry([v]) && outlivesTerm(v, coinTermSecs(terms)));
    if (await lasts()) return;
    if (!(await this.ownVtxos()).some((v) => Number(v.value) >= sats)) return; // too little: the caller says so
    await this.refreshCoins();
    if (!(await lasts())) throw new Error("Your coins expire on Arkade too soon for this term and could not be renewed yet; try again in a few minutes");
  }

  /** After a part was taken: the rest goes to the order book again, as soon as the change of the coin is there. */
  async _showWhatIsLeft(ord) {
    for (let i = 0; i < 6; i++) {
      const { problem } = await this._orderParts(ord, Math.round(await this._orderSpot(ord)));
      if (!problem?.coins) break;
      await new Promise((r) => setTimeout(r, 1_500));
    }
    await this._keeping?.catch(() => {});
    ord.checkedAt = 0;
    await this.keepP2pOrder();
  }

  /** Brings the order book up to date after a try to fill a part. `state`: see _orderState. */
  async _orderAfterFill(ord, state) {
    if (state === "free") return this._showWhatIsLeft(ord);
    if (state !== "busy") return this.cancelP2pOrder(ord); // also "gone": another copy may have forgotten a filled order
    // Too little is left unless a part turns out to have failed: out of the order book, but not forgotten
    await this._keeping?.catch(() => {});
    if (this._orderState(ord) !== "busy") return null;
    ord.checkedAt = 0; // shown again as soon as it is free
    const res = await publishOfferEvent(this._orderEvent(ord, { cancel: true }), getNostrRelays());
    this._saveOrder(ord);
    return res;
  }

  /** Whether the user has another order for the same pair now. The relays keep one per pair. */
  _replacedOrder(ord) {
    const now = [this.activeP2pOrder, loadMyOrder(this.nostrKey.pubHex, getArkUrl())];
    return now.some((o) => o && o.id !== ord.id && o.pair === ord.pair);
  }

  /** Takes the order out of the order book: the user cancels it, or nothing is left of it. */
  async cancelP2pOrder(ord = this.activeP2pOrder) {
    if (this.activeP2pOrder === ord) {
      this.activeP2pOrder = null;
      this._p2pQuotes?.clear();
      this._p2pPendingOpens?.clear();
    }
    if (!ord) return null;
    clearMyOrder(ord.id, getArkUrl());
    await this._keeping?.catch(() => {}); // or the order that is being sent now would come after this
    if (this._replacedOrder(ord)) return null; // or this would take the new one out of the order book
    const cancelEv = this._orderEvent(ord, { cancel: true });
    const res = await publishOfferEvent(cancelEv, getNostrRelays());
    return { event: cancelEv, ...res };
  }

  async _handleP2pMakerRpc(method, params = {}, senderPubkey = "") {
    if (containsMarkup(params)) throw new Error("request contains markup");

    if (method === "close/propose") {
      return this._handleP2pClosePropose(params, senderPubkey);
    }
    if (method === "close/finalize") {
      return this._handleP2pCloseFinalize(params, senderPubkey);
    }
    if (method === "close_l1/propose") {
      return this._handleP2pL1ClosePropose(params, senderPubkey);
    }
    if (method === "close_l1/finalize") {
      return this._handleP2pL1CloseFinalize(params, senderPubkey);
    }
    // about a contract that both already signed: also when the order is gone, which it is by then
    if (method === "open/checkpoint") {
      return this._keepPeerCheckpoint(params, senderPubkey);
    }
    if (method === "finalize/recover") {
      return this._finishOpenForPeer(params, senderPubkey);
    }
    if (method === "renew/wanted") {
      return this._handleP2pRenewWanted(params, senderPubkey);
    }
    if (this._renewAnswerer().handles(method)) {
      return this._renewAnswerer().answer(method, params, senderPubkey);
    }

    const ord = this.liveP2pOrder();
    if (!ord) {
      if (method === "health") {
        const cleanSender = String(senderPubkey || "").trim().toLowerCase();
        const hasMatch = Object.values(loadPositions()).some(
          (p) =>
            p?.status === "open" &&
            isP2pPosition(p) &&
            String(p.lpPubkey || "").trim().toLowerCase() === cleanSender
        );
        if (hasMatch) {
          return { ok: true, makerType: "p2p", p2pCloseReady: true };
        }
      }
      throw new Error("No active P2P order");
    }

    if (method === "health") {
      const bal = await this.getBalance();
      const spot = (await this._orderSpot(ord)) || undefined;
      return {
        ok: true,
        lpName: ord.lpName,
        makerType: "p2p",
        pairs: [ord.pair],
        spreadBps: ord.spreadBps || 0,
        fundingRateBpsPerDay: ord.takerFundingBps,
        oracleQuorum: ord.oracleQuorum,
        spotUsd: ord.currency === "USD" ? spot : undefined,
        spotEur: ord.currency === "EUR" ? spot : undefined,
        arkBalance: { available: bal.available || 0 },
      };
    }

    // One at a time: nobody else gets a price, or holds a coin, while someone takes a part. Their app asks again.
    const notWhileFilling = () => {
      if (!this._p2pOpening) return;
      throw new Error(this._orderState(ord) === "free" ? BEING_FILLED : "Someone else is taking this order");
    };

    // as an LP: any amount from the smallest part to what is left
    const checkAmount = (notional) => {
      const { left } = this.leftOfOrder(ord);
      if (notional > left) throw new Error(`Only ${left} ${ord.currency} of this order is left`);
      if (!(notional >= smallestPart(ord))) throw new Error(`This order can be taken from ${smallestPart(ord)} to ${left} ${ord.currency}`);
    };

    if (method === "quote") {
      if (params.orderId && params.orderId !== ord.offerId) throw new Error("This order is gone: it was taken, cancelled or replaced");
      this._refuseUnlocked(ord.longLock);
      notWhileFilling();
      const reqSide = String(params.side || ord.takerSide).toLowerCase() === "long" ? "long" : "short";
      if (reqSide !== ord.takerSide) {
        throw new Error(`This P2P order matches ${ord.takerSide === "long" ? "2x Long BTC" : `${ord.currency} backed by BTC`} only`);
      }
      // never a lock that the taker did not ask for, nor a contract without the lock of the order
      if (ord.longLock && !(params.longLock === true && Number(params.maxManifestVersion) >= 9)) {
        throw new Error("This order locks the long side for its term, which your app does not know yet: refresh the app");
      }
      if (!ord.longLock && params.longLock === true) throw new Error("This order does not lock the long side");
      const notional = Number(params.notional ?? params.notionalUsd ?? ord.notional);
      checkAmount(notional);
      // the price of now, not that of when the order was posted: BTC may have moved since
      const spotPrice = Math.round(await this._orderSpot(ord));
      if (!(spotPrice > 0)) throw new Error("The other side's app has no recent BTC price; try again in a minute");
      if (this.liveP2pOrder() !== ord) throw new Error("No active P2P order");
      notWhileFilling();
      checkAmount(notional);
      const priced = pricePart(ord, notional, spotPrice);
      // BTC or the settings may have changed since the order was posted
      const refusal = this._lockRefusal(ord, priced);
      if (refusal) throw new Error(`The other side cannot fill this order now: ${refusal}`);
      const quoteId = `p2pq-${hex.encode(crypto.getRandomValues(new Uint8Array(6)))}`;
      const quote = {
        quoteId,
        lpName: ord.lpName,
        makerType: "p2p",
        side: ord.takerSide,
        leverage: ord.takerSide === "long" ? 2 : 1,
        liquidationPrice: priced.liquidationPrice,
        currency: ord.currency,
        pair: ord.pair,
        notional,
        notionalUsd: notional,
        spotPrice,
        spotUsd: spotPrice,
        effectiveSpotUsd: priced.effectiveSpot,
        spreadBps: priced.spreadBps,
        termSecs: ord.termSecs || 86_400,
        fundingRateBpsPerDay: ord.takerFundingBps,
        userCollateralSats: priced.userCollateralSats,
        lpCollateralSats: priced.lpCollateralSats,
        totalCollateralSats: priced.totalCollateralSats,
        ...(ord.longLock ? { ...lockedQuoteFields(priced), makerWatchtowerPubHex: getWatchtowerPubkey() || undefined } : {}),
        lpPubkey: this.nostrKey.pubHex,
        oracleQuorum: ord.oracleQuorum,
        expiresAt: Math.min(ord.expiresAt, Math.floor(Date.now() / 1000) + 120),
      };
      this._p2pQuotes.set(quoteId, quote);
      return quote;
    }

    if (method === "open/propose") {
      notWhileFilling();
      const quote = this._p2pQuotes.get(params.quoteId);
      if (!quote) throw new Error("Unknown or expired P2P quoteId");
      this._refuseUnlocked(quote.longLock); // this app signs for it below, as the taker does in _checkLockAgreed
      if (Math.floor(Date.now() / 1000) > quote.expiresAt) throw new Error("P2P quote expired");
      const locked = Boolean(quote.longLock);
      if (!(Number(locked ? params.maxManifestVersion : params.manifestVersion) >= (locked ? 9 : 4))) {
        throw new Error("Refresh the app to match this order");
      }

      const takerPubXOnly = hex.decode(params.userPubHex);
      const posQuorum = quote.oracleQuorum || ord.oracleQuorum;
      const openedAt = Math.floor(Date.now() / 1000);
      const contract = locked
        ? lockedContract({
            quote,
            quorum: posQuorum,
            userPubXOnly: takerPubXOnly,
            lpPubXOnly: this.userKey.pubXOnly,
            serverXOnly: this.serverXOnly,
            exitDelaySecs: this.exitDelaySecs,
            openedAt,
          })
        : this._buildContract(takerPubXOnly, this.userKey.pubXOnly, posQuorum);
      const { contractScript, settleClosure, exitClosure, disputeClosure } = contract;
      const disputeControlBlockHex = disputeClosure
        ? hex.encode(
            btc.TaprootControlBlock.encode(
              contractScript.findLeaf(disputeClosure.scriptHex)[0]
            )
          )
        : null;

      // the contract coin expires with the first of both coins, and pays the watchtower from then on
      const takerCoin = locked ? await this._coinOnArkade(params.userInput) : null;
      if (locked) checkTakerCoin(takerCoin, params.userInput, quote);
      const myVtxos = await this.ownVtxos();
      notWhileFilling();
      checkAmount(quote.notional); // someone else may have taken a part since the quote
      const myVtxo = pickCoin(myVtxos.filter((v) => !this._coins.isReserved(v)), quote.lpCollateralSats);
      if (!myVtxo) throw new Error("Maker lacks sufficient spendable Arkade VTXO"); // the taker's app asks again
      if (locked && (!firstExpiry([myVtxo]) || !outlivesTerm(myVtxo, coinTermSecs(quote)))) {
        throw new Error("The other side's coin expires on Arkade too soon for this term; try again in a few minutes");
      }
      const takerVtxoScript = VtxoScript.decode(hex.decode(params.userInput.tapTreeHex));
      const takerTapLeaf = takerVtxoScript.findLeaf(params.userInput.leafScriptHex);
      const takerArkInput = {
        txid: params.userInput.txid,
        vout: Number(params.userInput.vout),
        value: Number(params.userInput.value),
        tapLeafScript: takerTapLeaf,
        tapTree: takerVtxoScript.encode(),
      };
      const myDefaultLeaf = this.userArkScript.forfeit();
      const myDefaultLeafScript = myDefaultLeaf[1].slice(0, -1);
      const myDefaultLeafHash = tapLeafHash(myDefaultLeafScript);
      const makerArkInput = {
        txid: myVtxo.txid,
        vout: myVtxo.vout,
        value: Number(myVtxo.value),
        tapLeafScript: myDefaultLeaf,
        tapTree: this.userArkScript.encode(),
      };

      const outputs = [{ script: contractScript.pkScript, amount: BigInt(quote.totalCollateralSats) }];
      const takerChange = BigInt(takerArkInput.value) - BigInt(quote.userCollateralSats);
      if (takerChange < 0n) throw new Error("Taker input smaller than collateral");
      const change = openChange(takerChange, BigInt(makerArkInput.value) - BigInt(quote.lpCollateralSats));
      if (change.user > 0n) outputs.push({ script: hex.decode(params.userChangeScriptHex), amount: change.user });
      if (change.lp > 0n) outputs.push({ script: this.userArkScript.pkScript, amount: change.lp });

      const checkpointTapscript = CSVMultisigTapscript.decode(hex.decode(this.info.checkpointTapscript));
      const { arkTx, checkpoints } = buildOffchainTx([takerArkInput, makerArkInput], outputs, checkpointTapscript);
      const [takerCk, makerCk] = checkpoints;

      const prevScripts = [takerCk.getOutput(0).script, makerCk.getOutput(0).script];
      const prevAmounts = [takerCk.getOutput(0).amount, makerCk.getOutput(0).amount];
      const makerArkHash = tapscriptSighash(arkTx, 1, prevScripts, prevAmounts, myDefaultLeafScript);
      const makerCkHash = tapscriptSighash(
        makerCk,
        0,
        [this.userArkScript.pkScript],
        [BigInt(makerArkInput.value)],
        myDefaultLeafScript
      );

      // the maker's signature stays here until the taker returns the signed proposal in time
      const makerArkSig = schnorrSign(this.userKey, makerArkHash);
      const makerCkUnsignedB64 = base64.encode(makerCk.toPSBT());
      const makerCkSigned = Transaction.fromPSBT(base64.decode(makerCkUnsignedB64));
      attachTapscriptSig(makerCkSigned, 0, this.userKey.pubXOnly, myDefaultLeafHash, schnorrSign(this.userKey, makerCkHash));

      const positionId = `p2p-${hex.encode(crypto.getRandomValues(new Uint8Array(6)))}`;
      const takerCkUnsignedB64 = base64.encode(takerCk.toPSBT());

      // Build 2-party signed Contract Manifest + lean Leaf 2 Watchtower exitSuite for P2P matches
      let disputeManifest = null;
      let exitSuite = null;
      if (locked) {
        ({ disputeManifest, exitSuite } = lockedOpenPapers({
          positionId,
          txid: arkTx.id,
          quote,
          quorum: posQuorum,
          contract,
          openedAt,
          userPubHex: params.userPubHex,
          lpKey: this.userKey,
          serverXOnly: this.serverXOnly,
          exitDelaySecs: this.exitDelaySecs,
          watchtowerPubHex: params.watchtowerPubHex,
          // the maker's own watchtower as this quote named it: the taker's app computes the same list
          watchtowerBackupPubs: p2pBackupWatchtowers(params.watchtowerPubHex, params.watchtowerBackupPubs, quote.makerWatchtowerPubHex),
          coins: [takerCoin, myVtxo],
        }));
      } else if (disputeClosure) {
        const userPayoutScriptHex = hex.encode(
          btc.p2tr(takerPubXOnly, undefined, btc.TEST_NETWORK).script
        );
        const lpPayoutScriptHex = hex.encode(
          btc.p2tr(this.userKey.pubXOnly, undefined, btc.TEST_NETWORK).script
        );
        const manifestFields = {
          contract_id: positionId,
          vtxo_outpoint: `${arkTx.id}:0`,
          currency: (quote.currency || "USD").toUpperCase(),
          side: quote.side || "short",
          total_collateral_sats: Number(quote.totalCollateralSats),
          notional_fiat: Number(quote.notional ?? quote.notionalUsd),
          opened_at: openedAt,
          funding_rate_bps_per_day: Number(quote.fundingRateBpsPerDay),
          user_pubkey_hex: params.userPubHex.toLowerCase(),
          lp_pubkey_hex: this.userKey.pubHex.toLowerCase(),
          vtxo_pk_script_hex: hex.encode(contractScript.pkScript),
          // every dispute leaf, each with a party's key, and the end of the term
          manifest_version: 4,
          ends_at: openedAt + Number(quote.termSecs || 86_400),
          dispute_script_hex: disputeClosure.scriptHex,
          dispute_leaf_hashes_hex: disputeClosure.leafHashesHex,
          user_payout_script_hex: userPayoutScriptHex,
          lp_payout_script_hex: lpPayoutScriptHex,
        };
        const mHash = computeDisputeManifestHash(manifestFields);
        disputeManifest = {
          ...manifestFields,
          lp_manifest_sig_hex: hex.encode(schnorrSign(this.userKey, mHash)),
        };

        const total = BigInt(quote.totalCollateralSats);
        const bountyAmt = bountyForCollateral(total);
        const distributable = total - bountyAmt;
        const primaryWt = params.watchtowerPubHex || getWatchtowerPubkey() || this.userKey.pubHex;
        const bountySpec = {
          amount_sats: Number(bountyAmt > 0n ? bountyAmt : 1_000n),
          vout: 2,
          primary_pubkey: primaryWt,
          backup_pubkeys: [],
          backup_csv: 4,
        };
        const bountyScript = buildWatchtowerBountyScript(bountySpec, this.btcNet || btc.TEST_NETWORK);
        const [exitCtrlObj] = contractScript.findLeaf(hex.encode(exitClosure.script));
        const exitCtrlHex = hex.encode(btc.TaprootControlBlock.encode(exitCtrlObj));
        const p2pTermSecs = Number(quote.termSecs || 86_400);
        const refundLockTime = computeRefundLockTime({ endsAt: openedAt + p2pTermSecs });
        const { userSats: refundUserAmt, lpSats: refundLpAmt } = computeRefundSplit({
          totalSats: total,
          bountySats: bountyAmt,
          notional: quote.notional ?? quote.notionalUsd,
          spotPrice: quote.spotPrice ?? quote.spotUsd,
          side: quote.side || "short",
          carriedInterest: 0,
          fundingBps: quote.fundingRateBpsPerDay,
          termSecs: p2pTermSecs,
        });
        const refundTx = new btc.Transaction({ version: 2, lockTime: refundLockTime });
        refundTx.addInput({ txid: arkTx.id, index: 0, sequence: refundSequence(this.exitDelaySecs) });
        refundTx.addOutput({ script: hex.decode(userPayoutScriptHex), amount: refundUserAmt });
        refundTx.addOutput({ script: hex.decode(lpPayoutScriptHex), amount: refundLpAmt });
        if (bountyAmt > 0n) {
          refundTx.addOutput({ script: bountyScript.pkScript, amount: bountyAmt });
        }
        const refundTxHex = hex.encode(refundTx.toBytes(true, false));
        const refundHash = exitTxSighash(
          refundTxHex,
          contractScript.pkScript,
          Number(total),
          exitClosure.script
        );
        const primaryOracle = posQuorum?.oracles?.[0];
        exitSuite = {
          oracle_pubkey: primaryOracle?.pubkey || null,
          oracle_event_id: `btc${(quote.currency || "USD").toLowerCase()}-${openedAt + p2pTermSecs}`,
          exit_control_block: exitCtrlHex,
          exit_csv: 0,
          exit_csv_seconds: Number(this.exitDelaySecs),
          bounty: bountySpec,
          payouts: [],
          refund: {
            tx_hex: refundTxHex,
            refund_height: refundLockTime,
            user_amt_sats: Number(refundUserAmt),
            lp_amt_sats: Number(refundLpAmt),
            user_sig: null,
            lp_sig: hex.encode(schnorrSign(this.userKey, refundHash)),
          },
          dispute: {
            script_hex: disputeClosure.scriptHex,
            control_block_hex: disputeControlBlockHex,
            csv_sequence: disputeClosure.csvSequence,
            oracle_quorum: posQuorum,
            leaves: (disputeClosure.allLeaves || []).map((l) => ({
              script_hex: l.scriptHex,
              control_block_hex: hex.encode(
                btc.TaprootControlBlock.encode(contractScript.findLeaf(l.scriptHex)[0])
              ),
            })),
          },
        };
      }

      // Held until open/finalize is done (or the proposal expires). Only now: nothing above waits, so
      // no other request came in between, and a bad request that failed above holds no coin.
      this._coins.reserve(myVtxo);
      setTimeout(() => {
        if (this._p2pPendingOpens.delete(positionId)) this._coins.release({ txid: myVtxo.txid, vout: myVtxo.vout });
      }, P2P_OPEN_TTL_MS + 1_000);
      this._p2pPendingOpens.set(positionId, {
        reservedCoin: { txid: myVtxo.txid, vout: myVtxo.vout },
        quote,
        ord,
        openedAt,
        senderPubkey,
        takerPubHex: params.userPubHex,
        contractPkScriptHex: hex.encode(contractScript.pkScript),
        contractTapTreeHex: hex.encode(contractScript.encode()),
        settleScriptHex: hex.encode(settleClosure.script),
        exitScriptHex: hex.encode(exitClosure.script),
        disputeScriptHex: disputeClosure?.scriptHex || null,
        disputeControlBlockHex,
        disputeCsvSequence: disputeClosure?.csvSequence || null,
        disputeManifest,
        exitSuite,
        takerCkUnsignedB64,
        makerCkUnsignedB64,
        makerCkSignedB64: base64.encode(makerCkSigned.toPSBT()),
        at: Date.now(),
        arkTxid: arkTx.id,
        arkTxB64: base64.encode(arkTx.toPSBT()),
        makerArkSig,
        makerLeafHash: myDefaultLeafHash,
      });

      return {
        positionId,
        quote,
        lpPubHex: this.userKey.pubHex,
        contractPkScriptHex: hex.encode(contractScript.pkScript),
        contractTapTreeHex: hex.encode(contractScript.encode()),
        settleScriptHex: hex.encode(settleClosure.script),
        exitScriptHex: hex.encode(exitClosure.script),
        arkTxB64: base64.encode(arkTx.toPSBT()),
        userCkB64: takerCkUnsignedB64,
        ...(locked ? { openedAt, lpCkB64: makerCkUnsignedB64 } : {}), // which coin of the maker it spends
        exitSuite,
        disputeManifest,
      };
    }

    if (method === "open/finalize") {
      const pend = this._p2pPendingOpens.get(params.positionId);
      if (!pend) throw new Error("Unknown pending P2P open");
      if (String(senderPubkey || "").toLowerCase() !== String(pend.senderPubkey || "").toLowerCase()) {
        throw new Error("This open was proposed to someone else");
      }
      notWhileFilling();
      if (Date.now() - pend.at > P2P_OPEN_TTL_MS) throw new Error("Open proposal expired; request a new quote");
      const signedArkTx = Transaction.fromPSBT(base64.decode(String(params.signedArkTxB64 || "")));
      if (signedArkTx.id !== pend.arkTxid) throw new Error("Signed transaction is not the proposed open");
      // a submitted open whose checkpoint the taker has not signed would leave the price with the taker
      const takerCkSigned = Transaction.fromPSBT(base64.decode(String(params.signedUserCkB64 || "")));
      if (takerCkSigned.id !== Transaction.fromPSBT(base64.decode(pend.takerCkUnsignedB64)).id) {
        throw new Error("Signed checkpoint is not the proposed one");
      }
      verifyTapscriptSignatures(signedArkTx, 0, [pend.takerPubHex]);
      verifyTapscriptSignatures(takerCkSigned, 0, [pend.takerPubHex]);
      // Without the taker's signatures this app could not leave the contract alone: nothing is sent then
      const { disputeManifest, exitSuite } = pend;
      if (disputeManifest && !params.userManifestSigHex) throw new Error("The manifest signature is missing");
      if (exitSuite?.refund && !params.userRefundSigHex) throw new Error("The refund signature is missing");
      const completedManifest = withUserSig(disputeManifest, params.userManifestSigHex);
      const makerExitSuite = withUserRefundSig(exitSuite, params.userRefundSigHex, {
        contractPkScriptHex: pend.contractPkScriptHex,
        totalCollateralSats: pend.quote.totalCollateralSats,
        exitScriptHex: pend.exitScriptHex,
        userPubHex: pend.takerPubHex,
      });
      const nowSecs = pend.openedAt || Math.floor(Date.now() / 1000);
      const takerPos = {
        positionId: params.positionId,
        status: "open",
        side: pend.quote.side,
        leverage: pend.quote.leverage,
        liquidationPrice: pend.quote.liquidationPrice,
        currency: pend.quote.currency,
        pair: pend.quote.pair,
        openedAt: nowSecs,
        vtxoTxid: pend.arkTxid,
        vtxoVout: 0,
        notional: pend.quote.notional,
        notionalUsd: pend.quote.notional,
        openSpotPrice: pend.quote.spotPrice,
        openSpotUsd: pend.quote.spotPrice,
        spreadBps: pend.quote.spreadBps || 0,
        termSecs: Number(pend.quote.termSecs || 86_400),
        fundingRateBpsPerDay: pend.quote.fundingRateBpsPerDay,
        oracleQuorum: pend.quote.oracleQuorum,
        p2p: true,
        userCollateralSats: pend.quote.userCollateralSats,
        lpCollateralSats: pend.quote.lpCollateralSats,
        ...(pend.quote.exitReserveSats ? { exitReserveSats: pend.quote.exitReserveSats } : {}),
        totalCollateralSats: pend.quote.totalCollateralSats,
        userPubHex: pend.takerPubHex,
        lpPubHex: this.userKey.pubHex,
        contractPkScriptHex: pend.contractPkScriptHex,
        contractTapTreeHex: pend.contractTapTreeHex,
        settleScriptHex: pend.settleScriptHex,
        exitScriptHex: pend.exitScriptHex,
        disputeScriptHex: pend.disputeScriptHex,
        disputeControlBlockHex: pend.disputeControlBlockHex,
        disputeCsvSequence: pend.disputeCsvSequence,
        disputeManifest: completedManifest,
        exitDelaySecs: Number(this.exitDelaySecs),
      };

      // the maker's own record is a mirror of it
      const makerPos = {
        ...takerPos,
        exitSuite: makerExitSuite,
        side: pend.ord.makerSide,
        leverage: pend.ord.makerSide === "long" ? 2 : 1,
        liquidationPrice: pend.ord.makerSide === "long" ? Math.round(pend.quote.spotPrice * 0.5) : 0,
        fundingRateBpsPerDay: pend.ord.makerFundingBps,
        lpName: "P2P Match",
        p2p: true,
        autoCover: pend.ord.makerSide !== "long" && autoCoverNewPositions(),
        renewLeftPct: pend.ord.makerSide !== "long" ? renewLeftNewPositions() : 0,
        lpPubkey: pend.senderPubkey,
        lpUrl: "",
        lpTransport: "nostr-nip17",
      };
      this._p2pPendingOpens.delete(params.positionId); // used
      attachTapscriptSig(signedArkTx, 1, this.userKey.pubXOnly, pend.makerLeafHash, pend.makerArkSig);

      this._p2pOpening = true;
      let stillLeft = 0;
      let fill = null;
      let opened = false;
      let state = null;
      const updateOrderBook = async () => {
        const shown = state && this._orderAfterFill(pend.ord, state).catch(() => {}); // else in a minute
        if (state !== "free") await shown; // the rest may wait for the change of the coin
      };
      try {
        await fillAlone(pend.ord.id, async () => {
          // another copy of the app may have begun, or cancelled the order
          const state = this._orderState(pend.ord);
          if (state !== "free") throw new Error(state === "busy" ? BEING_FILLED : "This order is not open any more");
          const { left } = this.leftOfOrder(pend.ord);
          if (pend.quote.notional > left) throw new Error(`Only ${left} ${pend.ord.currency} of this order is left`);
          fill = { positionId: makerPos.positionId, at: Math.floor(Date.now() / 1000), notional: pend.quote.notional };
          if (!this._noteFill(pend.ord, fill)) throw new Error("The other side's browser cannot keep this order any more");
          // Kept before the open is sent: when this app or the reply is lost now, `reconcilePendingPositions`
          // finds out on Arkade whether the contract is there.
          const map = loadPositions();
          map[makerPos.positionId] = {
            ...makerPos,
            status: "pending",
            pendingSince: fill.at,
            inputOutpoint: { txid: pend.reservedCoin.txid, vout: Number(pend.reservedCoin.vout) },
            peerCkB64: params.signedUserCkB64, // with it this app can finish the open alone
          };
          savePositions(map);
          tellApp(this.onMyOrderChanged);
          // and the taker's app with this one, should this app be closed while Arkade works on it
          this.callLp({ pubkey: pend.senderPubkey, preferNip17: true }, "open/checkpoint", {
            positionId: makerPos.positionId,
            signedCkB64: pend.makerCkSignedB64,
          }).catch(() => {}); // an older app does not know it
          await this._sendP2pOpenUntilDone(pend, signedArkTx, takerCkSigned, makerPos.positionId).catch((err) => {
            const map = loadPositions();
            if (err?.openRefused && map[makerPos.positionId]) map[makerPos.positionId].openRefused = true; // dropped later, unless Arkade has it
            savePositions(map);
            throw err;
          });
          this._noteFill(pend.ord, { ...fill, done: true });
          stillLeft = this.leftOfOrder(pend.ord).left; // now: an order that is filled is forgotten at once
        });
        opened = true;
      } finally {
        this._p2pOpening = false;
        this._coins.release(pend.reservedCoin); // held until here: Arkade takes 15 to 25 seconds
        state = fill && this._orderState(pend.ord); // before the app hears it, which forgets a filled order
        tellApp(this.onMyOrderChanged);
        if (!opened) await updateOrderBook();
      }

      const map = loadPositions();
      map[makerPos.positionId] = makerPos;
      savePositions(map);
      this.cachePositionUnroll(makerPos).catch(() => {});

      // Auto-register Maker's mirror position with Watchtower if configured
      const makerWt = getWatchtowerPubkey();
      if (makerWt && makerPos.disputeManifest?.user_manifest_sig_hex) {
        this.registerWithWatchtower(makerPos.positionId, makerWt).catch(() => {});
      }

      await updateOrderBook(); // the position is kept by now
      tellApp(pend.ord.onOrderFilled, makerPos, stillLeft);
      return takerPos;
    }

    throw new Error(`Unsupported P2P method: ${method}`);
  }

  /**
   * `_sendP2pOpen`, also over a connection that drops: Arkade may have taken the open while its answer
   * got lost (a phone that pauses the app), and holds both coins until it is finished.
   */
  async _sendP2pOpenUntilDone(pend, signedArkTx, takerCkSigned, positionId) {
    for (let attempt = 1; ; attempt++) {
      try {
        // the price was agreed a moment ago: later this app only finishes what Arkade already has
        if (attempt > 1 && Date.now() - pend.at > P2P_OPEN_RESEND_MS) return await this.recoverStuckLock(positionId);
        return await this._sendP2pOpen(pend, signedArkTx, takerCkSigned);
      } catch (err) {
        if (attempt === 1 && err?.openRefused) throw err;
        // a second try is also refused when Arkade took the first one
        const failed = Object.assign(new Error(err?.message || String(err)), { code: err?.code });
        const done = await this.recoverStuckLock(positionId).catch(() => null);
        if (done) return done;
        if (attempt >= P2P_OPEN_TRIES) throw failed;
        await new Promise((r) => setTimeout(r, this._openRetryMs ?? P2P_OPEN_RETRY_MS));
      }
    }
  }

  /** The position a P2P contract of `senderPubkey` has here, by its id or its Arkade transaction; else an error. */
  _positionOfPeer({ positionId, arkTxid }, senderPubkey) {
    const low = (x) => String(x || "").trim().toLowerCase();
    const map = loadPositions();
    const pos = positionId
      ? Object.hasOwn(map, positionId) ? map[positionId] : null
      : Object.values(map).find((p) => arkTxid && low(p?.vtxoTxid) === low(arkTxid));
    if (!pos || !isP2pPosition(pos) || !low(senderPubkey) || low(pos.lpPubkey) !== low(senderPubkey)) {
      throw new Error("No P2P position with you for this transaction");
    }
    if (arkTxid && low(pos.vtxoTxid) !== low(arkTxid)) throw new Error("That is not the transaction of this position");
    return pos;
  }

  /** The other contract key of a position, whichever side this wallet is on. */
  _peerKeyOf(pos) {
    const mine = this.userKey.pubHex.toLowerCase();
    return [pos.userPubHex, pos.lpPubHex].map((k) => String(k || "").toLowerCase()).find((k) => k && k !== mine) || "";
  }

  /** The maker's signature on its own checkpoint: with it `recoverStuckLock` needs nobody else. */
  _keepPeerCheckpoint(params, senderPubkey) {
    const pos = this._positionOfPeer(params, senderPubkey);
    if (pos.status !== "pending") return { kept: false };
    const ck = Transaction.fromPSBT(base64.decode(String(params.signedCkB64 || "")));
    if (ck.inputsLength !== 1 || !hasValidSignatureFrom(ck, hex.decode(this._peerKeyOf(pos)))) {
      throw new Error("The checkpoint is not signed by the other side");
    }
    const map = loadPositions();
    map[pos.positionId] = { ...map[pos.positionId], peerCkB64: base64.encode(ck.toPSBT()) };
    savePositions(map);
    return { kept: true };
  }

  /**
   * The other side of an open that Arkade holds but that was never finished asks this app for its
   * signature, as it asks an LP (`finalize/recover`). Both already signed exactly this transaction.
   */
  async _finishOpenForPeer(params, senderPubkey) {
    if (!params.arkTxid) throw new Error("The transaction is missing");
    const pos = this._positionOfPeer(params, senderPubkey);
    const arkTxid = String(pos.vtxoTxid).toLowerCase();
    const vout = Number(pos.vtxoVout || 0);
    if (!(await this._outpointExists(arkTxid, vout))) {
      if (pos.status !== "pending" && pos.status !== "open") throw new Error("This position is closed");
      const { arkTx, checkpoints } = parsePendingTx({
        arkTxid,
        finalArkTxB64: params.finalArkTxB64,
        checkpointsB64: params.checkpointsB64,
      });
      this._checkPendingOpen(arkTx);
      const signed = this._signOwnCheckpoint(checkpoints, params.checkpointsB64);
      await this._finalizeOnce(arkTxid, signed, vout);
    }
    await this.reconcilePendingPositions();
    return { positionId: pos.positionId, arkTxid, status: loadPositions()[pos.positionId]?.status };
  }

  /** Both this wallet and Arkade signed the transaction that Arkade holds, or this throws. */
  _checkPendingOpen(arkTx) {
    if (!hasValidSignatureFrom(arkTx, this.userKey.pubXOnly)) {
      throw new Error("Pending transaction does not carry a valid signature from this wallet");
    }
    if (
      this.serverXOnly &&
      ![this.serverXOnly, ...deprecatedServerXOnlyKeys(this.info)].some((k) => hasValidSignatureFrom(arkTx, k))
    ) {
      throw new Error("Pending transaction lacks a valid Arkade server signature");
    }
  }

  /** The checkpoints with this wallet's signature on its own one. */
  _signOwnCheckpoint(checkpoints, checkpointsB64) {
    const mine = ownCheckpointIndex(checkpoints, hex.encode(this.userArkScript.pkScript));
    if (mine < 0) throw new Error("The pending transaction has no checkpoint for this wallet's coin");
    const signed = [...checkpointsB64];
    signed[mine] = signCheckpoint(checkpoints[mine], {
      privHex: this.userKey.privHex,
      leafScript: this.userArkScript.forfeit()[1].slice(0, -1),
    });
    return signed;
  }

  /** Finalizes; an error does not count when the coin is there, e.g. because the other side was first. */
  async _finalizeOnce(arkTxid, checkpointsB64, vout = 0) {
    try {
      await this.arkProvider.finalizeTx(arkTxid, checkpointsB64);
    } catch (err) {
      if (!(await this._outpointExists(arkTxid, vout).catch(() => false))) throw err;
    }
  }

  /**
   * All checkpoints signed, with the signature of the other side that this app kept (`peerCkB64`), or
   * null when it has none that fits.
   */
  _withPeerCheckpoint(pos, checkpoints, signedB64) {
    if (!pos.peerCkB64) return null;
    try {
      const peerCk = Transaction.fromPSBT(base64.decode(pos.peerCkB64));
      const i = checkpoints.findIndex((ck) => ck.id === peerCk.id);
      if (i < 0 || checkpoints.length !== 2) return null;
      const both = combineTapscriptSigs(Transaction.fromPSBT(base64.decode(signedB64[i])), peerCk);
      if (!hasValidSignatureFrom(both, hex.decode(this._peerKeyOf(pos)))) return null;
      return signedB64.map((b64, j) => (j === i ? base64.encode(both.toPSBT()) : b64));
    } catch {
      return null;
    }
  }

  /** Hands the open that both users signed to Arkade and completes it. */
  async _sendP2pOpen(pend, signedArkTx, takerCkSigned) {
    const sub = await this.arkProvider
      .submitTx(base64.encode(signedArkTx.toPSBT()), [pend.takerCkUnsignedB64, pend.makerCkUnsignedB64])
      .catch((err) => {
        // Only when Arkade itself says no. After a lost connection or an error inside Arkade it may have the open
        // after all: that part stays taken until `reconcilePendingPositions` knows.
        if (isArkError(err) && !isArkError(err, "INTERNAL_ERROR")) err.openRefused = true;
        throw err;
      });
    const localArkTx = Transaction.fromPSBT(base64.decode(pend.arkTxB64));
    const localTakerCk = Transaction.fromPSBT(base64.decode(pend.takerCkUnsignedB64));
    const localMakerCk = Transaction.fromPSBT(base64.decode(pend.makerCkUnsignedB64));
    const deprecatedServerPubkeys = deprecatedServerXOnlyKeys(this.info);
    this._verifyAndStoreFinalArkTx({
      finalArkTxB64: sub.finalArkTx,
      reportedArkTxid: sub.arkTxid,
      localArkTx,
      localCheckpoints: [localTakerCk, localMakerCk],
      requiredSignersByInput: [[pend.takerPubHex], [this.userKey.pubHex]],
    });
    const { serverCk: serverCk0 } = verifyServerSignedCheckpoint({
      serverCkB64: serverCheckpointFor(sub.signedCheckpointTxs, localTakerCk, 0),
      localCk: localTakerCk,
      serverXOnly: this.serverXOnly,
      deprecatedServerPubkeys,
    });
    const { serverCk: serverCk1 } = verifyServerSignedCheckpoint({
      serverCkB64: serverCheckpointFor(sub.signedCheckpointTxs, localMakerCk, 1),
      localCk: localMakerCk,
      serverXOnly: this.serverXOnly,
      deprecatedServerPubkeys,
    });
    const finalCk0 = combineTapscriptSigs(takerCkSigned, serverCk0);
    const finalCk1 = combineTapscriptSigs(
      Transaction.fromPSBT(base64.decode(pend.makerCkSignedB64)),
      serverCk1
    );
    await this.arkProvider.finalizeTx(sub.arkTxid, [
      base64.encode(finalCk0.toPSBT()),
      base64.encode(finalCk1.toPSBT()),
    ]);
  }

  /** What the other side of a P2P position asks for its renewal is answered here (see renew-answer.js). */
  _renewAnswerer() {
    this._answerer ??= createRenewAnswerer({
      key: () => this.userKey,
      watchtower: () => getWatchtowerPubkey() || null,
      ark: () => this.arkProvider,
      indexer: () => this.indexerProvider,
      useServerInfo: async (info) => {
        await this._useServerInfo(info);
        return { serverXOnly: this.serverXOnly, exitDelaySecs: this.exitDelaySecs };
      },
      openPosition: (positionId, senderPubkey, { payout }) => {
        const pos = loadPositions()[positionId];
        const { peerArkPubHex } = authorizeP2pCloseRequest({ pos, senderPubkey, myArkPubHex: this.userKey.pubHex });
        if (payout) this._refuseLockedPeer(pos, peerArkPubHex); // a payout ends the position; a renewal does not
        else if (!isP2pMaker(pos, this.userKey.pubHex)) throw new Error("This app starts the renewals of this position itself");
        if (pos.checkpointInFlight || pos.pendingClose) throw new Error("A close of this position is not finished yet");
        if (pos.pendingRenew || pos.pendingPayout) {
          this.settleRenewals().catch(() => {});
          throw new Error("The previous renewal of this position is still being checked; try again in a few minutes");
        }
        return pos;
      },
      leaving: (positionId) => {
        const pos = loadPositions()[positionId];
        return exitUnderway(pos) || Date.now() - Number(this._leaving?.get(positionId) || 0) < LEAVING_MS;
      },
      split: async (pos) => {
        const closeSpotUsd = await this._independentSpot(pos);
        return { closeSpotUsd, ...computeP2pCloseSplit({ pos, closeSpot: closeSpotUsd }) };
      },
      arkScriptHex: (pubHex) =>
        hex.encode(
          new DefaultVtxo.Script({
            pubKey: hex.decode(pubHex),
            serverPubKey: this.serverXOnly,
            csvTimelock: { type: "seconds", value: BigInt(this.exitDelaySecs) },
          }).pkScript
        ),
      save: (positionId, patch) => {
        const map = loadPositions();
        if (!map[positionId]) throw new Error("This position is not in this app any more");
        map[positionId] = { ...map[positionId], ...patch };
        savePositions(map);
      },
      done: (positionId, error) => void this._afterAnswer(positionId, error).catch(() => {}), // else settleRenewals
    });
    return this._answerer;
  }

  /** A batch that this app answered has ended: finish the record, also when it is unsure how it ended. */
  async _afterAnswer(positionId, error) {
    const unsure = () => ({}); // Arkade does not answer just now: look again
    for (const waitMs of [0, 3_000, 8_000, 20_000]) {
      await new Promise((res) => setTimeout(res, waitMs));
      const pos = loadPositions()[positionId];
      if (pos?.pendingPayout) {
        const closed = error ? (await this._settlePayout(positionId).catch(unsure)).position : this._applyPayout(positionId);
        if (closed?.status === "closed") return this.onP2pPositionClosed?.(closed);
      } else if (pos?.pendingRenew) {
        const want = pos.pendingRenew.coin.vtxoTxid;
        const now = error ? (await this._settleRenewal(positionId).catch(unsure)).position : this._applyRenewedCoin(positionId, pos.pendingRenew.coin);
        if (now?.vtxoTxid === want) {
          const renewed = await this._afterRenewal(positionId);
          return this.onP2pPositionRenewed?.(renewed);
        }
      } else {
        return; // nothing was signed away
      }
    }
  }

  /**
   * This user's own exit of a contract coin has its turn: false while the coin is being renewed, by
   * whichever app. No next renewal is answered meanwhile, or one failing renewal after another could keep
   * the coin off Bitcoin until it expires.
   */
  _mayLeave(positionId) {
    this._leaving ??= new Map();
    this._leaving.set(positionId, Date.now());
    return !this._answerer?.busy(positionId) && !this._renewing?.has(positionId);
  }

  /** Throws while the coin of `pos` is in a batch, whichever app started that. */
  _refuseWhileRenewing(pos) {
    if (this._answerer?.busy(pos.positionId) || this._renewing?.has(pos.positionId) || pos.pendingRenew || pos.pendingPayout) throw new Error("This position is being renewed; try again in a few minutes");
  }

  /** The lock of a long is the short side's protection: a short does not let the other side out early. */
  _refuseLockedPeer(pos, peerPubHex) {
    const until = lockedUntil(pos.disputeManifest, peerPubHex);
    if (until) throw new Error(`this long is locked until ${new Date(until * 1000).toISOString().slice(0, 16)}Z`);
  }

  /**
   * The app of the user who posted the order cannot start a renewal itself; it asks this app to. Only
   * a request: `onRenewWanted` decides, and the renewal is checked like any other.
   */
  async _handleP2pRenewWanted(params = {}, senderPubkey = "") {
    const pos = loadPositions()[params.positionId];
    authorizeP2pCloseRequest({ pos, senderPubkey, myArkPubHex: this.userKey.pubHex });
    if (isP2pMaker(pos, this.userKey.pubHex)) throw new Error("This app cannot start the renewal of this position");
    if (!this.onRenewWanted) return { ok: false, why: "the other side's app is not ready yet" };
    return this.onRenewWanted(pos.positionId);
  }

  /** Close a P2P contract whose coin is on Bitcoin together with the other side, at this side's price. */
  async _handleP2pL1ClosePropose(params = {}, senderPubkey = "") {
    const pos = loadPositions()[params.positionId];
    const { peerArkPubHex } = authorizeP2pCloseRequest({ pos, senderPubkey, myArkPubHex: this.userKey.pubHex, onBitcoin: true });
    this._refuseWhileRenewing(pos);
    this._refuseLockedPeer(pos, peerArkPubHex);
    if (!pos.contractTapTreeHex || !pos.exitScriptHex) throw new Error("This position lacks the scripts to close it on Bitcoin");
    const vout = Number(pos.vtxoVout || 0);
    const exitDelaySecs = Number(pos.exitDelaySecs || this.exitDelaySecs);
    if (!(exitDelaySecs > 0)) throw new Error("The exit delay of this position is not known while Arkade is offline");
    const csv = await this.getCsvStatus(pos.vtxoTxid, exitDelaySecs);
    if (csv.stage === "unconfirmed") throw new Error("The contract coin is not on Bitcoin yet");
    if (!csv.ready) throw new Error(`The exit delay is not over yet (about ${Math.ceil(csv.remainingSecs / 60)} min)`);
    const spend = await this._esplora(`/tx/${pos.vtxoTxid}/outspend/${vout}`);
    if (spend?.spent) throw new Error("The contract coin is already spent on Bitcoin");

    const minerFeeSats = computeL1CloseFeeSats(await this.esploraProvider.getFeeRate().catch(() => 2));
    const closeSpotUsd = await this._independentSpot(pos);
    const { requesterPayout, responderPayout, accruedInterestUsd } = computeP2pCloseSplit({
      pos: { ...pos, totalCollateralSats: Number(pos.totalCollateralSats) - minerFeeSats },
      closeSpot: closeSpotUsd,
    });
    // as everywhere between two users: "user" is the side that asks, "lp" the side that answers
    const built = buildCooperativeL1CloseTx({
      vtxoTxid: pos.vtxoTxid,
      vtxoVout: vout,
      totalCollateralSats: pos.totalCollateralSats,
      contractTapTreeHex: pos.contractTapTreeHex,
      exitScriptHex: pos.exitScriptHex,
      exitDelaySecs,
      userPubHex: peerArkPubHex,
      lpPubHex: this.userKey.pubHex,
      userPayoutSats: requesterPayout,
      lpPayoutSats: responderPayout,
      minerFeeSats,
    });
    // this side's signature is made only when the other side has signed
    this._p2pPendingL1Closes ??= new Map();
    this._p2pPendingL1Closes.set(pos.positionId, {
      built,
      senderPubkey: String(senderPubkey || "").trim().toLowerCase(),
      arkTxid: built.txid, // as verifyP2pCloseFinalize names it
      vtxoTxid: pos.vtxoTxid,
      closeSpotUsd,
      accruedInterestUsd,
      createdAtMs: Date.now(),
    });
    return {
      positionId: pos.positionId,
      closeSpotUsd,
      accruedInterestUsd,
      userPayoutSats: built.userPayoutSats,
      lpPayoutSats: built.lpPayoutSats,
      minerFeeSats,
      txid: built.txid,
      rawUnsignedTxHex: built.rawUnsignedTxHex,
    };
  }

  async _handleP2pL1CloseFinalize(params = {}, senderPubkey = "") {
    const id = params.positionId;
    const pend = this._p2pPendingL1Closes?.get(id);
    const pos = loadPositions()[id];
    verifyP2pCloseFinalize({ pend, pos, senderPubkey, signedTxid: String(params.txid || "").toLowerCase() });
    // this app may have begun something else with the coin since it proposed
    authorizeP2pCloseRequest({ pos, senderPubkey, myArkPubHex: this.userKey.pubHex, onBitcoin: true });
    this._refuseWhileRenewing(pos);
    this._p2pPendingL1Closes.delete(id); // used
    const { built } = pend;
    const mySig = schnorrSign(this.userKey, built.sighash);
    const maker = isP2pMaker(pos, this.userKey.pubHex);
    const finalized = finalizeCooperativeL1CloseTx({
      rawUnsignedTxHex: built.rawUnsignedTxHex,
      userSig: maker ? params.userSigHex : mySig,
      lpSig: maker ? mySig : params.userSigHex,
      userPubXOnly: pos.userPubHex,
      lpPubXOnly: pos.lpPubHex,
      exitScript: built.exitScript,
      exitControlBlock: built.exitControlBlock,
      sighash: built.sighash,
    });
    await publishL1Close({
      rawSignedTxHex: finalized.rawSignedTxHex,
      expectedTxid: built.txid,
      vtxoTxid: pos.vtxoTxid,
      vtxoVout: pos.vtxoVout,
      esplora: (path, body) => this._esplora(path, body),
    });
    const map = loadPositions();
    map[id] = {
      ...map[id],
      status: "closed",
      settledOnchain: true,
      closedAt: Math.floor(Date.now() / 1000),
      closeSpotUsd: pend.closeSpotUsd,
      accruedInterestUsd: pend.accruedInterestUsd,
      closeTxid: built.txid,
      userPayoutSats: built.lpPayoutSats, // each app's record calls its own share the user's
      lpPayoutSats: built.userPayoutSats,
      minerFeeSats: built.minerFeeSats,
    };
    savePositions(map);
    this.onP2pPositionClosed?.(map[id]);
    return { positionId: id, closeTxid: built.txid, rawSignedTxHex: finalized.rawSignedTxHex };
  }

  /** Ask the block explorer: JSON or text, and an error for an HTTP error. */
  async _esplora(path, body) {
    const r = await fetch(`${this.esploraUrl || getEsploraUrl()}${path}`, body ? { method: "POST", body } : undefined);
    const text = await r.text();
    if (!r.ok) throw new Error(text.slice(0, 200) || `HTTP ${r.status}`);
    try {
      return JSON.parse(text);
    } catch {
      return text.trim();
    }
  }

  async _handleP2pClosePropose(params = {}, senderPubkey = "") {
    if (!this.serverXOnly || !this.info?.checkpointTapscript || !(this.exitDelaySecs > 0n)) {
      throw new Error("Arkade server info not ready for P2P close");
    }
    const pos = loadPositions()[params.positionId];
    const { peerArkPubHex } = authorizeP2pCloseRequest({
      pos,
      senderPubkey,
      myArkPubHex: this.userKey.pubHex,
    });
    this._refuseWhileRenewing(pos);
    this._refuseLockedPeer(pos, peerArkPubHex);
    await this._assertNoOtherPeerClose(pos);

    const peerSpotUsd = await this._independentSpot(pos);
    const closeSpotUsd = peerSpotUsd;
    const nowSecs = Math.floor(Date.now() / 1000);
    const { requesterPayout, responderPayout, accruedInterestUsd } = computeP2pCloseSplit({
      pos,
      closeSpot: closeSpotUsd,
      nowSecs,
    });

    const contractScript = VtxoScript.decode(hex.decode(pos.contractTapTreeHex));
    const settleScript = hex.decode(pos.settleScriptHex);
    const settleLeaf = contractScript.findLeaf(pos.settleScriptHex);
    const settleLeafHash = tapLeafHash(settleScript);
    const requesterArkScript = new DefaultVtxo.Script({
      pubKey: hex.decode(peerArkPubHex),
      serverPubKey: this.serverXOnly,
      csvTimelock: { type: "seconds", value: this.exitDelaySecs },
    });
    const checkpointTapscript = CSVMultisigTapscript.decode(hex.decode(this.info.checkpointTapscript));

    const { arkTx, checkpoints } = buildOffchainTx(
      [
        {
          txid: pos.vtxoTxid,
          vout: Number(pos.vtxoVout || 0),
          value: Number(pos.totalCollateralSats),
          tapLeafScript: settleLeaf,
          tapTree: contractScript.encode(),
        },
      ],
      [
        { script: requesterArkScript.pkScript, amount: requesterPayout },
        { script: this.userArkScript.pkScript, amount: responderPayout },
      ],
      checkpointTapscript
    );
    const ck = checkpoints[0];
    const arkHash = tapscriptSighash(
      arkTx,
      0,
      [ck.getOutput(0).script],
      [ck.getOutput(0).amount],
      settleScript
    );
    const responderArkSig = schnorrSign(this.userKey, arkHash);
    const ckUnsignedB64 = base64.encode(ck.toPSBT());

    const arkTxB64 = base64.encode(arkTx.toPSBT());
    if (!this._p2pPendingCloses) this._p2pPendingCloses = new Map();
    this._p2pPendingCloses.set(pos.positionId, {
      positionId: pos.positionId,
      senderPubkey: String(senderPubkey || "").trim().toLowerCase(),
      peerArkPubHex,
      vtxoTxid: pos.vtxoTxid,
      arkTxid: arkTx.id,
      arkTxB64,
      ckUnsignedB64,
      responderArkSig,
      settleLeafHash,
      closeSpotUsd,
      accruedInterestUsd,
      requesterPayoutSats: Number(requesterPayout),
      responderPayoutSats: Number(responderPayout),
      createdAtMs: Date.now(),
    });

    return {
      positionId: pos.positionId,
      closeSpotUsd,
      accruedInterestUsd,
      userPayoutSats: Number(requesterPayout),
      lpPayoutSats: Number(responderPayout),
      arkTxB64,
      ckB64: ckUnsignedB64,
      checkpointTwoStep: true,
    };
  }

  /**
   * The other side of a P2P position closes it. Step 1 brings its signature on the close: this app sends the
   * close to Arkade and answers with Arkade's signatures and its own last one, so that the other app can
   * finish it alone. All of it is kept with the position (`peerClose`): a phone that is put away, or an
   * answer that gets lost, must not leave the contract locked by a close that nobody can finish.
   */
  async _handleP2pCloseFinalize(params = {}, senderPubkey = "") {
    const id = params.positionId;
    if (params.arkTxid && !params.signedArkTxB64) {
      const pos = this._positionOfPeer({ positionId: id }, senderPubkey);
      const closing = pos.peerClose;
      if (pos.status === "closed" && String(pos.closeTxid).toLowerCase() === String(params.arkTxid).toLowerCase()) return { ok: true, txid: pos.closeTxid };
      if (!closing) throw new Error("Unknown or expired P2P close checkpoint");
      if (String(params.arkTxid).toLowerCase() !== closing.arkTxid) throw new Error("P2P close checkpoint arkTxid mismatch");
      // The other app finished it, or asks this one to (an app from before it could)
      if (!params.finished && !(await this._txFinal(closing.arkTxid).catch(() => false))) await this._finishPeerClose(pos, params.signedCkB64);
      const closed = await this._settlePeerClose(id);
      if (!closed) throw new Error("Arkade does not show this close yet");
      return { ok: true, txid: closing.arkTxid, finalArkTxB64: closing.finalArkTxB64 };
    }

    const signedArkTx = Transaction.fromPSBT(base64.decode(String(params.signedArkTxB64 || "")));
    const running = (this._peerCloseRuns ??= new Map());
    const key = `${id}:${signedArkTx.id}:${String(senderPubkey || "").trim().toLowerCase()}`;
    // asked again while Arkade is still at it: the same answer
    if (!running.has(key)) running.set(key, this._submitPeerClose(params, signedArkTx, senderPubkey).finally(() => running.delete(key)));
    return running.get(key);
  }

  async _submitPeerClose(params, signedArkTx, senderPubkey) {
    const id = params.positionId;
    let pos = loadPositions()[id];
    if (pos) this._refuseWhileRenewing(pos);
    if (pos?.status === "open" && pos.peerClose?.arkTxid === signedArkTx.id && pos.peerClose.vtxoTxid === pos.vtxoTxid) {
      const { peerArkPubHex } = authorizeP2pCloseRequest({ pos, senderPubkey, myArkPubHex: this.userKey.pubHex });
      verifyTapscriptSignatures(signedArkTx, 0, [peerArkPubHex]);
      if (!params.twoStep) throw new Error("This close is being finished already");
      if (exitUnderway(pos)) throw new Error("This contract's coin is being moved to Bitcoin");
      await this._refuseStalePeerClose(pos);
      return this._peerCloseReply(id);
    }
    if (pos?.peerClose) {
      authorizeP2pCloseRequest({ pos, senderPubkey, myArkPubHex: this.userKey.pubHex });
      await this._assertNoOtherPeerClose(pos, signedArkTx.id);
      pos = loadPositions()[id];
      if (pos) this._refuseWhileRenewing(pos);
    }
    const pend = this._p2pPendingCloses?.get(id);
    verifyP2pCloseFinalize({ pend, pos, senderPubkey, signedTxid: signedArkTx.id });
    if (!params.twoStep) throw new Error("This app closes in two steps: refresh the other app");
    // this app may have begun something else with the coin since it proposed
    authorizeP2pCloseRequest({ pos, senderPubkey, myArkPubHex: this.userKey.pubHex });
    verifyTapscriptSignatures(signedArkTx, 0, [pend.peerArkPubHex]);
    this._p2pPendingCloses.delete(id);
    attachTapscriptSig(signedArkTx, 0, this.userKey.pubXOnly, pend.settleLeafHash, pend.responderArkSig);
    // kept before Arkade gets it
    this._setPeerClose(id, {
      arkTxid: signedArkTx.id,
      vtxoTxid: pos.vtxoTxid,
      signedArkTxB64: base64.encode(signedArkTx.toPSBT()),
      arkTxB64: pend.arkTxB64,
      ckUnsignedB64: pend.ckUnsignedB64,
      peerArkPubHex: pend.peerArkPubHex,
      lookupSigs: this._peerLookupSigs(pos, pend.peerArkPubHex, params.lookupSigs),
      closeSpotUsd: pend.closeSpotUsd,
      accruedInterestUsd: pend.accruedInterestUsd,
      requesterPayoutSats: pend.requesterPayoutSats,
      responderPayoutSats: pend.responderPayoutSats,
      at: Date.now(),
    });
    return this._peerCloseReply(id);
  }

  /**
   * A close that Arkade has, or may have, is the only record of how this coin was spent: another one may not
   * take its place. One that never got there is forgotten.
   */
  async _assertNoOtherPeerClose(pos, arkTxid = "") {
    const closing = pos.peerClose;
    if (!closing || closing.vtxoTxid !== pos.vtxoTxid || closing.arkTxid === arkTxid) return;
    const sending = () => [...(this._peerCloseRuns?.keys() || [])].some((k) => k.startsWith(`${pos.positionId}:${closing.arkTxid}:`));
    // Arkade takes up to 25 s for it, and shows the coin as free until then
    const recent = Date.now() - closing.at < PEER_CLOSE_SETTLE_MS;
    if (sending() || recent || (await this._contractCoinSpent(pos).catch(() => true)) || sending()) {
      throw new Error("An earlier close of this position is not finished yet; try again in a minute");
    }
    if (loadPositions()[pos.positionId]?.peerClose?.arkTxid === closing.arkTxid) this._setPeerClose(pos.positionId, null);
  }

  _setPeerClose(positionId, record) {
    const map = loadPositions();
    if (!map[positionId]) throw new Error("This position is not in this app any more");
    const { peerClose: _old, ...rest } = map[positionId];
    map[positionId] = record ? { ...rest, peerClose: record } : rest;
    savePositions(map);
  }

  /** The other side's signatures on the question to Arkade what it holds for the contract coin, or null. */
  _peerLookupSigs(pos, peerArkPubHex, sigs) {
    try {
      attachSigs(buildPendingLookup(pos).proof, hex.decode(peerArkPubHex), sigs, "other side");
      return sigs;
    } catch {
      return null; // an app from before this
    }
  }

  /** As a late finish with an LP: after a while the other side does not get it at a price that has moved. */
  async _refuseStalePeerClose(pos) {
    if (Date.now() - Number(pos.peerClose.at || 0) <= STALE_FINISH_AFTER_MS) return;
    const refusal = staleFinishRefusal({
      party: "user",
      userSide: pos.side === "long" ? "long" : "short",
      agreedSpot: pos.peerClose.closeSpotUsd,
      nowSpot: await this._independentSpot(pos),
      maxLossBps: loadStaleFinishMaxLossBps(),
      what: "close",
    });
    if (refusal) throw new Error(`The other side does not finish this close any more: ${refusal}`);
  }

  /** What step 1 of the close in `peerClose` is answered with; asks Arkade when its answer is not here yet. */
  async _peerCloseReply(positionId) {
    const closing = loadPositions()[positionId].peerClose;
    const localCk = Transaction.fromPSBT(base64.decode(closing.ckUnsignedB64));
    if (!closing.serverCkB64) {
      const sub = await this._submitOrFind(positionId, closing);
      this._verifyAndStoreFinalArkTx({
        finalArkTxB64: sub.finalArkTx,
        reportedArkTxid: sub.arkTxid,
        localArkTx: Transaction.fromPSBT(base64.decode(closing.arkTxB64)),
        localCheckpoints: [localCk],
        requiredSignersByInput: [[closing.peerArkPubHex, this.userKey.pubHex]],
      });
      const serverCkB64 = sub.signedCheckpointTxs?.[0];
      verifyServerSignedCheckpoint({
        serverCkB64,
        localCk,
        serverXOnly: this.serverXOnly,
        deprecatedServerPubkeys: deprecatedServerXOnlyKeys(this.info),
      });
      Object.assign(closing, { finalArkTxB64: sub.finalArkTx, serverCkB64 });
      this._setPeerClose(positionId, closing);
    }
    // Only now: with the close itself signed by all, this signature can lead to nothing else
    const pos = loadPositions()[positionId];
    return {
      step: "checkpoint",
      arkTxid: closing.arkTxid,
      finalArkTxB64: closing.finalArkTxB64,
      serverCkB64: closing.serverCkB64,
      peerCkSigHex: hex.encode(schnorrSign(this.userKey, this._contractCkHash(pos, localCk))),
    };
  }

  /**
   * Sends the close to Arkade. Its answer takes 15 to 25 seconds and can get lost (a phone that pauses the
   * app), and then Arkade refuses the same close: with the signatures of both sides it says what it holds.
   * It is sent only while its price counts: later this app finishes what Arkade has, and no more.
   */
  async _submitOrFind(positionId, closing) {
    const pos = loadPositions()[positionId];
    const find = async () => {
      if (!closing.lookupSigs) return null;
      const { message, proof } = buildPendingLookup(pos);
      attachSigs(proof, hex.decode(closing.peerArkPubHex), closing.lookupSigs, "other side");
      attachSigs(proof, this.userKey.pubXOnly, signScriptInputs(proof, this.userKey), "own key");
      const held = await this.arkProvider.getPendingTxs({ message, proof: psbtB64(proof) });
      return (held || []).find((t) => String(t.arkTxid).toLowerCase() === closing.arkTxid) || null;
    };
    for (let attempt = 1; ; attempt++) {
      const late = Date.now() - closing.at > P2P_CLOSE_TTL_MS;
      try {
        if (late) throw new Error("P2P close proposal expired");
        return await this.arkProvider.submitTx(closing.signedArkTxB64, [closing.ckUnsignedB64]);
      } catch (err) {
        const held = await find().catch((why) => {
          console.warn("[close] Arkade does not say whether it has this close:", why?.message || why);
          return null;
        });
        if (held) return held;
        // Arkade itself says no, and the coin is still there: this close never happened
        if ((late || (isArkError(err) && !isArkError(err, "INTERNAL_ERROR"))) && !(await this._contractCoinSpent(pos).catch(() => true))) {
          this._setPeerClose(positionId, null);
          throw err;
        }
        if (attempt >= P2P_OPEN_TRIES) throw err;
        await new Promise((r) => setTimeout(r, this._openRetryMs ?? P2P_OPEN_RETRY_MS));
      }
    }
  }

  _contractCkHash(pos, ck) {
    return tapscriptSighash(ck, 0, [hex.decode(pos.contractPkScriptHex)], [BigInt(pos.totalCollateralSats)], hex.decode(pos.settleScriptHex));
  }

  /** The close with the last signature of an app that leaves the finish to this one. */
  async _finishPeerClose(pos, signedCkB64) {
    const closing = pos.peerClose;
    if (exitUnderway(pos)) throw new Error("This contract's coin is being moved to Bitcoin");
    if (!closing.serverCkB64) throw new Error("Arkade has not answered this close yet; try again in a minute");
    await this._refuseStalePeerClose(pos);
    const ck = Transaction.fromPSBT(base64.decode(String(signedCkB64 || "")));
    if (ck.id !== Transaction.fromPSBT(base64.decode(closing.ckUnsignedB64)).id) {
      throw new Error("Signed close checkpoint does not match proposed checkpoint");
    }
    verifyTapscriptSignatures(ck, 0, [closing.peerArkPubHex]);
    attachTapscriptSig(ck, 0, this.userKey.pubXOnly, tapLeafHash(hex.decode(pos.settleScriptHex)), schnorrSign(this.userKey, this._contractCkHash(pos, ck)));
    const finalCk = combineTapscriptSigs(ck, Transaction.fromPSBT(base64.decode(closing.serverCkB64)));
    try {
      await this.arkProvider.finalizeTx(closing.arkTxid, [base64.encode(finalCk.toPSBT())]);
    } catch (err) {
      if (!(await this._txFinal(closing.arkTxid).catch(() => false))) throw err;
    }
  }

  /** The position as closed by the other side, once Arkade shows that; else null. */
  async _settlePeerClose(positionId) {
    const closing = loadPositions()[positionId]?.peerClose;
    if (!closing) return null;
    for (const waitMs of [0, 1_000, 3_000]) {
      if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
      if (!(await this._txFinal(closing.arkTxid).catch(() => false))) continue;
      const map = loadPositions();
      const pos = map[positionId];
      if (pos?.status !== "open") return pos?.status === "closed" ? pos : null; // done meanwhile
      const { peerClose: _done, ...rest } = pos;
      const closed = {
        ...rest,
        status: "closed",
        closedAt: Math.floor(Date.now() / 1000),
        closeSpotUsd: closing.closeSpotUsd,
        accruedInterestUsd: closing.accruedInterestUsd,
        closeTxid: closing.arkTxid,
        userPayoutSats: closing.responderPayoutSats, // each app's record calls its own share the user's
        lpPayoutSats: closing.requesterPayoutSats,
      };
      map[positionId] = closed;
      savePositions(map);
      this.onP2pPositionClosed?.(closed);
      return closed;
    }
    return null;
  }

  /** Closes by the other side that went through without this app hearing it. */
  async settlePeerCloses() {
    let closed = 0;
    for (const p of Object.values(loadPositions())) {
      if (p?.status !== "open" || !p.peerClose) continue;
      if (await this._txFinal(p.peerClose.arkTxid).catch(() => false)) closed += (await this._settlePeerClose(p.positionId)) ? 1 : 0;
    }
    return closed;
  }

  _normalizeTarget(targetOrUrl) {
    if (typeof targetOrUrl === "string") {
      return { url: targetOrUrl, pubkey: null, preferNip17: false, relays: [] };
    }
    if (targetOrUrl && typeof targetOrUrl === "object") {
      const termSecs = Number(targetOrUrl.termSecs || targetOrUrl.offer?.termSecs || 0);
      return {
        url: targetOrUrl.url || "",
        pubkey: targetOrUrl.pubkey || null,
        preferNip17: Boolean(targetOrUrl.preferNip17),
        lpName: targetOrUrl.lpName || "",
        relays: Array.isArray(targetOrUrl.relays) ? targetOrUrl.relays : [],
        offerQuorum: targetOrUrl.offer?.oracleQuorum || null,
        acceptOracles: Boolean(targetOrUrl.acceptOracles),
        ...(Number.isFinite(termSecs) && termSecs > 0 ? { termSecs } : {}),
        ...(targetOrUrl.longLock === true ? { longLock: true } : {}),
        // the order of the maker, who may have several
        ...(targetOrUrl.offer?.orderId || targetOrUrl.orderId ? { orderId: targetOrUrl.offer?.orderId || targetOrUrl.orderId } : {}),
        ...(targetOrUrl.limits ? { limits: targetOrUrl.limits } : {}), // see checkQuote
        // what the short gives the long
        ...(targetOrUrl.longLock === true ? { lockFeeBps: Number((targetOrUrl.offer || targetOrUrl).lockFeeBps || 0) } : {}),
        // the rate of the offer: what the short gets (see offerRateBps)
        ...(Number.isFinite(targetOrUrl.offer?.fundingRateBpsPerDay ?? targetOrUrl.fundingRateBpsPerDay)
          ? { fundingRateBpsPerDay: targetOrUrl.offer?.fundingRateBpsPerDay ?? targetOrUrl.fundingRateBpsPerDay }
          : {}),
      };
    }
    return { url: getLpUrl(), pubkey: null, preferNip17: false, relays: [] };
  }

  /** Call an LP. Its reply (or error) is shown in the page, so it must not contain markup. */
  async callLp(targetOrUrl, method, params = {}, opts = {}) {
    let reply;
    try {
      reply = await this._callLp(targetOrUrl, method, params, opts);
    } catch (err) {
      const clean = new Error(stripMarkup(err?.message || err));
      if (err?.code) clean.code = err.code; // e.g. NIP17_NO_RELAY: our relays, not the LP
      throw clean;
    }
    if (containsMarkup(reply)) throw new Error(`LP reply to ${method} contains markup — ignored`);
    return reply;
  }

  async _callLp(targetOrUrl, method, params = {}, { onCommitted = null, timeoutMs = undefined, retryDelaysMs = null } = {}) {
    const t = this._normalizeTarget(targetOrUrl);
    const useNip17First = t.preferNip17 || (!t.url && Boolean(t.pubkey));
    const nip17Opts = [
      timeoutMs,
      { retryDelaysMs, onProgress: onCommitted ? (stage) => stage === "committed" && tellApp(onCommitted) : null },
    ];
    if (useNip17First) {
      if (!t.pubkey) throw new Error("Missing LP pubkey for NIP-17 P2P transport");
      const peer = this.getNip17Peer();
      if (t.relays?.length) await peer.ensureRelays(t.relays);
      return peer.request(t.pubkey, method, params, ...nip17Opts);
    }
    if (!t.url) {
      throw new Error("No LP connected yet (waiting for Nostr orderbook offers)");
    }
    try {
      if (method === "health" || method === "offer" || method === "positions") {
        const r = await fetch(`${t.url}/${method}`);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return await r.json();
      }
      return await postJson(`${t.url}/${method}`, params);
    } catch (httpErr) {
      if (t.pubkey) {
        const peer = this.getNip17Peer();
        if (t.relays?.length) await peer.ensureRelays(t.relays);
        return peer.request(t.pubkey, method, params, ...nip17Opts);
      }
      throw httpErr;
    }
  }

  async fetchLpHealth(target = getLpUrl()) {
    const health = await this.callLp(target, "health");
    // its iroh lane, if it has one: the order book does not say so
    if (health?.iroh && target?.pubkey) rememberIrohRoute(target.pubkey, health.iroh, Math.floor(Date.now() / 1000));
    return health;
  }

  /**
   * Recover any finalized open positions held by `target` LP for this wallet's `userKey.pubHex`
   * that are missing from `localStorage` (e.g. after a missed NIP-17 `open/finalize` reply).
   */
  async syncPositionsFromLp(target = getLpUrl()) {
    const t = this._normalizeTarget(target);
    if (!t.url && !t.pubkey) return { recoveredCount: 0, recoveredIds: [] };
    // The LP answers in pages that fit one NIP-17 message; follow nextOffset (older LPs send
    // everything at once and no nextOffset).
    const remote = [];
    let offset = 0;
    for (let page = 0; page < 50; page++) {
      const res = await this.callLp(t, "positions", {
        userPubHex: this.userKey.pubHex,
        status: "open",
        offset,
      });
      remote.push(...(res?.positions || []));
      if (!Number.isInteger(res?.nextOffset) || res.nextOffset <= offset) break;
      offset = res.nextOffset;
    }
    // for a position this browser does not know, the LP's word is not enough
    const known = loadPositions();
    const real = [];
    for (const r of remote) {
      if (!known[r?.positionId]) {
        const why = await this._recoveryRefusal(r).catch((err) => `not looked up: ${err?.message || err}`);
        if (why) {
          console.warn(`[recover] ${r?.positionId}: not taken over from the LP: ${why}`);
          continue;
        }
        real.push(recoveredRecord(r));
        continue;
      }
      real.push(r);
    }
    const { merged, recoveredCount, recoveredIds } = mergeRecoveredLpPositions(
      loadPositions(),
      real,
      { userPubHex: this.userKey.pubHex, target: t }
    );
    if (recoveredCount > 0) savePositions(merged);
    // Open on both sides, but the LP holds another coin: renewed or rolled where this browser
    // did not see it. Taken over only when checked (see adoptLpCoin).
    const adoptedIds = [];
    for (const r of remote) {
      const here = loadPositions()[r?.positionId];
      if (!here || here.status !== "open" || !r?.vtxoTxid || r.vtxoTxid === here.vtxoTxid) continue;
      if (await this.adoptLpCoin(r.positionId, r).catch(() => null)) adoptedIds.push(r.positionId);
    }
    // Open here but no longer open at the LP: closed from another device or after a lost reply.
    // Marked closed only when Arkade shows the close coin paying this wallet.
    const lpPub = String(t.pubkey || "").toLowerCase();
    const remoteOpen = new Set(remote.map((p) => p?.positionId));
    const closedIds = [];
    for (const p of Object.values(loadPositions())) {
      if (p?.status !== "open" || remoteOpen.has(p.positionId)) continue;
      if (!lpPub || String(p.lpPubkey || p.lpPubHex || "").toLowerCase() !== lpPub) continue;
      const done = await this.confirmClosedPosition(p.positionId).catch(() => null);
      if (done) closedIds.push(p.positionId);
    }
    return { recoveredCount, recoveredIds, closedIds, adoptedIds };
  }

  /** Why the LP's record of an unknown position is not taken over, or null when it is. */
  async _recoveryRefusal(remote) {
    // the signature first: nothing is asked of the indexer for a record that is not this wallet's
    const why = recoveredRecordRefusal(remote, { userPubHex: this.userKey.pubHex, sigValid: manifestSigValid });
    if (why) return why;
    const outpoint = { txid: String(remote.vtxoTxid).toLowerCase(), vout: Number(remote.vtxoVout || 0) };
    const coin = (await this.indexerProvider.getVtxos({ outpoints: [outpoint] }))?.vtxos?.[0];
    return recoveredCoinRefusal(remote.disputeManifest, coin);
  }

  /**
   * Verify any locally checkpointed `status: "pending"` positions directly against the
   * Arkade indexer (100% LP-independent). Promotes confirmed VTXOs to `"open"` and drops
   * unconfirmed pending entries older than 10 minutes.
   */
  /**
   * The wallet's coin locked by `arkTxid` (spent by a submitted tx), from the pending record or
   * by scanning this wallet's spent coins. Returns the indexer coin or null.
   */
  async _findLockedCoin(pos) {
    const arkTxid = String(pos?.vtxoTxid || "").toLowerCase();
    if (pos?.inputOutpoint?.txid) {
      const r = await this.indexerProvider.getVtxos({ outpoints: [pos.inputOutpoint] });
      const v = (r?.vtxos || [])[0];
      if (v?.isSpent && spentByTx(v, arkTxid)) return v;
    }
    const r = await this.indexerProvider.getVtxos({
      scripts: [hex.encode(this.userArkScript.pkScript)],
      spentOnly: true,
    });
    return (r?.vtxos || []).find((v) => spentByTx(v, arkTxid)) || null;
  }

  /**
   * Once per session: positions shown as open whose contract coin does not exist on Arkade were
   * never finalized (e.g. stored as open right after submitTx). Turn them back into pending
   * locks, so they leave the balances and can be recovered.
   */
  async verifyOpenPositionsOnArkade() {
    if (this.arkOnline === false) return { reverted: 0 };
    const map = loadPositions();
    const open = Object.values(map).filter((p) => p?.status === "open" && p?.vtxoTxid);
    let reverted = 0;
    for (const p of open) {
      try {
        if (await this._outpointExists(p.vtxoTxid, Number(p.vtxoVout || 0))) continue;
        const coin = await this._findLockedCoin(p);
        if (!coin) continue; // not ours to judge (e.g. indexer lag): leave it
        map[p.positionId] = {
          ...p,
          status: "pending",
          awaitingFinalize: true,
          inputOutpoint: { txid: coin.txid, vout: Number(coin.vout) },
          pendingSince: p.pendingSince || Math.floor(Date.now() / 1000),
        };
        reverted++;
      } catch {}
    }
    if (reverted > 0) savePositions(map);
    return { reverted };
  }

  /**
   * Finish a lock that Arkade has as submitted but never finalized: fetch the pending tx with a
   * proof over our locked coin, sign our own checkpoint, and finalize with the other side's signature
   * when this app has it, else ask the LP or the other user to sign its checkpoint and finalize. Both parties already signed the ark tx itself when the lock was made.
   */
  async recoverStuckLock(positionId) {
    const map = loadPositions();
    const pos = map[positionId];
    if (!pos?.vtxoTxid) throw new Error("Unknown position");
    const arkTxid = String(pos.vtxoTxid).toLowerCase();
    const markOpen = () => {
      const m = loadPositions();
      if (m[positionId]) {
        m[positionId] = { ...m[positionId], status: "open" };
        delete m[positionId].awaitingFinalize;
        delete m[positionId].pendingSince;
        delete m[positionId].openRefused;
        delete m[positionId].peerCkB64;
        savePositions(m);
      }
    };
    if (await this._outpointExists(arkTxid, Number(pos.vtxoVout || 0))) {
      markOpen();
      return { status: "already-final" };
    }
    const coin = await this._findLockedCoin(pos);
    if (!coin) throw new Error("No coin of this wallet is locked by this transaction; nothing to recover");

    const forfeit = this.userArkScript.forfeit();
    const ext = {
      ...coin,
      forfeitTapLeafScript: forfeit,
      proofTapLeafScript: forfeit,
      tapTree: this.userArkScript.encode(),
    };
    const intent = await this.wallet.makeGetPendingTxIntentSignature([ext]);
    const pendings = await this.arkProvider.getPendingTxs(intent);
    const pend = (pendings || []).find((p) => String(p.arkTxid).toLowerCase() === arkTxid);
    if (!pend) {
      throw new Error(`Arkade has no pending transaction ${arkTxid.slice(0, 12)}… for this coin (it may have expired)`);
    }
    const { arkTx, checkpoints } = parsePendingTx({
      arkTxid,
      finalArkTxB64: pend.finalArkTx,
      checkpointsB64: pend.signedCheckpointTxs,
    });
    this._checkPendingOpen(arkTx);
    const signed = this._signOwnCheckpoint(checkpoints, pend.signedCheckpointTxs);
    const vout = Number(pos.vtxoVout || 0);

    // with the other user's signature kept here, this app needs nobody
    const complete = this._withPeerCheckpoint(pos, checkpoints, signed);
    if (complete) {
      await this._finalizeOnce(arkTxid, complete, vout);
      if (!(await this._outpointExists(arkTxid, vout))) {
        throw new Error("Finished, but the contract coin is not visible on Arkade yet; try again in a minute");
      }
      markOpen();
      return { status: "recovered" };
    }

    const target = {
      url: pos.lpUrl || (pos.lpTransport === "nostr-nip17" ? "" : getLpUrl()),
      pubkey: pos.lpPubkey || pos.lpPubHex || null,
      preferNip17: pos.lpTransport === "nostr-nip17",
    };
    await this.callLp(target, "finalize/recover", {
      positionId,
      arkTxid,
      finalArkTxB64: pend.finalArkTx,
      checkpointsB64: signed,
    });
    if (!(await this._outpointExists(arkTxid, vout))) {
      throw new Error("The other side finalized, but the contract coin is not visible on Arkade yet; try again in a minute");
    }
    markOpen();
    return { status: "recovered" };
  }

  /**
   * Transactions that locked one of this wallet's coins but were never finalized: the coin is
   * spent by an ark tx whose first output does not exist. Found from the coins themselves, so
   * also locks the wallet never recorded. Returns [{ arkTxid, coin, positionId|null }].
   */
  async findStuckTransactions() {
    if (this.arkOnline === false) return [];
    const r = await this.indexerProvider.getVtxos({
      scripts: [hex.encode(this.userArkScript.pkScript)],
      spentOnly: true,
    });
    const byTx = new Map();
    for (const v of r?.vtxos || []) {
      const t = String(v.arkTxId || "").toLowerCase();
      if (t && !byTx.has(t)) byTx.set(t, v);
    }
    const positions = Object.values(loadPositions());
    const stuck = [];
    for (const [arkTxid, coin] of byTx) {
      try {
        if (await this._outpointExists(arkTxid, 0)) continue;
      } catch {
        continue;
      }
      const pos = positions.find((p) => String(p.vtxoTxid || "").toLowerCase() === arkTxid);
      stuck.push({ arkTxid, coin, positionId: pos?.positionId || null });
    }
    return stuck;
  }

  /**
   * Finish a stuck transaction found by findStuckTransactions, with or without a position
   * record: fetch it from Arkade, sign this wallet's checkpoint, and ask the counterparty LP
   * (read from its checkpoint) to sign its own and finalize. If the result is a contract
   * neither side has a record of, refund it right away (see refundOrphanContract).
   */
  async recoverStuckTx(arkTxid) {
    const txid = String(arkTxid).toLowerCase();
    const stuck = (await this.findStuckTransactions()).find((s) => s.arkTxid === txid);
    if (!stuck) {
      if (await this._outpointExists(txid, 0)) return { status: "already-final" };
      throw new Error("No coin of this wallet is locked by this transaction");
    }
    const forfeit = this.userArkScript.forfeit();
    const intent = await this.wallet.makeGetPendingTxIntentSignature([
      { ...stuck.coin, forfeitTapLeafScript: forfeit, proofTapLeafScript: forfeit, tapTree: this.userArkScript.encode() },
    ]);
    const pend = ((await this.arkProvider.getPendingTxs(intent)) || []).find(
      (p) => String(p.arkTxid).toLowerCase() === txid
    );
    if (!pend) throw new Error(`Arkade has no pending transaction ${txid.slice(0, 12)}… for this coin (it may have expired)`);
    const { arkTx, checkpoints } = parsePendingTx({
      arkTxid: txid,
      finalArkTxB64: pend.finalArkTx,
      checkpointsB64: pend.signedCheckpointTxs,
    });
    if (!hasValidSignatureFrom(arkTx, this.userKey.pubXOnly)) {
      throw new Error("Pending transaction does not carry a valid signature from this wallet");
    }
    if (
      this.serverXOnly &&
      ![this.serverXOnly, ...deprecatedServerXOnlyKeys(this.info)].some((k) => hasValidSignatureFrom(arkTx, k))
    ) {
      throw new Error("Pending transaction lacks a valid Arkade server signature");
    }
    const mine = ownCheckpointIndex(checkpoints, hex.encode(this.userArkScript.pkScript));
    if (mine < 0) throw new Error("The pending transaction has no checkpoint for this wallet's coin");
    const lpPub = checkpoints.map((ck, i) => (i === mine ? null : checkpointOwnerKey(ck))).find(Boolean);
    if (!lpPub) throw new Error("Could not tell which LP is the other party of this transaction");
    const signed = [...pend.signedCheckpointTxs];
    signed[mine] = signCheckpoint(checkpoints[mine], { privHex: this.userKey.privHex, leafScript: forfeit[1].slice(0, -1) });

    const pos = stuck.positionId ? loadPositions()[stuck.positionId] : null;
    const target = pos
      ? {
          url: pos.lpUrl || (pos.lpTransport === "nostr-nip17" ? "" : getLpUrl()),
          pubkey: pos.lpPubkey || pos.lpPubHex || lpPub,
          preferNip17: pos.lpTransport === "nostr-nip17" || !pos.lpUrl,
        }
      : { url: "", pubkey: lpPub, preferNip17: true };
    const fin = await this.callLp(target, "finalize/recover", {
      positionId: stuck.positionId || undefined,
      arkTxid: txid,
      finalArkTxB64: pend.finalArkTx,
      checkpointsB64: signed,
    });
    if (!(await this._outpointExists(txid, 0))) {
      throw new Error("The LP finalized, but the transaction is not visible on Arkade yet; try again in a minute");
    }

    // A position here that the LP has no record of (its open failed at the LP): pay both back
    if (pos && fin?.recorded === false) {
      const refunded = await this.refundUnknownPosition(pos.positionId);
      return { status: "recovered-and-refunded", positionId: pos.positionId, ...refunded };
    }
    if (pos) {
      const m = loadPositions();
      if (m[pos.positionId] && m[pos.positionId].status !== "open") {
        m[pos.positionId] = { ...m[pos.positionId], status: "open" };
        delete m[pos.positionId].awaitingFinalize;
        delete m[pos.positionId].pendingSince;
        savePositions(m);
      }
      return { status: "recovered", positionId: pos.positionId };
    }
    // No record on this side: the first output is a contract nobody can manage. Refund it.
    const refund = await this.refundOrphanContract({ contractTxid: txid, createTx: arkTx, checkpoints, target });
    return { status: "recovered-and-refunded", ...refund };
  }

  /**
   * A position this wallet holds that the LP has no record of: the open failed at the LP after
   * Arkade had taken the transaction, so the LP never stored it. The contract is finished on
   * Arkade first when it is still pending; then the LP pays both sides back exactly what they put
   * in (no profit or loss: for the LP the position never existed), through the cooperative settle
   * leaf. The wallet checks it gets back at least its own share, and about what the position is worth
   * at its own price, before signing (see checkRefundPayout). The position is then marked closed, as
   * refunded.
   */
  async refundUnknownPosition(positionId, { onStatus = null } = {}) {
    const status = (text) => {
      try {
        onStatus?.(text);
      } catch {}
    };
    const pos = loadPositions()[positionId];
    if (!pos?.vtxoTxid) throw new Error("Unknown position");
    const txid = String(pos.vtxoTxid).toLowerCase();
    if (Number(pos.vtxoVout || 0) !== 0) throw new Error("This position's contract is not output 0; ask the LP to refund it");
    const target = {
      url: pos.lpUrl || (pos.lpTransport === "nostr-nip17" ? "" : getLpUrl()),
      pubkey: pos.lpPubkey || pos.lpPubHex || null,
      preferNip17: pos.lpTransport === "nostr-nip17",
    };
    if (!(await this._outpointExists(txid, 0))) {
      status("The contract was never finished on Arkade; finishing it together with the LP…");
      return this.recoverStuckTx(txid); // finalizes, then comes back here once the coin exists
    }
    status("The LP has no record of this position; asking it to pay both sides back what they put in…");
    const vt = await this.indexerProvider.getVirtualTxs([txid]);
    if (!vt?.txs?.length) throw new Error("The transaction that created this contract is not on Arkade");
    const createTx = Transaction.fromPSBT(base64.decode(vt.txs[0]), { allowUnknown: true });
    const ckTxids = [];
    for (let i = 0; i < createTx.inputsLength; i++) ckTxids.push(hex.encode(createTx.getInput(i).txid));
    const ckRes = await this.indexerProvider.getVirtualTxs(ckTxids);
    const checkpoints = (ckRes?.txs || []).map((b) => Transaction.fromPSBT(base64.decode(b), { allowUnknown: true }));
    const spot = await this._independentSpot(pos);
    const refund = await this.refundOrphanContract({
      contractTxid: txid,
      createTx,
      checkpoints,
      target,
      checkPayout: (payoutSats) => checkRefundPayout(pos, { spot, payoutSats, nowSecs: Math.floor(Date.now() / 1000) }),
    });
    const closedAt = Math.floor(Date.now() / 1000);
    const m = loadPositions();
    if (m[positionId]) {
      m[positionId] = {
        ...closedPositionFrom(m[positionId], {
          closeTxid: refund.refundTxid || "",
          userPayoutSats: refund.userRefundSats,
          closeSpotUsd: 0,
          accruedInterestUsd: 0,
          closedAt,
        }),
        refunded: true,
      };
      savePositions(m);
    }
    status("Refunded.");
    return { ...(m[positionId] || {}), ...refund };
  }

  /**
   * Pay back a contract (output 0 of `contractTxid`) that neither side has a record of. Its tap
   * tree comes from a position of this wallet with the same contract address (same keys and
   * terms give the same address). The LP builds the refund through the cooperative settle leaf;
   * the wallet checks it gets back at least what it put in before signing. `checkPayout(sats)`: throws
   * when the wallet knows that it is owed more. Only for a contract this wallet put a coin in: one made
   * by a roll or a batch says nothing about what each side is owed (an honest LP offers no refund then).
   */
  async refundOrphanContract({ contractTxid, createTx, checkpoints, target, checkPayout = null }) {
    const contractPkHex = hex.encode(createTx.getOutput(0).script);
    const twin = Object.values(loadPositions()).find(
      (p) => String(p.contractPkScriptHex || "").toLowerCase() === contractPkHex && p.contractTapTreeHex
    );
    if (!twin) throw new Error("Recovered, but no position with the same contract address to rebuild it from; ask the LP to refund it");
    const myShare = contributionOf({
      arkTx: createTx,
      checkpoints,
      ownPkScriptHex: hex.encode(this.userArkScript.pkScript),
    });
    if (!(myShare > 0n)) {
      throw new Error("The LP says it does not know this contract, but it was not made by an open, so there is nothing to refund. You can close it through the Nostracles, without the LP");
    }
    const prop = await this.callLp(target, "refund/propose", {
      contractTxid,
      contractVout: 0,
      contractTapTreeHex: twin.contractTapTreeHex,
      userPubHex: this.userKey.pubHex,
    });
    if (prop.checkpointTwoStep !== true || !prop.lpPubHex) throw new Error(ONE_STEP_TEXT);
    const arkTx = Transaction.fromPSBT(base64.decode(prop.arkTxB64));
    const ck = Transaction.fromPSBT(base64.decode(prop.ckB64));
    const out0 = arkTx.getOutput(0);
    if (hex.encode(out0.script) !== hex.encode(this.userArkScript.pkScript)) {
      throw new Error("LP refund proposal output 0 does not pay this wallet");
    }
    if (BigInt(out0.amount) < myShare) {
      throw new Error(`LP refund pays ${out0.amount} sats, less than the ${myShare} sats this wallet put in`);
    }
    checkPayout?.(Number(out0.amount));
    // another contract of this wallet can have the same script and amount
    checkSpends(arkTx, [{ ck, txid: contractTxid, vout: 0 }]);
    if (!twin.settleScriptHex || String(prop.settleScriptHex).toLowerCase() !== String(twin.settleScriptHex).toLowerCase()) {
      throw new Error("LP refund is not signed through the settle leaf of this contract — refusing to sign");
    }
    const settleScript = hex.decode(twin.settleScriptHex);
    const settleLeafHash = tapLeafHash(settleScript);
    const total = BigInt(createTx.getOutput(0).amount);
    const ckHash = tapscriptSighash(ck, 0, [createTx.getOutput(0).script], [total], settleScript);
    const arkHash = tapscriptSighash(arkTx, 0, [ck.getOutput(0).script], [ck.getOutput(0).amount], settleScript);
    attachTapscriptSig(arkTx, 0, this.userKey.pubXOnly, settleLeafHash, schnorrSign(this.userKey, arkHash));
    const { reply } = await this._twoStepFinalize({
      target,
      method: "refund/finalize",
      idParams: { contractTxid },
      arkTx,
      ck,
      ckHash,
      settleLeafHash,
      partyKeys: [this.userKey.pubHex, prop.lpPubHex],
    });
    await this._assertWentThrough(arkTx.id, "refund");
    return { refundTxid: reply?.refundTxid || arkTx.id, userRefundSats: Number(out0.amount) };
  }

  /**
   * Step 2 of a two-step close/roll/refund: the ark tx is already submitted, so a lost step 2
   * would leave the contract coin locked in a pending tx. Retry a few times; stop early once the
   * tx is final (an earlier attempt went through and only its reply was lost), then return null.
   */
  async _sendCheckpointStep(target, method, params, { delaysMs = CHECKPOINT_STEP_RETRY_MS, onCommitted = null } = {}) {
    let lastErr = null;
    for (const waitMs of [0, ...delaysMs]) {
      if (waitMs) {
        await new Promise((r) => setTimeout(r, waitMs));
        if (await this._outpointExists(params.arkTxid, 0).catch(() => false)) return null;
      }
      try {
        return await this.callLp(target, method, params, { onCommitted });
      } catch (err) {
        lastErr = err;
      }
    }
    if (await this._outpointExists(params.arkTxid, 0).catch(() => false)) return null;
    throw lastErr;
  }

  /**
   * Both steps of a two-step close/roll/refund. Step 1 sends the signed ark tx; the LP submits it
   * and returns Arkade's signed copies. A lost step-1 reply is asked again with the same signed
   * tx: an LP that already submitted it answers from what it stored, without submitting again.
   * Then this wallet checks those copies, signs its checkpoint and sends it (step 2). Resolves
   * once the LP finalized or the tx is final on Arkade; `reply` is the LP's step-2 reply or null.
   *
   * With a coin of the LP in it (`lpCk`, a renewal in one transaction) there is no step 2: the LP has
   * signed both checkpoints, and this wallet signs last and finishes it with Arkade itself. So the LP
   * never has this wallet's last signature while its own coin can still keep the transaction off
   * Bitcoin. `linkSecretHex`: see `link` in roll/finalize of the LP.
   */
  async _twoStepFinalize({
    target,
    method,
    idParams,
    step1Extras = {},
    arkTx,
    ck,
    lpCk = null, // of the coin the LP adds: the LP alone signs that one
    linkSecretHex = null,
    ckHash,
    settleLeafHash,
    partyKeys,
    delaysMs = this.checkpointStepRetryMs || CHECKPOINT_STEP_RETRY_MS,
    step1DelaysMs = delaysMs,
    onLastSignature = null,
    onCommitted = null,
  }) {
    const isFinal = () => this._outpointExists(arkTx.id, 0).catch(() => false);
    const peer = isP2pPosition(loadPositions()[idParams.positionId]);
    const step1Params = { ...idParams, signedArkTxB64: base64.encode(arkTx.toPSBT()), ...step1Extras, twoStep: true };
    let step1 = null;
    let firstErr = null;
    for (const waitMs of [0, ...step1DelaysMs]) {
      if (waitMs) {
        await new Promise((r) => setTimeout(r, waitMs));
        if (await isFinal()) return { reply: null };
      }
      try {
        step1 = await this.callLp(target, method, step1Params, peer ? PEER_SUBMIT_CALL : {});
        break;
      } catch (err) {
        firstErr = firstErr || err;
      }
    }
    if (!step1) {
      if (await isFinal()) return { reply: null };
      throw firstErr;
    }
    if (step1?.step !== "checkpoint") {
      throw new Error(`LP did not return the checkpoint step for ${method}`);
    }
    this._verifyAndStoreFinalArkTx({
      finalArkTxB64: step1.finalArkTxB64,
      reportedArkTxid: step1.arkTxid,
      localArkTx: arkTx,
      localCheckpoints: [ck, ...(lpCk ? [lpCk] : [])],
      requiredSignersByInput: [partyKeys, ...(lpCk ? [partyKeys.slice(1)] : [])],
    });
    verifyServerSignedCheckpoint({
      serverCkB64: step1.serverCkB64,
      localCk: ck,
      serverXOnly: this.serverXOnly,
      deprecatedServerPubkeys: deprecatedServerXOnlyKeys(this.info),
    });
    if (lpCk) {
      const signed = verifyLpSignedLast({
        step1,
        arkTx,
        localCk: ck,
        ckHash,
        settleLeafHash,
        lpCk,
        userPubHex: partyKeys[0],
        lpPubHex: partyKeys[1],
        link: step1Extras.link,
        linkSecretHex,
        serverXOnly: this.serverXOnly,
        deprecatedServerPubkeys: deprecatedServerXOnlyKeys(this.info),
      });
      const fl = loadPositions()[idParams.positionId]?.checkpointInFlight;
      if (fl?.arkTxid !== arkTx.id) throw new Error("The record of this renewal is gone — not signing it");
      // kept before it goes out: from here on this wallet can finish it without the LP
      this._setCheckpointInFlight(idParams.positionId, { ...fl, finalArkTxB64: step1.finalArkTxB64, signedCks: signed });
      tellApp(onLastSignature);
      await this._finishSignedStep(arkTx.id, signed, delaysMs);
      tellApp(onCommitted);
      return { reply: null };
    }
    // from here on the LP can finish this without the user, also on Bitcoin (see late-step.js)
    const flight = loadPositions()[idParams?.positionId]?.checkpointInFlight;
    if (flight?.arkTxid === arkTx.id) this._setCheckpointInFlight(idParams.positionId, { ...flight, finalArkTxB64: step1.finalArkTxB64 });
    attachTapscriptSig(ck, 0, this.userKey.pubXOnly, settleLeafHash, schnorrSign(this.userKey, ckHash));
    tellApp(onLastSignature);
    // another user's app gives its last signature with step 1: from here on this wallet needs nobody
    const signedCks = peer && flight?.arkTxid === arkTx.id ? this._withPeerCloseSig(ck, { step1, ckHash, settleLeafHash, partyKeys }) : null;
    if (signedCks) {
      this._setCheckpointInFlight(idParams.positionId, { ...flight, finalArkTxB64: step1.finalArkTxB64, signedCks });
      await this._finishSignedStep(arkTx.id, signedCks, delaysMs);
      tellApp(onCommitted);
      await this._tellLpFinished(target, method, idParams.positionId, arkTx.id);
      return { reply: null };
    }
    try {
      const reply = await this._sendCheckpointStep(
        target,
        method,
        { ...idParams, arkTxid: step1.arkTxid || arkTx.id, signedCkB64: base64.encode(ck.toPSBT()) },
        { delaysMs, onCommitted }
      );
      return { reply };
    } catch (err) {
      if (await isFinal()) return { reply: null };
      throw err;
    }
  }

  /** The checkpoint of a close with every signature on it, or null when the other side's is missing or wrong. */
  _withPeerCloseSig(ck, { step1, ckHash, settleLeafHash, partyKeys }) {
    try {
      const peerKey = hex.decode(partyKeys.find((k) => k !== this.userKey.pubHex.toLowerCase()));
      const sig = hex.decode(String(step1.peerCkSigHex || ""));
      if (!schnorr.verify(sig, ckHash, peerKey)) return null;
      const both = Transaction.fromPSBT(ck.toPSBT());
      attachTapscriptSig(both, 0, peerKey, settleLeafHash, sig);
      return [base64.encode(combineTapscriptSigs(both, Transaction.fromPSBT(base64.decode(step1.serverCkB64))).toPSBT())];
    } catch {
      return null;
    }
  }

  /** Hand Arkade every signature of a step that this wallet signed last; resolves once it is final. */
  async _finishSignedStep(arkTxid, signedCks, delaysMs = this.checkpointStepRetryMs || CHECKPOINT_STEP_RETRY_MS) {
    let lastErr = null;
    for (const waitMs of [0, ...delaysMs]) {
      if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
      try {
        return await this.arkProvider.finalizeTx(arkTxid, signedCks);
      } catch (err) {
        lastErr = err;
        if (await this._txFinal(arkTxid).catch(() => false)) return; // only the answer was lost
      }
    }
    throw lastErr;
  }

  /** Tell the LP that a step went through that this wallet finished; without it the LP looks itself. */
  async _tellLpFinished(target, method, positionId, arkTxid) {
    const told = this.callLp(target, method, { positionId, arkTxid, finished: true }).catch(() => {});
    await Promise.race([told, new Promise((r) => setTimeout(r, 5_000))]);
  }

  /** True unless Arkade shows the position's contract coin as unspent (unknown counts as spent). */
  async _contractCoinSpent(pos) {
    const r = await this.indexerProvider.getVtxos({
      outpoints: [{ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }],
    });
    const coin = (r?.vtxos || [])[0];
    return coin ? Boolean(coin.isSpent) : true;
  }

  _setCheckpointInFlight(positionId, record) {
    const m = loadPositions();
    if (!m[positionId]) return;
    if (record) m[positionId] = { ...m[positionId], checkpointInFlight: record };
    else delete m[positionId].checkpointInFlight;
    savePositions(m);
  }

  /**
   * Forget a roll or close whose step 1 never reached Arkade: the contract coin is still free. Its
   * close can never go through either, as its last signature was not given.
   */
  _dropUnsentStep(positionId) {
    const m = loadPositions();
    const pos = m[positionId];
    if (!pos) return;
    const { checkpointInFlight: fl, ...rest } = pos;
    if (fl?.arkTxid && rest.pendingClose?.closeTxid === fl.arkTxid) delete rest.pendingClose;
    m[positionId] = rest;
    savePositions(m);
  }

  /**
   * No new roll or close while an earlier one is half done: the contract coin is locked, so the
   * new one cannot go through, and saving it would overwrite the only record that can finish the
   * earlier one. A record whose coin is still free is dropped.
   */
  async _assertNoHalfDoneStep(positionId) {
    const pos = loadPositions()[positionId];
    const fl = pos?.checkpointInFlight;
    if (!fl?.arkTxid) return;
    if (!(await this._contractCoinSpent(pos).catch(() => true))) {
      this._dropUnsentStep(positionId);
      return;
    }
    const e = new Error(
      `An earlier ${fl.kind} of this position reached Arkade but is not finished yet. ` +
        `The app keeps trying to finish it; until then the position cannot be rolled or closed again.`
    );
    e.code = "CHECKPOINT_IN_FLIGHT";
    throw e;
  }

  /**
   * After a two-step commit failed: when the contract coin is still free, step 1 never reached
   * Arkade and the saved record goes; when it is locked, the record stays so that
   * resumeCheckpointInFlight can finish it, and the user is told so.
   */
  async _afterTwoStepFailure(positionId, pos, err, what) {
    const spent = await this._contractCoinSpent(pos).catch(() => true);
    if (!spent) {
      this._dropUnsentStep(positionId);
      throw err;
    }
    this._markStepFailed(positionId);
    const who = loadPositions()[positionId]?.checkpointInFlight?.signedCks ? "Arkade" : "the LP";
    const e = new Error(notDoneText(what, `${who} did not finish it (${err?.message || err})`));
    e.code = "CHECKPOINT_IN_FLIGHT";
    throw e;
  }

  /** The step did not merely take long: the app shows that at once, and the exit with it. */
  _markStepFailed(positionId) {
    const fl = loadPositions()[positionId]?.checkpointInFlight;
    if (fl) this._setCheckpointInFlight(positionId, { ...fl, failed: true });
  }

  /** The LP saying that it finished is not enough: Arkade must show the coin of `arkTxid`. */
  async _assertWentThrough(arkTxid, what, { positionId = null, status = () => {} } = {}) {
    for (let i = 1; i <= CLOSE_CONFIRM_TRIES; i++) {
      if (await this._outpointExists(arkTxid, 0).catch(() => false)) return;
      if (i === CLOSE_CONFIRM_TRIES) break;
      status(`Checking on Arkade whether the ${what} went through (${i} of ${CLOSE_CONFIRM_TRIES})…`);
      await new Promise((r) => setTimeout(r, this.closeConfirmIntervalMs ?? CLOSE_CONFIRM_INTERVAL_MS));
    }
    if (positionId) this._markStepFailed(positionId);
    const e = new Error(notDoneText(what, "Arkade does not show it"));
    e.code = "CHECKPOINT_IN_FLIGHT";
    throw e;
  }

  /** Keep a rolled position and send the new package to the watchtower. */
  _saveRolled(rolled) {
    const map = loadPositions();
    const { checkpointInFlight: _flight, ...clean } = rolled;
    map[clean.positionId] = clean;
    savePositions(map);
    this.cachePositionUnroll(clean).catch(() => {});
    // Sync the new Watchtower package in the background so it never keeps the UI blocked.
    const wtPub = getWatchtowerPubkey();
    if (wtPub) {
      // it records the package as sent on the position; autoSyncWatchtower() retries a failure
      this.registerWithWatchtower(clean.positionId, wtPub).catch(() => {});
    }
    return clean;
  }

  /**
   * Finish a roll or close left half done (see checkpointInFlightRecord) with what this wallet
   * saved before sending it, and apply the result. Returns "final" (it had gone through),
   * "finished", "cleared" (step 1 never reached Arkade; the record is dropped) or null.
   * Later than STALE_FINISH_AFTER_MS after step 1 it is signed only while the price move since,
   * checked against `nowSpot` (an independent price), costs the user at most `maxLossBps`.
   *
   * That limit holds at the moment of signing. Once the LP has the signed checkpoint, a dishonest
   * LP can hold it back and finalize later, at a price that has moved against the user; this is so
   * for every two-step close or roll, also an on-time one. An honest LP refuses step 1 whenever it
   * would refuse step 2, so this wallet then signs nothing.
   *
   * `applyOnly`: apply a step that went through, and else do nothing: no signature, no request.
   */
  async resumeCheckpointInFlight(positionId, { applyOnly = false, nowSpot = null, maxLossBps = loadStaleFinishMaxLossBps(), nowMs = Date.now() } = {}) {
    const pos = loadPositions()[positionId];
    const fl = pos?.checkpointInFlight;
    // on Bitcoin already: a late finish must not hide it, checkOnchainContracts() judges it
    if (!fl?.arkTxid || pos.status !== "open" || pos.onchain) return null;
    const apply = () => {
      if (fl.kind === "roll" && fl.rolled) return this._saveRolled(fl.rolled);
      const m = loadPositions();
      const cur = m[positionId];
      if (!cur) return null;
      m[positionId] = this._closedByStep(cur, fl, Math.floor(Date.now() / 1000));
      savePositions(m);
      return m[positionId];
    };
    if (await this._txFinal(fl.arkTxid)) {
      apply();
      if (fl.lpCkB64 && !applyOnly) await this._tellLpFinished(fl.target, fl.method, positionId, fl.arkTxid);
      return "final";
    }
    if (applyOnly) return null;
    if (!(await this._contractCoinSpent(pos))) {
      this._dropUnsentStep(positionId);
      return "cleared";
    }
    // the user is leaving through Bitcoin: hand the LP nothing more
    if (pos.l1Exit?.stage) return null;
    if (nowMs - Number(fl.startedAt || 0) * 1000 > STALE_FINISH_AFTER_MS) {
      const refusal = staleFinishRefusal({
        party: "user",
        userSide: pos.side === "long" ? "long" : "short",
        agreedSpot: fl.agreedSpot,
        nowSpot,
        maxLossBps,
        what: fl.kind,
      });
      if (refusal) {
        const e = new Error(`Not finishing the half-done ${fl.kind}: ${refusal}`);
        e.code = "STALE_FINISH_REFUSED";
        throw e;
      }
    }
    if (fl.signedCks) {
      await this._finishSignedStep(fl.arkTxid, fl.signedCks, []);
      await this._assertWentThrough(fl.arkTxid, fl.kind);
      apply();
      await this._tellLpFinished(fl.target, fl.method, positionId, fl.arkTxid);
      return "finished";
    }
    const arkTx = Transaction.fromPSBT(base64.decode(fl.signedArkTxB64));
    const ck = Transaction.fromPSBT(base64.decode(fl.ckB64));
    if (arkTx.id !== fl.arkTxid) throw new Error("Saved two-step transaction does not match its id");
    const settleScript = hex.decode(pos.settleScriptHex);
    const ckHash = tapscriptSighash(
      ck,
      0,
      [hex.decode(pos.contractPkScriptHex)],
      [BigInt(pos.totalCollateralSats)],
      settleScript
    );
    await this._twoStepFinalize({
      target: fl.target,
      method: fl.method,
      idParams: { positionId },
      step1Extras: fl.step1Extras || {},
      arkTx,
      ck,
      lpCk: fl.lpCkB64 ? Transaction.fromPSBT(base64.decode(fl.lpCkB64)) : null,
      linkSecretHex: fl.linkSecretHex,
      ckHash,
      settleLeafHash: tapLeafHash(settleScript),
      partyKeys: fl.partyKeys,
      step1DelaysMs: [], // the caller tries again later; do not hold up other transactions
    });
    if (!(await this._txFinal(fl.arkTxid).catch(() => false))) {
      throw new Error("The step was finished, but the transaction is not visible on Arkade yet; trying again later");
    }
    apply();
    if (fl.lpCkB64) await this._tellLpFinished(fl.target, fl.method, positionId, fl.arkTxid);
    return "finished";
  }

  /** Verify `finalArkTxB64` cryptographically and persist it locally before signing a checkpoint. */
  _verifyAndStoreFinalArkTx({ finalArkTxB64, reportedArkTxid = null, localArkTx, localCheckpoints, requiredSignersByInput }) {
    const verified = verifyFinalArkTx({
      finalArkTxB64,
      reportedArkTxid,
      localArkTx,
      localCheckpoints,
      requiredSignersByInput,
      serverXOnly: this.serverXOnly,
      deprecatedServerPubkeys: deprecatedServerXOnlyKeys(this.info),
    });
    try {
      const existing = JSON.parse(localStorage.getItem(LS_FINAL_ARK_TXS) || "[]");
      const next = [
        { arkTxid: localArkTx.id, finalArkTxB64: verified.finalArkTxB64, savedAt: Date.now() },
        ...(Array.isArray(existing) ? existing.filter((x) => x?.arkTxid !== localArkTx.id) : []),
      ].slice(0, 50);
      localStorage.setItem(LS_FINAL_ARK_TXS, JSON.stringify(next));
    } catch {}
    return verified;
  }

  /** The coin `{ txid, vout }` as Arkade has it, or null when it does not know it. */
  async _coinOnArkade({ txid, vout } = {}) {
    const r = await this.indexerProvider.getVtxos({ outpoints: [{ txid: String(txid), vout: Number(vout) }] });
    return (r?.vtxos || [])[0] || null;
  }

  /** True when `txid:vout` exists as a coin on Arkade (finalized), spent or not. */
  async _outpointExists(txid, vout = 0) {
    if (!txid) return false;
    const r = await this.indexerProvider.getVtxos({ outpoints: [{ txid, vout: Number(vout) }] });
    return (r?.vtxos || []).length > 0;
  }

  /**
   * True when Arkade finished the transaction: only then it has coins. Output 0 of a close can be
   * too small to be one, so either of the first two will do.
   */
  async _txFinal(txid) {
    if (!txid) return false;
    const r = await this.indexerProvider.getVtxos({ outpoints: [0, 1].map((vout) => ({ txid, vout })) });
    return (r?.vtxos || []).length > 0;
  }

  async reconcilePendingPositions() {
    if (this.arkOnline === false) return { promotedCount: 0, droppedCount: 0 };
    const map = loadPositions();
    const pendingEntries = Object.values(map).filter((p) => p?.status === "pending" && p?.vtxoTxid);
    if (pendingEntries.length === 0) return { promotedCount: 0, droppedCount: 0 };

    let promotedCount = 0;
    let droppedCount = 0;
    let changed = false;
    const nowSecs = Math.floor(Date.now() / 1000);

    await Promise.all(
      pendingEntries.map(async (p) => {
        let exists = false;
        let inputLocked = false;
        try {
          // The contract coin itself, not just the tx: a submitted-but-unfinalized tx is known
          // to the indexer but has no outputs.
          exists = await this._outpointExists(p.vtxoTxid, Number(p.vtxoVout || 0));
          if (!exists && p.inputOutpoint?.txid) {
            const r = await this.indexerProvider.getVtxos({ outpoints: [p.inputOutpoint] });
            const coin = (r?.vtxos || [])[0];
            // Locked by THIS tx only: a coin spent by another tx (e.g. a concurrent lock that
            // won) means this one was never submitted, so it ages out normally.
            inputLocked = Boolean(coin?.isSpent) && spentByTx(coin, p.vtxoTxid);
          }
        } catch {
          // Transient indexer error: leave pending untouched for next refresh
          return;
        }
        if (!exists && inputLocked) {
          // Our coin is held by a submitted tx that is not final yet: never drop this record.
          if (!p.awaitingFinalize) {
            map[p.positionId] = { ...p, awaitingFinalize: true };
            changed = true;
          }
          return;
        }
        const decision = reconcilePendingPosition(p, { vtxoExistsOnArkade: exists, nowSecs });
        if (decision.action === "promote") {
          if (p.inputOutpoint?.txid) forgetSignedCoin(p.inputOutpoint);
          map[p.positionId] = decision.position;
          promotedCount++;
          changed = true;
        } else if (decision.action === "drop") {
          // the LP may still hold the signature; a strict open's is bound to its batch
          if (p.inputOutpoint?.txid && p.openMode !== "strict") {
            rememberSignedCoin({ ...p.inputOutpoint, positionId: p.positionId, at: 0, owner: this.userKey.pubHex, ark: getArkUrl() });
          }
          delete map[p.positionId];
          droppedCount++;
          changed = true;
        }
      })
    );

    if (changed) savePositions(map);
    return { promotedCount, droppedCount };
  }

  /** The signed coins whose open is not going to happen any more (see signed-coins.js). */
  signedCoinsDue(nowSecs = Math.floor(Date.now() / 1000)) {
    const positions = loadPositions();
    const ark = getArkUrl();
    return loadSignedCoins().filter(
      (c) => c.owner === this.userKey.pubHex && c.ark === ark && signedCoinDue(c, positions[c.positionId], nowSecs)
    );
  }

  /**
   * The due coins that can be moved now, as `{ due, coin }`. A coin that is spent or swept needs
   * nothing any more and is forgotten; one that cannot be spent right now is left for later.
   */
  async movableSignedCoins(nowSecs = Math.floor(Date.now() / 1000)) {
    if (!this.wallet || this.arkOnline === false) return [];
    const movable = [];
    for (const due of this.signedCoinsDue(nowSecs)) {
      const same = (v) => v.txid === due.txid && Number(v.vout) === due.vout;
      try {
        const seen = (await this.indexerProvider.getVtxos({ outpoints: [{ txid: due.txid, vout: due.vout }] }))?.vtxos?.find(same);
        if (!seen) continue; // not known right now: next time
        if (seen.isSpent || seen.isSwept || seen.isUnrolled) {
          forgetSignedCoin(due);
          continue;
        }
        const coin = (await this.wallet.getVtxos()).find(same);
        if (coin && isLiveCoin(coin) && !this._coins.isReserved(coin)) movable.push({ due, coin });
      } catch (err) {
        console.warn(`[signed coin] ${due.txid.slice(0, 12)}… not looked up: ${err?.message || err}`);
      }
    }
    return movable;
  }

  /**
   * Move the coins of opens that did not happen to a new coin of this wallet, so that the
   * signature the LP still has is worthless. Returns how many coins were moved.
   */
  async voidSignedCoins(nowSecs = Math.floor(Date.now() / 1000)) {
    let moved = 0;
    for (const { due, coin } of await this.movableSignedCoins(nowSecs)) {
      try {
        if (this._coins.isReserved(coin)) continue;
        this._coins.reserve(coin);
        try {
          const address = await this.wallet.getAddress();
          // whole and without change: nothing is left for an operator to keep
          await this.wallet.send({ recipients: [{ address, amount: Number(coin.value) }], selectedVtxos: [coin], maxChangeFee: 0 });
        } finally {
          this._coins.release(coin);
        }
        forgetSignedCoin(due);
        moved++;
      } catch (err) {
        console.warn(`[signed coin] ${due.txid.slice(0, 12)}… not moved yet: ${err?.message || err}`);
      }
    }
    return moved;
  }

  async requestQuote(
    notional,
    target = getLpUrl(),
    currency = "USD",
    side = "short"
  ) {
    const t = this._normalizeTarget(target);
    if (t.longLock && !t.termSecs) throw new Error("a term that locks the long side needs its length");
    return this.callLp(t, "quote", {
      currency: String(currency || "USD").toUpperCase(),
      side: side === "long" ? "long" : "short",
      notional,
      notionalUsd: notional,
      ...(t.termSecs ? { termSecs: t.termSecs } : {}),
      // v9: the long side cannot leave before the end of the term (see long-lock.js)
      ...(t.longLock ? { longLock: true, maxManifestVersion: MAX_MANIFEST_VERSION } : {}),
      ...(t.orderId ? { orderId: t.orderId } : {}),
    });
  }

  /** A quote that passes every check an opening makes before it touches coins. */
  async checkedQuote(notional, target, currency = "USD", side = "short", { maxDriftPct = null } = {}) {
    const cur = String(currency || "USD").toUpperCase();
    const posSide = side === "long" ? "long" : "short";
    const t = this._normalizeTarget(target);
    this._refuseUnlocked(t.longLock);
    const [liveSpot, q] = await Promise.all([
      this._independentSpot({
        currency: cur,
        lpUrl: t.url || "",
        lpPubkey: t.pubkey || null,
        lpTransport: t.url && !t.preferNip17 ? "http" : "nostr-nip17",
      }),
      this.requestQuote(notional, t, cur, posSide),
    ]);
    const allowedPct =
      maxDriftPct != null && Number.isFinite(Number(maxDriftPct)) && Number(maxDriftPct) >= 0
        ? Math.min(MAX_PRICE_TOLERANCE_PCT, Number(maxDriftPct))
        : effectiveSpotDriftPct(loadPriceNegotiation(), MAX_PRICE_TOLERANCE_PCT);
    const propSpot = Number(q.spotPrice ?? q.spotUsd);
    try {
      checkSpotDrift("open", propSpot, liveSpot, allowedPct);
    } catch (err) {
      err.spotMismatch = {
        action: "open",
        lpSpot: propSpot,
        walletSpot: liveSpot,
        limitPct: allowedPct,
        notionalFiat: Number(q.notional ?? q.notionalUsd ?? notional),
        currency: cur,
        side: posSide,
        ...computeSpotDriftCost({
          notionalFiat: Number(q.notional ?? q.notionalUsd ?? notional),
          proposedSpot: propSpot,
          walletSpot: liveSpot,
          side: posSide,
          action: "open",
        }),
      };
      throw err;
    }
    checkQuote(q, {
      notional,
      side: posSide,
      currency: cur,
      termSecs: t.termSecs,
      longLock: Boolean(t.longLock),
      // the fee the user saw in the order or the locked term, no other
      p2pFeeBps: t.longLock ? offerFeeBps(t, posSide) : null,
      rateBps: t.longLock && t.fundingRateBpsPerDay !== undefined ? offerRateBps(t.fundingRateBpsPerDay, posSide) : null,
      limits: t.limits || null,
    });
    checkQuoteOracles({
      quoteQuorum: q.oracleQuorum,
      offerQuorum: t.offerQuorum,
      accepted: t.acceptOracles,
      approved: this._approvedOracles?.() || [],
    });
    return q;
  }

  /** Coins that can be spent now and that no other transaction of this wallet is using. */
  async freeCoins() {
    return (await this.ownVtxos()).filter((v) => isLiveCoin(v) && !this._coins.isReserved(v));
  }

  /** True when Arkade knows all these coins and none is spent, not even by a tx that is not final. */
  async noneSpent(outpoints) {
    for (let i = 0; i < outpoints.length; i += 20) {
      const part = outpoints.slice(i, i + 20);
      const coins = (await this.indexerProvider.getVtxos({ outpoints: part }))?.vtxos || [];
      for (const o of part) {
        const coin = coins.find((v) => v.txid === o.txid && Number(v.vout) === Number(o.vout));
        if (!coin || coin.isSpent) return false;
      }
    }
    return true;
  }

  /**
   * A checked quote that one coin can pay. Coins are merged when only their sum is enough; when
   * not even that is, the amount goes down, to `minNotional` at the least. It goes down as well
   * when it would take more than `maxSats`.
   */
  async _quoteForCoins(notional, minNotional, t, cur, posSide, maxSats = Infinity) {
    let amount = notional;
    for (let tries = 0; tries < 4; tries++) {
      const q = await this.checkedQuote(amount, t, cur, posSide);
      const need = Number(q.userCollateralSats);
      const coins = await this.freeCoins();
      if (need <= maxSats && coins.some((v) => Number(v.value) >= need)) return { q, notional: amount };
      const sum = Math.min(maxSats, coins.reduce((s, v) => s + Number(v.value), 0));
      if (sum >= need) {
        const merged = Math.min(sum, Math.ceil(need * 1.003)); // sent to oneself
        await this.wallet.send({ address: await this.wallet.getAddress(), amount: merged });
        for (let i = 0; i < 10; i++) {
          if ((await this.freeCoins()).some((v) => Number(v.value) >= merged)) break;
          await new Promise((r) => setTimeout(r, 500));
        }
        continue;
      }
      amount = Math.min(amount - 0.01, Math.floor((amount * sum * 100) / need) / 100);
      amount = Math.round(amount * 100) / 100;
      if (!(amount >= minNotional)) {
        throw new Error(
          maxSats < Infinity
            ? `What is left (${sum} sats) is too little to open again`
            : `Locking ${notional} ${cur} again needs ${need} sats, Spending has ${sum}. Add bitcoin to Spending`
        );
      }
    }
    throw new Error("The price moves too fast to lock the rest; trying again later");
  }

  /**
   * `opts.autoRoll`, `opts.autoCover` and `opts.renewLeftPct` override the saved choices. For the rest of a fiat send: `opts.fiatSendTag`
   * marks the position, and `opts.minNotional` lets it be smaller, `opts.maxSats` when it would cost
   * more than that (see _quoteForCoins).
   * `opts.prepared` is what prepareOpen() returned (or a promise of it) and `opts.nowSpot` the price
   * the app sees now; `opts.onSent(position)` is called once the signed open is on its way, and
   * `opts.onRestart()` when the LP no longer had the proposal and it starts over after that.
   */
  async openPosition(notional, target = getLpUrl(), lpName = "", currency = "USD", side = "short", opts = {}) {
    const held = [];
    const release = () => {
      for (const coin of held.splice(0)) this._coins.release(coin);
    };
    try {
      return await this._openPosition(held, notional, target, lpName, currency, side, opts);
    } catch (err) {
      if (!err?.preparedGone) throw err;
      // the LP no longer had what was prepared, and refused before submitting anything: start over
      release();
      tellApp(opts.onRestart);
      return await this._openPosition(held, notional, target, lpName, currency, side, { ...opts, prepared: null });
    } finally {
      release();
    }
  }

  /** What the LP is asked for a contract on quote `q`, paid with this wallet's coin `userVtxo`. */
  _askOpenContract(t, q, userVtxo) {
    return this.callLp(t, "open/propose", {
      quoteId: q.quoteId,
      userPubHex: this.userKey.pubHex,
      manifestVersion: 4,
      maxManifestVersion: MAX_MANIFEST_VERSION,
      watchtowerPubHex: getWatchtowerPubkey() || undefined,
      watchtowerBackupPubs: getWatchtowerBackups(),
      userInput: {
        txid: userVtxo.txid,
        vout: userVtxo.vout,
        value: Number(userVtxo.value),
        tapTreeHex: hex.encode(this.userArkScript.encode()),
        leafScriptHex: hex.encode(this.userArkScript.forfeit()[1].slice(0, -1)),
      },
      userChangeScriptHex: hex.encode(this.userArkScript.pkScript),
    });
  }

  /**
   * The slow part of an open, done before the click: a checked quote, a coin that can pay it and the
   * LP's contract proposal. Signs nothing and reserves nothing here; openPosition() still makes
   * every check on the proposal. Returns null when an open needs more than this (a strict open,
   * coins to combine or renew, a P2P maker): then it takes the normal way. `onSplit({ need,
   * termSecs })` is called when combining coins first would help, see combineAhead().
   */
  async prepareOpen(notional, target = getLpUrl(), currency = "USD", side = "short", { onSplit = null } = {}) {
    const openMode = normalizeOpenMode(getOpenMode());
    if (openMode === "strict") return null;
    const cur = String(currency || "USD").toUpperCase();
    const posSide = side === "long" ? "long" : "short";
    const t = this._normalizeTarget(target);
    const [q, coins, health] = await Promise.all([
      this.checkedQuote(notional, t, cur, posSide),
      this.wallet.getVtxos(),
      openMode === "fast" ? null : this.fetchLpHealth(t).catch(() => null),
    ]);
    if (String(q.quoteId).startsWith("p2pq-") || q.makerType === "p2p") return null;
    if (openMode !== "fast" && openModeRefusal(openMode, health, { p2p: false })) return null;
    const coin = this._coins.pick(coins.filter((v) => isLiveCoin(v)), q.userCollateralSats);
    if (!coin) {
      const split = { need: Number(q.userCollateralSats), termSecs: coinTermSecs(q) };
      if (this._coinsToCombine(coins, split)) tellApp(onSplit, split);
      return null;
    }
    this._coins.release(coin); // only looked up: nothing is reserved until the click
    const coinSeenAt = Date.now();
    if (!outlivesTerm(coin, coinTermSecs(q))) return null;
    const prop = await this._askOpenContract(t, q, coin);
    let coinExpiresAt = null;
    if (Number(prop?.disputeManifest?.manifest_version || 4) >= 8 && prop.lpCkB64) {
      const inputs = [prop.userCkB64, prop.lpCkB64].map((b64) => {
        const input = Transaction.fromPSBT(base64.decode(b64)).getInput(0);
        return { txid: hex.encode(input.txid), vout: Number(input.index) };
      });
      coinExpiresAt = { inputs, at: await this._expiryOf(inputs) };
    }
    return {
      q,
      prop,
      coin,
      coinSeenAt,
      coinExpiresAt,
      notional,
      cur,
      side: posSide,
      openMode,
      lp: t.pubkey || t.url,
      userPubHex: this.userKey.pubHex,
      watchtower: getWatchtowerPubkey() || "",
    };
  }

  /**
   * Which of `coins` to combine before the click, or null when that does not help or is not free:
   * another transaction is running, or a coin would expire before the term ends (the combined coin
   * expires with the first of them). Nor while this user's own order is out, but for the order itself:
   * whoever takes it would be refused until the new coin is there.
   */
  _coinsToCombine(coins, { need, termSecs }, { forOrder = false } = {}) {
    if (!forOrder && Date.now() / 1000 <= Number(this.activeP2pOrder?.expiresAt || 0)) return null;
    if (this.arkOnline === false || this._coins.size() > 0 || Number(this.info?.fees?.txFeeRate || 0) > 0) return null;
    const live = coins.filter((c) => isLiveCoin(c));
    if (live.some((c) => Number(c.value) >= need)) return null;
    return coinsToCombine(live.filter((c) => outlivesTerm(c, termSecs) && !c.assets?.length), need);
  }

  /**
   * Combine coins before the click, for an open of `need` sats. They are sent whole to oneself:
   * without change there is nothing an operator can keep. `onSend()` is called right before that.
   * Resolves to true once the new coin is there, to false when there was nothing to do.
   */
  async combineAhead({ need, termSecs }, { onSend = null, forOrder = false } = {}) {
    const since = Date.now() - 1;
    const coins = this._coinsToCombine(await this.ownVtxos(), { need, termSecs }, { forOrder });
    const address = coins && (await this.wallet.getAddress());
    // A P2P request from someone else does not go through the app's queue: it may have taken a coin
    // while we were looking. From this check to the reservation nothing else can run.
    if (!coins || this._coins.size() > 0 || coins.some((c) => this._coins.heldSince(c, since))) return false;
    for (const c of coins) this._coins.reserve(c);
    try {
      tellApp(onSend);
      const amount = coins.reduce((sum, c) => sum + Number(c.value), 0);
      await this.wallet.send({ recipients: [{ address, amount }], selectedVtxos: coins, maxChangeFee: 0 });
      const deadline = Date.now() + OPEN_COIN_WAIT_MS;
      while (Date.now() < deadline) {
        if ((await this.ownVtxos()).some((v) => isLiveCoin(v) && Number(v.value) >= need)) return true;
        await new Promise((r) => setTimeout(r, 1_000));
      }
      return false;
    } finally {
      for (const c of coins) this._coins.release(c);
    }
  }

  /** `prepared` when it is for exactly this open and the price has not moved away since, else null. */
  _fittingOpen(prepared, { notional, t, cur, posSide, openMode, nowSpot, maxDriftPct }) {
    if (!prepared || maxDriftPct != null) return null;
    const wanted = Number(notional);
    const offBy = Math.abs(Number(prepared.notional) - wanted);
    const same =
      // a 2x long is entered in sats: its amount in fiat moves a little with the price
      offBy <= (posSide === "long" ? 0.01 * wanted : 0) &&
      prepared.cur === cur &&
      prepared.side === posSide &&
      prepared.openMode === openMode &&
      prepared.lp === (t.pubkey || t.url) &&
      prepared.userPubHex === this.userKey.pubHex &&
      prepared.watchtower === (getWatchtowerPubkey() || "") &&
      !this._coins.isReserved(prepared.coin) &&
      // a P2P request from someone else does not go through the app's queue and may have spent it
      !this._coins.heldSince(prepared.coin, prepared.coinSeenAt);
    if (!same || !this._stillPriced("open", prepared.q.spotPrice ?? prepared.q.spotUsd, nowSpot)) return null;
    return prepared;
  }

  /** A price fetched before the click may still be signed: it was checked then, and `nowSpot` agrees. */
  _stillPriced(action, lpSpot, nowSpot) {
    if (!(Number(nowSpot) > 0)) return false;
    try {
      checkSpotDrift(action, Number(lpSpot), Number(nowSpot), effectiveSpotDriftPct(loadPriceNegotiation(), MAX_PRICE_TOLERANCE_PCT));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * One coin of at least `need` sats for an open, reserved for the caller. When no single free
   * coin is big enough but together they are, they are combined first (sent to oneself on Arkade);
   * when the coin is only in use by another transaction in progress, this waits up to a minute.
   */
  async _pickOpenCoin(need, status = () => {}) {
    const deadline = Date.now() + OPEN_COIN_WAIT_MS;
    let combined = false;
    for (;;) {
      const coins = (await this.ownVtxos()).filter((v) => isLiveCoin(v));
      // Pick and reserve together: a coin used by another transaction in progress is skipped.
      const picked = this._coins.pick(coins, need);
      if (picked) return picked;
      const plan = planOpenCoin(coins, need, (c) => this._coins.isReserved(c));
      if (plan.action === "short") throw new Error(notEnoughText(plan));
      if (plan.action === "combine" && !combined) {
        combined = true;
        status(
          `Your Spending is split over ${plan.freeCount} coins (largest ${plan.largestFree.toLocaleString("en-US")} sats, needed ${Number(need).toLocaleString("en-US")}); combining them into one by sending to yourself on Arkade…`
        );
        await this.wallet.send({ address: await this.wallet.getAddress(), amount: combineAmount(need, plan.freeSum) });
        status("Coins combined; waiting for the new coin to appear on Arkade…");
      } else if (combined) {
        status("Waiting for the combined coin to appear on Arkade…");
      } else {
        status("Your coin is in use by another transaction in progress (a roll or a renewal); waiting for it to finish…");
      }
      if (Date.now() > deadline) {
        throw new Error(
          combined
            ? "The combined coin did not appear on Arkade within a minute; nothing was locked. Try again shortly."
            : "Your coin stayed in use by another transaction in progress for a minute; nothing was locked. Try again shortly."
        );
      }
      await new Promise((r) => setTimeout(r, combined ? 1_000 : OPEN_COIN_POLL_MS));
    }
  }

  async _openPosition(held, notional, target = getLpUrl(), lpName = "", currency = "USD", side = "short", opts = {}) {
    const cur = String(currency || "USD").toUpperCase();
    const posSide = side === "long" ? "long" : "short";
    const t = this._normalizeTarget(target);
    const status = (text) => {
      try {
        opts.onStatus?.(text);
      } catch {}
    };
    let q;
    // A quote, asked again when the LP does not answer in time or cannot answer right now
    const getQuote = async (label) => {
      for (let i = 1; ; i++) {
        status(i === 1 ? label : `Asking the LP for a quote again (try ${i})…`);
        try {
          if (opts.minNotional) ({ q, notional } = await this._quoteForCoins(notional, opts.minNotional, t, cur, posSide, opts.maxSats));
          else q = await this.checkedQuote(notional, t, cur, posSide, { maxDriftPct: opts.maxDriftPct ?? null });
          return;
        } catch (err) {
          if (!isRetryableOpenError(err) || i >= openTries(err)) throw err;
          status(`The LP did not give a quote (${err.message}); asking again in ${OPEN_RETRY_MS / 1000} s…`);
          await new Promise((r) => setTimeout(r, OPEN_RETRY_MS));
        }
      }
    };
    // How to open (Settings): strict waits for a batch; next-batch and fast open at once
    const openMode = normalizeOpenMode(opts.openMode ?? getOpenMode());
    const ready = this._fittingOpen(await opts.prepared, {
      notional,
      t,
      cur,
      posSide,
      openMode,
      nowSpot: opts.nowSpot,
      maxDriftPct: opts.maxDriftPct,
    });
    if (ready) ({ q, notional } = ready);
    else await getQuote("Getting a quote from the LP and checking its price against your own…");
    if (openMode !== "fast" && !ready) {
      const p2p = String(q.quoteId).startsWith("p2pq-") || q.makerType === "p2p";
      const health = p2p ? null : await this.fetchLpHealth(t).catch(() => null);
      const why = openModeRefusal(openMode, health, { p2p });
      if (why) throw new Error(why);
    }
    if (openMode === "strict") {
      return this._openStrict(held, { getQ: () => q, getQuote, t, lpName, cur, posSide, opts, status });
    }
    const pickStarted = Date.now();
    let userVtxo = ready?.coin;
    if (ready) this._coins.reserve(userVtxo);
    else userVtxo = await this._pickOpenCoin(q.userCollateralSats, status);
    if (userVtxo && !ready && !outlivesTerm(userVtxo, coinTermSecs(q))) {
      // The contract would expire on Arkade too soon with this coin: renew first
      status("Your coin expires on Arkade too soon for this term; renewing your coins first…");
      this._coins.release(userVtxo);
      await this.refreshCoins();
      if (opts.minNotional) await getQuote("Getting a new quote from the LP…"); // a renewal outlasts the first quote
      else q = await this.checkedQuote(notional, t, cur, posSide);
      userVtxo = this._coins.pick(await this.ownVtxos(), q.userCollateralSats);
      if (userVtxo && !outlivesTerm(userVtxo, coinTermSecs(q))) {
        this._coins.release(userVtxo);
        throw new Error("Your coins expire on Arkade too soon and could not be renewed yet; try again in a few minutes");
      }
    }
    if (!userVtxo) {
      throw new Error(
        `Need a spendable Arkade VTXO >= ${q.userCollateralSats} sats that no other transaction in progress is using`
      );
    }
    held.push(userVtxo);
    // Combining or waiting for a coin took a while: the quote may have run out (45 s)
    if (Date.now() - pickStarted > 20_000) await getQuote("Getting a new quote from the LP…");

    const defaultLeaf = this.userArkScript.forfeit();
    const defaultLeafScript = defaultLeaf[1].slice(0, -1);
    const defaultLeafHash = tapLeafHash(defaultLeafScript);

    // Asked again with a new quote when the LP does not answer in time or cannot answer right
    // now. Safe: nothing is signed before a proposal is checked, and the LP's coin reservation
    // for an unanswered proposal runs out by itself.
    let prop = ready?.prop;
    for (let attempt = 1; !prop; attempt++) {
      status(
        attempt === 1
          ? "Asking the LP for the contract…"
          : `Asking the LP for the contract again (try ${attempt})…`
      );
      try {
        prop = await this._askOpenContract(t, q, userVtxo);
      } catch (err) {
        if (!isRetryableOpenError(err) || attempt >= openTries(err)) throw err;
        status(
          `${/timeout|timed out/i.test(String(err?.message || "")) ? "The LP did not answer in time" : `The LP could not answer right now (${err.message})`}; asking again in ${OPEN_RETRY_MS / 1000} s with a new quote (try ${attempt + 1})…`
        );
        await new Promise((r) => setTimeout(r, OPEN_RETRY_MS));
        await getQuote(`Getting a new quote from the LP (try ${attempt + 1})…`);
        if (Number(userVtxo.value) < Number(q.userCollateralSats)) {
          // the price moved: the coin no longer covers the new quote
          this._coins.release(userVtxo);
          held.splice(held.indexOf(userVtxo), 1);
          userVtxo = await this._pickOpenCoin(q.userCollateralSats, status);
          held.push(userVtxo);
        }
      }
    }
    status("Checking the LP's contract and signing it…");

    const arkTx = Transaction.fromPSBT(base64.decode(prop.arkTxB64));
    const userCk = Transaction.fromPSBT(base64.decode(prop.userCkB64));
    // Rebuild the contract from our own key and the quoted oracles; nothing the LP sends is trusted
    const lpPubHex = String(prop.lpPubHex || prop.disputeManifest?.lp_pubkey_hex || "").toLowerCase();
    const manifestVer = Number(prop.disputeManifest?.manifest_version || 4);
    const isV7 = manifestVer >= 7;
    const isV6 = manifestVer >= 6;
    const isV5 = manifestVer >= 5;
    // between two users the other side's watchtower guards the coin too (see p2p-open.js)
    const makerWatchtower = q.makerType === "p2p" && t.longLock && manifestVer >= 9 ? q.makerWatchtowerPubHex : null;
    this._checkLockAgreed(q, prop.disputeManifest);
    const { contractScript, settleClosure, exitClosure, disputeClosure } = this._buildContract(
      this.userKey.pubXOnly,
      hex.decode(lpPubHex),
      q.oracleQuorum,
      { offchainDisputeV5: isV5, blindOracleV6: isV6, manifestV7: isV7, longLock: this._longLock(prop.disputeManifest, posSide, lpPubHex) }
    );
    const contractPkHex = hex.encode(contractScript.pkScript);
    for (const [what, got, want] of [
      ["contract", prop.contractPkScriptHex, contractPkHex],
      ["contract tree", prop.contractTapTreeHex, hex.encode(contractScript.encode())],
      ["settle script", prop.settleScriptHex, hex.encode(settleClosure.script)],
      ["exit script", prop.exitScriptHex, hex.encode(exitClosure.script)],
    ]) {
      if (String(got || "").toLowerCase() !== want) {
        throw new Error(`LP proposal has the wrong ${what} — refusing to sign`);
      }
    }
    checkOpenOutputs(arkTx, {
      pkScriptHex: contractPkHex,
      totalSats: q.totalCollateralSats,
      changeSats: BigInt(userVtxo.value) - BigInt(q.userCollateralSats),
      userScriptHex: hex.encode(this.userArkScript.pkScript),
    });

    // v8 needs the LP's checkpoint: it shows which coin of the LP the contract spends
    if (manifestVer >= 8 && !prop.lpCkB64) throw new Error("LP did not show which coin it uses — refusing to sign");
    const openCoins = prop.lpCkB64
      ? checkSpends(arkTx, [
          { ck: userCk, txid: userVtxo.txid, vout: userVtxo.vout },
          { ck: Transaction.fromPSBT(base64.decode(prop.lpCkB64)) },
        ])
      : null;

    const prevScripts = [arkTx.getInput(0).witnessUtxo.script, arkTx.getInput(1).witnessUtxo.script];
    const prevAmounts = [arkTx.getInput(0).witnessUtxo.amount, arkTx.getInput(1).witnessUtxo.amount];
    const arkHash = tapscriptSighash(arkTx, 0, prevScripts, prevAmounts, defaultLeafScript);
    const ckHash = tapscriptSighash(
      userCk,
      0,
      [this.userArkScript.pkScript],
      [BigInt(userVtxo.value)],
      defaultLeafScript
    );

    attachTapscriptSig(arkTx, 0, this.userKey.pubXOnly, defaultLeafHash, schnorrSign(this.userKey, arkHash));
    attachTapscriptSig(userCk, 0, this.userKey.pubXOnly, defaultLeafHash, schnorrSign(this.userKey, ckHash));

    // Pre-verify & co-sign LP/Maker's Contract Manifest + refund sig before finalize
    // so P2P Makers also receive the complete 2-party signed manifest & refund tx.
    let preSignedManifest = null;
    if (disputeClosure) {
      // v8: the watchtower's time follows from the expiry of both coins
      const known = sameOutpoints(ready?.coinExpiresAt?.inputs, openCoins) ? ready.coinExpiresAt.at : null;
      const coinExpiresAt = manifestVer >= 8 ? known || (await this._expiryOf(openCoins)) : null;
      if (manifestVer >= 8 && !coinExpiresAt) throw new Error("Arkade does not say when the coins expire; try again in a minute");
      if (q.longLock && !outlivesTerm({ expiresAt: coinExpiresAt * 1000 }, coinTermSecs(q))) {
        throw new Error("A coin of this contract expires on Arkade too soon for this term — refusing to sign");
      }
      checkManifest(prop.disputeManifest, {
        contractId: prop.positionId,
        outpoint: `${arkTx.id}:0`,
        currency: cur,
        side: posSide,
        totalSats: q.totalCollateralSats,
        notional,
        fundingBps: q.fundingRateBpsPerDay,
        userPubHex: this.userKey.pubHex,
        lpPubHex,
        pkScriptHex: contractPkHex,
        leafHashesHex: disputeClosure.leafHashesHex,
        nowSecs: Math.floor(Date.now() / 1000),
        termSecs: Number(q.termSecs || 86_400),
        ...this._manifestVersionExpected(lpPubHex, prop.disputeManifest, q.oracleQuorum, coinExpiresAt, makerWatchtower),
        ...quoteFeesExpected(q, prop.disputeManifest),
      });
      preSignedManifest = {
        ...prop.disputeManifest,
        user_manifest_sig_hex: hex.encode(
          schnorrSign(this.userKey, computeDisputeManifestHash(prop.disputeManifest))
        ),
      };
    }
    const openAtSecs = Number(prop.openedAt || prop.disputeManifest?.opened_at || Math.floor(Date.now() / 1000));
    const openEndsAt = Number(prop.disputeManifest?.ends_at || openAtSecs + Number(q.termSecs || 86_400));
    const openRefundLock = computeRefundLockTime({ endsAt: openEndsAt, watchtowerStartAt: prop.disputeManifest?.watchtower_start_at });
    this._checkExitSuite(prop.exitSuite, {
      txid: arkTx.id,
      totalSats: q.totalCollateralSats,
      lpPubHex,
      makerWatchtower,
      lean: Boolean(disputeClosure),
      notional: Number(q.notional ?? q.notionalUsd),
      spotPrice: Number(q.spotPrice ?? q.spotUsd),
      side: posSide,
      carriedInterest: 0,
      fundingBps: Number(q.fundingRateBpsPerDay ?? 0),
      termSecs: Number(q.termSecs || 86_400),
      disputeDelaySecs: lastDisputeDelaySecs(prop.disputeManifest, this.exitDelaySecs),
      minLockTime: openRefundLock - MAX_CLOCK_SKEW_SECS,
      maxLockTime: openRefundLock + MAX_CLOCK_SKEW_SECS,
      exitReserveSats: Number(prop.disputeManifest?.exit_reserve_sats ?? q.exitReserveSats ?? 0),
      contractPkScriptHex: prop.contractPkScriptHex,
      exitScriptHex: prop.exitScriptHex,
    });
    let preSignedRefundSigHex = null;
    if (prop.exitSuite?.refund?.tx_hex && prop.exitScriptHex) {
      const refHash = exitTxSighash(
        prop.exitSuite.refund.tx_hex,
        hex.decode(prop.contractPkScriptHex),
        q.totalCollateralSats,
        hex.decode(prop.exitScriptHex)
      );
      preSignedRefundSigHex = hex.encode(schnorrSign(this.userKey, refHash));
    }

    // Checkpoint the full position locally + to the user's own Nostr backup BEFORE sending
    // `open/finalize`, so even if the LP reply times out or the tab closes, the wallet can
    // independently verify `arkTx.id` on the Arkade indexer and promote it to `"open"`.
    const pendingPos = buildPendingPosition({
      prop,
      quote: q,
      arkTxId: arkTx.id,
      userPubHex: this.userKey.pubHex,
      target: t,
      lpName: lpName || q.lpName || "LP",
      preSignedManifest,
    });
    // What a forced exit needs of the contract comes from this wallet's own copy: the other side may
    // leave it out of its reply, or send something else.
    Object.assign(pendingPos, contractFields({ contractScript, settleClosure, exitClosure, disputeClosure }, this.exitDelaySecs));
    // The coin this lock spends: while it is unspent the tx was never submitted and the record
    // may be dropped; once spent, a pending tx holds it and the record must stay.
    pendingPos.inputOutpoint = { txid: userVtxo.txid, vout: Number(userVtxo.vout) };
    // a P2P maker answers no roll requests, and a new lock is a new contract with a new opening fee
    pendingPos.p2p = String(q.quoteId).startsWith("p2pq-");
    pendingPos.autoRoll = (opts.autoRoll ?? autoRollNewPositions()) && !pendingPos.p2p && !q.longLock;
    pendingPos.autoCover = (opts.autoCover ?? autoCoverNewPositions()) && pendingPos.side !== "long";
    pendingPos.renewLeftPct = pendingPos.side !== "long" ? opts.renewLeftPct ?? renewLeftNewPositions() : 0;
    pendingPos.openMode = openMode;
    if (opts.fiatSendTag) pendingPos.fiatSendTag = opts.fiatSendTag;
    // kept with the record: the app may be closed before the LP replies (a lean contract has no
    // payouts left to sign after that)
    if (prop.exitSuite && !prop.exitSuite.payouts?.length) {
      const refund = prop.exitSuite.refund;
      pendingPos.exitSuite = {
        ...prop.exitSuite,
        payouts: [],
        refund: refund ? { ...refund, user_sig: preSignedRefundSigHex } : refund,
      };
    }
    const preMap = loadPositions();
    preMap[pendingPos.positionId] = pendingPos;
    savePositions(preMap);
    // the LP gets every signature now: if the open does not happen, the coin is moved
    rememberSignedCoin({
      ...pendingPos.inputOutpoint,
      positionId: pendingPos.positionId,
      at: Math.floor(Date.now() / 1000),
      owner: this.userKey.pubHex,
      ark: getArkUrl(),
    });

    let pos;
    let done = null;
    try {
      // Trustless: the contract is open once its coin (output 0) is live on Arkade, also when the
      // LP's reply never arrives. A known but unfinalized tx (submitted, never finalized) has no
      // outputs and does not count.
      done = await finalizeOrFound({
        send: () => {
          const reply = this.callLp(t, "open/finalize", {
            positionId: prop.positionId,
            signedArkTxB64: base64.encode(arkTx.toPSBT()),
            signedUserCkB64: base64.encode(userCk.toPSBT()),
            userManifestSigHex: preSignedManifest?.user_manifest_sig_hex || undefined,
            userRefundSigHex: preSignedRefundSigHex || undefined,
          }, {
            // payouts are signed only after the reply: then the app is needed until it arrives
            onCommitted: prop.exitSuite?.payouts?.length ? null : () => tellApp(opts.onSafeToClose, pendingPos),
          });
          tellApp(opts.onSent, pendingPos);
          status(`Waiting for Arkade, usually 15 to 25 seconds. ${KEEP_OPEN_TEXT}`);
          return reply;
        },
        exists: () => this._outpointExists(arkTx.id, 0),
      });
      pos = done.found ? reconcilePendingPosition(pendingPos, { vtxoExistsOnArkade: true }).position : done.reply;
    } catch (finErr) {
      if (ready && isProposalGone(finErr) && (await this.noneSpent([pendingPos.inputOutpoint]).catch(() => false))) {
        const m = loadPositions();
        delete m[pendingPos.positionId];
        savePositions(m);
        throw Object.assign(finErr, { preparedGone: true });
      }
      // Fallback: ask LP if it recorded the finalized position.
      if (!pos) {
        try {
          const check = await this.callLp(t, "positions", {
            userPubHex: this.userKey.pubHex,
            positionId: prop.positionId,
          });
          const recovered = (check?.positions || []).find(
            (p) =>
              p?.positionId === prop.positionId &&
              p?.status === "open" &&
              String(p?.userPubHex || "").toLowerCase() === this.userKey.pubHex.toLowerCase()
          );
          if (recovered) pos = recovered;
        } catch {}
      }
      if (!pos) {
        const m = loadPositions();
        if (!finErr.openOutcomeUnknown && m[pendingPos.positionId]) {
          m[pendingPos.positionId] = { ...m[pendingPos.positionId], openRefused: true };
          savePositions(m);
        }
        throw finErr;
      }
    }
    // The terms come from what was checked and signed. Whether it is open only Arkade can say: an
    // LP that claims so without submitting would keep the signed transaction for later.
    const live = done?.found || (await this._outpointExists(arkTx.id, 0).catch(() => false));
    const { pendingSince, inputOutpoint, ...agreed } = pendingPos;
    pos = { ...pos, ...agreed, status: live ? "open" : "pending" };
    if (live) forgetSignedCoin(inputOutpoint); // the open spent it
    if (pos.status === "pending") {
      const { peerCkB64 } = loadPositions()[pos.positionId] || {}; // came in meanwhile
      Object.assign(pos, { pendingSince, inputOutpoint, ...(peerCkB64 ? { peerCkB64 } : {}) });
    }
    pos.lpUrl = t.url || "";
    pos.lpPubkey = t.pubkey || q.lpPubkey || pos.lpPubHex || null;
    pos.lpName = lpName || t.lpName || q.lpName || "LP";
    pos.lpTransport = !t.url || t.preferNip17 ? "nostr-nip17" : "http";
    pos.p2p = q.makerType === "p2p" || Boolean(pos.p2p);
    if (pos.p2p) this.ensureP2pCloseListener();

    // Co-sign pre-built DLC exit payouts (adaptor sigs) + timelocked refund tx locally
    if (prop.exitSuite) {
      const contractPkScript = hex.decode(pos.contractPkScriptHex);
      const exitScript = hex.decode(pos.exitScriptHex);
      const oraclePubXOnly = hex.decode(prop.exitSuite.oracle_pubkey);
      const signedPayouts = (prop.exitSuite.payouts || []).map((p) => {
        const sighash = exitTxSighash(p.tx_hex, contractPkScript, pos.totalCollateralSats, exitScript);
        const pointT =
          prop.exitSuite.usesRealKind88Nonces && prop.exitSuite.announcementNoncesHex?.length
            ? computeKormirOutcomePoint(oraclePubXOnly, prop.exitSuite.announcementNoncesHex, p.outcome)
            : deriveOutcomeAdaptorPoint(oraclePubXOnly, prop.exitSuite.oracle_event_id, p.outcome).point;
        return {
          ...p,
          user_adaptor_sig: hex.encode(adaptorSign(this.userKey, sighash, pointT)),
        };
      });
      let signedRefund = prop.exitSuite.refund;
      if (signedRefund) {
        const refHash = exitTxSighash(
          signedRefund.tx_hex,
          contractPkScript,
          pos.totalCollateralSats,
          exitScript
        );
        signedRefund = {
          ...signedRefund,
          user_sig: hex.encode(schnorrSign(this.userKey, refHash)),
        };
      }
      pos.exitSuite = {
        ...prop.exitSuite,
        payouts: signedPayouts,
        refund: signedRefund,
      };
    }

    // Attach verified 2-party signed Contract Manifest (from pre-finalize or finalize response)
    if (preSignedManifest) {
      pos.disputeManifest = preSignedManifest;
    } else if (pos.disputeManifest?.lp_manifest_sig_hex) {
      const mHash = computeDisputeManifestHash(pos.disputeManifest);
      const lpOk = schnorr.verify(
        hex.decode(pos.disputeManifest.lp_manifest_sig_hex),
        mHash,
        hex.decode(pos.disputeManifest.lp_pubkey_hex)
      );
      if (!lpOk) throw new Error("LP dispute manifest signature invalid! Refusing position.");
      pos.disputeManifest = {
        ...pos.disputeManifest,
        user_manifest_sig_hex: hex.encode(schnorrSign(this.userKey, mHash)),
      };
    }

    const map = loadPositions();
    map[pos.positionId] = pos;
    savePositions(map);
    if (pos.status !== "open") return pos; // no coin yet: nothing to cache or to watch
    this.cachePositionUnroll(pos).catch(() => {});

    // Automatically register keyless Watchtower package via NIP-17 if configured in Settings
    const wtPub = getWatchtowerPubkey();
    if (wtPub) {
      // in the background: the contract is open, and the app sends it again later when this fails
      this.registerWithWatchtower(pos.positionId, wtPub).catch(() => {});
    }
    return pos;
  }

  /**
   * Strict open: the user's coin and the LP's coin go into one Arkade batch intent, and the
   * contract coin is born in the batch. Nothing is signed away before the LP's signed papers for
   * the new coin are checked, and the batch makes the open all-or-nothing, so neither the LP nor
   * the operator, nor both together, can keep this wallet's coin without the contract.
   */
  async _openStrict(held, { getQ, getQuote, t, lpName, cur, posSide, opts, status }) {
    const info = await this.arkProvider.getInfo();
    let q = getQ();
    const pickStarted = Date.now();
    // the coin that costs the least fee (one free to renew costs none); else wait or combine
    const free = (await this.ownVtxos()).filter((c) => isLiveCoin(c) && !this._coins.isReserved(c));
    let userVtxo = pickStrictUserCoin(info, free, q.userCollateralSats, q.lpCollateralSats);
    if (userVtxo) this._coins.reserve(userVtxo);
    else userVtxo = await this._pickOpenCoin(strictOpenNeed(info, q.userCollateralSats, q.lpCollateralSats), status);
    held.push(userVtxo);
    if (Date.now() - pickStarted > 20_000) {
      await getQuote("Getting a new quote from the LP…");
      q = getQ();
    }
    const notional = Number(q.notional ?? q.notionalUsd);
    const defaultLeafScript = this.userArkScript.forfeit()[1].slice(0, -1);
    const userRecord = {
      txid: String(userVtxo.txid).toLowerCase(),
      vout: Number(userVtxo.vout),
      value: Number(userVtxo.value),
      tapTreeHex: hex.encode(this.userArkScript.encode()),
      leafScriptHex: hex.encode(defaultLeafScript),
    };
    const userChangeScriptHex = hex.encode(this.userArkScript.pkScript);
    const treeKey = await newTreeKey();
    status("Asking the LP for a contract in the next Arkade batch…");
    const prop = await this.callLp(t, "open/strict/propose", {
      quoteId: q.quoteId,
      userPubHex: this.userKey.pubHex,
      manifestVersion: 4,
      maxManifestVersion: MAX_MANIFEST_VERSION,
      watchtowerPubHex: getWatchtowerPubkey() || undefined,
      watchtowerBackupPubs: getWatchtowerBackups(),
      userTreeKeyHex: treeKey.pubHex,
      userInput: userRecord,
      userChangeScriptHex,
    });
    status("Checking the LP's contract and the batch it proposes…");

    // Rebuild the contract from our own key and the quoted oracles; nothing the LP sends is trusted
    const lpPubHex = String(prop.lpPubHex || "").toLowerCase();
    const manifestVer = Number(prop.disputeManifest?.manifest_version || 4);
    if (q.manifestV7 && manifestVer < 7) throw new Error("LP proposed an older manifest than its quote — refusing to sign");
    this._checkLockAgreed(q, prop.disputeManifest);
    const { contractScript, settleClosure, exitClosure, disputeClosure } = this._buildContract(
      this.userKey.pubXOnly,
      hex.decode(lpPubHex),
      q.oracleQuorum,
      {
        offchainDisputeV5: manifestVer >= 5,
        blindOracleV6: manifestVer >= 6,
        manifestV7: manifestVer >= 7,
        longLock: this._longLock(prop.disputeManifest, posSide, lpPubHex),
      }
    );
    if (!disputeClosure) throw new Error("A strict open needs a contract with dispute leaves");
    const contractPkHex = hex.encode(contractScript.pkScript);
    for (const [what, got, want] of [
      ["contract", prop.contractPkScriptHex, contractPkHex],
      ["contract tree", prop.contractTapTreeHex, hex.encode(contractScript.encode())],
      ["settle script", prop.settleScriptHex, hex.encode(settleClosure.script)],
      ["exit script", prop.exitScriptHex, hex.encode(exitClosure.script)],
    ]) {
      if (String(got || "").toLowerCase() !== want) throw new Error(`LP proposal has the wrong ${what} — refusing to sign`);
    }
    const lpTreeKey = String(prop.lpTreeKeyHex || "").toLowerCase();
    if (!/^0[23][0-9a-f]{64}$/.test(lpTreeKey) || lpTreeKey === treeKey.pubHex) throw new Error("LP sent a bad batch key");
    const nowSecs = Math.floor(Date.now() / 1000);
    if (!(Number(prop.expireAt) > nowSecs && Number(prop.expireAt) <= nowSecs + RENEW_INTENT_SECS + MAX_CLOCK_SKEW_SECS)) {
      throw new Error("LP sent a bad expiry time");
    }
    if (Math.abs(Number(prop.openedAt) - nowSecs) > MAX_CLOCK_SKEW_SECS) throw new Error("LP sent a bad opening time");
    const li = prop.lpInput || {};
    const seen = await this.indexerProvider.getVtxos({
      outpoints: [
        { txid: userRecord.txid, vout: userRecord.vout },
        { txid: String(li.txid || "").toLowerCase(), vout: Number(li.vout) },
      ],
    });
    const find = (txid, vout) =>
      (seen?.vtxos || []).find((v) => v.txid === String(txid).toLowerCase() && Number(v.vout) === Number(vout));
    const userCoin = find(userRecord.txid, userRecord.vout);
    if (!userCoin) throw new Error("Arkade does not report your coin; try again in a minute");
    const plan = checkStrictOpenProposal(prop, {
      info,
      userCoin,
      lpCoinSeen: find(li.txid, li.vout),
      userPubXOnly: this.userKey.pubXOnly,
      userCollateralSats: q.userCollateralSats,
      lpCollateralSats: q.lpCollateralSats,
      contractScriptHex: contractPkHex,
      userChangeScriptHex,
    });
    const leafHashesHex = disputeClosure.leafHashesHex;
    const cosigners = [treeKey.pubHex, lpTreeKey];
    const inputs = [userRecord, li];
    const intent = buildBatchIntent({ inputs, outputs: plan.outputs, cosigners, expireAt: prop.expireAt, feeSats: plan.feeSats });
    const userDeleteSigs = signScriptInputs(intent.deleteProof, this.userKey);

    let resolveId;
    let rejectId;
    const intentId = new Promise((resolve, reject) => ([resolveId, rejectId] = [resolve, reject]));
    intentId.catch(() => {});
    const abort = new AbortController();
    let papers = null; // the new coin's papers, checked and signed by this wallet
    let pendingPos = null;
    let handedOver = false;
    const done = followBatch({
      arkProvider: this.arkProvider,
      info,
      inputs,
      treeKey,
      cosigners,
      intentId,
      confirm: true, // a wallet that is gone by now keeps its coin out of the batch
      abort,
      outputs: plan.outputs,
      onCoin: async (outpoint, _all, coinExpiresAt) => {
        status(`In the batch: checking and signing the new contract… ${KEEP_OPEN_TEXT}`);
        const txid = outpoint.split(":")[0];
        const got = await this.callLp(t, "open/strict/coin", { openId: prop.openId, outpoint });
        papers = this._checkStrictPapers(got, { prop, q, txid, cur, posSide, notional, lpPubHex, leafHashesHex, manifestVer, coinExpiresAt });
        pendingPos = buildPendingPosition({
          prop: { ...prop, positionId: prop.positionId, disputeManifest: papers.disputeManifest, exitSuite: papers.exitSuite },
          quote: q,
          arkTxId: txid,
          userPubHex: this.userKey.pubHex,
          target: t,
          lpName: lpName || q.lpName || "LP",
          preSignedManifest: papers.disputeManifest,
        });
        // while it is unspent the batch did not take it, and the record may be dropped
        pendingPos.inputOutpoint = { txid: userRecord.txid, vout: userRecord.vout };
        pendingPos.openMode = "strict";
        pendingPos.disputeManifest = papers.disputeManifest;
        pendingPos.exitSuite = papers.exitSuite;
        pendingPos.autoRoll = (opts.autoRoll ?? autoRollNewPositions()) && !q.longLock;
        pendingPos.autoCover = (opts.autoCover ?? autoCoverNewPositions()) && pendingPos.side !== "long";
        pendingPos.renewLeftPct = pendingPos.side !== "long" ? opts.renewLeftPct ?? renewLeftNewPositions() : 0;
        if (opts.fiatSendTag) pendingPos.fiatSendTag = opts.fiatSendTag;
      },
      onForfeit: async (forfeits) => {
        // kept before this wallet's coin is signed away, so a closed tab cannot lose the contract
        const map = loadPositions();
        map[pendingPos.positionId] = pendingPos;
        savePositions(map);
        handedOver = true;
        status(`Signing your coin over to the contract, then waiting for the batch to finish… ${KEEP_OPEN_TEXT}`);
        await this.callLp(t, "open/strict/forfeit", {
          openId: prop.openId,
          userForfeitSigs: signScriptInputs(forfeits[0], this.userKey),
          userManifestSigHex: papers.disputeManifest.user_manifest_sig_hex,
          userRefundSigHex: papers.exitSuite?.refund?.user_sig || undefined,
        });
      },
    });
    done.catch(() => {});
    let start = null;
    try {
      status(`Waiting for the next Arkade batch (about a minute). ${KEEP_OPEN_TEXT}`);
      start = await this.callLp(t, "open/strict/start", {
        openId: prop.openId,
        userProofSigs: signScriptInputs(intent.proof, this.userKey),
        userDeleteSigs,
      });
      resolveId(start.intentId);
      await done;
    } catch (err) {
      rejectId(err);
      abort.abort();
      if (start) {
        // free this wallet's coin, in case the LP does not
        try {
          attachSigs(intent.deleteProof, this.userKey.pubXOnly, userDeleteSigs, "user");
          attachSigs(intent.deleteProof, hex.decode(lpPubHex), start.lpDeleteSigs, "LP");
          await withdrawIntent(this.arkProvider, intent);
        } catch {}
      }
      if (!handedOver) throw err;
      // the batch may have finished all the same
      for (const waitMs of [0, 3_000, 8_000]) {
        await new Promise((res) => setTimeout(res, waitMs));
        if (await this._outpointExists(pendingPos.vtxoTxid, 0).catch(() => false)) {
          return this._afterStrictOpen(pendingPos, t, q, lpName);
        }
      }
      throw err;
    }
    return this._afterStrictOpen(pendingPos, t, q, lpName);
  }

  /** The LP's papers for a strictly opened coin, checked against the quote; signed by this wallet. */
  _checkStrictPapers(got, { prop, q, txid, cur, posSide, notional, lpPubHex, leafHashesHex, manifestVer, coinExpiresAt }) {
    if (got?.positionId !== prop.positionId) throw new Error("LP sent papers of another position — refusing to sign");
    const manifest = got.disputeManifest;
    // the version the contract was built for: an older one would skip the newer checks
    if (Number(manifest?.manifest_version) !== Number(manifestVer)) {
      throw new Error("LP sent a manifest of another version than proposed — refusing to sign");
    }
    checkManifest(manifest, {
      contractId: prop.positionId,
      outpoint: `${txid}:0`,
      currency: cur,
      side: posSide,
      totalSats: q.totalCollateralSats,
      notional,
      fundingBps: q.fundingRateBpsPerDay,
      userPubHex: this.userKey.pubHex,
      lpPubHex,
      pkScriptHex: prop.contractPkScriptHex,
      leafHashesHex,
      nowSecs: Number(prop.openedAt),
      termSecs: Number(q.termSecs || 86_400),
      ...this._manifestVersionExpected(lpPubHex, manifest, q.oracleQuorum, coinExpiresAt),
      ...quoteFeesExpected(q, manifest),
    });
    const endsAt = Number(manifest?.ends_at || Number(prop.openedAt) + Number(q.termSecs || 86_400));
    const refundLock = computeRefundLockTime({ endsAt, watchtowerStartAt: manifest?.watchtower_start_at });
    const suite = got.exitSuite;
    this._checkExitSuite(suite, {
      txid,
      totalSats: q.totalCollateralSats,
      lpPubHex,
      lean: true,
      notional,
      spotPrice: Number(q.spotPrice ?? q.spotUsd),
      side: posSide,
      carriedInterest: 0,
      fundingBps: Number(q.fundingRateBpsPerDay ?? 0),
      termSecs: Number(q.termSecs || 86_400),
      disputeDelaySecs: lastDisputeDelaySecs(manifest, this.exitDelaySecs),
      minLockTime: refundLock - MAX_CLOCK_SKEW_SECS,
      maxLockTime: refundLock + MAX_CLOCK_SKEW_SECS,
      exitReserveSats: Number(manifest?.exit_reserve_sats ?? q.exitReserveSats ?? 0),
      contractPkScriptHex: prop.contractPkScriptHex,
      exitScriptHex: prop.exitScriptHex,
    });
    if (!suite?.refund?.tx_hex) throw new Error("LP sent no refund transaction — refusing to sign");
    const refHash = exitTxSighash(
      suite.refund.tx_hex,
      hex.decode(prop.contractPkScriptHex),
      q.totalCollateralSats,
      hex.decode(prop.exitScriptHex)
    );
    return {
      disputeManifest: {
        ...manifest,
        user_manifest_sig_hex: hex.encode(schnorrSign(this.userKey, computeDisputeManifestHash(manifest))),
      },
      exitSuite: { ...suite, payouts: [], refund: { ...suite.refund, user_sig: hex.encode(schnorrSign(this.userKey, refHash)) } },
    };
  }

  /** A strictly opened position is in the batch: keep it as open and tell the watchtower. */
  async _afterStrictOpen(pendingPos, t, q, lpName) {
    const { pendingSince, inputOutpoint, awaitingFinalize, ...agreed } = pendingPos;
    const pos = {
      ...agreed,
      status: "open",
      lpUrl: t.url || "",
      lpPubkey: t.pubkey || q.lpPubkey || pendingPos.lpPubHex || null,
      lpName: lpName || t.lpName || q.lpName || "LP",
      lpTransport: !t.url || t.preferNip17 ? "nostr-nip17" : "http",
      p2p: false,
    };
    const map = loadPositions();
    map[pos.positionId] = pos;
    savePositions(map);
    this.cachePositionUnroll(pos).catch(() => {});
    const wtPub = getWatchtowerPubkey();
    if (wtPub) {
      // in the background: the contract is open, and the app sends it again later when this fails
      this.registerWithWatchtower(pos.positionId, wtPub).catch(() => {});
    }
    return pos;
  }

  /**
   * The contract between a user and an LP (or P2P maker), from their keys and the oracles. Unlocking
   * it onchain takes two of three: the user, the LP, a majority of the oracles.
   */
  _manifestArkExpected(lpPubHex) {
    const lpArk = new DefaultVtxo.Script({
      pubKey: hex.decode(String(lpPubHex || "").toLowerCase()),
      serverPubKey: this.serverXOnly,
      csvTimelock: { type: "seconds", value: this.exitDelaySecs },
    });
    return {
      userArkScriptHex: hex.encode(this.userArkScript.pkScript),
      lpArkScriptHex: hex.encode(lpArk.pkScript),
      arkServerPubkeyHex: hex.encode(this.serverXOnly),
    };
  }

  /**
   * `coinExpiresAt`: when the batch of the manifest's coin expires, as this wallet sees it.
   * `makerWatchtower`: the watchtower of the other user, when the counterparty is one.
   */
  _manifestVersionExpected(lpPubHex, manifest, quorum, coinExpiresAt = null, makerWatchtower = null) {
    const ver = Number(manifest?.manifest_version || 4);
    if (ver < 5) return {};
    return {
      version: ver,
      ...this._manifestArkExpected(lpPubHex),
      ...(ver >= 6
        ? {
            // not the LP's choice: a long slot would delay every exit through the oracles
            slotIntervalSecs: DEFAULT_BLIND_SLOT_SECS,
            oracleQuorumThreshold: Number(quorum?.threshold),
            oraclePubkeysHex: (quorum?.oracles || []).map((o) => o.pubkey),
            ...(Number(manifest?.early_exit_fee_bps || 0) <= 100
              ? {}
              : { earlyExitFeeBps: 100 }),
          }
        : {}),
      ...(ver >= 7
        ? {
            openingFeeBps: Number(manifest?.opening_fee_bps || 0),
            feePayerRole: String(manifest?.fee_payer_role || "user").toLowerCase(),
            exitReserveSats: Number(manifest?.exit_reserve_sats || 0),
            oracleFeeSats: Number(manifest?.oracle_fee_sats || 0),
            wipeoutThresholdBps: Number(manifest?.wipeout_threshold_bps ?? 1000),
          }
        : {}),
      ...(ver >= 8
        ? {
            watchtowerPubHex: getWatchtowerPubkey() || null,
            watchtowerBackupPubs: p2pBackupWatchtowers(getWatchtowerPubkey(), getWatchtowerBackups(), makerWatchtower),
            coinExpiresAt,
          }
        : {}),
      // v9: `checkManifest` works out the delay itself; a renewal passes the one it agreed to
      ...(ver >= 9 ? { exitDelaySecs: Number(this.exitDelaySecs) } : {}),
    };
  }

  /** The lock of a v9 contract from the LP's manifest, for the keys and side this wallet knows itself. */
  _longLock(manifest, side, lpPubHex) {
    return longLockOf(manifest && { ...manifest, side, user_pubkey_hex: this.userKey.pubHex, lp_pubkey_hex: lpPubHex });
  }

  /**
   * The long side of every contract this wallet makes is locked until the end of its term, also when
   * the long is this user (see NO_LOCK_TEXT).
   */
  _refuseUnlocked(longLock, why = NO_LOCK_TEXT) {
    if (longLock !== true) throw new Error(why);
  }

  /**
   * The contract locks the long side, as its quote says. Such a term lasts longer
   * than a coin on Arkade. When the LP does not renew it, only the user's own watchtower still
   * brings it onchain while the app is closed, so the contract must pay one.
   */
  _checkLockAgreed(q, manifest) {
    if (Boolean(q.longLock) !== Number(manifest?.manifest_version || 4) >= 9) {
      throw new Error(`LP contract ${q.longLock ? "does not lock" : "locks"} the long side, unlike its quote — refusing to sign`);
    }
    this._refuseUnlocked(q.longLock);
    if (q.longLock) this._checkLockedBounty(manifest);
  }

  /** A term of weeks needs the user's own watchtower, paid enough to accept it. */
  _checkLockedBounty(manifest) {
    if (!(Number(manifest.watchtower_bounty_sats) >= WATCHTOWER_MIN_BOUNTY_SATS)) {
      throw new Error(
        getWatchtowerPubkey()
          ? "This contract does not pay a watchtower enough for a locked term — refusing to sign"
          : "A term that locks the long side needs a watchtower: set one in Settings first"
      );
    }
  }

  /** Throws while this wallet's long is locked: no way out exists before the end of its term. */
  _refuseWhileLocked(pos) {
    const until = lockedUntil(pos?.disputeManifest, this.userKey.pubHex);
    if (until) throw new Error(`This long is locked until ${new Date(until * 1000).toLocaleString()}; it can be closed after that`);
  }

  /** When a contract coin made offchain from `outpoints` expires; null when Arkade does not say. */
  async _expiryOf(outpoints) {
    const r = await this.indexerProvider.getVtxos({ outpoints }).catch(() => null);
    const find = (o) => (r?.vtxos || []).find((v) => v.txid === o.txid && Number(v.vout) === Number(o.vout));
    return firstExpiry(outpoints.map(find));
  }

  _buildContract(
    userPubXOnly,
    lpPubXOnly,
    quorum,
    { offchainDisputeV5 = false, blindOracleV6 = false, manifestV7 = false, longLock = null } = {}
  ) {
    return buildContractScript({
      userPubXOnly,
      lpPubXOnly,
      quorum,
      serverXOnly: this.serverXOnly,
      exitDelaySecs: this.exitDelaySecs,
      offchainDisputeV5,
      blindOracleV6,
      manifestV7,
      longLock,
    });
  }

  /**
   * Look for contract coins of this wallet that no local or Nostr-restored position knows:
   * rebuild the contract scripts for every counterparty and quorum in `counterparties` /
   * `quorums` and ask the indexer (or Esplora when Arkade is offline). Found coins are stored
   * apart from the positions, since their terms are unknown. See position-scan.js.
   */
  async scanLostPositions({ counterparties = [], quorums = [] } = {}) {
    if (!this.userKey?.pubHex || !this.serverXOnly) throw new Error("Wallet is not initialized yet");
    const base = {
      myPubHex: this.userKey.pubHex,
      quorums,
      exitDelaySecs: Number(this.exitDelaySecs),
    };
    // contracts under a key Arkade had before count too
    const serverKeys = [this.serverXOnly, ...deprecatedServerXOnlyKeys(this.info)];
    const candidatesOf = (list) =>
      new Map(serverKeys.flatMap((k) => [...buildScanCandidates({ ...base, serverXOnlyHex: hex.encode(k), counterparties: list })]));
    const candidates = candidatesOf(counterparties);
    const positions = Object.values(loadPositions());
    const knownOutpoints = new Set(
      positions.filter((p) => p?.vtxoTxid).map((p) => `${p.vtxoTxid}:${Number(p.vtxoVout || 0)}`)
    );
    const esploraUrl = this.esploraUrl || getEsploraUrl();
    const res = await scanForContractCoins({
      indexer: this.indexerProvider,
      esploraGet: async (path) => {
        const r = await fetch(`${esploraUrl}${path}`);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      },
      arkOnline: this.arkOnline !== false,
      ownScriptsHex: serverKeys.map((k) => hex.encode(this._ownArkScript(k).pkScript)),
      candidates,
      // keys read from this wallet's funding txs: counterparties the offer book no longer shows
      candidatesForKeys: (keys) => candidatesOf(keys.map((pubkey) => ({ pubkey, kind: "found" }))),
      knownOutpoints,
    });
    const storage = typeof localStorage !== "undefined" ? localStorage : null;
    const scannedAt = Date.now();
    const kept = pruneFoundContracts(loadFoundContracts(storage, this.userKey.pubHex), knownOutpoints).filter(
      (f) => !res.found.some((n) => n.outpoint === f.outpoint)
    );
    const list = [...res.found.map((f) => ({ ...f, scannedAt })), ...kept];
    saveFoundContracts(storage, this.userKey.pubHex, list);
    return { ...res, candidates: res.candidates.size, list };
  }

  /** Found contract coins from the last scan that are still not a known position. */
  getFoundContracts() {
    const storage = typeof localStorage !== "undefined" ? localStorage : null;
    const known = new Set(
      Object.values(loadPositions())
        .filter((p) => p?.vtxoTxid)
        .map((p) => `${p.vtxoTxid}:${Number(p.vtxoVout || 0)}`)
    );
    return pruneFoundContracts(loadFoundContracts(storage, this.userKey?.pubHex || ""), known);
  }

  /** `fn()` returns the oracles the user trusts: the p2pFiat list plus their own. */
  setApprovedOracles(fn) {
    this._approvedOracles = fn;
  }

  /** `fn(position)` returns an independent BTC price, used to check what an LP proposes. */
  setSpotGuard(fn) {
    this._spotGuard = fn;
  }

  async _independentSpot(pos, expectedSpot = 0) {
    if (Number(expectedSpot) > 0) return Number(expectedSpot);
    return Number((await this._spotGuard?.(pos)) || 0);
  }

  /**
   * The refund pays its bounty only to this wallet's watchtower and the backups it chose (or none,
   * from an LP that does not know backups yet); without a watchtower, to the LP's key. The spec in
   * the suite, which the watchtowers get, must describe that same output.
   */
  _checkRefundBounty(suite, lpPubHex, makerWatchtower = null) {
    const tx = btc.Transaction.fromRaw(hex.decode(String(suite.refund.tx_hex).toLowerCase()), {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
      disableScriptCheck: true,
    });
    if (tx.outputsLength < 3) return; // no bounty
    const primary = (getWatchtowerPubkey() || String(lpPubHex || "")).toLowerCase();
    const backups = getWatchtowerPubkey() ? p2pBackupWatchtowers(primary, getWatchtowerBackups(primary), makerWatchtower) : [];
    const got = hex.encode(tx.getOutput(2).script);
    if (!acceptedBountyScripts(primary, backups).includes(got)) {
      throw new Error("LP refund pays its bounty to watchtowers this wallet did not choose — refusing to sign");
    }
    const spec = suite.bounty;
    const ok =
      spec &&
      bountyScriptOf(spec).pkScriptHex === got &&
      String(spec.primary_pubkey).toLowerCase() === primary &&
      Number(spec.vout) === 2 &&
      BigInt(spec.amount_sats) === BigInt(tx.getOutput(2).amount);
    if (!ok) {
      throw new Error("LP sent a bounty spec that does not match its refund — refusing to sign");
    }
  }

  /** Nothing in the exit suite is signed unseen: only the last-price post-term refund, verified end-to-end. */
  _checkExitSuite(
    suite,
    {
      txid,
      totalSats,
      lpPubHex,
      makerWatchtower = null, // the other user's, when the counterparty is one
      lean,
      notional = 0,
      spotPrice = 0,
      side = "short",
      carriedInterest = 0,
      fundingBps = 0,
      termSecs = 0,
      exitReserveSats = 0,
      disputeDelaySecs = this.exitDelaySecs, // v9: `lastDisputeDelaySecs`
      minLockTime,
      maxLockTime,
      contractPkScriptHex = "",
      exitScriptHex = "",
    }
  ) {
    if (!suite) return;
    if (lean && suite.payouts?.length) throw new Error("LP sent unexpected payout transactions — refusing to sign");
    if (!suite.refund?.tx_hex) return;
    this._checkRefundBounty(suite, lpPubHex, makerWatchtower);
    const defaultMinLock = Math.floor(Date.now() / 1000) + 7 * 86_400 - MAX_CLOCK_SKEW_SECS;
    checkRefundTx(suite.refund.tx_hex, {
      outpoint: `${txid}:0`,
      totalSats,
      maxBountySats: bountyForCollateral(totalSats),
      userPubHex: this.userKey.pubHex,
      lpPubHex,
      exitDelaySecs: disputeDelaySecs,
      minLockTime: minLockTime ?? defaultMinLock,
      ...(maxLockTime != null ? { maxLockTime } : {}),
      ...(exitReserveSats ? { exitReserveSats } : {}),
      ...(notional > 0 && spotPrice > 0
        ? { notional, spotPrice, side, carriedInterest, fundingBps, termSecs }
        : {}),
      ...(suite.refund.lp_sig && contractPkScriptHex && exitScriptHex
        ? { lpSigHex: suite.refund.lp_sig, contractPkScriptHex, exitScriptHex }
        : {}),
    });
  }

  async prepareRoll(
    positionId,
    { expectedSpot = 0, maxSpotDriftPct = SETTLE_MAX_DRIFT_PCT, relays = [], auto = false, topUp = false, minRateBps = null, termSecs: newTermSecs = null } = {}
  ) {
    const map = loadPositions();
    const pos = map[positionId];
    if (!pos) throw new Error("Unknown position");
    if (pos.status !== "open") throw new Error(`Position is ${pos.status}`);
    if (hasLegacyDisputeLeaf(pos)) throw new Error(LEGACY_POSITION_TEXT);
    if (contractKeyState(pos) === "closed") throw new Error(KEY_CLOSED_TEXT);
    if (longLockOf(pos.disputeManifest)) throw new Error(LOCKED_NO_ROLL_TEXT);
    this._refuseUnlocked(false, UNLOCKED_NO_ROLL_TEXT);
    const target = {
      url: pos.lpUrl || (pos.lpTransport === "nostr-nip17" ? "" : getLpUrl()),
      pubkey: pos.lpPubkey || pos.lpPubHex || null,
      preferNip17: pos.lpTransport === "nostr-nip17",
      // LP's advertised NIP-17 relays (from its order-book offer), so a roll still reaches an LP
      // that listens on relays other than this wallet's defaults.
      relays: Array.isArray(relays) ? relays : [],
    };

    await this._assertNoHalfDoneStep(positionId);
    // Fetch independent spot and the LP's roll proposal in parallel before locking the queue
    const termSecs = Number(newTermSecs || pos.termSecs || 86_400);
    let proposedAt = 0;
    const [liveSpot, prop] = await Promise.all([
      this._independentSpot(pos, expectedSpot),
      this.callLp(target, "roll/propose", {
        positionId,
        termSecs,
        manifestVersion: 4,
        maxManifestVersion: MAX_MANIFEST_VERSION,
        watchtowerPubHex: getWatchtowerPubkey() || undefined,
        watchtowerBackupPubs: getWatchtowerBackups(),
        ...(topUp ? { topUp: true } : {}),
      }).then((r) => {
        proposedAt = Date.now();
        return r;
      }),
    ]);
    checkSpotDrift("roll", prop.rollSpotUsd, liveSpot, maxSpotDriftPct);
    const arkTx = Transaction.fromPSBT(base64.decode(prop.arkTxB64));
    const ck = Transaction.fromPSBT(base64.decode(prop.ckB64));
    // an LP that does not know top-ups answers with a plain roll
    if (topUp && !prop.lpCkB64) throw new Error("This LP cannot add its side in one transaction");
    if (topUp && prop.userSignsLast !== true) throw new Error("This LP wants the last signature of a renewal in one transaction itself: that is not safe");
    const lpCk = topUp ? Transaction.fromPSBT(base64.decode(prop.lpCkB64)) : null;
    const contractCoin = { txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) };
    const [, lpCoin] = checkSpends(arkTx, [{ ck, ...contractCoin }, ...(lpCk ? [{ ck: lpCk }] : [])]);
    if (lpCk) {
      const lpPub = pos.lpPubHex || pos.lpPubkey;
      checkLpCoinSigners({ lpCk, arkTx, lpPubHex: lpPub, serverXOnly: this.serverXOnly, deprecatedServerPubkeys: deprecatedServerXOnlyKeys(this.info) });
    }
    const settleScript = hex.decode(pos.settleScriptHex);
    const settleLeafHash = tapLeafHash(settleScript);
    const contractPkScript = hex.decode(pos.contractPkScriptHex);

    // The contract of the new term, built here from our own key and the same oracles: an older
    // contract moves to one that the oracles alone cannot spend
    const lpPubHex = String(pos.lpPubHex || pos.lpPubkey || "").toLowerCase();
    const rollManifestVer = Number(prop.disputeManifest?.manifest_version || 4);
    const isV7 = rollManifestVer >= 7;
    const isV6 = rollManifestVer >= 6;
    const isV5 = rollManifestVer >= 5;
    const next = this._buildContract(this.userKey.pubXOnly, hex.decode(lpPubHex), pos.oracleQuorum, {
      offchainDisputeV5: isV5,
      blindOracleV6: isV6,
      manifestV7: isV7,
    });
    if (!next.disputeClosure) throw new Error("This contract has no oracles; close it and lock again");
    const newPkScriptHex = hex.encode(next.contractScript.pkScript);
    if (
      hex.encode(arkTx.getOutput(0).script) !== newPkScriptHex ||
      arkTx.getOutput(0).amount !== BigInt(prop.newTotalCollateralSats)
    ) {
      throw new Error("LP roll proposal output 0 mismatch! Refusing to sign.");
    }
    const expectedSurplus = BigInt(Math.max(0, Math.floor(Number(prop.userSurplusSats || 0))));
    if (expectedSurplus > 0n) {
      const out1 = arkTx.outputsLength > 1 ? arkTx.getOutput(1) : null;
      if (
        !out1 ||
        hex.encode(out1.script) !== hex.encode(this.userArkScript.pkScript) ||
        out1.amount !== expectedSurplus
      ) {
        throw new Error("LP roll proposal user surplus output mismatch! Refusing to sign.");
      }
    }
    const nowSecs = Math.floor(Date.now() / 1000);
    const newTotalSats = Number(prop.newTotalCollateralSats);
    const rollExitReserve = Number(prop.disputeManifest?.exit_reserve_sats ?? pos.exitReserveSats ?? 0);
    const split = { newTotalSats, userPaidSats: Number(expectedSurplus), nowSecs };
    const checkSplit = topUp ? checkTopUpSplit : checkRollSplit;
    const topUpSats = checkSplit(pos, { spot: prop.rollSpotUsd, ...split, newExitReserveSats: rollExitReserve }) || 0;
    const isLong = pos.side === "long";
    const newRate = isLong ? -Math.abs(Number(prop.fundingRateBpsPerDay)) : Number(prop.fundingRateBpsPerDay);
    const baseRate = rollRateBase(pos, auto);
    // a top-up has the rate that was agreed for it, which can be far below the old one after a crash
    if (!topUp || minRateBps === null) checkRollRate(baseRate, newRate);
    if (minRateBps !== null && !(newRate >= Number(minRateBps))) {
      throw new Error(`LP pays ${newRate} bps/day in the new term, ${minRateBps} was agreed — refusing to sign`);
    }
    const carried = carriedAfterRoll(pos, split);
    // the new coin expires with the first of the coins it is made from
    const needsExpiry = rollManifestVer >= 8 || topUp;
    const coinExpiresAt = needsExpiry ? await this._expiryOf([contractCoin, ...(lpCoin ? [lpCoin] : [])]) : null;
    if (needsExpiry && !coinExpiresAt) throw new Error("Arkade does not say when the coin expires; try again in a minute");
    if (
      topUp &&
      !outlivesTerm({ expiresAt: coinExpiresAt * 1000 }, coinTermSecs({ termSecs }))
    ) {
      throw new Error("The new coin expires on Arkade too soon for a new term; renew it first");
    }
    checkManifest(prop.disputeManifest, {
      contractId: positionId,
      outpoint: `${arkTx.id}:0`,
      currency: pos.currency || "USD",
      side: isLong ? "long" : "short",
      totalSats: newTotalSats,
      notional: manifestNotional(pos.side, pos.notional ?? pos.notionalUsd, carried),
      notionalTolerance: 0.011 + Number(pos.notional ?? pos.notionalUsd) * 0.0005,
      fundingBps: newRate,
      userPubHex: this.userKey.pubHex,
      lpPubHex,
      pkScriptHex: newPkScriptHex,
      leafHashesHex: next.disputeClosure.leafHashesHex,
      nowSecs,
      termSecs,
      ...this._manifestVersionExpected(lpPubHex, prop.disputeManifest, pos.oracleQuorum, coinExpiresAt),
    });
    checkKeptTerms(prop.disputeManifest, onServerKey(pos, hex.encode(this.serverXOnly), this.exitDelaySecs), { roll: true });
    // a click asks first (main.js); an automatic roll has nobody to ask, and a top-up can do without
    const losesBounty = dropsBounty(prop.disputeManifest, pos, { watchtowerPubHex: getWatchtowerPubkey() });
    if (losesBounty && (auto || topUp)) {
      throw new Error(`LP no longer pays your watchtower in the new term — refusing to sign${auto ? " automatically" : ""}`);
    }
    const rollEndsAt = Number(prop.disputeManifest?.ends_at || nowSecs + termSecs);
    const rollRefundLock = computeRefundLockTime({ endsAt: rollEndsAt, watchtowerStartAt: prop.disputeManifest?.watchtower_start_at });
    this._checkExitSuite(prop.exitSuite, {
      txid: arkTx.id,
      totalSats: newTotalSats,
      lpPubHex,
      lean: true,
      notional: Number(pos.notional ?? pos.notionalUsd),
      spotPrice: Number(prop.rollSpotUsd),
      side: pos.side || "short",
      carriedInterest: carried,
      fundingBps: newRate,
      termSecs,
      disputeDelaySecs: lastDisputeDelaySecs(prop.disputeManifest, this.exitDelaySecs),
      minLockTime: rollRefundLock - MAX_CLOCK_SKEW_SECS,
      maxLockTime: rollRefundLock + MAX_CLOCK_SKEW_SECS,
      exitReserveSats: rollExitReserve,
      contractPkScriptHex: newPkScriptHex,
      exitScriptHex: hex.encode(next.exitClosure.script),
    });

    return {
      positionId,
      vtxoTxid: pos.vtxoTxid,
      vtxoVout: Number(pos.vtxoVout || 0),
      target,
      prop,
      arkTx,
      ck,
      lpCk,
      topUpSats,
      settleScript,
      settleLeafHash,
      contractPkScript,
      next,
      newPkScriptHex,
      expectedSurplus,
      nowSecs,
      newTotalSats,
      termSecs,
      newRate,
      baseRate,
      carried,
      auto,
      losesBounty,
      preparedAt: proposedAt,
    };
  }

  async commitRoll(prepared, { onStatus = null, onSafeToClose = null } = {}) {
    const status = (text) => tellApp(onStatus, text);
    const map = loadPositions();
    const pos = map[prepared.positionId];
    assertPreparedRollStillValid(prepared, pos);
    await this._assertNoHalfDoneStep(prepared.positionId);
    if (prepared.prop.checkpointTwoStep !== true) throw new Error(ONE_STEP_TEXT);

    const {
      positionId,
      target,
      prop,
      arkTx,
      ck,
      lpCk,
      topUpSats,
      settleScript,
      settleLeafHash,
      contractPkScript,
      next,
      newPkScriptHex,
      expectedSurplus,
      nowSecs,
      newTotalSats,
      termSecs,
      newRate,
      baseRate,
      carried,
      auto,
    } = prepared;
    const what = lpCk ? "renewal" : "roll";

    const disputeManifest = {
      ...prop.disputeManifest,
      user_manifest_sig_hex: hex.encode(
        schnorrSign(this.userKey, computeDisputeManifestHash(prop.disputeManifest))
      ),
    };

    const ckHash = tapscriptSighash(ck, 0, [contractPkScript], [BigInt(pos.totalCollateralSats)], settleScript);
    const spent = [ck, ...(lpCk ? [lpCk] : [])].map((c) => c.getOutput(0));
    const arkHash = tapscriptSighash(arkTx, 0, spent.map((o) => o.script), spent.map((o) => o.amount), settleScript);
    attachTapscriptSig(arkTx, 0, this.userKey.pubXOnly, settleLeafHash, schnorrSign(this.userKey, arkHash));

    let preSignedRefundSigHex = null;
    if (prop.exitSuite?.refund?.tx_hex) {
      const refHash = exitTxSighash(
        prop.exitSuite.refund.tx_hex,
        hex.decode(newPkScriptHex),
        newTotalSats,
        next.exitClosure.script
      );
      preSignedRefundSigHex = hex.encode(schnorrSign(this.userKey, refHash));
    }

    const partyKeys = [
      String(pos.userPubHex || this.userKey.pubHex).toLowerCase(),
      String(pos.lpPubHex || prop.disputeManifest?.lp_pubkey_hex || pos.lpPubkey || "").toLowerCase(),
    ].filter(Boolean);

    // The record is built from what was checked and signed, not from the LP's reply, before
    // anything is sent: a roll left half done is finished from it. Everything about the previous
    // coin's dispute and watchtower package is void.
    const { pendingDispute, lastDisputeTxHex, disputeBroadcastTxid, checkpointInFlight: _flight, ...kept } = pos;
    const rolled = {
      ...kept,
      contractPkScriptHex: newPkScriptHex,
      contractTapTreeHex: hex.encode(next.contractScript.encode()),
      settleScriptHex: hex.encode(next.settleClosure.script),
      exitScriptHex: hex.encode(next.exitClosure.script),
      disputeScriptHex: next.disputeClosure.scriptHex,
      disputeControlBlockHex: hex.encode(
        btc.TaprootControlBlock.encode(next.contractScript.findLeaf(next.disputeClosure.scriptHex)[0])
      ),
      disputeCsvSequence: next.disputeClosure.csvSequence,
      exitDelaySecs: Number(this.exitDelaySecs),
      prevVtxoTxid: pos.vtxoTxid,
      spentCoins: withSpentCoin(pos, arkTx.id, nowSecs),
      vtxoTxid: arkTx.id,
      vtxoVout: 0,
      openSpotUsd: Number(prop.rollSpotUsd),
      openSpotPrice: Number(prop.rollSpotUsd),
      totalCollateralSats: newTotalSats,
      termSecs,
      fundingRateBpsPerDay: newRate,
      agreedRateBps: auto ? baseRate : newRate,
      lastRolledAt: Number(disputeManifest?.opened_at || nowSecs),
      rollCount: Number(pos.rollCount || 0) + 1,
      lastRollInterestUsd: accruedFiat(pos, nowSecs),
      carriedInterestUsd: carried,
      lastRollUserSurplusSats: Number(expectedSurplus),
      totalPaidInterestSats: Number(pos.totalPaidInterestSats || 0) + Number(expectedSurplus),
      ...(topUpSats ? { lpCollateralSats: Number(pos.lpCollateralSats || 0) + topUpSats } : {}),
      disputeManifest,
    };

    // Co-sign fresh DLC exit payouts + refund tx for the rolled VTXO
    if (prop.exitSuite) {
      const newPkScript = hex.decode(newPkScriptHex);
      const exitScript = hex.decode(rolled.exitScriptHex);
      const oraclePubXOnly = hex.decode(prop.exitSuite.oracle_pubkey);
      const signedPayouts = (prop.exitSuite.payouts || []).map((p) => {
        const sighash = exitTxSighash(p.tx_hex, newPkScript, rolled.totalCollateralSats, exitScript);
        const pointT =
          prop.exitSuite.usesRealKind88Nonces && prop.exitSuite.announcementNoncesHex?.length
            ? computeKormirOutcomePoint(oraclePubXOnly, prop.exitSuite.announcementNoncesHex, p.outcome)
            : deriveOutcomeAdaptorPoint(oraclePubXOnly, prop.exitSuite.oracle_event_id, p.outcome).point;
        return { ...p, user_adaptor_sig: hex.encode(adaptorSign(this.userKey, sighash, pointT)) };
      });
      let signedRefund = prop.exitSuite.refund;
      if (signedRefund) {
        const refHash = exitTxSighash(signedRefund.tx_hex, newPkScript, rolled.totalCollateralSats, exitScript);
        signedRefund = {
          ...signedRefund,
          user_sig: preSignedRefundSigHex || hex.encode(schnorrSign(this.userKey, refHash)),
        };
      }
      rolled.exitSuite = { ...prop.exitSuite, payouts: signedPayouts, refund: signedRefund };
    }

    status(`Signed the ${what}; waiting for Arkade, usually 15 to 25 seconds. ${KEEP_OPEN_TEXT}`);
    const safe = () => tellApp(onSafeToClose, loadPositions()[positionId] || pos);
    // The LP signs for its coin first; this link keeps that coin from being burnt with it
    const { secretHex: linkSecretHex, link } = lpCk ? newLink(this.userKey, ckHash) : {};
    const step1Extras = {
      userManifestSigHex: disputeManifest?.user_manifest_sig_hex,
      userRefundSigHex: preSignedRefundSigHex || undefined,
      ...(link ? { link } : {}),
    };

    // Saved before step 1: if the reply or step 2 is lost, resumeCheckpointInFlight finishes it
    this._setCheckpointInFlight(
      positionId,
      checkpointInFlightRecord({
        kind: "roll",
        method: "roll/finalize",
        target,
        arkTxid: arkTx.id,
        signedArkTxB64: base64.encode(arkTx.toPSBT()),
        ckB64: base64.encode(ck.toPSBT()),
        lpCkB64: lpCk ? prop.lpCkB64 : null,
        linkSecretHex,
        partyKeys,
        agreedSpot: Number(prop.rollSpotUsd),
        step1Extras,
        rolled,
        nowSecs: Math.floor(Date.now() / 1000),
      })
    );
    try {
      await this._twoStepFinalize({
        target,
        method: "roll/finalize",
        idParams: { positionId },
        step1Extras,
        arkTx,
        ck,
        lpCk,
        linkSecretHex,
        ckHash,
        settleLeafHash,
        partyKeys,
        onLastSignature: () => status(`Arkade has signed; sending your last signature to ${lpCk ? "Arkade" : "the LP"}. ${KEEP_OPEN_TEXT}`),
        onCommitted: safe,
      });
    } catch (err) {
      await this._afterTwoStepFailure(positionId, pos, err, what);
    }
    await this._assertWentThrough(arkTx.id, what, { positionId, status });
    const saved = this._saveRolled(rolled);
    if (lpCk) await this._tellLpFinished(target, "roll/finalize", positionId, arkTx.id);
    return saved;
  }

  async rollPosition(positionId, opts = {}) {
    const prepared = await this.prepareRoll(positionId, opts);
    return this.commitRoll(prepared);
  }

  /**
   * Renew the protection in one transaction: a new term (`termSecs`, that of the LP's offer) at the
   * price of now, with the LP filling its side of the contract up again. `prepareMs`: how long the
   * LP may take to answer before
   * anything is signed. Throws when it does not sign along; see `topUpFirst` in renew-cover.js.
   */
  async topUpPosition(positionId, { minRateBps = 0, termSecs = null, relays = [], prepareMs = 20_000, onStatus = null } = {}) {
    tellApp(onStatus, "Asking the other side to renew in one transaction…");
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("the other side did not answer in time")), prepareMs);
    });
    const preparing = this.prepareRoll(positionId, { topUp: true, minRateBps, termSecs, relays });
    preparing.catch(() => {}); // may still fail after the wait is over
    const prepared = await Promise.race([preparing, late]).finally(() => clearTimeout(timer));
    return this.commitRoll(prepared, { onStatus });
  }

  /**
   * Give a position's contract coin 7 new days: the wallet and the LP take it together through an
   * Arkade batch, into the same contract. Nothing else of the position changes. Takes 10 to 60 s;
   * both must stay online. If it fails, the old coin stays as it was.
   */
  async renewPosition(positionId, opts = {}) {
    const progress = { inBatch: false, feeCoin: null };
    this._renewing ??= new Set();
    this._renewing.add(positionId);
    try {
      const pos = loadPositions()[positionId];
      if (isP2pMaker(pos, this.userKey.pubHex)) return await this._askToRenew(positionId, opts, progress);
      for (let attempt = 1; ; attempt++) {
        try {
          return await this._renewPosition(positionId, opts, progress);
        } catch (err) {
          // not confirmed, so it is no failed batch to Arkade: with the other side back, the next one can do
          if (!err?.peerMissed || attempt >= PEER_RENEW_TRIES) throw err;
          tellApp(opts.onStatus, `The other side's app was away for a moment; trying the next batch. ${KEEP_OPEN_TEXT}`);
        }
      }
    } catch (err) {
      err.beforeBatch = !progress.inBatch; // Arkade never saw it
      throw err;
    } finally {
      this._renewing.delete(positionId);
      if (progress.feeCoin) this._coins.release(progress.feeCoin);
    }
  }

  /**
   * The renewal of a position from this user's own order. Its contract has this user in the LP's
   * place, so the other side's app starts the renewal and this one answers it: ask for it, and wait.
   */
  async _askToRenew(positionId, { relays = [], onStatus = null }, progress) {
    const status = (text) => tellApp(onStatus, `${text} ${KEEP_OPEN_TEXT}`);
    const pos = loadPositions()[positionId];
    if (pos?.status !== "open") throw new Error("Not an open position");
    if (pos.onchain) throw new Error("The contract is on Bitcoin: there is nothing to renew any more");
    if (hasLegacyDisputeLeaf(pos)) throw new Error(LEGACY_POSITION_TEXT);
    if (pos.pendingDispute || pos.disputeBroadcastTxid) throw new Error("A forced exit of this position is in progress");
    if (pos.pendingRenew && !(await this._settleRenewal(positionId)).settled) {
      throw new Error("The previous renewal of this position is still being checked; try again in a few minutes");
    }
    const renewed = () => {
      const now = loadPositions()[positionId];
      return now && now.vtxoTxid !== pos.vtxoTxid ? now : null;
    };
    if (renewed()) return renewed(); // it had worked
    const answerer = this._renewAnswerer();
    if (!answerer.busy(positionId)) {
      answerer.forget(positionId);
      status("Asking the other side's app to renew this contract…");
      const target = { url: "", pubkey: pos.lpPubkey, preferNip17: true, relays: Array.isArray(relays) ? relays : [] };
      const r = await this.callLp(target, "renew/wanted", { positionId }, PEER_CALL);
      if (r?.ok !== true) throw new Error(`The other side's app does not renew now: ${String(r?.why || "no reason given").slice(0, 160)}`);
      status("Waiting for the other side's app to start the renewal…");
    }
    const askedAt = Date.now();
    let failedAt = 0;
    for (;;) {
      await new Promise((res) => setTimeout(res, 500));
      if (renewed()) return renewed();
      const now = answerer.stage(positionId);
      if (now?.stage === "running" && !progress.inBatch) {
        progress.inBatch = true;
        status("Waiting for the next Arkade batch (about a minute)…");
      }
      if (now?.stage === "refused") throw new Error(now.why); // by this app itself, before Arkade saw it
      if (now?.stage === "failed") {
        progress.inBatch = true; // it had been started
        failedAt ||= Date.now();
        // signed away already: _afterAnswer finds out for about half a minute how the batch ended
        if (!loadPositions()[positionId]?.pendingRenew || Date.now() - failedAt > 35_000) throw new Error(now.why);
      }
      const waited = Date.now() - askedAt;
      if (!progress.inBatch && waited > RENEW_ASK_MS) throw new Error("The other side's app did not start the renewal");
      if (waited > RENEW_ASK_MS + 2 * RENEW_TIMEOUT_MS) throw new Error("No batch finished in time");
    }
  }

  async _renewPosition(positionId, { relays = [], allowPaid = false, userPays = false, onStatus = null }, progress) {
    // a batch needs this app until its very end, so every step says so
    const status = (text) => tellApp(onStatus, `${text} ${KEEP_OPEN_TEXT}`);
    const pos = loadPositions()[positionId];
    if (!pos || pos.status !== "open") throw new Error("Not an open position");
    if (hasLegacyDisputeLeaf(pos)) throw new Error(LEGACY_POSITION_TEXT);
    if (pos.pendingDispute || pos.disputeBroadcastTxid) throw new Error("A forced exit of this position is in progress");
    const leaves = this._disputeLeavesOf(pos);
    if (leaves.length === 0) throw new Error("This contract cannot be renewed; close it and lock again");
    if (pos.pendingRenew && !(await this._settleRenewal(positionId)).settled) {
      throw new Error("The previous renewal of this position is still being checked; try again in a few minutes");
    }
    if (loadPositions()[positionId]?.vtxoTxid !== pos.vtxoTxid) return loadPositions()[positionId]; // it had worked
    const [info, r] = await Promise.all([
      this.arkProvider.getInfo(),
      this.indexerProvider.getVtxos({ outpoints: [{ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }] }),
    ]);
    const oldCoin = (r?.vtxos || [])[0];
    await this._useServerInfo(info); // the new coin's contract is made with the key Arkade has now
    const keyState = contractKeyState(pos);
    if (keyState === "closed" && !oldCoin?.isSwept) throw new Error(KEY_CLOSED_TEXT);
    const baseFee = estimateRenewIntentFeeSats(info, oldCoin, [], [
      { scriptHex: pos.contractPkScriptHex, amount: Number(pos.totalCollateralSats) },
    ]);
    const blocked = renewBlocked(oldCoin, pos.totalCollateralSats, undefined, { allowPaid, feeSats: baseFee, moving: keyState === "old" });
    if (blocked) throw new Error(`Cannot renew: ${blocked}`);
    const recover = Boolean(oldCoin.isSwept);
    const lpPubHex = String(pos.lpPubHex || pos.lpPubkey || "").toLowerCase();
    const target = {
      url: pos.lpUrl || (pos.lpTransport === "nostr-nip17" ? "" : getLpUrl()),
      pubkey: pos.lpPubkey || pos.lpPubHex || null,
      preferNip17: pos.lpTransport === "nostr-nip17",
      relays: Array.isArray(relays) ? relays : [],
    };

    // Next batch: this wallet anchors a fresh contract coin and pays the fee with a coin of its own
    // (v9: the fee depends on the size of the output, not on its script, which the LP's delay completes)
    let contractOut = { scriptHex: String(pos.contractPkScriptHex).toLowerCase(), amount: Number(pos.totalCollateralSats) };
    const changeScriptHex = hex.encode(this.userArkScript.pkScript);
    let feeRec = null;
    if (userPays && allowPaid && !recover && baseFee > 0) {
      const coins = (await this.ownVtxos()).filter(
        (c) => isLiveCoin(c) && !this._coins.isReserved(c) && !(c.txid === pos.vtxoTxid)
      );
      const pick = pickAnchorFeeCoin(info, oldCoin, coins, contractOut, changeScriptHex);
      if (!pick) throw new Error("No coin of yours covers the Arkade fee for anchoring this contract");
      this._coins.reserve(pick.coin);
      progress.feeCoin = pick.coin;
      feeRec = {
        txid: String(pick.coin.txid).toLowerCase(),
        vout: Number(pick.coin.vout),
        value: Number(pick.coin.value),
        tapTreeHex: hex.encode(this.userArkScript.encode()),
        leafScriptHex: hex.encode(this.userArkScript.forfeit()[1].slice(0, -1)),
      };
    }
    const peer = isP2pPosition(pos);
    const treeKey = await newTreeKey();
    status(`Asking ${isP2pPosition(pos) ? "the other side's app" : "the LP"} to renew this contract…`);
    const prop = await this.callLp(target, "renew/propose", {
      positionId,
      vtxoTxid: pos.vtxoTxid,
      userTreeKeyHex: treeKey.pubHex,
      allowPaid: Boolean(allowPaid),
      ...(keyState === "current" ? {} : { serverKeyHex: hex.encode(this.serverXOnly) }),
      watchtowerPubHex: getWatchtowerPubkey() || undefined,
      watchtowerBackupPubs: getWatchtowerBackups(),
      ...(feeRec ? { userFeeInput: feeRec, userChangeScriptHex: changeScriptHex } : {}),
      ...(progress.missed ? { replaces: progress.missed } : {}), // the try before this one
    }, peer ? PEER_CALL : {});
    if (recover && prop.recover !== true) throw new Error("This LP cannot recover swept contracts yet");
    if (!recover && prop.recover === true) throw new Error("The LP sees another state of the contract coin; try again in a minute");
    const next = this._renewedContract(pos, prop.longExitDelaySecs, lpPubHex);
    const makerWatchtower = isP2pPosition(pos) && longLockOf(pos.disputeManifest) ? prop.makerWatchtowerPubHex : null;
    contractOut = { ...contractOut, scriptHex: next.contractPkScriptHex };
    const lpTreeKey = String(prop.lpTreeKeyHex || "").toLowerCase();
    if (!/^0[23][0-9a-f]{64}$/.test(lpTreeKey) || lpTreeKey === treeKey.pubHex) throw new Error("LP sent a bad batch key");
    const nowSecs = Math.floor(Date.now() / 1000);
    if (!(Number(prop.expireAt) > nowSecs && Number(prop.expireAt) <= nowSecs + RENEW_INTENT_SECS + MAX_CLOCK_SKEW_SECS)) {
      throw new Error("LP sent a bad expiry time");
    }
    let outputs;
    let extraInputs;
    let feeSats;
    if (feeRec) {
      // the fee as this wallet computes it from the coins as the indexer reports them
      if (prop.feePayer?.userPays !== true) throw new Error("The LP did not take your coin for the fee");
      const r2 = await this.indexerProvider.getVtxos({ outpoints: [{ txid: feeRec.txid, vout: feeRec.vout }] });
      const feeCoin = (r2?.vtxos || [])[0];
      if (!feeCoin) throw new Error("Arkade does not report your fee coin; try again in a minute");
      const plan = planUserPaidAnchor(info, oldCoin, feeCoin, contractOut, changeScriptHex);
      if (Number(prop.feePayer.feeSats) !== plan.feeSats) throw new Error("The LP proposed another fee than agreed — refusing to sign");
      ({ outputs, feeSats } = plan);
      extraInputs = [feeRec];
    } else {
      ({ outputs, extraInputs, feeSats } = validateRenewFeePayer(pos, info, oldCoin, prop.feePayer, this.userKey.pubXOnly, {
        allowPaid,
        recover,
        contractScriptHex: next.contractPkScriptHex,
      }));
    }
    const cosigners = [treeKey.pubHex, lpTreeKey];
    const intent = buildRenewIntent(pos, { cosigners, expireAt: prop.expireAt, outputs, extraInputs, feeSats });
    const userDeleteSigs = signScriptInputs(intent.deleteProof, this.userKey);

    let resolveId;
    let rejectId;
    const intentId = new Promise((resolve, reject) => ([resolveId, rejectId] = [resolve, reject]));
    intentId.catch(() => {});
    const abort = new AbortController();
    let renewed = null; // the fields of the new coin, once that is known and checked
    let handedOver = false;
    let confirmed = false;
    const handOver = async (forfeitTx, extraForfeits = []) => {
      // kept before the old coin is signed away, so a closed tab cannot lose the new one
      const map = loadPositions();
      map[positionId] = { ...map[positionId], pendingRenew: { at: Math.floor(Date.now() / 1000), coin: renewed } };
      savePositions(map);
      handedOver = true;
      status(recover ? "Signing the recovery of the contract coin…" : "Signing the old coin over to the new one…");
      await this.callLp(target, "renew/forfeit", {
        renewId: prop.renewId,
        userForfeitSigs: forfeitTx ? signScriptInputs(forfeitTx, this.userKey) : undefined,
        userExtraForfeitSigs: feeRec ? extraForfeits.map((tx) => signScriptInputs(tx, this.userKey)) : undefined,
        userManifestSigHex: renewed.disputeManifest.user_manifest_sig_hex,
        userRefundSigHex: renewed.exitSuite?.refund?.user_sig || undefined,
      }, peer ? PEER_BATCH_CALL : {});
      status("Waiting for Arkade to finish the batch…");
    };
    // the stream must be open before the LP registers the intent
    const done = followRenewBatch({
      arkProvider: this.arkProvider,
      info,
      pos,
      treeKey,
      cosigners,
      intentId,
      confirm: true, // a wallet that is gone by now keeps the contract out of the batch
      // and so does another user's app: a batch that fails for its signature would count with Arkade
      beforeConfirm: async () => {
        if (peer && prop.asksReady) {
          await this.callLp(target, "renew/ready", { renewId: prop.renewId }, PEER_READY_CALL).catch((err) => {
            throw Object.assign(err, { peerMissed: true }); // also when that app was loaded again and forgot it
          });
        }
        confirmed = true;
      },
      abort,
      recover,
      ...(outputs ? { outputs } : {}),
      extraInputs,
      onCoin: async (outpoint, _all, coinExpiresAt) => {
        status("In the batch: checking and signing the new coin…");
        const papers = await this.callLp(target, "renew/coin", { renewId: prop.renewId, outpoint }, peer ? PEER_BATCH_CALL : {});
        renewed = this._renewedCoin(pos, outpoint, papers, { next, lpPubHex, coinExpiresAt, makerWatchtower });
        if (recover) await handOver(null); // before this wallet signs the batch tree
      },
      onForfeit: (tx, _outpoint, extraForfeits) => handOver(tx, extraForfeits),
    });
    done.catch(() => {});
    let start = null;
    try {
      progress.inBatch = true; // the LP may register it even when its answer is lost
      status("Waiting for the next Arkade batch (about a minute)…");
      start = await this.callLp(target, "renew/start", {
        renewId: prop.renewId,
        userProofSigs: signScriptInputs(intent.proof, this.userKey),
        userDeleteSigs,
      }, peer ? PEER_CALL : {});
      resolveId(start.intentId);
      await done;
    } catch (err) {
      rejectId(err);
      abort.abort();
      if (peer && prop.asksReady && !confirmed && (err?.peerMissed || isPeerSilent(err))) {
        err.peerMissed = true;
        progress.missed = prop.renewId;
        progress.inBatch = false; // Arkade never built a batch with it
      }
      if (start) {
        // free the old coin, in case the LP does not
        try {
          attachSigs(intent.deleteProof, this.userKey.pubXOnly, userDeleteSigs, "user");
          attachSigs(intent.deleteProof, hex.decode(lpPubHex), start.lpDeleteSigs, "LP");
          await withdrawIntent(this.arkProvider, intent);
        } catch {}
      }
      if (!handedOver) throw err;
      // the batch may have finished all the same
      status("Checking on Arkade whether the batch went through…");
      for (const waitMs of [0, 3_000, 8_000]) {
        await new Promise((res) => setTimeout(res, waitMs));
        const { settled, position } = await this._settleRenewal(positionId).catch(() => ({})); // look again
        if (settled && position?.vtxoTxid === renewed.vtxoTxid) return this._afterRenewal(positionId);
      }
      throw err;
    }
    this._applyRenewedCoin(positionId, renewed);
    return this._afterRenewal(positionId);
  }

  /**
   * The contract the next coin of `pos` gets, with only the fields that change: the same script,
   * except in v9. There the onchain wait of the long side counts from the coin's making, so the LP
   * proposes what is left of the term (`delaySecs`), and this wallet checks it with its own clock.
   * And except when Arkade has a new key: the contract is made again with that one, as this wallet's
   * own Arkade server names it. `agreed`: the position whose terms the new manifest must keep.
   */
  _renewedContract(pos, delaySecs, lpPubHex) {
    const same = {
      contractPkScriptHex: String(pos.contractPkScriptHex).toLowerCase(),
      exitScriptHex: pos.exitScriptHex,
      leafHashesHex: this._disputeLeavesOf(pos).map((l) => l.leafHashHex),
      fields: {},
      agreed: pos,
    };
    const m = pos.disputeManifest;
    const locked = Boolean(longLockOf(m));
    const moving = contractKeyState(pos) !== "current";
    if (!locked && !moving) return same;
    if (Number(m?.manifest_version) < 7) throw new Error("Arkade has a new key and this older contract cannot move to it; close it and lock again");
    if (locked) {
      checkRenewedDelay(delaySecs, {
        endsAt: Number(m.ends_at),
        exitDelaySecs: Number(this.exitDelaySecs),
        nowSecs: Math.floor(Date.now() / 1000),
      });
    }
    const side = pos.side === "long" ? "long" : "short";
    const longLock = locked ? this._longLock({ ...m, long_exit_delay_secs: Number(delaySecs) }, side, lpPubHex) : null;
    const { contractScript, settleClosure, exitClosure, disputeClosure } = this._buildContract(
      this.userKey.pubXOnly,
      hex.decode(lpPubHex),
      pos.oracleQuorum,
      { offchainDisputeV5: true, blindOracleV6: true, manifestV7: true, longLock }
    );
    const fields = contractFields({ contractScript, settleClosure, exitClosure, disputeClosure }, this.exitDelaySecs);
    return {
      contractPkScriptHex: fields.contractPkScriptHex,
      exitScriptHex: fields.exitScriptHex,
      leafHashesHex: disputeClosure.leafHashesHex,
      ...(locked ? { longExitDelaySecs: Number(delaySecs) } : {}),
      fields,
      agreed: onServerKey(pos, hex.encode(this.serverXOnly), this.exitDelaySecs),
    };
  }

  /** The fields of the renewed coin, after checking what the LP signed for it. `next`: its contract. */
  _renewedCoin(pos, outpoint, papers, { next, lpPubHex, coinExpiresAt = null, makerWatchtower = null }) {
    const isLong = pos.side === "long";
    const txid = outpoint.split(":")[0];
    const notional = Number(pos.notional ?? pos.notionalUsd);
    checkManifest(papers.disputeManifest, {
      contractId: pos.positionId,
      outpoint,
      currency: pos.currency || "USD",
      side: isLong ? "long" : "short",
      totalSats: Number(pos.totalCollateralSats),
      notional: manifestNotional(pos.side, notional, Number(pos.carriedInterestUsd || 0)),
      notionalTolerance: 0.011 + notional * 0.0005,
      fundingBps: Number(pos.fundingRateBpsPerDay ?? (isLong ? -3 : 3)),
      userPubHex: this.userKey.pubHex,
      lpPubHex,
      pkScriptHex: next.contractPkScriptHex,
      leafHashesHex: next.leafHashesHex,
      nowSecs: Number(pos.lastRolledAt || pos.openedAt), // the term goes on
      ...(next.longExitDelaySecs ? { longExitDelaySecs: next.longExitDelaySecs } : {}),
      ...(Number(pos.disputeManifest?.manifest_version) >= 3
        ? { endsAt: Number(pos.disputeManifest.ends_at), version: Number(pos.disputeManifest.manifest_version) }
        : {}),
      ...this._manifestVersionExpected(lpPubHex, pos.disputeManifest, pos.oracleQuorum, coinExpiresAt, makerWatchtower),
    });
    checkKeptTerms(papers.disputeManifest, next.agreed);
    const suite = papers.exitSuite;
    if (pos.exitSuite?.refund && !suite?.refund?.tx_hex) throw new Error("LP sent no refund transaction — refusing to sign");
    const renewOpenedAt = Number(pos.lastRolledAt || pos.openedAt);
    const renewTermSecs = Number(pos.termSecs || 86_400);
    const renewEndsAt =
      Number(pos.disputeManifest?.manifest_version) >= 3 && pos.disputeManifest?.ends_at
        ? Number(pos.disputeManifest.ends_at)
        : renewOpenedAt + renewTermSecs;
    const renewRefundLock = computeRefundLockTime({ endsAt: renewEndsAt, watchtowerStartAt: papers.disputeManifest?.watchtower_start_at });
    this._checkExitSuite(suite, {
      txid,
      totalSats: Number(pos.totalCollateralSats),
      lpPubHex,
      makerWatchtower,
      lean: true,
      notional,
      spotPrice: Number(pos.openSpotUsd ?? pos.openSpotPrice ?? 0),
      side: pos.side || "short",
      carriedInterest: Number(pos.carriedInterestUsd || 0),
      fundingBps: Number(pos.fundingRateBpsPerDay ?? (isLong ? -3 : 3)),
      termSecs: Math.max(0, renewEndsAt - renewOpenedAt),
      disputeDelaySecs: lastDisputeDelaySecs(papers.disputeManifest, this.exitDelaySecs),
      minLockTime: renewRefundLock - MAX_CLOCK_SKEW_SECS,
      maxLockTime: renewRefundLock + MAX_CLOCK_SKEW_SECS,
      exitReserveSats: Number(papers.disputeManifest?.exit_reserve_sats ?? pos.exitReserveSats ?? 0),
      contractPkScriptHex: next.contractPkScriptHex,
      exitScriptHex: next.exitScriptHex,
    });
    let refund = suite?.refund || null;
    if (refund) {
      const hash = exitTxSighash(
        refund.tx_hex,
        hex.decode(next.contractPkScriptHex),
        pos.totalCollateralSats,
        hex.decode(next.exitScriptHex)
      );
      refund = { ...refund, user_sig: hex.encode(schnorrSign(this.userKey, hash)) };
    }
    return {
      prevVtxoTxid: pos.vtxoTxid,
      vtxoTxid: txid,
      vtxoVout: 0,
      ...next.fields,
      disputeManifest: {
        ...papers.disputeManifest,
        user_manifest_sig_hex: hex.encode(
          schnorrSign(this.userKey, computeDisputeManifestHash(papers.disputeManifest))
        ),
      },
      exitSuite: suite ? { ...suite, payouts: [], refund } : null,
      renewedTxid: txid,
      renewedAt: Math.floor(Date.now() / 1000),
      renewCount: Number(pos.renewCount || 0) + 1,
    };
  }

  /** Only the coin is new: whatever else changed meanwhile (an auto-roll setting) is kept. */
  _applyRenewedCoin(positionId, coin) {
    const map = loadPositions();
    const { pendingRenew, pendingDispute, lastDisputeTxHex, disputeBroadcastTxid, l1Exit, autoExit, ...kept } = map[positionId];
    const spentCoins = withSpentCoin(kept, coin.vtxoTxid, Math.floor(Date.now() / 1000));
    map[positionId] = { ...kept, ...coin, spentCoins };
    savePositions(map);
    return map[positionId];
  }

  /** The watchtower's package names the old coin: send the new one. */
  async _afterRenewal(positionId) {
    const wtPub = getWatchtowerPubkey();
    if (wtPub) {
      try {
        await this.registerWithWatchtower(positionId, wtPub);
      } catch {}
    }
    const updated = loadPositions()[positionId];
    this.cachePositionUnroll(updated).catch(() => {});
    return updated;
  }

  /**
   * Find out how a renewal ended whose outcome is unknown. `settled` is true when the record is
   * now right: the new coin exists, or the old one is still there long after the batch.
   */
  async _settleRenewal(positionId) {
    const pos = loadPositions()[positionId];
    const pending = pos?.pendingRenew;
    if (!pending) return { settled: true, position: pos };
    const r = await this.indexerProvider.getVtxos({
      outpoints: [
        { txid: pending.coin.vtxoTxid, vout: 0 },
        { txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) },
      ],
    });
    const coins = r?.vtxos || [];
    if (coins.some((v) => v.txid === pending.coin.vtxoTxid)) {
      return { settled: true, position: this._applyRenewedCoin(positionId, pending.coin) };
    }
    const map = loadPositions();
    const old = coins.find((v) => v.txid === pos.vtxoTxid);
    if (old && !old.isSpent && Date.now() / 1000 - pending.at > 900) {
      delete map[positionId].pendingRenew;
      savePositions(map);
      return { settled: true, position: map[positionId] };
    }
    return { settled: false, position: pos };
  }

  /** Finish renewals interrupted by a closed tab or a lost connection. */
  async settleRenewals() {
    if (this.arkOnline === false) return 0;
    let renewed = 0;
    for (const p of Object.values(loadPositions())) {
      if (p?.pendingPayout) {
        await this._settlePayout(p.positionId).catch(() => {}); // next time
        continue;
      }
      if (!p?.pendingRenew) continue;
      try {
        const { settled, position } = await this._settleRenewal(p.positionId);
        if (settled && position?.vtxoTxid !== p.vtxoTxid) {
          renewed++;
          await this._afterRenewal(p.positionId);
        }
      } catch {} // next time
    }
    return renewed;
  }

  /** True when a swept contract can only be paid out, not recovered as a contract. */
  needsPayout(pos) {
    // a contract from before manifest v7 cannot move to a new Arkade key
    const stuck = contractKeyState(pos) !== "current" && Number(pos.disputeManifest?.manifest_version) < 7;
    return stuck || hasLegacyDisputeLeaf(pos) || this._disputeLeavesOf(pos).length === 0;
  }

  /**
   * Pay out a swept contract through a batch, at the price of now: for contracts that Arkade cannot
   * handle any more. The user's and the LP's share each become an ordinary coin.
   */
  async recoverPayout(positionId, opts = {}) {
    const progress = { inBatch: false };
    try {
      return await this._recoverPayout(positionId, opts, progress);
    } catch (err) {
      err.beforeBatch = !progress.inBatch;
      throw err;
    }
  }

  async _recoverPayout(positionId, { relays = [] }, progress) {
    if (loadPositions()[positionId]?.pendingPayout && !(await this._settlePayout(positionId)).settled) {
      throw new Error("The previous try is still being checked; try again in a few minutes");
    }
    const pos = loadPositions()[positionId];
    if (pos?.status === "closed") return pos; // it had worked
    if (!pos || pos.status !== "open") throw new Error("Not an open position");
    if (pos.pendingRenew) throw new Error("A renewal of this position is still being checked; try again in a few minutes");
    const r = await this.indexerProvider.getVtxos({ outpoints: [{ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }] });
    const coin = (r?.vtxos || [])[0];
    const blocked = renewBlocked(coin, pos.totalCollateralSats);
    if (blocked) throw new Error(`Cannot recover: ${blocked}`);
    if (!coin.isSwept) throw new Error("This contract was not swept");
    const lpPubHex = counterpartyPubHex(pos, this.userKey.pubHex);
    const target = {
      url: pos.lpUrl || (pos.lpTransport === "nostr-nip17" ? "" : getLpUrl()),
      pubkey: pos.lpPubkey || pos.lpPubHex || null,
      preferNip17: pos.lpTransport === "nostr-nip17",
      relays: Array.isArray(relays) ? relays : [],
    };
    const liveSpot = await this._independentSpot(pos);
    const treeKey = await newTreeKey();
    const prop = await this.callLp(target, "recover/propose", { positionId, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: treeKey.pubHex });
    const nowSecs = Math.floor(Date.now() / 1000);
    const total = Number(pos.totalCollateralSats);
    const userSats = Number(prop.userPayoutSats);
    checkSpotDrift("payout", prop.closeSpotUsd, liveSpot);
    if (!Number.isInteger(userSats) || !(userSats > 0 && userSats < total)) throw new Error("LP sent a bad payout — refusing to sign");
    checkClosePayout(pos, { spot: prop.closeSpotUsd, payoutSats: userSats, nowSecs });
    const lpTreeKey = String(prop.lpTreeKeyHex || "").toLowerCase();
    if (!/^0[23][0-9a-f]{64}$/.test(lpTreeKey) || lpTreeKey === treeKey.pubHex) throw new Error("LP sent a bad batch key");
    if (!/^5120[0-9a-f]{64}$/.test(String(prop.lpScriptHex || ""))) throw new Error("LP sent a bad address");
    if (!(Number(prop.expireAt) > nowSecs && Number(prop.expireAt) <= nowSecs + RENEW_INTENT_SECS + MAX_CLOCK_SKEW_SECS)) {
      throw new Error("LP sent a bad expiry time");
    }
    const cosigners = [treeKey.pubHex, lpTreeKey];
    const outputs = [
      { scriptHex: hex.encode(this.userArkScript.pkScript), amount: userSats },
      { scriptHex: prop.lpScriptHex, amount: total - userSats },
    ];
    const intent = buildRenewIntent(pos, { cosigners, expireAt: prop.expireAt, outputs });
    const userDeleteSigs = signScriptInputs(intent.deleteProof, this.userKey);
    let resolveId;
    let rejectId;
    const intentId = new Promise((resolve, reject) => ([resolveId, rejectId] = [resolve, reject]));
    intentId.catch(() => {});
    const abort = new AbortController();
    let pending = null;
    const done = followRenewBatch({
      arkProvider: this.arkProvider,
      info: await this.arkProvider.getInfo(),
      pos,
      treeKey,
      cosigners,
      intentId,
      confirm: true,
      abort,
      recover: true,
      outputs,
      onCoin: (outpoint) => {
        // kept before this wallet signs the batch tree
        pending = {
          at: Math.floor(Date.now() / 1000),
          txid: outpoint.split(":")[0],
          closed: {
            status: "closed",
            closedAt: nowSecs,
            closeSpotUsd: Number(prop.closeSpotUsd),
            accruedInterestUsd: accruedFiat(pos, nowSecs),
            closeTxid: outpoint.split(":")[0],
            userPayoutSats: userSats,
            lpPayoutSats: total - userSats,
            recovered: true,
          },
        };
        const map = loadPositions();
        map[positionId] = { ...map[positionId], pendingPayout: pending };
        savePositions(map);
      },
    });
    done.catch(() => {});
    let start = null;
    try {
      progress.inBatch = true;
      start = await this.callLp(target, "renew/start", {
        renewId: prop.renewId,
        userProofSigs: signScriptInputs(intent.proof, this.userKey),
        userDeleteSigs,
      });
      resolveId(start.intentId);
      await done;
    } catch (err) {
      rejectId(err);
      abort.abort();
      if (start) {
        try {
          attachSigs(intent.deleteProof, this.userKey.pubXOnly, userDeleteSigs, "user");
          attachSigs(intent.deleteProof, hex.decode(lpPubHex), start.lpDeleteSigs, "LP");
          await withdrawIntent(this.arkProvider, intent);
        } catch {}
      }
      if (!pending) throw err;
      for (const waitMs of [0, 3_000, 8_000]) {
        await new Promise((res) => setTimeout(res, waitMs));
        const { position } = await this._settlePayout(positionId).catch(() => ({})); // look again
        if (position?.status === "closed") return position;
      }
      throw err;
    }
    return this._applyPayout(positionId);
  }

  _applyPayout(positionId) {
    const map = loadPositions();
    const { pendingPayout, ...kept } = map[positionId];
    if (!pendingPayout) return map[positionId]; // done meanwhile
    map[positionId] = { ...kept, ...pendingPayout.closed };
    savePositions(map);
    return map[positionId];
  }

  /** How a payout ended whose outcome is unknown: the user's coin exists, or not long afterwards. */
  async _settlePayout(positionId) {
    const pos = loadPositions()[positionId];
    const pending = pos?.pendingPayout;
    if (!pending) return { settled: true, position: pos };
    if (await this._outpointExists(pending.txid, Number(pending.vout || 0))) return { settled: true, position: this._applyPayout(positionId) };
    const r = await this.indexerProvider.getVtxos({ outpoints: [{ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }] });
    const old = (r?.vtxos || [])[0];
    if (old && !old.isSpent && Date.now() / 1000 - pending.at > 900) {
      const map = loadPositions();
      delete map[positionId].pendingPayout;
      savePositions(map);
      return { settled: true, position: map[positionId] };
    }
    return { settled: false, position: pos };
  }

  /**
   * The slow part of a close, done before the click: the LP's close proposal and an independent
   * price of the same moment. Signs nothing. Null when the position is not one to simply close.
   */
  async prepareClose(positionId) {
    const pos = loadPositions()[positionId];
    if (!pos || pos.status !== "open" || pos.onchain || pos.p2p || pos.pendingClose || pos.checkpointInFlight) return null;
    if (hasLegacyDisputeLeaf(pos) || contractKeyState(pos) === "closed") return null;
    const target = {
      url: pos.lpUrl || (pos.lpTransport === "nostr-nip17" ? "" : getLpUrl()),
      pubkey: pos.lpPubkey || pos.lpPubHex || null,
      preferNip17: pos.lpTransport === "nostr-nip17",
    };
    const at = Math.floor(Date.now() / 1000);
    const [liveSpot, prop] = await Promise.all([
      this._independentSpot(pos),
      this.callLp(target, "close/propose", { positionId }),
    ]);
    return { vtxoTxid: pos.vtxoTxid, liveSpot, prop, at };
  }

  /**
   * `prepared` is what prepareClose() returned (or a promise of it) and `nowSpot` the price the app
   * sees now; `onSent(position)` is called once the signed close is on its way, and `onRestart()`
   * when the LP no longer had the proposal and it starts over after that.
   */
  async closePosition(
    positionId,
    { maxDriftPct = null, onStatus = null, prepared = null, nowSpot = 0, onSent = null, onRestart = null, onSafeToClose = null } = {}
  ) {
    const status = (text) => {
      try {
        onStatus?.(text);
      } catch {}
    };
    const map = loadPositions();
    const pos = map[positionId];
    if (!pos) throw new Error("Unknown position");
    if (hasLegacyDisputeLeaf(pos)) throw new Error(LEGACY_POSITION_TEXT);
    if (this._answerer?.busy(positionId)) throw new Error("The other side is renewing this contract; try again in a few minutes");
    const target = {
      url: pos.lpUrl || (pos.lpTransport === "nostr-nip17" ? "" : getLpUrl()),
      pubkey: pos.lpPubkey || pos.lpPubHex || null,
      preferNip17: pos.lpTransport === "nostr-nip17",
    };

    // A close this wallet already signed may have gone through while the reply was lost
    if (pos.pendingClose?.closeTxid) {
      status("Checking on Arkade whether an earlier close went through…");
      const done = await this.confirmClosedPosition(positionId).catch(() => null);
      if (done) return done;
    }
    await this._assertNoHalfDoneStep(positionId);
    if (contractKeyState(pos) === "closed") throw new Error(KEY_CLOSED_TEXT);

    let ready = await prepared;
    if (ready && (maxDriftPct != null || ready.vtxoTxid !== pos.vtxoTxid || !this._stillPriced("close", ready.prop.closeSpotUsd, nowSpot))) {
      ready = null;
    }
    status(isP2pPosition(pos) ? "Asking the other side's app for its close price…" : "Asking the LP for its close price…");
    const peer = isP2pPosition(pos);
    const proposeOnce = () => this.callLp(target, "close/propose", { positionId }, peer ? PEER_CALL : {});
    const proposeWithRetry = async () => {
      for (let i = 1; ; i++) {
        try {
          return await proposeOnce();
        } catch (err) {
          if (!isLpNoPriceError(err) || i >= CLOSE_PRICE_TRIES) throw err;
          status(
            `The LP has no fresh BTC price right now — asking again in ${CLOSE_PRICE_RETRY_MS / 1000} s (try ${i + 1} of ${CLOSE_PRICE_TRIES})…`
          );
          await new Promise((r) => setTimeout(r, CLOSE_PRICE_RETRY_MS));
          status(`Asking the LP for its close price again (try ${i + 1} of ${CLOSE_PRICE_TRIES})…`);
        }
      }
    };
    let liveSpot;
    let prop;
    try {
      if (ready) ({ liveSpot, prop } = ready);
      else [liveSpot, prop] = await Promise.all([this._independentSpot(pos), proposeWithRetry()]);
    } catch (err) {
      // The LP has no record of it (its open failed at the LP after Arkade took it): refund
      if (/unknown positionId/i.test(String(err?.message || ""))) {
        status("The LP has no record of this position; getting back what you put in…");
        return this.refundUnknownPosition(positionId, { onStatus });
      }
      // The LP already closed it (a lost reply, another device): take that over if Arkade proves it
      if (isPositionGoneError(err)) {
        status("The LP says this position is already closed — checking that on Arkade…");
        const done = await this.confirmClosedPosition(positionId).catch(() => null);
        if (done) return done;
      }
      throw err;
    }
    if (prop.checkpointTwoStep !== true) throw new Error(ONE_STEP_TEXT);
    status("Checking the LP's close price against your own price…");
    const allowedPct =
      maxDriftPct != null && Number.isFinite(Number(maxDriftPct)) && Number(maxDriftPct) >= 0
        ? Math.min(MAX_PRICE_TOLERANCE_PCT, Number(maxDriftPct))
        : effectiveSpotDriftPct(loadPriceNegotiation(), MAX_PRICE_TOLERANCE_PCT);
    try {
      checkSpotDrift("close", prop.closeSpotUsd, liveSpot, allowedPct);
    } catch (err) {
      if (err.noIndependentSpot) throw err;
      const lpSpot = Number(prop.closeSpotUsd);
      err.spotMismatch = {
        action: "close",
        lpSpot,
        walletSpot: liveSpot,
        limitPct: allowedPct,
        notionalFiat: Number(pos.notional ?? pos.notionalUsd ?? 0),
        currency: (pos.currency || "USD").toUpperCase(),
        side: pos.side === "long" ? "long" : "short",
        ...computeSpotDriftCost({
          notionalFiat: Number(pos.notional ?? pos.notionalUsd ?? 0),
          proposedSpot: lpSpot,
          walletSpot: liveSpot,
          side: pos.side === "long" ? "long" : "short",
          action: "close",
        }),
      };
      throw err;
    }
    const arkTx = Transaction.fromPSBT(base64.decode(prop.arkTxB64));
    const ck = Transaction.fromPSBT(base64.decode(prop.ckB64));
    // another contract of this wallet can have the same script and amount
    checkSpends(arkTx, [{ ck, txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }]);
    const settleScript = hex.decode(pos.settleScriptHex);
    const settleLeafHash = tapLeafHash(settleScript);
    const contractPkScript = hex.decode(pos.contractPkScriptHex);

    if (hex.encode(arkTx.getOutput(0).script) !== hex.encode(this.userArkScript.pkScript)) {
      throw new Error("LP close proposal output 0 does not pay User!");
    }
    checkClosePayout(pos, {
      spot: prop.closeSpotUsd,
      payoutSats: arkTx.getOutput(0).amount,
      nowSecs: ready?.at || Math.floor(Date.now() / 1000), // the interest up to the proposal
    });

    const ckHash = tapscriptSighash(ck, 0, [contractPkScript], [BigInt(pos.totalCollateralSats)], settleScript);
    const arkHash = tapscriptSighash(arkTx, 0, [ck.getOutput(0).script], [ck.getOutput(0).amount], settleScript);
    status("Signing the close…");
    attachTapscriptSig(arkTx, 0, this.userKey.pubXOnly, settleLeafHash, schnorrSign(this.userKey, arkHash));

    // Saved before it is sent: if the reply gets lost, Arkade can still prove the close
    {
      const m = loadPositions();
      if (m[positionId]) {
        m[positionId] = {
          ...m[positionId],
          pendingClose: pendingCloseRecord({
            closeTxid: arkTx.id,
            userPayoutSats: Number(arkTx.getOutput(0).amount),
            closeSpotUsd: Number(prop.closeSpotUsd),
            accruedInterestUsd: accruedFiat(pos, Math.floor(Date.now() / 1000)),
            nowSecs: Math.floor(Date.now() / 1000),
          }),
        };
        savePositions(m);
      }
    }
    status(`Waiting for Arkade, usually 15 to 25 seconds. ${KEEP_OPEN_TEXT}`);
    const safe = () => tellApp(onSafeToClose, loadPositions()[positionId] || pos);

    const partyKeys = [
      String(pos.userPubHex || this.userKey.pubHex).toLowerCase(),
      String(pos.lpPubHex || pos.lpPubkey || "").toLowerCase(),
    ].filter(Boolean);

    // lets the other user's app ask Arkade for this close when it loses the answer
    const step1Extras = peer ? { lookupSigs: signScriptInputs(buildPendingLookup(pos).proof, this.userKey) } : {};
    // Saved before step 1: if the reply or step 2 is lost, resumeCheckpointInFlight finishes it
    this._setCheckpointInFlight(
      positionId,
      checkpointInFlightRecord({
        kind: "close",
        method: "close/finalize",
        target,
        arkTxid: arkTx.id,
        signedArkTxB64: base64.encode(arkTx.toPSBT()),
        ckB64: base64.encode(ck.toPSBT()),
        partyKeys,
        agreedSpot: Number(prop.closeSpotUsd),
        step1Extras,
        nowSecs: Math.floor(Date.now() / 1000),
      })
    );
    tellApp(onSent, loadPositions()[positionId]);
    try {
      await this._twoStepFinalize({
        target,
        method: "close/finalize",
        idParams: { positionId },
        step1Extras,
        arkTx,
        ck,
        ckHash,
        settleLeafHash,
        partyKeys,
        onLastSignature: () => status(`Arkade has signed; ${peer ? "finishing the close" : "sending your last signature to the LP"}. ${KEEP_OPEN_TEXT}`),
        onCommitted: safe,
      });
    } catch (err) {
      try {
        await this._afterTwoStepFailure(positionId, pos, err, "close");
      } catch (failure) {
        // the LP no longer had what was prepared, and nothing was submitted: start over
        if (!ready || failure !== err || !isProposalGone(err)) throw failure;
        tellApp(onRestart);
        return this.closePosition(positionId, { onStatus, onSent, onSafeToClose });
      }
    }
    await this._assertWentThrough(arkTx.id, "close", { positionId, status });
    // The record is built from what was checked and signed, not from the LP's reply
    const closedAt = Math.floor(Date.now() / 1000);
    const closed = closedPositionFrom(loadPositions()[positionId] || pos, {
      closeTxid: arkTx.id,
      userPayoutSats: Number(arkTx.getOutput(0).amount),
      closeSpotUsd: Number(prop.closeSpotUsd),
      accruedInterestUsd: accruedFiat(pos, closedAt),
      closedAt,
    });
    const after = loadPositions();
    after[positionId] = closed;
    savePositions(after);
    status("Closed.");
    return closed;
  }

  /**
   * An open position whose close went through without this wallet hearing it (a lost reply, a
   * close from another device): marks it closed when Arkade proves a close coin pays this wallet.
   * First the close this wallet saved before sending it, else the LP's close record, never the
   * LP's word alone. Returns the closed position, or null when nothing proves a close.
   */
  /**
   * The local coin of an open position is spent, and the LP holds the position with another coin:
   * a renewal or roll whose result this browser never stored (another device, a lost reply).
   * Without this, every renewal keeps failing on the spent coin while the live one expires.
   * Takes the LP's coin over only when the new coin's manifest carries this wallet's signature and
   * the LP's, Arkade shows that coin unspent with the manifest's script and amount, and the local
   * coin is spent. `remote` is the LP's record when the caller already has it. Returns the updated
   * position, or null.
   */
  async adoptLpCoin(positionId, remote = null) {
    const pos = loadPositions()[positionId];
    if (!pos || pos.status !== "open") return null;
    if (!remote) {
      const target = {
        url: pos.lpUrl || (pos.lpTransport === "nostr-nip17" ? "" : getLpUrl()),
        pubkey: pos.lpPubkey || pos.lpPubHex || null,
        preferNip17: pos.lpTransport === "nostr-nip17",
      };
      const res = await this.callLp(target, "positions", { userPubHex: this.userKey.pubHex, positionId });
      remote = (res?.positions || []).find((p) => p?.positionId === positionId) || null;
    }
    const { patch, why } = lpCoinPatch(pos, remote, { userPubHex: this.userKey.pubHex, sigValid: manifestSigValid });
    if (!patch) {
      console.warn(`[coin] ${positionId}: the LP's coin is not taken over: ${why}`);
      return null;
    }
    const coinAt = async (txid, vout) =>
      ((await this.indexerProvider.getVtxos({ outpoints: [{ txid, vout: Number(vout || 0) }] }))?.vtxos || [])[0] || null;
    const [oldCoin, newCoin] = await Promise.all([coinAt(pos.vtxoTxid, pos.vtxoVout), coinAt(patch.vtxoTxid, patch.vtxoVout)]);
    if (!oldCoin?.isSpent) {
      console.warn(`[coin] ${positionId}: the LP's coin is not taken over: the local coin is not spent`);
      return null;
    }
    if (
      !newCoin ||
      newCoin.isSpent ||
      Number(newCoin.value) !== Number(patch.totalCollateralSats) ||
      String(newCoin.script || "").toLowerCase() !== String(patch.contractPkScriptHex).toLowerCase()
    ) {
      console.warn(`[coin] ${positionId}: the LP's coin is not taken over: Arkade does not show it as the manifest says`);
      return null;
    }
    const map = loadPositions();
    if (!map[positionId] || map[positionId].vtxoTxid !== pos.vtxoTxid) return null; // changed meanwhile
    const targetTxid = String(patch.vtxoTxid).toLowerCase();
    if (Object.values(map).some((p) => p && p.positionId !== positionId && String(p.vtxoTxid || "").toLowerCase() === targetTxid)) {
      console.warn(`[coin] ${positionId}: the LP's coin is not taken over: another position already holds it`);
      return null;
    }
    const { pendingDispute, lastDisputeTxHex, disputeBroadcastTxid, checkpointInFlight: _flight, ...kept } = map[positionId];
    const spentCoins = withSpentCoin(kept, patch.vtxoTxid, Math.floor(Date.now() / 1000));
    map[positionId] = { ...kept, ...patch, spentCoins };
    savePositions(map);
    console.warn(`[coin] ${positionId}: took over coin ${patch.vtxoTxid.slice(0, 12)}… from the LP; ${pos.vtxoTxid.slice(0, 12)}… is spent`);
    return this._afterRenewal(positionId);
  }

  /**
   * Whether the contract coin `outpoint` is spent, and into `txid`: directly, or over rolls this
   * browser did not see. A renewal in a batch cannot be followed; that the coin is spent then has to
   * do, and nobody can do that without this wallet's signature or the oracles.
   */
  async _spentInto(outpoint, txid) {
    let at = outpoint;
    for (let hops = 0; hops < 100; hops++) {
      const coin = (await this.indexerProvider.getVtxos({ outpoints: [at] }))?.vtxos?.[0];
      if (!coin || !(coin.isSpent || coin.spentBy || coin.settledBy)) return false;
      const next = String(coin.arkTxId || "").toLowerCase();
      if (next === String(txid).toLowerCase() || coin.settledBy || !next) return true;
      at = { txid: next, vout: 0 };
    }
    return false;
  }

  async confirmClosedPosition(positionId) {
    const pos = loadPositions()[positionId];
    if (!pos || pos.status !== "open") return null;
    const userScriptHex = hex.encode(this.userArkScript.pkScript);
    const coinAt = async (txid) => {
      const r = await this.indexerProvider.getVtxos({ outpoints: [{ txid, vout: 0 }] });
      return (r?.vtxos || [])[0] || null;
    };
    const save = (record) => {
      const m = loadPositions();
      if (!m[positionId] || m[positionId].status !== "open") return m[positionId] || null;
      m[positionId] = closedPositionFrom(m[positionId], record);
      savePositions(m);
      return m[positionId];
    };
    const mine = pos.pendingClose;
    if (mine?.closeTxid) {
      const paid = closePayoutFromCoin(await coinAt(mine.closeTxid), userScriptHex);
      if (paid != null) {
        return save({ ...mine, userPayoutSats: paid, closedAt: Math.floor(Date.now() / 1000) });
      }
    }
    const target = {
      url: pos.lpUrl || (pos.lpTransport === "nostr-nip17" ? "" : getLpUrl()),
      pubkey: pos.lpPubkey || pos.lpPubHex || null,
      preferNip17: pos.lpTransport === "nostr-nip17",
    };
    const res = await this.callLp(target, "positions", { userPubHex: this.userKey.pubHex, positionId });
    const lpRec = (res?.positions || []).find((p) => p?.positionId === positionId);
    if (!lpRec || String(lpRec.status) !== "closed" || !/^[0-9a-f]{64}$/i.test(String(lpRec.closeTxid || ""))) {
      return null;
    }
    const paid = closePayoutFromCoin(await coinAt(lpRec.closeTxid), userScriptHex);
    if (paid == null) return null;
    // the LP could name any payment to this wallet: that coin must come from this contract
    if (!(await this._spentInto({ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }, lpRec.closeTxid))) return null;
    return save({
      closeTxid: lpRec.closeTxid,
      userPayoutSats: paid,
      closeSpotUsd: Number(lpRec.closeSpotUsd) || 0,
      accruedInterestUsd: Number(lpRec.accruedInterestUsd) || 0,
      closedAt: Number(lpRec.closedAt) || Math.floor(Date.now() / 1000),
    });
  }

  /**
   * Cooperative L1 close (`close_l1/propose` -> verify -> sign -> `close_l1/finalize`) spending
   * Leaf 1 (`CSV + user + LP`) without Nostracles after an L1 unroll and CSV maturity.
   */
  async closePositionOnL1(positionId) {
    const map = loadPositions();
    const pos = map[positionId];
    if (!pos) throw new Error("Unknown position");
    if (pos.status !== "open") throw new Error(`Position is ${pos.status}`);
    if (!pos.onchain) throw new Error("Position is still on Ark — use closePosition or Exit from Ark first");
    this._refuseWhileLocked(pos);
    if (pos.disputeBroadcastTxid) throw new Error("A closing transaction is already sent; it waits for a block");
    if (hasLegacyDisputeLeaf(pos)) throw new Error(LEGACY_POSITION_TEXT);

    const target = {
      url: pos.lpUrl || (pos.lpTransport === "nostr-nip17" ? "" : getLpUrl()),
      pubkey: pos.lpPubkey || pos.lpPubHex || null,
      preferNip17: pos.lpTransport === "nostr-nip17",
    };

    const liveSpot = await this._independentSpot(pos);
    const prop = await this.callLp(target, "close_l1/propose", { positionId });
    const lpPubXOnly = hex.decode(counterpartyPubHex(pos, this.userKey.pubHex));
    const nowSecs = Math.floor(Date.now() / 1000);
    const verified = verifyCooperativeL1CloseProposal({
      pos,
      prop,
      liveSpot,
      nowSecs,
      userPubXOnly: this.userKey.pubXOnly,
      lpPubXOnly,
      defaultExitDelaySecs: Number(this.exitDelaySecs || 512),
    });

    const userSig = schnorrSign(this.userKey, verified.sighash);
    const esplora = (path, body) => this._esplora(path, body);
    let fin = null;
    try {
      fin = await this.callLp(target, "close_l1/finalize", {
        positionId,
        txid: verified.txid,
        userSigHex: hex.encode(userSig),
      });
    } catch (err) {
      // The LP may have sent it before the reply got lost: only our own close counts
      const spend = await esplora(`/tx/${pos.vtxoTxid}/outspend/${Number(pos.vtxoVout || 0)}`).catch(() => null);
      if (!spend?.spent || String(spend.txid || "").toLowerCase() !== verified.txid) throw err;
      fin = { closeTxid: verified.txid };
    }
    if (fin?.rawSignedTxHex) {
      // Send it ourselves and see it on the network before the position counts as closed: an LP
      // that only said "done" could otherwise keep the signed close and send it later
      await publishL1Close({
        rawSignedTxHex: fin.rawSignedTxHex,
        expectedTxid: verified.txid,
        vtxoTxid: pos.vtxoTxid,
        vtxoVout: pos.vtxoVout,
        esplora,
      });
    } else if (fin?.closeTxid !== verified.txid) {
      throw new Error("The LP did not return the signed L1 close; the position stays open");
    }

    const closedAt = Math.floor(Date.now() / 1000);
    const closed = {
      ...pos,
      status: "closed",
      settledOnchain: true,
      closedAt,
      closeSpotUsd: Number(prop.closeSpotUsd),
      accruedInterestUsd: accruedFiat(pos, closedAt),
      closeTxid: verified.txid,
      userPayoutSats: verified.userPayoutSats,
      lpPayoutSats: verified.lpPayoutSats,
      minerFeeSats: verified.minerFeeSats,
    };
    map[positionId] = closed;
    savePositions(map);
    return closed;
  }

  async exportWatchtowerPackage(positionId) {
    const pos = loadPositions()[positionId];
    if (!pos) throw new Error("Unknown position");
    const resp = await this.indexerProvider.getVtxoChain({ txid: pos.vtxoTxid, vout: pos.vtxoVout });
    const chain = resp.txs?.length ? resp.txs : resp.chain || [];
    const nonCommit = chain.filter((c) => !String(c.type).toLowerCase().includes("commitment") && c.type !== 1);
    const vtxResp = await this.indexerProvider.getVirtualTxs(nonCommit.map((c) => c.txid));

    const rawByTxid = new Map();
    const txObjByTxid = new Map();
    for (const psbtB64 of vtxResp.txs) {
      const t = Transaction.fromPSBT(base64.decode(psbtB64), { allowUnknownInputs: true, allowUnknownOutputs: true });
      let tapKeyOnly = false;
      for (let i = 0; i < t.inputsLength; i++) {
        const inp = t.getInput(i);
        if (!inp.finalScriptWitness && inp.tapKeySig && !inp.witnessUtxo) {
          t.updateInput(i, { finalScriptWitness: [inp.tapKeySig] });
          tapKeyOnly = true;
        }
      }
      const rawHex = tapKeyOnly
        ? hex.encode(t.toBytes(true, true))
        : (t.isFinal || t.finalize(), hex.encode(t.extract()));
      rawByTxid.set(t.id, rawHex);
      txObjByTxid.set(t.id, t);
    }

    const ordered = [];
    const visited = new Set();
    const visit = (id) => {
      if (visited.has(id) || !txObjByTxid.has(id)) return;
      visited.add(id);
      const t = txObjByTxid.get(id);
      for (let i = 0; i < t.inputsLength; i++) {
        const prev = hex.encode(t.getInput(i).txid);
        if (txObjByTxid.has(prev)) visit(prev);
      }
      ordered.push(id);
    };
    // Only traverse strict ancestors of the DLC VTXO to keep the unroll chain minimal.
    if (txObjByTxid.has(pos.vtxoTxid)) {
      visit(pos.vtxoTxid);
    } else {
      for (const c of nonCommit) visit(c.txid);
    }

    const coins = await this.indexerProvider
      .getVtxos({ outpoints: [{ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }] })
      .catch(() => null);
    const expiresAt = batchExpiresAt(coins?.vtxos?.[0]);

    const suite = pos.exitSuite || {};
    return {
      id: positionId,
      vtxo_outpoint: `${pos.vtxoTxid}:${pos.vtxoVout}`,
      vtxo_amount_sats: pos.totalCollateralSats,
      vtxo_pk_script: pos.contractPkScriptHex,
      ark_indexer_url: this.arkUrl || getArkUrl(),
      unroll_txs: ordered.map((id) => rawByTxid.get(id)),
      exit_script: pos.exitScriptHex,
      exit_control_block: suite.exit_control_block || "",
      user_pubkey: pos.userPubHex,
      lp_pubkey: pos.lpPubHex,
      exit_csv: suite.exit_csv ?? 0,
      exit_csv_seconds: suite.exit_csv_seconds ?? pos.exitDelaySecs,
      bounty: suite.bounty || null,
      oracle_pubkey: suite.oracle_pubkey || null,
      oracle_event_id: suite.oracle_event_id || null,
      payouts: (suite.payouts || []).map((p) => ({
        outcome: p.outcome,
        tx_hex: p.tx_hex,
        user_adaptor_sig: p.user_adaptor_sig,
        lp_adaptor_sig: p.lp_adaptor_sig,
        precompleted: Boolean(p.precompleted),
      })),
      refund: suite.refund || null,
      dispute: suite.dispute
        ? { ...suite.dispute, manifest: pos.disputeManifest || null }
        : pos.disputeScriptHex && pos.disputeControlBlockHex && pos.oracleQuorum
          ? {
              script_hex: pos.disputeScriptHex,
              control_block_hex: pos.disputeControlBlockHex,
              csv_sequence: Number(pos.disputeCsvSequence || 0),
              oracle_quorum: pos.oracleQuorum,
              leaves: this._disputeLeavesOf(pos).map((l) => ({
                script_hex: l.scriptHex,
                control_block_hex: l.controlBlockHex,
              })),
              manifest: pos.disputeManifest || null,
            }
          : null,
      trigger_height: 0,
      ...(expiresAt ? { batch_expires_at: expiresAt } : {}),
    };
  }

  /**
   * Tell the watchtower that the coins of positions closed offchain are spent. It believes the
   * operator's "spent" only with a proof; for a close, this release signed by the user is it.
   * Without it the watchtower keeps watching the old coin and takes it onchain before its batch
   * expires. Returns how many releases were sent.
   */
  async releaseClosedCoins(nowSecs = Math.floor(Date.now() / 1000), watchtowerPubHex = getWatchtowerPubkey()) {
    const map = loadPositions();
    // Who got the package of a coin: the watchtowers its contract names, whatever the settings say by
    // now (between two users one of them is the other side's own), and the one in the settings.
    const watching = (p) => {
      const { primary_pubkey, backup_pubkeys } = p.exitSuite?.bounty || {};
      return [...new Set([primary_pubkey, watchtowerPubHex, ...(backup_pubkeys || [])].map((k) => String(k || "").toLowerCase()))].filter((k) =>
        /^[0-9a-f]{64}$/.test(k)
      );
    };
    const due = coinsToRelease(map, this.userKey.pubHex, nowSecs).filter((d) => watching(map[d.positionId]).length > 0);
    if (due.length === 0) return 0;
    const peer = this.getNip17Peer();
    if (peer.sockets.size === 0 && (await peer.connect()) === 0) return 0;
    let sent = 0;
    for (const d of due) {
      const msg = watchtowerReleaseMessage(d.outpoint, nowSecs, this.userKey.privHex);
      try {
        const p = map[d.positionId];
        const [first, ...others] = watching(p);
        await peer.sendWrapped(first, JSON.stringify(msg));
        await Promise.allSettled(others.map((k) => peer.sendWrapped(k, JSON.stringify(msg))));
        map[d.positionId] =
          d.kind === "close"
            ? { ...p, watchtowerReleasedAt: nowSecs }
            : { ...p, spentCoins: p.spentCoins.map((c) => (c.outpoint === d.outpoint ? { ...c, releasedAt: nowSecs } : c)) };
        sent += 1;
      } catch {}
    }
    if (sent > 0) savePositions(map);
    return sent;
  }

  /**
   * Send a complete `WatchtowerPackage` directly to an `ark-watchtower` over NIP-17 Gift Wrap.
   * An open starts this in the background, so the app's own sync may ask for the same coin
   * meanwhile: it then gets the send in progress instead of a second one.
   */
  registerWithWatchtower(positionId, watchtowerPubHex = getWatchtowerPubkey()) {
    const pos = loadPositions()[positionId];
    const key = `${positionId}|${pos?.vtxoTxid}:${pos?.vtxoVout}|${watchtowerPubHex}`;
    this._wtSends ??= new Map();
    const running = this._wtSends.get(key);
    if (running) return running;
    const send = this._registerWithWatchtower(positionId, watchtowerPubHex).finally(() => this._wtSends.delete(key));
    this._wtSends.set(key, send);
    return send;
  }

  async _registerWithWatchtower(positionId, watchtowerPubHex) {
    const stored = loadPositions()[positionId];
    if (stored && !watchtowerCanProtect(stored)) {
      throw new Error(
        `Position too small for watchtower protection: bounty ${positionBountySats(stored)} sats is below the ${WATCHTOWER_MIN_BOUNTY_SATS}-sat minimum`
      );
    }
    const pkg = await this.exportWatchtowerPackage(positionId);
    const targetPub = watchtowerPubHex || pkg.bounty?.primary_pubkey;
    if (!targetPub) {
      throw new Error("Configure a Watchtower 64-hex pubkey in Settings first");
    }
    // NIP-17 double-encrypts (rumor -> base64 seal -> gift wrap), so NIP-44's 65,535-byte
    // ceiling limits the inner rumor payload to ~46 KB. Compact if a deep preconfirmed
    // Arkade VTXO chain pushes the package near that threshold.
    const NIP17_SAFE_LIMIT = 45_000;
    let payloadStr = JSON.stringify({ type: "register_package", package: pkg });
    if (payloadStr.length > NIP17_SAFE_LIMIT && pkg.unroll_txs.length > 1) {
      // Drop any ancestor tx already confirmed onchain (watchtower skips confirmed hops anyway).
      const unconfirmed = [];
      for (const rawHex of pkg.unroll_txs) {
        try {
          const txObj = Transaction.fromRaw(hex.decode(rawHex), { allowUnknownInputs: true, allowUnknownOutputs: true });
          const st = await this.esploraProvider.getTxStatus(txObj.id).catch(() => null);
          if (st?.confirmed) continue;
        } catch {}
        unconfirmed.push(rawHex);
      }
      if (unconfirmed.length > 0) {
        pkg.unroll_txs = unconfirmed;
        payloadStr = JSON.stringify({ type: "register_package", package: pkg });
      }
    }
    if (payloadStr.length > NIP17_SAFE_LIMIT && pkg.payouts.length > 3) {
      // Keep min, mid/spot, and max payout buckets + refund to stay under NIP-17 limit.
      const p = pkg.payouts;
      pkg.payouts = [p[0], p[Math.floor(p.length / 2)], p[p.length - 1]];
      payloadStr = JSON.stringify({ type: "register_package", package: pkg });
    }
    const peer = this.getNip17Peer();
    if (peer.sockets.size === 0) {
      const ok = await peer.connect();
      if (ok === 0) throw new Error("Could not connect to Nostr relays for watchtower NIP-17 send");
    }

    const sendPayloadTo = async (destPub) => {
      if (payloadStr.length <= NIP17_SAFE_LIMIT) {
        return peer.sendWrapped(destPub, payloadStr);
      }
      // Multi-part NIP-17 chunking for deep preconfirmed VTXO unroll chains (>45 KB).
      const pkgJson = JSON.stringify(pkg);
      const CHUNK_SIZE = 36_000;
      const totalChunks = Math.ceil(pkgJson.length / CHUNK_SIZE);
      let lastWrapId = null;
      for (let i = 0; i < totalChunks; i++) {
        const chunkMsg = JSON.stringify({
          type: "register_package_chunk",
          package_id: `${pkg.id}@${pkg.vtxo_outpoint}`, // a roll's chunks must not mix with another's
          chunk_index: i,
          total_chunks: totalChunks,
          data: pkgJson.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE),
        });
        lastWrapId = await peer.sendWrapped(destPub, chunkMsg);
      }
      return lastWrapId;
    };

    const markSent = () => {
      const map = loadPositions();
      const pos = map[positionId];
      if (!pos || `${pos.vtxoTxid}:${pos.vtxoVout}` !== pkg.vtxo_outpoint) return;
      pos.watchtower = watchtowerSent(pos, targetPub);
      savePositions(map);
    };
    markSent(); // before sending: the answer may be quick
    const wrapId = await sendPayloadTo(targetPub);
    // Also to the backup watchtowers the coin's bounty names: no other watchtower would take it.
    const backups = backupWatchtowers(targetPub, pkg.bounty?.backup_pubkeys || []);
    if (backups.length > 0) {
      await Promise.allSettled(backups.map((bpk) => sendPayloadTo(bpk)));
    }
    return { wrapId, targetPub, unrollHops: pkg.unroll_txs.length, payouts: pkg.payouts.length };
  }

  /**
   * The contract's committed k-of-n dispute leaves with control blocks, read from the stored
   * taptree (checked against the contract pkScript). Empty when the position predates it.
   */
  _disputeLeavesOf(pos) {
    if (!pos?.contractTapTreeHex || !pos?.contractPkScriptHex || !pos?.oracleQuorum) return [];
    try {
      return disputeLeavesFromTapTree({
        tapTreeHex: pos.contractTapTreeHex,
        pkScriptHex: pos.contractPkScriptHex,
        oracleQuorum: pos.oracleQuorum,
        // the key its contract was made with, which Arkade may have replaced since
        serverPubHex: contractServerKey(pos) || (this.serverXOnly ? hex.encode(this.serverXOnly) : null),
      });
    } catch (err) {
      console.warn(`dispute leaves for ${pos.positionId}: ${err.message}`);
      return [];
    }
  }

  async _resolveBlindV6SlotAndAttestations(positionId, pos, oracles, peer, disputeMode, retried = false) {
    const manifest = pos.disputeManifest;
    const threshold = Number(pos.oracleQuorum?.threshold || manifest.oracle_quorum_threshold || 2);
    const nowSecs = Math.floor(Date.now() / 1000);
    let pendingBlind = pos.pendingBlindExit;
    if (!pendingBlind) {
      const targetSlotEpoch = nextBlindSlotEpoch(
        nowSecs,
        manifest.slot_interval_secs || DEFAULT_BLIND_SLOT_SECS
      );
      const phase1 = await requestBlindExit({
        manifest,
        requesterPubHex: this.userKey.pubHex,
        signExitRequest: (h) => schnorrSign(this.userKey, h),
        targetSlotEpoch,
        disputeMode,
        oracles,
        request: (pub, params) => peer.request(pub, "request_exit", params, DISPUTE_RPC_TIMEOUT_MS),
      });
      if (phase1.locks.length < threshold) {
        throw new Error(
          `Only ${phase1.locks.length}/${threshold} Nostracles locked Blind Exit slot ${targetSlotEpoch} (${phase1.errors.join("; ")})`
        );
      }
      pendingBlind = { targetSlotEpoch, locks: phase1.locks, disputeMode, requestedAt: nowSecs };
      const map = loadPositions();
      if (map[positionId]) {
        map[positionId].pendingBlindExit = pendingBlind;
        savePositions(map);
      }
      pos.pendingBlindExit = pendingBlind;
    }

    const targetSlotEpoch = Number(pendingBlind.targetSlotEpoch);
    if (nowSecs < targetSlotEpoch) {
      return {
        waiting: true,
        targetSlotEpoch,
        waitSecs: targetSlotEpoch - nowSecs,
        lockedCount: (pendingBlind.locks || []).length,
      };
    }

    const oraclePubsHex = manifest.oracle_pubkeys_hex?.length
      ? manifest.oracle_pubkeys_hex
      : oracles.map((o) => o.pubkey);
    const fetched = await fetchSlotAttestationProofs({
      oraclePubsHex,
      currency: manifest.currency,
      slotEpoch: targetSlotEpoch,
      relays: savedRelayList(),
    });
    const slotSecs = Number(manifest.slot_interval_secs || DEFAULT_BLIND_SLOT_SECS);
    if (
      !retried &&
      fetched.pricesByOracle.size < threshold &&
      nowSecs >= targetSlotEpoch + slotSecs
    ) {
      // The Nostracles never priced this slot: drop the lock and ask for a new slot.
      // They let a lock on an unpriced slot be replaced once the slot plus one interval has passed.
      console.warn(
        `Blind Exit slot ${targetSlotEpoch} has ${fetched.pricesByOracle.size}/${threshold} prices; requesting a new slot`
      );
      // Keep the stored lock until the new one is in place: Phase 1 overwrites it on success.
      const stale = pos.pendingBlindExit;
      delete pos.pendingBlindExit;
      try {
        return await this._resolveBlindV6SlotAndAttestations(positionId, pos, oracles, peer, disputeMode, true);
      } catch (err) {
        pos.pendingBlindExit = stale;
        throw new Error(`Blind Exit slot ${targetSlotEpoch} got no price and a new slot could not be locked: ${err.message}`);
      }
    }
    const spotPrice = computeBlindSlotPrice([...fetched.pricesByOracle.values()]);
    return {
      waiting: false,
      targetSlotEpoch,
      spotPrice,
      slotAttestations: fetched.proofs,
    };
  }

  /** The payouts of a contract as each app's record names them: its own share is the user's. */
  _ownShareFirst(manifest, { userSats, lpSats }) {
    const isUser = String(manifest.user_pubkey_hex).toLowerCase() === this.userKey.pubHex.toLowerCase();
    return { userPayoutSats: Number(isUser ? userSats : lpSats), lpPayoutSats: Number(isUser ? lpSats : userSats) };
  }

  /**
   * Emergency On-Demand Mid-Term Dispute Exit via Leaf 2 (`k-of-n` Nostracle BIP-342 quorum).
   * Used if the LP goes offline mid-term or BTC drops >= 50% (early liquidation).
   *
   * 1. Builds the deterministic BIP-342 dispute payout tx at live spot + pro-rata yield/funding.
   * 2. Requests BIP-340 Schnorr signatures from all `n` Nostracles in parallel over NIP-17 RPC (`sign_dispute`).
   * 3. Verifies the signatures, assembles the witness for the manifest's dispute leaf
   *    (arkd-native `CSVMultisigTapscript`: all k leaf oracles must sign; legacy `OP_CHECKSIGADD`
   *    leaves still supported), and broadcasts
   *    onchain if the DLC VTXO is confirmed (or returns the signed raw tx for broadcast after unroll).
   */
  async forceDisputeExit(positionId, spotPrice = null) {
    const map = loadPositions();
    const pos = map[positionId];
    if (!pos) throw new Error("Unknown position");
    if (!pos.disputeScriptHex || !pos.disputeControlBlockHex || !pos.oracleQuorum?.oracles?.length) {
      throw new Error("This position was opened before Leaf 2 On-Demand Dispute was enabled");
    }
    this._refuseWhileLocked(pos);
    if (pos.disputeBroadcastTxid) throw new Error("A closing transaction is already sent; it waits for a block");

    const manifest = pos.disputeManifest;
    if (!manifest?.user_manifest_sig_hex || !manifest?.lp_manifest_sig_hex) {
      throw new Error("This position lacks a 2-party signed dispute manifest (re-open or roll to enable)");
    }

    const peer = this.getNip17Peer();
    if (peer.sockets.size === 0) {
      const ok = await peer.connect();
      if (ok === 0) throw new Error("Could not connect to Nostr relays for dispute RPC");
    }
    const oracles = pos.oracleQuorum.oracles;
    const threshold = Number(pos.oracleQuorum.threshold || 2);

    const isV6 = Number(manifest.manifest_version) >= 6;
    let blindRes = null;
    if (isV6) {
      blindRes = await this._resolveBlindV6SlotAndAttestations(positionId, pos, oracles, peer, "l1");
      if (blindRes.waiting) {
        return {
          status: "waiting_slot",
          targetSlotEpoch: blindRes.targetSlotEpoch,
          waitSecs: blindRes.waitSecs,
          lockedCount: blindRes.lockedCount,
        };
      }
    }

    // A Nostracle that signed a dispute tx for this coin refuses every other tx for it (its
    // anti-cherry-pick lock). The tx is fixed by (timestamp, spot), so the first attempt's values
    // are kept and reused on every retry; otherwise one interrupted attempt would lock the
    // signing Nostracles to a tx this wallet can never rebuild.
    const pending = pos.pendingDispute;
    const disputeTimestamp = isV6
      ? blindRes.targetSlotEpoch
      : pending
        ? Number(pending.disputeTimestamp)
        : Math.floor(Date.now() / 1000);
    const liveSpot = isV6
      ? blindRes.spotPrice
      : pending
        ? Number(pending.spot)
        : Number(spotPrice || pos.openSpotPrice || pos.openSpotUsd);
    // kept across attempts: oracles that signed are locked to that exact tx
    const minerFeeSats = keptDisputeMinerFeeSats(pending, {
      feeRateSatVb: pending ? null : await this.esploraProvider.getFeeRate().catch(() => 2),
      totalCollateralSats: manifest.total_collateral_sats,
    });
    // v8: the watchtower is paid when it put the coin onchain; the oracles check the same
    const payBounty = await watchtowerBountyDue(manifest, async (path) => {
      const res = await fetch(`${this.esploraUrl || getEsploraUrl()}${path}`);
      if (!res.ok) throw new Error(`Cannot check who put the coin onchain (HTTP ${res.status}); try again`);
      return res.json();
    });
    const buildL1ForLeaf = (leafObj = null) =>
      buildDisputeTx(manifest, {
        disputeTimestamp,
        spot: liveSpot,
        // v9: the leaves of the two sides wait for different times
        csvSequence: longLockOf(manifest)
          ? csvSequenceOf(partyExitDelaySecs(manifest, this.userKey.pubHex, pos.exitDelaySecs || this.exitDelaySecs))
          : Number(pos.disputeCsvSequence) || ((1 << 22) | Math.floor(Number(pos.exitDelaySecs || 512) / 512)),
        minerFeeSats,
        leaf: leafObj,
        forcingParty: this.userKey.pubHex,
        payBounty,
        ...(isV6 ? { targetSlotEpoch: blindRes.targetSlotEpoch, slotAttestations: blindRes.slotAttestations } : {}),
      });
    const built = buildL1ForLeaf(null);
    if (!pending) {
      pos.pendingDispute = { disputeTimestamp, spot: liveSpot, minerFeeSats, at: Date.now() };
      map[positionId] = pos;
      savePositions(map);
    }
    // Before the end of the term the oracles want the user's consent; the other party has none
    const isUser = String(manifest.user_pubkey_hex).toLowerCase() === this.userKey.pubHex.toLowerCase();
    if (Number(manifest.manifest_version) === 3 && isUser) {
      built.params.user_exit_sig_hex = hex.encode(schnorrSign(this.userKey, exitConsentHash(manifest)));
    }
    const usePerLeaf = Number(manifest.manifest_version) >= 7 && Number(manifest.oracle_fee_sats || 0) > 0;
    const { leaf, built: chosenBuilt, sigsByOracle, errors, signedAny, usedFallbackLeaf } = await collectDisputeSigs({
      manifest,
      built,
      ...(usePerLeaf ? { buildForLeaf: buildL1ForLeaf } : {}),
      leaves: this._disputeLeavesOf(pos),
      controlBlockHex: pos.disputeControlBlockHex,
      oracles,
      request: (pub, params) => peer.request(pub, "sign_dispute", params, DISPUTE_RPC_TIMEOUT_MS),
      partyPubHex: this.userKey.pubHex,
      signParty: (sighash) => schnorrSign(this.userKey, sighash),
    });
    const finalBuilt = chosenBuilt || built;
    // Nobody signed anything, so no Nostracle locked this tx: a retry may build a fresh one.
    if (!signedAny) {
      const fresh = loadPositions();
      if (fresh[positionId]) {
        delete fresh[positionId].pendingDispute;
        savePositions(fresh);
      }
    }
    if (oraclesSigned({ leaf, sigsByOracle }) < threshold) {
      throw new Error(
        `Only ${oraclesSigned({ leaf, sigsByOracle })}/${threshold} Nostracles signed (${errors.join("; ")})`
      );
    }
    let rawTxHex;
    try {
      rawTxHex = finalizeDisputeTx(finalBuilt, leaf, sigsByOracle);
    } catch (err) {
      throw new Error(`${err.message}${errors.length ? ` (${errors.join("; ")})` : ""}`);
    }

    let broadcastTxid = null;
    let broadcastError = null;
    try {
      const st = await this.esploraProvider.getTxStatus(pos.vtxoTxid);
      if (st?.confirmed) {
        const res = await fetch(`${this.esploraUrl || getEsploraUrl()}/tx`, { method: "POST", body: rawTxHex });
        const txt = await res.text();
        if (res.ok) broadcastTxid = txt.trim();
        else {
          broadcastError = txt.slice(0, 200) || `HTTP ${res.status}`;
          // a retry of one that is on the network already is refused as well: that one counts
          const out = await fetch(`${this.esploraUrl || getEsploraUrl()}/tx/${pos.vtxoTxid}/outspend/${Number(pos.vtxoVout || 0)}`);
          const spend = out.ok ? await out.json() : null;
          if (spend?.spent && spend.txid === btc.Transaction.fromRaw(hex.decode(rawTxHex), { allowUnknownInputs: true, allowUnknownOutputs: true }).id) broadcastTxid = spend.txid;
        }
      }
    } catch (e) {
      broadcastError = e?.message || null;
    }

    pos.lastDisputeTxHex = rawTxHex;
    if (broadcastTxid) {
      pos.disputeBroadcastTxid = broadcastTxid;
      delete pos.refusedCloseTxid;
    }
    map[positionId] = pos;
    savePositions(map);

    return {
      signedCount: oraclesSigned({ leaf, sigsByOracle }),
      threshold,
      totalOracles: oracles.length,
      usedFallbackLeaf,
      disputeLeafHex: hex.encode(leaf.script),
      ...this._ownShareFirst(manifest, finalBuilt),
      spotPrice: liveSpot,
      rawTxHex,
      broadcastTxid,
      broadcastError,
    };
  }

  /**
   * Contract v5: Emergency Force Exit from DLC directly on Arkade via Nostracles (0 L1 fee, no unroll).
   * Collects BIP-340 Schnorr signatures on both `(arkTx, ck)` over NIP-17 and submits to Arkade.
   */
  async forceOffchainDisputeExit(positionId, spotPrice = null) {
    const map = loadPositions();
    const pos = map[positionId];
    if (!pos) throw new Error("Unknown position");
    if (pos.status !== "open") throw new Error(`Position is ${pos.status}`);
    if (pos.onchain) throw new Error("Position is already on Bitcoin L1 — use L1 close instead");
    if (this.arkOnline === false) throw new Error("Arkade server is offline — exit from Ark to L1 first");
    if (arkExitClosed(pos)) throw new Error(KEY_CLOSED_TEXT);
    this._refuseWhileLocked(pos);
    const manifest = pos.disputeManifest;
    if (Number(manifest?.manifest_version) < 5) {
      throw new Error("This contract is v4 or older — Nostracle disputes settle on L1 after Exit from Ark");
    }
    if (!manifest?.user_manifest_sig_hex || !manifest?.lp_manifest_sig_hex) {
      throw new Error("Position lacks a 2-party signed dispute manifest");
    }
    if (!this.info?.checkpointTapscript) {
      throw new Error("Missing Arkade checkpointTapscript");
    }

    const peer = this.getNip17Peer();
    if (peer.sockets.size === 0) {
      const ok = await peer.connect();
      if (ok === 0) throw new Error("Could not connect to Nostr relays for dispute RPC");
    }
    const oracles = pos.oracleQuorum?.oracles || [];
    const threshold = Number(pos.oracleQuorum?.threshold || 2);
    const checkpointTapscript = CSVMultisigTapscript.decode(hex.decode(this.info.checkpointTapscript));

    const isV6 = Number(manifest.manifest_version) >= 6;
    let blindRes = null;
    if (isV6) {
      blindRes = await this._resolveBlindV6SlotAndAttestations(positionId, pos, oracles, peer, "ark");
      if (blindRes.waiting) {
        return {
          status: "waiting_slot",
          targetSlotEpoch: blindRes.targetSlotEpoch,
          waitSecs: blindRes.waitSecs,
          lockedCount: blindRes.lockedCount,
        };
      }
    }

    const pending = pos.pendingDispute;
    const disputeTimestamp = isV6
      ? blindRes.targetSlotEpoch
      : pending
        ? Number(pending.disputeTimestamp)
        : Math.floor(Date.now() / 1000);
    const liveSpot = isV6
      ? blindRes.spotPrice
      : pending
        ? Number(pending.spot)
        : Number(spotPrice || pos.openSpotPrice || pos.openSpotUsd);
    if (!Number.isFinite(liveSpot) || liveSpot <= 0) {
      throw new Error("Live BTC spot price unavailable for offchain dispute exit");
    }
    if (!pending) {
      pos.pendingDispute = { disputeTimestamp, spot: liveSpot, at: Date.now() };
      map[positionId] = pos;
      savePositions(map);
    }

    const {
      leaf,
      built,
      partyArkSig,
      partyCkSig,
      oracleSigsByPub,
      needsCkPhase,
      errors,
      signedAny,
      usedFallbackLeaf,
    } = await collectOffchainDisputeSigs({
      manifest,
      disputeTimestamp,
      spot: liveSpot,
      tapTreeHex: pos.contractTapTreeHex,
      checkpointTapscript,
      leaves: this._disputeLeavesOf(pos),
      oracles,
      request: (pub, params) => peer.request(pub, "sign_dispute", params, DISPUTE_RPC_TIMEOUT_MS),
      partyPubHex: this.userKey.pubHex,
      signParty: (sighash) => schnorrSign(this.userKey, sighash),
      forcingParty: this.userKey.pubHex,
      ...(isV6 ? { targetSlotEpoch: blindRes.targetSlotEpoch, slotAttestations: blindRes.slotAttestations } : {}),
    });

    if (!signedAny) {
      const fresh = loadPositions();
      if (fresh[positionId]) {
        delete fresh[positionId].pendingDispute;
        savePositions(fresh);
      }
    }
    if (oracleSigsByPub.size < threshold) {
      throw new Error(
        `Only ${oracleSigsByPub.size}/${threshold} Nostracles signed offchain Ark dispute (${errors.join("; ")})`
      );
    }

    const { signedArkTx, ckUnsignedB64 } = attachOffchainDisputeArkSigs({
      built,
      leaf,
      partyPubHex: this.userKey.pubHex,
      partyArkSig,
      oracleSigsByPub,
    });

    const sub = await this.arkProvider.submitTx(base64.encode(signedArkTx.toPSBT()), [ckUnsignedB64]);
    this._verifyAndStoreFinalArkTx({
      finalArkTxB64: sub.finalArkTx,
      reportedArkTxid: sub.arkTxid,
      localArkTx: built.arkTx,
      localCheckpoints: [built.ck],
      requiredSignersByInput: [[this.userKey.pubHex, ...leaf.pubkeysHex]],
    });
    const { serverCk } = verifyServerSignedCheckpoint({
      serverCkB64: sub.signedCheckpointTxs?.[0],
      localCk: built.ck,
      serverXOnly: this.serverXOnly,
      deprecatedServerPubkeys: deprecatedServerXOnlyKeys(this.info),
    });
    let finalOracleSigs = oracleSigsByPub;
    if (needsCkPhase) {
      ({ oracleSigsByPub: finalOracleSigs } = await collectOffchainDisputeCkSigs({
        built,
        leaf,
        finalArkTxB64: sub.finalArkTx,
        partyArkSig,
        partyCkSig,
        oracleSigsByPub,
        oracles,
        request: (pub, params) => peer.request(pub, "sign_dispute", params, DISPUTE_RPC_TIMEOUT_MS),
      }));
    }
    const { signedCk } = attachOffchainDisputeCkSigs({
      built,
      leaf,
      partyPubHex: this.userKey.pubHex,
      partyCkSig,
      oracleSigsByPub: finalOracleSigs,
    });
    const finalCk = combineTapscriptSigs(signedCk, serverCk);
    await this.arkProvider.finalizeTx(sub.arkTxid, [base64.encode(finalCk.toPSBT())]);

    const closedAt = Math.floor(Date.now() / 1000);
    const closed = {
      ...pos,
      status: "closed",
      settledOffchainDispute: true,
      closedAt,
      closeSpotUsd: liveSpot,
      accruedInterestUsd: accruedFiat(pos, closedAt),
      closeTxid: sub.arkTxid,
      ...this._ownShareFirst(manifest, built),
    };
    delete closed.pendingDispute;
    delete closed.pendingBlindExit;
    const latest = loadPositions();
    latest[positionId] = closed;
    savePositions(latest);

    return {
      closeTxid: sub.arkTxid,
      signedCount: oracleSigsByPub.size,
      threshold,
      totalOracles: oracles.length,
      usedFallbackLeaf,
      ...this._ownShareFirst(manifest, built),
      spotPrice: liveSpot,
    };
  }

  /** Fetch `{ chain, psbtsByTxid }` from the live Arkade indexer for offline unroll readiness. */
  async _fetchChainAndPsbts(txid, vout = 0, { retries = 0, retryDelayMs = 800 } = {}) {
    let chain = [];
    for (let i = 0; i <= retries; i++) {
      const resp = await this.indexerProvider
        .getVtxoChain({ txid, vout: Number(vout || 0) })
        .catch(() => null);
      const list = resp?.txs?.length ? resp.txs : resp?.chain || [];
      if (list.length > 0) {
        chain = list;
        break;
      }
      if (i < retries && retryDelayMs > 0) await new Promise((r) => setTimeout(r, retryDelayMs));
    }
    const ids = nonCommitmentTxids(chain);
    const psbtsByTxid = {};
    if (ids.length > 0) {
      const vtxResp = await this.indexerProvider.getVirtualTxs(ids);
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
    return { chain, psbtsByTxid };
  }

  /**
   * Immediately fetch and persist the unroll chain + virtual PSBTs for a newly opened, rolled,
   * or renewed position so Emergency / L1 exit works even if the user closes the tab right away
   * or Arkade later disappears.
   */
  async cachePositionUnroll(pos) {
    if (!pos?.vtxoTxid || pos.onchain || !this.unrollStore) return null;
    if (typeof this.indexerProvider?.getVtxoChain !== "function") return null;
    const vout = Number(pos.vtxoVout || 0);
    const op = `${pos.vtxoTxid}:${vout}`;
    if (this.unrollStore.getPosition(op)?.chain?.length) return this.unrollStore.getPosition(op);
    const { chain, psbtsByTxid } = await this._fetchChainAndPsbts(pos.vtxoTxid, vout, { retries: 2 });
    if (!chain.length) return null;
    const entry = {
      outpoint: op,
      txid: pos.vtxoTxid,
      vout,
      value: Number(pos.totalCollateralSats || 0),
      kind: "position",
      positionId: pos.positionId,
      chain,
      psbtsByTxid,
      cachedAt: Date.now(),
    };
    this.unrollStore.upsertPosition(entry);
    backupExitCacheToNostr(this).catch(() => {});
    return entry;
  }

  /**
   * Proactively cache VTXO dependency chains and virtual PSBTs for Spending coins and open
   * positions so `Exit from Ark (Unroll to L1)` still works if the Arkade server disappears.
   */
  async cacheUnrollDataForWallet() {
    if (!this.wallet || this.arkOnline === false || !this.unrollStore) return { cached: 0 };
    if (this._cacheSyncInFlight) return { cached: 0 };
    this._cacheSyncInFlight = true;
    let cached = 0;
    let listed = 0;
    try {
      // null: the coins could not be listed, so nothing cached is judged spent
      const coins = await this.wallet.getVtxos({ withUnrolled: true }).catch(() => null);
      if (coins) {
        const liveOps = [];
        const unspent = coins.filter((v) => v && !v.isSpent && !v.spentBy && !v.settledBy && !v.isSwept);
        for (const coin of unspent.filter((v) => !v.isUnrolled)) {
          const op = `${coin.txid}:${Number(coin.vout || 0)}`;
          liveOps.push(op);
          if (this.unrollStore.getSpending(op)?.chain?.length) continue;
          if (await this._cacheSpendingCoin(coin).catch(() => false)) cached++;
        }
        const unrolled = unspent.filter((v) => v.isUnrolled);
        listed = await this._keepUnrolledCoins(unrolled);
        // also the ones that could not be looked up this time, so they are asked about again
        for (const coin of unrolled) {
          const op = `${coin.txid}:${Number(coin.vout || 0)}`;
          if (this.unrollStore.getSpendingExit(op)?.stage !== "claimed") liveOps.push(op);
        }
        this.unrollStore.pruneSpending(liveOps);
      }

      const openPos = Object.values(loadPositions()).filter((p) => p?.status === "open" && p.vtxoTxid);
      const openOps = [];
      for (const p of openPos) {
        const op = `${p.vtxoTxid}:${Number(p.vtxoVout || 0)}`;
        openOps.push(op);
        if (p.onchain) continue;
        const existing = this.unrollStore.getPosition(op);
        if (existing?.chain?.length) continue;
        try {
          const { chain, psbtsByTxid } = await this._fetchChainAndPsbts(p.vtxoTxid, p.vtxoVout);
          this.unrollStore.upsertPosition({
            outpoint: op,
            txid: p.vtxoTxid,
            vout: Number(p.vtxoVout || 0),
            value: Number(p.totalCollateralSats || 0),
            kind: "position",
            positionId: p.positionId,
            chain,
            psbtsByTxid,
            cachedAt: Date.now(),
          });
          cached++;
        } catch {}
      }
      this.unrollStore.prunePositions(openOps);
      // after new coins and after pruned (spent) ones alike; an unchanged cache is not re-sent
      backupExitCacheToNostr(this).catch(() => {});
      return { cached, listed };
    } finally {
      this._cacheSyncInFlight = false;
    }
  }

  /** Write down what the L1 exit of a Spending coin needs. */
  async _cacheSpendingCoin(coin) {
    const vout = Number(coin.vout || 0);
    const { chain, psbtsByTxid } = await this._fetchChainAndPsbts(coin.txid, coin.vout);
    this.unrollStore.upsertSpending({
      outpoint: `${coin.txid}:${vout}`,
      txid: coin.txid,
      vout,
      value: Number(coin.value || 0),
      kind: "spending",
      chain,
      psbtsByTxid,
      cachedAt: Date.now(),
    });
    return true;
  }

  /**
   * Unrolling a contract broadcasts whole transactions, so a coin of this wallet can end up on
   * Bitcoin without being asked to (the change of the open). It stays listed until it is claimed.
   * Returns how many were newly listed.
   */
  async _keepUnrolledCoins(coins) {
    let listed = 0;
    for (const coin of coins) {
      const vout = Number(coin.vout || 0);
      const op = `${coin.txid}:${vout}`;
      if (this.unrollStore.getSpendingExit(op)) continue; // being exited, or claimed already
      try {
        // claimed on another device: nothing left to list
        const res = await fetch(`${this.esploraUrl || getEsploraUrl()}/tx/${coin.txid}/outspend/${vout}`);
        // no answer says nothing: decide next time
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const spend = await res.json();
        if (spend?.spent) {
          this.unrollStore.setSpendingExit(op, { stage: "claimed", claimTxid: spend.txid || null });
          continue;
        }
        // best effort: claiming a coin that is onchain already needs no chain
        if (!this.unrollStore.getSpending(op)?.chain?.length) await this._cacheSpendingCoin(coin).catch(() => {});
        const vtxo = this.unrollStore.getSpending(op) || {
          outpoint: op,
          txid: coin.txid,
          vout,
          value: Number(coin.value || 0),
          kind: "spending",
          chain: [],
          cachedAt: Date.now(),
        };
        this.unrollStore.setSpendingExit(op, { stage: "waiting_csv", vtxo });
        listed++;
      } catch (err) {
        console.warn(`[exit] ${op.slice(0, 12)}…: onchain coin not listed yet: ${err?.message || err}`);
      }
    }
    return listed;
  }

  /** Return all cached/active Spending VTXOs along with any saved L1 unroll/claim progress. */
  listCachedSpendingVtxos() {
    if (!this.unrollStore) return [];
    return this.unrollStore.listSpending().map((entry) => ({
      ...entry,
      exitState: this.unrollStore.getSpendingExit(entry.outpoint),
    }));
  }

  /**
   * Create an SDK AnchorBumper funded from Bitcoin Vault (`vaultKey`, or `userKey` exit proceeds:
   * the one that holds more confirmed sats: a fee transaction spends the coins of one key, and
   * Bitcoin takes none that is not confirmed). Unconfirmed sats count only when there is nothing else.
   */
  async getVaultBumper() {
    const netName = String(this.info?.network || "mutinynet").toLowerCase();
    const vaultBumper = await OnchainWallet.create(
      SingleKey.fromHex(this.vaultKey.privHex),
      netName,
      this.esploraProvider
    );
    const balances = async (bumper) => {
      const coins = await bumper.getCoins().catch(() => []);
      const sum = (list) => list.reduce((s, c) => s + Number(c.value || 0), 0);
      return { confirmed: sum(coins.filter((c) => c.status?.confirmed)), total: sum(coins) };
    };
    const exitBumper = await OnchainWallet.create(
      SingleKey.fromHex(this.userKey.privHex),
      netName,
      this.esploraProvider
    );
    const [vault, exit] = await Promise.all([balances(vaultBumper), balances(exitBumper)]);
    const by = vault.confirmed > 0 || exit.confirmed > 0 ? "confirmed" : "total";
    const [vaultBal, exitBal] = [vault[by], exit[by]];
    if (exitBal > vaultBal) {
      return { bumper: exitBumper, balanceSats: exitBal, address: this.exitPayment.address };
    }
    return { bumper: vaultBumper, balanceSats: vaultBal, address: this.vaultPayment.address };
  }

  async _resolveUnrollChain(outpoint, kind, positionId) {
    const [txid, voutStr] = String(outpoint).split(":");
    const vout = Number(voutStr || 0);
    const cached =
      kind === "spending" ? this.unrollStore?.getSpending(outpoint) : this.unrollStore?.getPosition(outpoint);
    if (cached?.chain?.length) {
      return { entry: cached, hasOfflineCache: true };
    }
    if (this.arkOnline === false) {
      throw new Error("Arkade server is offline and no cached unroll chain exists for this coin");
    }
    const { chain, psbtsByTxid } = await this._fetchChainAndPsbts(txid, vout);
    const known = cached || (kind === "spending" ? this.unrollStore?.getSpendingExit(outpoint)?.vtxo : null);
    const entry = {
      outpoint,
      txid,
      vout,
      value: Number(known?.value || 0),
      kind,
      ...(positionId ? { positionId } : {}),
      chain,
      psbtsByTxid,
      cachedAt: Date.now(),
    };
    if (kind === "spending") this.unrollStore?.upsertSpending(entry);
    else this.unrollStore?.upsertPosition(entry);
    return { entry, hasOfflineCache: true };
  }

  /**
   * Inspect L1 unroll cost, Vault fee coverage, confirmed hops, and sibling-contract risks before
   * broadcasting any Bitcoin L1 transactions.
   */
  async planUnroll({ outpoint, kind = "position", positionId = null }) {
    const { entry, hasOfflineCache } = await this._resolveUnrollChain(outpoint, kind, positionId);
    const ids = nonCommitmentTxids(entry.chain);
    const statuses = await Promise.all(
      ids.map(async (id) => {
        try {
          return { id, ...(await this.esploraProvider.getTxStatus(id)) };
        } catch {
          return { id, confirmed: false };
        }
      })
    );
    const targetSt = statuses.find((s) => s.id === entry.txid);
    const unconfirmedHops = statuses.filter((s) => !s.confirmed).length;
    const feeRate = Math.max(1, Number(await this.esploraProvider.getFeeRate().catch(() => 2)) || 2);
    const estimatedFeeSats = estimateUnrollCostSats(unconfirmedHops, feeRate);
    const { balanceSats, address } = await this.getVaultBumper();

    const positions = Object.values(loadPositions());
    const chainByOutpoint = new Map();
    for (const p of positions) {
      if (p?.status !== "open" || !p.vtxoTxid || p.onchain) continue;
      const op = `${p.vtxoTxid}:${Number(p.vtxoVout || 0)}`;
      const c = this.unrollStore?.getPosition(op);
      if (c?.chain?.length) chainByOutpoint.set(op, c.chain);
      else if (this.arkOnline !== false) {
        try {
          const { chain, psbtsByTxid } = await this._fetchChainAndPsbts(p.vtxoTxid, p.vtxoVout);
          chainByOutpoint.set(op, chain);
          this.unrollStore?.upsertPosition({
            outpoint: op,
            txid: p.vtxoTxid,
            vout: Number(p.vtxoVout || 0),
            value: Number(p.totalCollateralSats || 0),
            kind: "position",
            positionId: p.positionId,
            chain,
            psbtsByTxid,
            cachedAt: Date.now(),
          });
        } catch {}
      }
    }
    const { harmedPositions, unknownCount } = findHarmedSiblings(
      outpoint,
      entry.chain,
      positions,
      chainByOutpoint
    );

    return {
      outpoint,
      kind,
      alreadyConfirmed: Boolean(targetSt?.confirmed),
      confirmedBlockTime: targetSt?.confirmed ? Number(targetSt.block_time || 0) : 0,
      totalHops: ids.length,
      unconfirmedHops,
      feeRate,
      estimatedFeeSats,
      bumperBalanceSats: balanceSats,
      bumperAddress: address,
      sufficientFunds: Boolean(targetSt?.confirmed) || balanceSats >= estimatedFeeSats,
      harmedPositions,
      unknownSiblings: unknownCount,
      hasOfflineCache,
    };
  }

  /**
   * Execute one non-blocking unroll step via `Unroll.Session`, using cached virtual PSBTs first so
   * exits succeed even when Arkade is offline.
   */
  async executeUnrollStep({ outpoint, kind = "position", positionId = null }) {
    if (kind === "position" && positionId && !this._mayLeave(positionId)) {
      throw new Error("This contract is being renewed right now; try again in a few minutes");
    }
    const { entry } = await this._resolveUnrollChain(outpoint, kind, positionId);
    const { bumper } = await this.getVaultBumper();
    const repo = this.unrollStore ? toVirtualTxRepository(this.unrollStore) : undefined;
    const session = new Unroll.Session(
      { txid: entry.txid, vout: entry.vout, chain: entry.chain },
      bumper,
      this.esploraProvider,
      this.indexerProvider,
      repo
    );

    const step = await session.next();
    // Note: never await step.do() on StepType.WAIT, because SDK doWait() polls infinitely until block confirmation.
    if (step.type === Unroll.StepType.UNROLL || step.type === Unroll.StepType.DONE) {
      await step.do();
    }

    const stepTxid = step.tx?.id || step.txid || null;
    const done = step.type === Unroll.StepType.DONE;
    const prevSteps =
      kind === "position" && positionId
        ? Number(loadPositions()[positionId]?.l1Exit?.stepsDone || 0)
        : Number(this.unrollStore?.getSpendingExit(outpoint)?.stepsDone || 0);
    const nextSteps = step.type === Unroll.StepType.UNROLL ? prevSteps + 1 : prevSteps;
    const stage = done ? "waiting_csv" : "unrolling";

    if (kind === "position" && positionId) {
      const map = loadPositions();
      const pos = map[positionId];
      if (pos) {
        pos.l1Exit = {
          ...(pos.l1Exit || {}),
          stage,
          stepsDone: nextSteps,
          lastTxid: stepTxid || pos.l1Exit?.lastTxid || null,
          waitingConfirm: step.type === Unroll.StepType.WAIT,
          updatedAt: Date.now(),
        };
        if (done) {
          pos.onchain = true;
          const st = await this.esploraProvider.getTxStatus(entry.txid).catch(() => null);
          if (st?.confirmed && st.block_time) pos.onchainBlockTime = Number(st.block_time);
        }
        savePositions(map);
      }
    } else if (this.unrollStore) {
      this.unrollStore.setSpendingExit(outpoint, {
        stage,
        stepsDone: nextSteps,
        lastTxid: stepTxid,
        waitingConfirm: step.type === Unroll.StepType.WAIT,
        vtxo: entry,
      });
    }

    return {
      stepType: step.type,
      txid: stepTxid,
      stage,
      stepsDone: nextSteps,
      waitingConfirm: step.type === Unroll.StepType.WAIT,
      done,
    };
  }

  /** When the contract coin of `pos` expires according to its cached exit chain, for when Arkade is offline; 0: not known. */
  cachedCoinExpiry(pos) {
    return chainExpiresAt(this.unrollStore?.getPosition(`${pos?.vtxoTxid}:${Number(pos?.vtxoVout || 0)}`)?.chain);
  }

  _saveAutoExit(positionId, coin, patch) {
    const map = loadPositions();
    const pos = map[positionId];
    if (!pos || pos.status !== "open" || pos.vtxoTxid !== coin) return { state: "gone" };
    pos.autoExit = { ...(autoExitOf(pos) || {}), coin, at: Date.now(), ...patch };
    savePositions(map);
    return pos.autoExit;
  }

  /**
   * One step of putting the contract coin of a position onchain, without the user (see
   * auto-unroll.js for when). Returns the state it saves as `autoExit`:
   *   "unrolling"  a transaction is onchain or on its way there; call again
   *   "retry"      the network did not accept the step yet; call again
   *   "funding"    sats for the fees are on their way to the Vault; call again
   *   "no_funds"   `needSats` more are needed at `address`, and Spending cannot pay them
   *   "too_costly" the fees (`costSats`) are above `maxCostSats`
   *   "onchain"    done: the contract is on Bitcoin
   *   "locked"     a transaction that is not finished holds the coin; its LP gets a little longer
   *   "gone"       nothing to do any more: the coin was settled, renewed or swept
   *   "unsure"     Arkade is offline and an earlier transaction may have spent the coin
   *   "lost"       the operator took the coin of a step that the LP finished on Bitcoin
   * Once a step is onchain the exit is finished whatever it costs: halfway, the coin is lost.
   */
  async autoUnrollStep(positionId, { maxCostSats = Infinity } = {}) {
    const pos = loadPositions()[positionId];
    if (!pos || pos.status !== "open" || pos.onchain) return { state: "gone" };
    if (!this._mayLeave(positionId)) return { state: "renewing" }; // no exit of a coin that is in a batch
    const coinId = pos.vtxoTxid;
    const outpoint = `${coinId}:${Number(pos.vtxoVout || 0)}`;
    const save = (patch) => this._saveAutoExit(positionId, coinId, patch);
    const prevFundAt = Number(save({}).fundAt || 0); // its turn is now, also when this step fails

    const r = this.arkOnline === false ? null : await this.indexerProvider.getVtxos({ outpoints: [{ txid: coinId, vout: Number(pos.vtxoVout || 0) }] }).catch(() => null);
    const coin = r?.vtxos?.[0];
    if (coin && !coin.isUnrolled && (coin.isSpent || coin.isSwept)) {
      const fl = pos.checkpointInFlight;
      const own = spentByTx(coin, fl?.arkTxid);
      if (coin.isSwept || !(await this._heldByUnfinishedTx(coin))) {
        // it went through after all, maybe while the coin was leaving: go on with what it made
        if (own && !coin.isSwept) await this.resumeCheckpointInFlight(positionId, { applyOnly: true });
        return save({ state: "gone" });
      }
      // "Spent", but by a transaction that never became final: the contract is still this coin, and
      // is lost when it expires here. An honest LP finishes the step within minutes.
      const seen = autoExitOf(pos);
      const lockedAt = own ? Number(fl.startedAt || 0) * 1000 : seen?.lockedBy === coin.arkTxId ? seen.lockedAt : Date.now();
      if (!autoExitBegun(pos) && Date.now() - lockedAt < STALE_FINISH_AFTER_MS) return save({ state: "locked", lockedAt, lockedBy: coin.arkTxId });
    }
    if (!coin && !autoExitBegun(pos) && (pos.checkpointInFlight || pos.pendingRenew)) return save({ state: "unsure" });

    const plan = await this.planUnroll({ outpoint, kind: "position", positionId });
    if (!plan.alreadyConfirmed && !autoExitBegun(pos)) {
      if (plan.estimatedFeeSats > maxCostSats) return save({ state: "too_costly", costSats: plan.estimatedFeeSats });
      const wait = await this._fundUnroll(save, prevFundAt, plan.estimatedFeeSats);
      if (wait) return wait;
    }
    const notYet = await this._beforeLateStep(autoExitOf(pos), coinId, save, prevFundAt, plan.estimatedFeeSats);
    if (notYet) return notYet;
    const before = loadPositions()[positionId]?.l1Exit;
    let res;
    try {
      res = await this.executeUnrollStep({ outpoint, kind: "position", positionId });
    } catch (err) {
      const refused = await this._refusedLateStep(err, autoExitOf(pos), coinId);
      if (refused) return save({ state: refused });
      if (!/insufficient funds/i.test(String(err?.message || err))) throw err;
      // it costs more than the wallet holds: that may be more than the user's share is worth
      if (!autoExitBegun(pos) && plan.bumperBalanceSats >= maxCostSats) return save({ state: "too_costly", costSats: plan.bumperBalanceSats });
      // the fee rate rose on the way, or this transaction is larger than estimated
      return (await this._fundUnroll(save, prevFundAt, plan.estimatedFeeSats, { refused: true })) || save({ state: "retry" });
    }
    if (res.done) return save({ state: "onchain" });
    if (res.waitingConfirm) {
      // a transaction of this exit is on the network, also when the user or a lagging explorer hid that
      return save({ state: "unrolling", ...(autoExitBegun(loadPositions()[positionId]) ? {} : { steps: 1, stepAt: Date.now() }) });
    }
    // the SDK does not say when the network refuses a step: look
    if (await this._txKnown(res.txid)) {
      return save({ state: "unrolling", stepAt: Date.now(), steps: Number(autoExitOf(loadPositions()[positionId])?.steps || 0) + 1 });
    }
    const map = loadPositions();
    if (map[positionId]) {
      if (before) map[positionId].l1Exit = before;
      else delete map[positionId].l1Exit;
      savePositions(map);
    }
    return save({ state: (await this._lateStepLost(autoExitOf(pos), coinId)) ? "lost" : "retry" });
  }

  /** Whether another transaction took the coin that the last one of a late step needs (see late-step.js). */
  async _lateStepLost(exit, arkTxid) {
    if (!exit?.ckTxid) return false;
    const res = await fetch(`${this.esploraUrl || getEsploraUrl()}/tx/${exit.ckTxid}/outspend/0`).catch(() => null);
    const spend = res?.ok ? await res.json().catch(() => null) : null;
    return Boolean(spend?.spent && spend.status?.confirmed && spend.txid !== arkTxid);
  }

  /**
   * What must happen before the last transaction of a late step is sent: the saved state, or null
   * when it can go, or is on the network already. The wallet would pay its fee with sats that are not
   * confirmed when it has no others, and Bitcoin refuses that; so its fee must be there, confirmed.
   */
  async _beforeLateStep(exit, arkTxid, save, fundAt, costSats) {
    if (!exit?.ckTxid || (await this._txKnown(arkTxid))) return null;
    if (await this._lateStepLost(exit, arkTxid)) return save({ state: "lost" }); // no sats for a coin that is gone
    return this._fundUnroll(save, fundAt, costSats);
  }

  /** The state when Bitcoin refused the last transaction of a late step because a coin it spends is not there; else null. */
  async _refusedLateStep(err, exit, arkTxid) {
    if (!exit?.ckTxid || !/missingorspent|missing-inputs|orphan|txn-mempool-conflict/i.test(String(err?.message || err))) return null;
    return (await this._lateStepLost(exit, arkTxid)) ? "lost" : "retry";
  }

  /** Closed positions whose payout this wallet still has to put on Bitcoin (see late-step.js). */
  latePayoutsDue() {
    return latePayoutsDue(loadPositions());
  }

  /** One step of that, with the states of autoUnrollStep(). When it is done, the payout is claimed under Spending. */
  async latePayoutStep(positionId) {
    const save = (patch) => {
      const map = loadPositions();
      const pos = map[positionId];
      if (!pos?.latePayout) return { state: "gone" };
      pos.latePayout = { ...pos.latePayout, at: Date.now(), ...patch };
      savePositions(map);
      return pos.latePayout;
    };
    const latePayout = save({}); // its turn is now, also when this step fails
    const { outpoint, fundAt } = latePayout;
    if (!outpoint) return { state: "gone" };
    const arkTxid = outpoint.split(":")[0];
    const costSats = estimateUnrollCostSats(1, Math.max(1, Number(await this.esploraProvider.getFeeRate().catch(() => 2)) || 2));
    const notYet = await this._beforeLateStep(latePayout, arkTxid, save, fundAt, costSats);
    if (notYet) return notYet;
    let res;
    try {
      res = await this.executeUnrollStep({ outpoint, kind: "spending" });
    } catch (err) {
      const refused = await this._refusedLateStep(err, latePayout, arkTxid);
      if (refused) return save({ state: refused });
      if (!/insufficient funds/i.test(String(err?.message || err))) throw err;
      return (await this._fundUnroll(save, fundAt, costSats, { refused: true })) || save({ state: "retry" });
    }
    if (res.done) return save({ state: "onchain" });
    if (res.waitingConfirm || (await this._txKnown(res.txid))) return save({ state: "unrolling" });
    return save({ state: (await this._lateStepLost(latePayout, arkTxid)) ? "lost" : "retry" });
  }

  /**
   * Whether Arkade calls `coin` spent only because of a transaction that was submitted and never
   * finished.
   */
  async _heldByUnfinishedTx(coin) {
    return Boolean(coin?.isSpent && coin.arkTxId && !coin.settledBy) && !(await this._txFinal(coin.arkTxId));
  }

  /** Whether Bitcoin's network has this transaction, confirmed or not. */
  async _txKnown(txid) {
    const res = await fetch(`${this.esploraUrl || getEsploraUrl()}/tx/${txid}/status`).catch(() => null);
    return Boolean(res?.ok);
  }

  /**
   * See that the Vault can pay `costSats` of unroll fees: null when it can, else the state that
   * `save(patch)` saved. `fundAt`: when sats were last moved for this exit.
   * What is missing comes from Spending, through an Arkade batch, which needs only the operator.
   */
  async _fundUnroll(save, fundAt, costSats, { refused = false } = {}) {
    const vb = await this.getVaultBalance();
    if (vb.error) throw new Error("the balance of the Bitcoin Vault could not be read");
    const sum = (payout, confirmed) =>
      vb.utxos.filter((u) => Boolean(u.payout) === payout && Boolean(u.status?.confirmed) === confirmed).reduce((s, u) => s + Number(u.value || 0), 0);
    const plan = unrollFunding(costSats, {
      refused,
      vault: { confirmed: sum(false, true), unconfirmed: sum(false, false) },
      payouts: { confirmed: sum(true, true), unconfirmed: sum(true, false) },
      spending: this.arkOnline === false ? 0 : Number((await this.wallet.getBalance().catch(() => null))?.available || 0),
    });
    if (plan.state === "ready") return null;
    if (plan.state === "wait") return save({ state: "funding" });
    if (Date.now() - Number(fundAt || 0) < FUND_RETRY_MS) return save({}); // as it was
    const short = { state: "no_funds", needSats: plan.sats, address: this.vaultPayment.address };
    if (plan.state === "short") return save(short);
    save({ state: "funding", fundAt: Date.now() });
    try {
      const fundTxid = await this.moveArkadeToVault(plan.all ? "all" : plan.sats);
      return save({ state: "funding", movedSats: plan.sats, fundTxid: String(fundTxid || "") });
    } catch (err) {
      console.warn(`[auto-exit] moving fees to the Vault failed:`, err?.message || err);
      return save(short);
    }
  }

  /** Check L1 confirmation + BIP-68 CSV maturity for a confirmed contract or Spending VTXO. */
  async getCsvStatus(txid, exitDelaySecs = Number(this.exitDelaySecs || 512)) {
    const esploraUrl = this.esploraUrl || getEsploraUrl();
    const get = async (path) => {
      const res = await fetch(`${esploraUrl}${path}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    };
    const st = await get(`/tx/${txid}/status`).catch(() => null);
    if (!st?.confirmed) {
      return csvMaturityStatus({ confirmed: false, blockTime: 0, tipMedianTime: 0, exitDelaySecs });
    }
    const tipHash = (await (await fetch(`${esploraUrl}/blocks/tip/hash`)).text()).trim();
    const tipBlock = await get(`/block/${tipHash}`);
    return csvMaturityStatus({
      confirmed: true,
      blockTime: Number(st.block_time || 0),
      tipMedianTime: Number(tipBlock.mediantime || Math.floor(Date.now() / 1000)),
      exitDelaySecs,
    });
  }

  /**
   * Sweep matured unrolled Spending VTXOs into the pure L1 Bitcoin Vault via DefaultVtxo CSV leaf
   * (100% independent of `arkd`, works when Arkade is completely offline).
   */
  async claimUnrolledSpendingVtxos(outpoints) {
    const list = Array.isArray(outpoints) ? outpoints : [outpoints];
    const cachedMap = new Map(this.listCachedSpendingVtxos().map((v) => [v.outpoint, v]));
    const coins = [];
    for (const op of list) {
      const entry = cachedMap.get(op) || this.unrollStore?.getSpending(op);
      if (!entry?.txid || !(Number(entry.value) > 0)) {
        throw new Error(`Missing cached coin details for ${op}`);
      }
      const csv = await this.getCsvStatus(entry.txid, Number(this.exitDelaySecs || 512));
      if (!csv.ready) {
        const mins = csv.remainingSecs == null ? "?" : Math.ceil(csv.remainingSecs / 60);
        throw new Error(
          csv.stage === "unconfirmed"
            ? `${op.slice(0, 10)}… is not confirmed on L1 yet`
            : `CSV timelock not elapsed yet (~${mins} min remaining)`
        );
      }
      const esploraUrl = this.esploraUrl || getEsploraUrl();
      const spendRes = await fetch(`${esploraUrl}/tx/${entry.txid}/outspend/${entry.vout}`);
      if (spendRes.ok) {
        const spend = await spendRes.json();
        if (spend?.spent) {
          this.unrollStore?.setSpendingExit(op, { stage: "claimed", claimTxid: spend.txid || null });
          throw new Error(`${op.slice(0, 10)}… was already spent onchain (${(spend.txid || "").slice(0, 12)}…)`);
        }
      }
      coins.push({ txid: entry.txid, vout: entry.vout, value: entry.value, serverXOnly: await this._serverKeyOnBitcoin(entry.txid, entry.vout) });
    }

    const esploraUrl = this.esploraUrl || getEsploraUrl();
    const feeRate = Math.max(1, Number(await this.esploraProvider.getFeeRate().catch(() => 2)) || 2);
    const built = await buildSpendingCsvSweepTx({
      coins,
      userKey: this.userKey,
      serverXOnly: this.serverXOnly,
      exitDelaySecs: Number(this.exitDelaySecs || 512),
      destAddress: this.vaultPayment.address,
      feeRateSatVb: feeRate,
      network: this.btcNet || btc.TEST_NETWORK,
    });

    const res = await fetch(`${esploraUrl}/tx`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: built.rawTxHex,
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Broadcast failed: ${text || res.status}`);
    const claimTxid = text.trim() || built.txid;

    for (const op of list) {
      this.unrollStore?.setSpendingExit(op, { stage: "claimed", claimTxid });
    }
    return {
      claimTxid,
      inputSats: built.inputSats,
      outputSats: built.outputSats,
      feeSats: built.feeSats,
    };
  }

  /**
   * Finalize and broadcast the pre-signed post-term last-price refund tx directly to Bitcoin L1 once
   * the position is onchain, Leaf 1 CSV has elapsed, and `tip.mediantime > refund.refund_height`.
   * It is for when the contract's oracles are gone: while enough of them still sign prices this
   * throws `{ oraclesAnswer, oraclesNeeded }`, unless the user wants it anyway. Nothing that cannot
   * be reached (relays, Arkade, the LP) ever blocks it.
   */
  async broadcastL1Refund(positionId, { evenIfOraclesAnswer = false } = {}) {
    const map = loadPositions();
    const pos = map[positionId];
    if (!pos) throw new Error("Unknown position");
    const ref = pos.exitSuite?.refund;
    if (!ref?.tx_hex || !ref.user_sig || !ref.lp_sig) {
      throw new Error("Position has no co-signed refund transaction");
    }
    const esploraUrl = this.esploraUrl || getEsploraUrl();
    const getJson = async (path) => {
      const r = await fetch(`${esploraUrl}${path}`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    };
    const vout = Number(pos.vtxoVout || 0);
    const csv = await this.getCsvStatus(pos.vtxoTxid, refundDelaySecs(ref.tx_hex));
    if (!csv.ready) {
      throw new Error(
        csv.stage === "unconfirmed"
          ? "Position VTXO is not confirmed on L1 yet"
          : `Refund delay not elapsed yet (~${Math.ceil((csv.remainingSecs || 0) / 60)} min remaining)`
      );
    }
    const tipHash = (await (await fetch(`${esploraUrl}/blocks/tip/hash`)).text()).trim();
    const tipBlock = await getJson(`/block/${tipHash}`);
    const tipMediantime = Number(tipBlock?.mediantime || Math.floor(Date.now() / 1000));
    if (!(tipMediantime > Number(ref.refund_height || 0))) {
      throw new Error(`Refund timelock not reached yet (unlocks after ${ref.refund_height})`);
    }
    const needed = Number(pos.oracleQuorum?.threshold || 0);
    if (!evenIfOraclesAnswer && needed > 0) {
      const up = await oraclesAnswering({
        oraclePubsHex: (pos.oracleQuorum.oracles || []).map((o) => o.pubkey),
        relays: getNostrRelays(),
      }).catch(() => []);
      if (up.length >= needed) {
        const err = new Error(`${up.length} Nostracles of this contract still work: use Force Exit for a fair price`);
        throw Object.assign(err, { oraclesAnswer: up.length, oraclesNeeded: needed });
      }
    }
    const finalized = finalizeRefundTx({
      refund: ref,
      totalCollateralSats: pos.totalCollateralSats,
      contractPkScriptHex: pos.contractPkScriptHex,
      contractTapTreeHex: pos.contractTapTreeHex,
      exitScriptHex: pos.exitScriptHex,
      exitControlBlockHex: pos.exitSuite?.exit_control_block || "",
      userPubHex: pos.userPubHex || this.userKey.pubHex,
      lpPubHex: pos.lpPubHex || pos.lpPubkey,
    });
    const res = await fetch(`${esploraUrl}/tx`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: finalized.rawSignedTxHex,
    });
    const text = await res.text();
    const spend = await getJson(`/tx/${pos.vtxoTxid}/outspend/${vout}`).catch(() => null);
    if (!res.ok && !(spend?.spent && String(spend.txid || "").toLowerCase() === finalized.txid)) {
      throw new Error(`Refund broadcast failed: ${text || res.status}`);
    }
    const txid = text.trim() || finalized.txid;
    pos.status = "closed";
    pos.settledOnchain = true;
    pos.closedAt = Math.floor(Date.now() / 1000);
    pos.closeTxid = txid;
    pos.refunded = true;
    savePositions(map);
    return { refundTxid: txid, txid, lockTime: finalized.lockTime };
  }
}

/**
 * What an action says when it needs the Arkade server and the server cannot be reached: the
 * wallet started from cached server info, or a request failed for lack of a connection.
 */
/** How often, with Arkade offline, the explorer is asked about a coin nobody is moving onchain. */
export const OFFLINE_STATUS_EVERY_MS = 10 * 60_000;

export const ARK_OFFLINE_MESSAGE =
  "The Arkade server cannot be reached right now, so this has to wait until it is back. Your funds are safe: under Emergency / L1 you can still take them to Bitcoin.";

/** Actions that cannot work without the Arkade server (onchain and oracle paths are not here). */
export const ARK_ACTIONS = [
  "moveVaultToArkade",
  "moveArkadeToVault",
  "onboard",
  "sendArk",
  "createLightningInvoice",
  "payLightningInvoice",
  "requestMutinynetFaucet",
  "recoverStuckLock",
  "recoverStuckTx",
  "refundOrphanContract",
  "openPosition",
  "prepareRoll",
  "commitRoll",
  "rollPosition",
  "renewPosition",
  "recoverPayout",
  "closePosition",
];

// How browsers word a request that never reached the server (Chrome, Firefox, Safari, Node), and the Arkade SDK
const NO_CONNECTION_RE = /failed to fetch|networkerror|load failed|fetch failed|network request failed|\b(arkade|indexer) request failed/i;

/**
 * Before an Arkade action, check the server again if the wallet knows it as offline; after one
 * fails for lack of a connection, check whether the server is gone. Either way the user gets
 * ARK_OFFLINE_MESSAGE instead of a bare "Failed to fetch" or "cannot read properties of null".
 * Any other error is passed on unchanged.
 */
function requireArk(name, fn) {
  return async function (...args) {
    if (this.arkOnline === false || !this.wallet) {
      const st = await this.checkArkStatus();
      if (!st?.online) throw new Error(ARK_OFFLINE_MESSAGE);
    }
    try {
      return await fn.apply(this, args);
    } catch (err) {
      if (NO_CONNECTION_RE.test(String(err?.message || ""))) {
        const st = await this.checkArkStatus().catch(() => null);
        if (!st?.online) throw new Error(ARK_OFFLINE_MESSAGE);
      }
      throw err;
    }
  };
}

for (const name of ARK_ACTIONS) {
  const fn = BrowserP2pFiatWallet.prototype[name];
  if (typeof fn !== "function") throw new Error(`ARK_ACTIONS names an unknown method: ${name}`);
  BrowserP2pFiatWallet.prototype[name] = requireArk(name, fn);
}
