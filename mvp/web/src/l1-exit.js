// Pure L1 exit (Exit from Ark) vs DLC dispute exit (Exit from DLC) logic and offline caching.
// Shared between the browser wallet (wallet.js / main.js) and offline Node unit tests.
import { DefaultVtxo, SingleKey, Transaction, timelockToSequence } from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex, base64 } from "@scure/base";
import { refundDelaySecs } from "./contract-check.js";
import { lockedUntil, partyExitDelaySecs } from "./long-lock.js";

export const EXIT_STEP_VBYTES = 350;
export const CSV_MARGIN_SECS = 600;
export const SPENDING_SWEEP_VBYTES_PER_IN = 110;
export const SPENDING_SWEEP_OVERHEAD_VBYTES = 60;
export const DUST_SATS = 350;

export const LS_UNROLL_CACHE_PREFIX = "p2pfiat_unroll_cache_v1_";
export const LS_ARK_INFO_CACHE = "p2pfiat_ark_info_v1";

/** Unique non-commitment txids from an Arkade indexer chain array. */
export function nonCommitmentTxids(chain) {
  if (!Array.isArray(chain)) return [];
  const ids = [];
  const seen = new Set();
  for (const t of chain) {
    if (!t?.txid) continue;
    if (String(t.type || "").toLowerCase().includes("commitment")) continue;
    if (!seen.has(t.txid)) {
      seen.add(t.txid);
      ids.push(t.txid);
    }
  }
  return ids;
}

/** Estimate total L1 CPFP unroll fee in sats for `unconfirmedHops` at `feeRateSatVb`. */
export function estimateUnrollCostSats(unconfirmedHops, feeRateSatVb = 2) {
  const hops = Math.max(0, Number(unconfirmedHops) || 0);
  const rate = Math.max(1, Number(feeRateSatVb) || 1);
  return Math.ceil(hops * EXIT_STEP_VBYTES * rate);
}

/**
 * Evaluate whether an onchain VTXO's BIP-68 CSV relative timelock has matured.
 * Matches `mvp/src/lp-exit.mjs`: uses chain tip median time + safety margin.
 */
export function csvMaturityStatus({
  confirmed,
  blockTime,
  tipMedianTime,
  exitDelaySecs,
  marginSecs = CSV_MARGIN_SECS,
}) {
  const now = Number(tipMedianTime || 0);
  if (!confirmed) {
    return { ready: false, stage: "unconfirmed", remainingSecs: null, unlockAt: null, tipMedianTime: now };
  }
  const unlockAt = Number(blockTime || 0) + Number(exitDelaySecs || 0) + Number(marginSecs || 0);
  const remainingSecs = Math.max(0, unlockAt - now);
  return {
    ready: remainingSecs === 0,
    stage: remainingSecs === 0 ? "ready" : "waiting_csv",
    remainingSecs,
    unlockAt,
    blockTime: Number(blockTime || 0),
    tipMedianTime: now,
  };
}

/**
 * Detect other open offchain DLC positions whose ancestor tree shares a non-commitment transaction
 * with `targetChain`. Unrolling exposes shared ancestors and can break sibling exits after ~68 min.
 */
export function findHarmedSiblings(targetOutpoint, targetChain, openPositions, chainByOutpoint) {
  const steps = new Set(nonCommitmentTxids(targetChain));
  const harmedPositions = [];
  let unknownCount = 0;

  for (const p of Array.isArray(openPositions) ? openPositions : []) {
    if (!p || p.status !== "open" || p.onchain) continue;
    const op = `${p.vtxoTxid}:${Number(p.vtxoVout || 0)}`;
    if (op === targetOutpoint || steps.has(p.vtxoTxid)) continue;

    const rawChain =
      chainByOutpoint instanceof Map ? chainByOutpoint.get(op) : chainByOutpoint?.[op];
    const ancestors = nonCommitmentTxids(rawChain);
    if (ancestors.length === 0) {
      unknownCount++;
      continue;
    }
    if (ancestors.some((txid) => steps.has(txid))) {
      harmedPositions.push({
        positionId: p.positionId,
        vtxoTxid: p.vtxoTxid,
        collateralSats: Number(p.totalCollateralSats || 0),
        notional: Number(p.notional ?? p.notionalUsd ?? 0),
        currency: String(p.currency || "USD").toUpperCase(),
      });
    }
  }

  return { harmedPositions, unknownCount };
}

