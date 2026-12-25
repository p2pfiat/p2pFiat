// Automatic background recovery for submitted-but-unfinalized Arkade transactions.
// Pure and DOM-free so it can run both in the web wallet and in Node unit tests.

import { confirmingKind } from "./confirming.js";

const PERMANENT_ERROR_RE =
  /no pending transaction|expired|no coin of this wallet is locked|no position with the same contract address/i;

/**
 * Collect ordered recovery targets from locally stored positions and Arkade-discovered
 * stuck transactions, deduplicating orphan txs that already match a tracked pending lock.
 */
export function collectRecoveryTargets({ positions, stuckTxs, nowSecs = Math.floor(Date.now() / 1000) } = {}) {
  const posList = Array.isArray(positions) ? positions : Object.values(positions || {});
  const seenTxids = new Set();
  const targets = [];

  for (const p of posList) {
    if (p?.status !== "pending" || p?.awaitingFinalize !== true || !p?.vtxoTxid || !p?.positionId) continue;
    const arkTxid = String(p.vtxoTxid).toLowerCase();
    seenTxids.add(arkTxid);
    if (confirmingKind(p, nowSecs)) continue; // Arkade is still working on it
    targets.push({ kind: "lock", key: `lock:${p.positionId}`, id: p.positionId, arkTxid });
  }

  for (const t of stuckTxs || []) {
    if (!t || t.positionId || !t.arkTxid) continue;
    const arkTxid = String(t.arkTxid).toLowerCase();
    if (seenTxids.has(arkTxid)) continue;
    seenTxids.add(arkTxid);
    targets.push({ kind: "tx", key: `tx:${arkTxid}`, arkTxid });
  }

  return targets;
}

/** True when a recovery error cannot be solved by retrying later. */
export function isPermanentRecoveryError(err) {
  return PERMANENT_ERROR_RE.test(String(err?.message || err || ""));
}

/**
 * Coordinates automatic background retries for pending lock and orphan-tx recoveries
 * with per-target exponential backoff, a permanent-error cutoff, and a busy guard.
 */
export function createAutoRecoverer({
  runLock,
  runTx,
  isBusy = () => false,
  onStateChange = () => {},
  onRecovered = () => {},
  now = () => Date.now(),
  backoffMs = [30_000, 60_000, 120_000, 300_000],
  maxAttempts = 5,
} = {}) {
  const state = new Map();
  let running = false;

  const getState = (key) => {
    const entry = state.get(key);
    return entry ? { ...entry } : null;
  };

  const reset = (key) => {
    state.delete(key);
    onStateChange();
  };

  const prune = (activeKeys) => {
    const active = activeKeys instanceof Set ? activeKeys : new Set(activeKeys || []);
    let changed = false;
    for (const [k, entry] of state) {
      if (!entry.inFlight && !active.has(k)) {
        state.delete(k);
        changed = true;
      }
    }
    if (changed) onStateChange();
  };

  const runOnce = async ({ positions, stuckTxs } = {}) => {
    if (running || isBusy()) return { attempted: 0, recovered: 0, failed: 0 };
    const targets = collectRecoveryTargets({ positions, stuckTxs });
    prune(targets.map((t) => t.key));
    if (targets.length === 0) return { attempted: 0, recovered: 0, failed: 0 };

    running = true;
    let attempted = 0;
    let recovered = 0;
    let failed = 0;
    try {
      for (const target of targets) {
        if (isBusy()) break;
        const prev = state.get(target.key);
        if (prev?.inFlight || prev?.permanent || (prev?.attempts || 0) >= maxAttempts) continue;
        if (prev?.nextAttemptAt && now() < prev.nextAttemptAt) continue;

        state.set(target.key, {
          inFlight: true,
          attempts: prev?.attempts || 0,
          nextAttemptAt: prev?.nextAttemptAt || 0,
          lastError: prev?.lastError || "",
          permanent: false,
        });
        onStateChange();
        attempted++;

        try {
          const res = target.kind === "lock" ? await runLock(target.id) : await runTx(target.arkTxid);
          state.delete(target.key);
          recovered++;
          onStateChange();
          await onRecovered(target, res);
        } catch (err) {
          const attempts = (prev?.attempts || 0) + 1;
          const permanent = isPermanentRecoveryError(err);
          const delay = backoffMs[Math.min(attempts - 1, backoffMs.length - 1)] ?? 30_000;
          state.set(target.key, {
            inFlight: false,
            attempts,
            nextAttemptAt: now() + delay,
            lastError: err?.message || String(err),
            permanent,
          });
          failed++;
          onStateChange();
        }
      }
    } finally {
      running = false;
    }
    return { attempted, recovered, failed };
  };

  return { getState, reset, prune, runOnce };
}