/**
 * Compute per-position availability for Ark exit vs DLC exit paths.
 * Enforces: Exit from Ark is always possible offchain; Force Exit from DLC requires LP offline/refusal.
 */
export function evaluatePositionExitPolicy({
  pos,
  arkOnline = true,
  lpState = "unknown",
  closeRefused = false,
  legacy = false,
  csvReady = false,
  togetherReady = csvReady, // closing with the other side: a v9 long waits longer to settle alone
  exitDelaySecs = null,
  csvUnlockAt = null,
  tipMedianTime = null,
  nowSecs = Math.floor(Date.now() / 1000),
  stepStuck = false,
  keyClosed = false, // Arkade signs no more for this contract's server key (server-key.js)
}) {
  const isL1Position = Boolean(pos?.onchain);
  const hasDispute = Boolean(pos?.disputeScriptHex);
  const hasOffchainDispute = Number(pos?.disputeManifest?.manifest_version || 0) >= 5;
  const canExitArk = !isL1Position;
  const arkOnlineWarning = canExitArk && arkOnline !== false && !keyClosed;
  const chainNow = Number(tipMedianTime || Math.floor(Date.now() / 1000));
  // v9: while this user's long is locked, nothing but moving the coin to Bitcoin is possible
  // Onchain the lock is a delay that the CSV status checks, so the end of the term is read off the
  // same clock as the LP and the card do; the offchain leaves follow Bitcoin's own time.
  const locked = lockedUntil(pos?.disputeManifest, pos?.userPubHex, isL1Position ? nowSecs : chainNow);
  const lockText = locked ? `This long is locked until ${new Date(locked * 1000).toLocaleString()}; it can be closed after that.` : null;
  const canCoopCloseOnArk = !isL1Position && !locked && !legacy && arkOnline !== false && !keyClosed;
  const canRollOrRenew = !isL1Position && !legacy && !keyClosed;

  // a close or roll the LP left unfinished: it may say it is online, the user need not wait for it
  const lpAllowsForce = Boolean(legacy) || lpState === "offline" || Boolean(closeRefused) || Boolean(stepStuck);
  const ref = pos?.exitSuite?.refund;
  const hasSignedRefund = Boolean(ref?.tx_hex && ref?.user_sig && ref?.lp_sig);
  const refundUnlockAt = Number(ref?.refund_height || 0);
  const refundUnlocked = hasSignedRefund && chainNow > refundUnlockAt;

  if (isL1Position) {
    const requiresCsvWait = !csvReady;
    const closeSent = Boolean(pos.disputeBroadcastTxid); // waits for a block: nothing else to sign
    const canCoopCloseOnL1 = !legacy && !locked && !closeSent && Boolean(pos?.exitScriptHex) && Boolean(pos?.contractPkScriptHex);
    // the refund waits longer onchain than the dispute leaves; older refunds do not
    let extraWait = 0;
    let refundReadable = true;
    try {
      if (hasSignedRefund) {
        const own = partyExitDelaySecs(pos.disputeManifest, pos.userPubHex, pos.exitDelaySecs || exitDelaySecs || 512);
        extraWait = Math.max(0, refundDelaySecs(ref.tx_hex) - own);
      }
    } catch {
      refundReadable = false; // a damaged record must not break the list of positions
    }
    const refundOpensAt = csvUnlockAt ? Math.max(refundUnlockAt, Number(csvUnlockAt) + extraWait) : null;
    const refundWaits = extraWait >= 512 && !(refundOpensAt && chainNow >= refundOpensAt);
    const canBroadcastL1Refund = hasSignedRefund && !closeSent && refundReadable && !requiresCsvWait && refundUnlocked && !refundWaits;
    return {
      isL1Position,
      canExitArk,
      arkOnlineWarning,
      canCoopCloseOnArk,
      canCoopCloseOnL1,
      canRollOrRenew,
      // onchain the refund's clock runs: the user must not have to wait for the LP to refuse a close
      canForceExitDlc: hasDispute && !locked && !closeSent,
      canForceExitDlcOnArk: false,
      togetherWait: !togetherReady,
      offerForceExit: hasDispute && !locked && !closeSent && !requiresCsvWait && lpAllowsForce,
      hasSignedRefund,
      refundUnlockAt: refundOpensAt || refundUnlockAt,
      refundUnlocked: refundUnlocked && !requiresCsvWait && !refundWaits,
      canBroadcastL1Refund,
      refundBlockReason: !hasSignedRefund
        ? "No co-signed refund transaction stored for this position."
        : !refundReadable
          ? "The stored refund transaction cannot be read."
        : closeSent
          ? "The closing transaction is sent and waits for a Bitcoin block."
        : requiresCsvWait
          ? "Waiting for L1 exit delay (CSV) before the refund can broadcast."
          : !refundUnlocked
            ? "Refund timelock not reached yet (unlocks 24h after term end)."
            : refundWaits
              ? `The refund waits ${waitText(extraWait)} longer than the other exits, so that either side can settle at a fresh oracle price first.`
              : null,
      requiresArkExitFirst: false,
      requiresCsvWait,
      phase2Note: false,
      blockReason: !hasDispute
        ? "Legacy position has no Nostracle dispute path."
        : locked
          ? lockText
        : closeSent
          ? "The closing transaction is sent and waits for a Bitcoin block."
        : requiresCsvWait
          ? csvUnlockAt
            ? `Possible from ${new Date((nowSecs + Math.max(0, csvUnlockAt - chainNow)) * 1000).toLocaleString()}.`
            : "Waiting for L1 exit delay (CSV) before the L1 close tx can confirm."
          : !lpAllowsForce
            ? "LP is online — Close on L1 at Spot is cheaper and faster. Use Force Exit if the LP stalls."
            : null,
    };
  }

  // the unfinished step holds the coin on Arkade: only the exit through Bitcoin can spend it
  const canForceExitDlcOnArk = hasDispute && !locked && hasOffchainDispute && arkOnline !== false && lpAllowsForce && !stepStuck && !keyClosed;
  return {
    isL1Position,
    canExitArk,
    arkOnlineWarning,
    canCoopCloseOnArk,
    canCoopCloseOnL1: false,
    canRollOrRenew,
    canForceExitDlc: hasDispute && !locked && lpAllowsForce && !stepStuck && !keyClosed,
    canForceExitDlcOnArk,
    hasSignedRefund,
    refundUnlockAt,
    refundUnlocked,
    canBroadcastL1Refund: false,
    refundBlockReason: null,
    requiresArkExitFirst: Boolean(stepStuck) || keyClosed || !hasOffchainDispute || arkOnline === false,
    requiresCsvWait: false,
    phase2Note: false,
    blockReason: !hasDispute
      ? "Legacy position has no Nostracle dispute path."
      : locked
        ? lockText
      : stepStuck
        ? "The unfinished step holds this coin on Arkade: first do step 1 (Exit from Ark), then this button opens."
      : keyClosed
        ? "Arkade no longer signs for this contract: first do step 1 (Exit from Ark). On Bitcoin it can be closed with the other side or through the Nostracles."
      : !lpAllowsForce
        ? "LP is online — use Close at Spot first. Force Exit unlocks automatically if Close fails or LP goes offline."
        : null,
  };
}

function emptyStoreState() {
  return { updatedAt: 0, spending: {}, positions: {}, spendingExits: {}, extraPsbts: {} };
}

function pruneOrphanPsbts(state) {
  const keep = new Set();
  for (const bucket of [state.spending, state.positions]) {
    for (const entry of Object.values(bucket || {})) {
      for (const txid of nonCommitmentTxids(entry?.chain)) keep.add(txid);
    }
  }
  for (const txid of Object.keys(state.extraPsbts || {})) {
    if (!keep.has(txid)) delete state.extraPsbts[txid];
  }
}

/**
 * Per-account offline cache for VTXO unroll chains, virtual transaction PSBTs, and active
 * Spending L1 exit state so unilateral exits still work when `arkd` is completely unreachable.
 */
export function createOfflineUnrollStore(storage, userPubHex, scope = "") {
  const pub = String(userPubHex || "").trim().toLowerCase();
  const s = String(scope || "").trim();
  const key = s ? `${LS_UNROLL_CACHE_PREFIX}${pub}__${s}` : `${LS_UNROLL_CACHE_PREFIX}${pub}`;

  const read = () => {
    if (!storage || !pub) return emptyStoreState();
    try {
      const parsed = JSON.parse(storage.getItem(key) || "null");
      if (!parsed || typeof parsed !== "object") return emptyStoreState();
      return {
        updatedAt: Number(parsed.updatedAt || 0),
        spending: parsed.spending || {},
        positions: parsed.positions || {},
        spendingExits: parsed.spendingExits || {},
        extraPsbts: parsed.extraPsbts || {},
      };
    } catch {
      return emptyStoreState();
    }
  };

  // The exit progress (spendingExits) is small and must survive; the cached chains and PSBTs are
  // large and can be fetched again while Arkade is online. When the browser's storage is full,
  // drop the cached chains of coins that are not being exited and try once more.
  const write = (data) => {
    if (!storage || !pub) return;
    try {
      storage.setItem(key, JSON.stringify({ ...data, updatedAt: Date.now() }));
      return;
    } catch (err) {
      const slim = { ...data, spending: {}, extraPsbts: { ...(data.extraPsbts || {}) } };
      for (const [op, entry] of Object.entries(data.spending || {})) {
        const ex = data.spendingExits?.[op];
        if (ex && ex.stage !== "claimed") slim.spending[op] = entry;
      }
      pruneOrphanPsbts(slim);
      try {
        storage.setItem(key, JSON.stringify({ ...slim, updatedAt: Date.now() }));
      } catch {
        throw err;
      }
    }
  };

  const upsertBucket = (bucketName, entry) => {
    if (!entry?.outpoint) return;
    const s = read();
    const { psbtsByTxid, ...rest } = entry;
    if (psbtsByTxid && typeof psbtsByTxid === "object") {
      Object.assign(s.extraPsbts, psbtsByTxid);
    }
    s[bucketName][entry.outpoint] = rest;
    write(s);
  };

  return {
    key,
    read,
    write,
    upsertSpending(entry) {
      upsertBucket("spending", entry);
    },
    upsertPosition(entry) {
      upsertBucket("positions", entry);
    },
    getSpending(outpoint) {
      return read().spending[outpoint] || null;
    },
    getPosition(outpoint) {
      return read().positions[outpoint] || null;
    },
    getSpendingExit(outpoint) {
      return read().spendingExits[outpoint] || null;
    },
    setSpendingExit(outpoint, patch) {
      if (!outpoint) return null;
      const s = read();
      const prev = s.spendingExits[outpoint] || {};
      const next = { ...prev, ...patch, outpoint, updatedAt: Date.now() };
      s.spendingExits[outpoint] = next;
      write(s);
      return next;
    },
    listSpending() {
      const s = read();
      const out = { ...s.spending };
      // Keep any spending VTXO that has an active/unclaimed L1 exit so refreshes don't hide it.
      for (const [op, st] of Object.entries(s.spendingExits)) {
        if (!out[op] && st?.vtxo) out[op] = st.vtxo;
      }
      return Object.values(out);
    },
    pruneSpending(liveOutpoints) {
      const live = new Set(liveOutpoints || []);
      const s = read();
      let changed = false;
      for (const op of Object.keys(s.spending)) {
        if (live.has(op)) continue;
        const exitSt = s.spendingExits[op];
        if (exitSt && exitSt.stage !== "claimed") continue;
        delete s.spending[op];
        changed = true;
      }
      if (changed) {
        pruneOrphanPsbts(s);
        write(s);
      }
    },
    prunePositions(openOutpoints) {
      const open = new Set(openOutpoints || []);
      const s = read();
      let changed = false;
      for (const op of Object.keys(s.positions)) {
        if (!open.has(op)) {
          delete s.positions[op];
          changed = true;
        }
      }
      if (changed) {
        pruneOrphanPsbts(s);
        write(s);
      }
    },
    clear() {
      if (storage && pub) storage.removeItem(key);
    },
  };
}

/** Wipe all accounts' offline unroll caches and cached Ark server info (on logout/reset). */
export function clearAllUnrollCaches(storage) {
  if (!storage) return;
  const keysToRemove = [LS_ARK_INFO_CACHE];
  if (typeof storage.length === "number" && typeof storage.key === "function") {
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && (k.startsWith(LS_UNROLL_CACHE_PREFIX) || k.startsWith(`${LS_ARK_INFO_CACHE}__`))) {
        keysToRemove.push(k);
      }
    }
  }
  for (const k of keysToRemove) storage.removeItem(k);
}

/**
 * Expose an `@arkade-os/sdk` `VirtualTxRepository` backed by our offline unroll store so
 * `Unroll.Session` can resolve cached virtual PSBTs without contacting the Arkade indexer.
 */
export function toVirtualTxRepository(store) {
  return {
    version: 1,
    async getVirtualTx(txid) {
      const s = store.read();
      const findIn = (map) => {
        for (const item of Object.values(map || {})) {
          if (item?.psbtsByTxid?.[txid]) return item.psbtsByTxid[txid];
        }
        return null;
      };
      const psbt = s.extraPsbts?.[txid] || findIn(s.positions) || findIn(s.spending) || null;
      return psbt ? { txid, psbt, expiresAt: null, type: 0, spends: [] } : null;
    },
    async upsertVirtualTxs(txs) {
      if (!Array.isArray(txs) || txs.length === 0) return;
      const s = store.read();
      for (const t of txs) {
        if (t?.txid && t?.psbt) s.extraPsbts[t.txid] = t.psbt;
      }
      store.write(s);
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

function arkInfoCacheKey(scope = "") {
  const s = String(scope || "").trim();
  return s ? `${LS_ARK_INFO_CACHE}__${s}` : LS_ARK_INFO_CACHE;
}

function waitText(secs) {
  const days = Math.round(secs / 86_400);
  return days >= 2 ? `${days} days` : secs >= 72_000 ? "a day" : `${Math.round(secs / 60)} minutes`;
}

export function saveCachedArkInfo(storage, info, scope = "") {
  if (!storage || !info?.signerPubkey) return;
  try {
    storage.setItem(
      arkInfoCacheKey(scope),
      JSON.stringify({
        signerPubkey: info.signerPubkey,
        unilateralExitDelay: Number(info.unilateralExitDelay),
        network: info.network || "mutinynet",
        dust: Number(info.dust || DUST_SATS),
        checkpointTapscript: info.checkpointTapscript || "",
        cachedAt: Date.now(),
      })
    );
  } catch {}
}

export function loadCachedArkInfo(storage, scope = "") {
  if (!storage) return null;
  try {
    const j = JSON.parse(storage.getItem(arkInfoCacheKey(scope)) || "null");
    return j?.signerPubkey ? j : null;
  } catch {
    return null;
  }
}

/**
 * Summarize everything held on the active Arkade server and estimate the Bitcoin Vault (L1) sats
 * required for CPFP unilateral unrolls, powering the central Emergency Exit to L1 view.
 */
export function summarizeEmergencyL1State({
  arkOnline = true,
  positions = [],
  spendingVtxos = [],
  vaultBalanceSats = 0,
  feeRateSatVb = 2,
  positionChains = null,
} = {}) {
  const openArkPositions = [];
  const l1Positions = [];
  for (const p of Array.isArray(positions) ? positions : []) {
    if (!p || p.status !== "open") continue;
    if (p.onchain) l1Positions.push(p);
    else openArkPositions.push(p);
  }
  const activeSpendingVtxos = (Array.isArray(spendingVtxos) ? spendingVtxos : []).filter(
    (v) => v?.exitState?.stage !== "claimed"
  );

  const spendingTotalSats = activeSpendingVtxos.reduce((s, v) => s + Number(v?.value || 0), 0);
  const arkPositionCollateralSats = openArkPositions.reduce(
    (s, p) => s + Number(p?.totalCollateralSats || 0),
    0
  );
  const unrollingCount =
    openArkPositions.filter((p) => p?.l1Exit?.stage === "unrolling").length +
    activeSpendingVtxos.filter((v) => v?.exitState?.stage && v.exitState.stage !== "claimed").length;

  let estimatedHops = 0;
  for (const v of activeSpendingVtxos) {
    const hops = nonCommitmentTxids(v?.chain).length;
    estimatedHops += hops > 0 ? hops : 1;
  }
  for (const p of openArkPositions) {
    const op = p?.vtxoTxid ? `${p.vtxoTxid}:${Number(p.vtxoVout || 0)}` : "";
    const chain = positionChains instanceof Map ? positionChains.get(op) : positionChains?.[op];
    const hops = nonCommitmentTxids(chain).length;
    estimatedHops += hops > 0 ? hops : 1;
  }

  const estimatedMinFeeSats = estimateUnrollCostSats(estimatedHops, feeRateSatVb);
  const totalArkItems = openArkPositions.length + activeSpendingVtxos.length;
  const vaultSats = Math.max(0, Math.round(Number(vaultBalanceSats) || 0));

  return {
    arkOnline: Boolean(arkOnline),
    cachedSpendingCount: activeSpendingVtxos.length,
    spendingTotalSats,
    openArkPositionsCount: openArkPositions.length,
    l1PositionsCount: l1Positions.length,
    arkPositionCollateralSats,
    unrollingCount,
    estimatedHops,
    estimatedMinFeeSats,
    vaultBalanceSats: vaultSats,
    needsVaultFunding: totalArkItems > 0 && estimatedMinFeeSats > vaultSats,
    totalArkItems,
  };
}

/** Export all cached offline unroll data and open positions for manual disaster backup. */
export function exportOfflineUnrollBackup({ store, positions = {}, arkInfo = null, arkUrl = "" } = {}) {
  return {
    v: 1,
    exportedAt: Date.now(),
    arkUrl: String(arkUrl || ""),
    arkInfo: arkInfo
      ? {
          signerPubkey: arkInfo.signerPubkey || "",
          unilateralExitDelay: Number(arkInfo.unilateralExitDelay || 0),
          network: arkInfo.network || "mutinynet",
          dust: Number(arkInfo.dust || DUST_SATS),
        }
      : null,
    unrollStore: store?.read?.() || emptyStoreState(),
    openPositions: Object.values(positions || {}).filter((p) => p?.status === "open"),
  };
}

/** The id of a virtual transaction stored as base64 PSBT, or null when it does not parse. */
function psbtTx(psbtB64) {
  try {
    return Transaction.fromPSBT(base64.decode(String(psbtB64)), {
      allowUnknownInputs: true,
      allowUnknownOutputs: true,
    });
  } catch {
    return null;
  }
}

/**
 * Import an exported offline unroll backup JSON into `store` without clobbering active exit progress.
 *
 * A backup file comes from outside, so nothing in it is trusted. An entry is taken only when
 *  - its coin belongs to this wallet: a Spending coin pays `ownSpendingScriptHex`, a position coin
 *    pays the contract script of an open position of this wallet (`positionScripts`, outpoint ->
 *    pkScript hex);
 *  - the coin's own transaction is in the file (or already cached), parses, has that txid, and its
 *    output pays that script with the entry's amount;
 *  - every other step of its unroll chain is there too, each PSBT under its own txid.
 * Otherwise a file could show coins that are not the user's as an offline balance, or make an exit
 * broadcast someone else's transactions and pay their fees from the user's Vault.
 * Only the PSBTs of accepted chains are imported. Returns counts, including `rejected`.
 */
export function importOfflineUnrollBackup(store, rawText, { ownSpendingScriptHex = "", positionScripts = null } = {}) {
  if (!store || typeof store.read !== "function" || typeof store.write !== "function") {
    throw new Error("Offline unroll store unavailable");
  }
  let parsed;
  try {
    parsed = typeof rawText === "string" ? JSON.parse(rawText) : rawText;
  } catch {
    throw new Error("Invalid backup JSON");
  }
  if (!parsed || parsed.v !== 1 || !parsed.unrollStore || typeof parsed.unrollStore !== "object") {
    throw new Error("Unrecognized offline exit cache backup format");
  }
  const inc = parsed.unrollStore;
  const cur = store.read();
  const own = String(ownSpendingScriptHex || "").trim().toLowerCase();
  const scriptOfPosition = (op) => {
    const v = positionScripts instanceof Map ? positionScripts.get(op) : positionScripts?.[op];
    return String(v || "").trim().toLowerCase();
  };
  const psbtFor = (txid, entry) => {
    const candidates = [entry?.psbtsByTxid?.[txid], inc.extraPsbts?.[txid], cur.extraPsbts?.[txid]];
    for (const c of candidates) {
      if (typeof c !== "string" || !c) continue;
      const tx = psbtTx(c);
      if (tx && tx.id === txid) return { psbt: c, tx };
    }
    return null;
  };

  let rejected = 0;
  const acceptedPsbts = {};
  const check = (op, entry, expectedScript) => {
    const m = /^([0-9a-f]{64}):(\d+)$/.exec(String(op));
    if (!m || !entry || !expectedScript) return false;
    const [, txid, voutStr] = m;
    const vout = Number(voutStr);
    if (String(entry.txid || "").toLowerCase() !== txid || Number(entry.vout || 0) !== vout) return false;
    if (!Array.isArray(entry.chain)) return false;
    const coin = psbtFor(txid, entry);
    if (!coin) return false;
    const out = coin.tx.getOutput(vout);
    if (!out?.script || hex.encode(out.script) !== expectedScript) return false;
    if (Number(entry.value) > 0 && BigInt(out.amount ?? -1n) !== BigInt(Math.round(Number(entry.value)))) return false;
    const steps = nonCommitmentTxids(entry.chain);
    if (!steps.includes(txid)) return false;
    const found = {};
    for (const stepTxid of steps) {
      const step = psbtFor(stepTxid, entry);
      if (!step) return false;
      found[stepTxid] = step.psbt;
    }
    Object.assign(acceptedPsbts, found);
    return true;
  };
  const clean = (entry) => {
    const { psbtsByTxid, ...rest } = entry;
    return rest;
  };

  let spendingImported = 0;
  let positionsImported = 0;
  for (const [op, entry] of Object.entries(inc.spending || {})) {
    if (cur.spending[op]) continue;
    if (check(op, entry, own)) {
      cur.spending[op] = clean(entry);
      spendingImported++;
    } else {
      rejected++;
    }
  }
  for (const [op, entry] of Object.entries(inc.positions || {})) {
    if (cur.positions[op]) continue;
    if (check(op, entry, scriptOfPosition(op))) {
      cur.positions[op] = clean(entry);
      positionsImported++;
    } else {
      rejected++;
    }
  }
  // exit progress only for coins this wallet now knows
  for (const [op, st] of Object.entries(inc.spendingExits || {})) {
    if (st && typeof st === "object" && !cur.spendingExits[op] && cur.spending[op]) cur.spendingExits[op] = st;
  }
  let psbtsImported = 0;
  for (const [txid, psbt] of Object.entries(acceptedPsbts)) {
    if (!cur.extraPsbts[txid]) {
      cur.extraPsbts[txid] = psbt;
      psbtsImported++;
    }
  }
  store.write(cur);
  return { spendingImported, positionsImported, psbtsImported, rejected };
}

/**
 * Build and sign an L1 sweep transaction claiming confirmed unrolled DefaultVtxo coins via their
 * unilateral CSV Tapscript exit leaf, paying directly to `destAddress` (the Bitcoin Vault). A coin
 * made under a key Arkade had before names it as `serverXOnly`.
 */
export async function buildSpendingCsvSweepTx({
  coins,
  userKey,
  serverXOnly,
  exitDelaySecs,
  destAddress,
  feeRateSatVb = 2,
  network = btc.TEST_NETWORK,
}) {
  if (!Array.isArray(coins) || coins.length === 0) {
    throw new Error("No unrolled Spending coins selected to claim");
  }
  if (!userKey?.privHex || !userKey?.pubXOnly) {
    throw new Error("Missing user signing key");
  }
  if (!(serverXOnly instanceof Uint8Array) || serverXOnly.length !== 32) {
    throw new Error("Missing Arkade server x-only pubkey");
  }
  if (!destAddress) throw new Error("Missing destination Bitcoin Vault address");
  try {
    btc.Address(network).decode(destAddress);
  } catch {
    throw new Error("Destination address does not match the active Bitcoin network");
  }

  const delayBig = BigInt(exitDelaySecs);
  const scriptOf = (serverPubKey) =>
    new DefaultVtxo.Script({ pubKey: userKey.pubXOnly, serverPubKey, csvTimelock: { type: "seconds", value: delayBig } });
  const exitLeaf = scriptOf(serverXOnly).exit();
  const csvSequence = timelockToSequence({ type: "seconds", value: delayBig });

  let totalIn = 0n;
  for (const c of coins) {
    const val = BigInt(c.value || 0);
    if (val <= 0n || !c.txid) throw new Error("Invalid VTXO coin entry");
    totalIn += val;
  }

  const vbytes = SPENDING_SWEEP_OVERHEAD_VBYTES + coins.length * SPENDING_SWEEP_VBYTES_PER_IN;
  const feeSats = BigInt(Math.ceil(vbytes * Math.max(1, Number(feeRateSatVb) || 1)));
  const outputSats = totalIn - feeSats;
  if (outputSats < BigInt(DUST_SATS)) {
    throw new Error(
      `Claim output (${outputSats} sats after ~${feeSats} sat fee) is below dust (${DUST_SATS} sats)`
    );
  }

  const tx = new Transaction({ version: 2 });
  for (const c of coins) {
    const userArkScript = scriptOf(c.serverXOnly || serverXOnly);
    tx.addInput({
      txid: c.txid,
      index: Number(c.vout || 0),
      sequence: csvSequence,
      tapLeafScript: [userArkScript.exit()],
      witnessUtxo: {
        amount: BigInt(c.value),
        script: userArkScript.pkScript,
      },
      sighashType: btc.SigHash.DEFAULT,
    });
  }
  tx.addOutputAddress(destAddress, outputSats, network);

  const identity = SingleKey.fromHex(hex.encode(hex.decode(userKey.privHex)));
  const signed = await identity.sign(tx);
  signed.finalize();

  return {
    rawTxHex: signed.hex,
    txid: signed.id,
    inputSats: Number(totalIn),
    outputSats: Number(outputSats),
    feeSats: Number(feeSats),
    csvSequence,
    exitLeaf,
  };
}
