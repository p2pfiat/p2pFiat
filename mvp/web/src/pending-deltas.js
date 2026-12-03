// Pure tracker for instant pending balance deltas across the 4 wallet tiers
// (`stable`, `spending`, `vault`, `long`). Zero DOM/browser imports so Node tests
// can exercise it directly.

const TIERS = ["stable", "spending", "vault", "long"];

function cleanDeltas(deltas = {}) {
  const clean = {};
  for (const tier of TIERS) {
    const val = Number(deltas[tier]);
    if (Number.isFinite(val) && val !== 0) {
      clean[tier] = val;
    }
  }
  return clean;
}

function normalizeBaseline(baseline = {}) {
  const base = {};
  for (const tier of TIERS) {
    base[tier] = Number(baseline[tier] || 0);
  }
  return base;
}

/**
 * Track optimistic pending balance deltas (`pending +XX` / `pending -XX`) while
 * transactions or L1 transfers are in flight or awaiting confirmation.
 */
export function createPendingDeltaTracker({ maxTtlMs = 30 * 60_000 } = {}) {
  let nextId = 1;
  const entries = new Map();

  function setEntry(
    key,
    {
      deltas = {},
      baseline = {},
      sticky = false,
      ttlMs = null,
      clearOnArkRefresh = false,
      clearWhenNoBoarding = false,
      nowMs = Date.now(),
    } = {}
  ) {
    const id = String(key);
    const clean = cleanDeltas(deltas);
    if (Object.keys(clean).length === 0) {
      entries.delete(id);
      return null;
    }
    const effectiveTtl = Number(ttlMs) > 0 ? Number(ttlMs) : maxTtlMs;
    entries.set(id, {
      id,
      deltas: clean,
      baseline: normalizeBaseline(baseline),
      sticky: Boolean(sticky),
      ttlMs: effectiveTtl,
      clearOnArkRefresh: Boolean(clearOnArkRefresh),
      clearWhenNoBoarding: Boolean(clearWhenNoBoarding),
      sawBoarding: false,
      createdAtMs: Number(nowMs || Date.now()),
    });
    return id;
  }

  function add(opts = {}) {
    return setEntry(`pd-${nextId++}`, opts);
  }

  function upsert(key, opts = {}) {
    if (key == null || key === "") return null;
    return setEntry(String(key), opts);
  }

  function remove(id) {
    if (!id) return false;
    return entries.delete(id);
  }

  function updateAmount(id, deltas = {}) {
    const entry = entries.get(id);
    if (!entry) return false;
    for (const tier of TIERS) {
      if (!(tier in deltas)) continue;
      const val = Number(deltas[tier]);
      if (!Number.isFinite(val) || val === 0) {
        delete entry.deltas[tier];
      } else {
        entry.deltas[tier] = val;
      }
    }
    if (Object.keys(entry.deltas).length === 0) {
      entries.delete(id);
    }
    return true;
  }

  function reconcile(currentBalances = {}, nowMs = Date.now(), opts = {}) {
    const {
      liveArkRefresh = false,
      boardingTotalSats = null,
      autoOnboardInFlight = false,
    } = opts || {};
    for (const [id, entry] of entries.entries()) {
      const ttl = Number(entry.ttlMs) > 0 ? Number(entry.ttlMs) : maxTtlMs;
      if (nowMs - entry.createdAtMs > ttl) {
        entries.delete(id);
        continue;
      }
      if (liveArkRefresh && entry.clearOnArkRefresh) {
        entries.delete(id);
        continue;
      }
      if (entry.clearWhenNoBoarding && typeof boardingTotalSats === "number") {
        if (boardingTotalSats > 0) {
          entry.sawBoarding = true;
        } else if (entry.sawBoarding && !autoOnboardInFlight && "spending" in entry.deltas) {
          delete entry.deltas.spending;
        }
      }
      if (entry.sticky) {
        for (const [tier, delta] of Object.entries(entry.deltas)) {
          const cur = Number(currentBalances[tier] || 0);
          const base = Number(entry.baseline[tier] || 0);
          const eps = tier === "stable" ? 0.01 : 1;
          if (delta > 0 && cur >= base + eps) {
            delete entry.deltas[tier];
          } else if (delta < 0 && cur <= base - eps) {
            delete entry.deltas[tier];
          }
        }
      }
      if (Object.keys(entry.deltas).length === 0) {
        entries.delete(id);
      }
    }
  }

  function totals({ excludeKey = null } = {}) {
    const sum = { stable: 0, spending: 0, vault: 0, long: 0 };
    const skip = excludeKey != null && excludeKey !== "" ? String(excludeKey) : null;
    for (const [id, entry] of entries.entries()) {
      if (skip !== null && id === skip) continue;
      for (const tier of TIERS) {
        const v = Number(entry.deltas[tier] || 0);
        if (Number.isFinite(v)) sum[tier] += v;
      }
    }
    return sum;
  }

  function clearAll() {
    entries.clear();
  }

  function size() {
    return entries.size;
  }

  return { add, upsert, remove, updateAmount, reconcile, totals, clearAll, size };
}

/**
 * Route an incoming satoshi amount to its destination wallet tier: when Receive in USD/EUR
 * (Auto-Stabilize) is active and the amount meets `minStableFiat`, show it directly as pending
 * in `stable` instead of flashing through `spending` first.
 */
export function resolveIncomingPendingDeltas({
  sats,
  autoStabilize = false,
  spotPrice = 0,
  minStableFiat = 1,
} = {}) {
  const cleanSats = Math.round(Number(sats) || 0);
  if (!Number.isFinite(cleanSats) || cleanSats <= 0) return {};
  const spot = Number(spotPrice);
  if (autoStabilize && Number.isFinite(spot) && spot > 0) {
    const fiat = Number(((cleanSats / 1e8) * spot).toFixed(2));
    if (fiat >= Number(minStableFiat || 1)) {
      return { stable: fiat };
    }
  }
  return { spending: cleanSats };
}

/**
 * Format a tier's net pending delta into a `{ text, tone }` pill descriptor, or `null`
 * when negligible/zero.
 */
export function formatPendingDelta(tier, amount, currencySymbol = "$") {
  const v = Number(amount);
  if (!Number.isFinite(v)) return null;
  if (tier === "stable") {
    if (Math.abs(v) < 0.01) return null;
    const sign = v > 0 ? "+" : "-";
    return {
      tone: v > 0 ? "pos" : "neg",
      text: `pending ${sign}${currencySymbol}${Math.abs(v).toFixed(2)}`,
    };
  }
  const sats = Math.round(v);
  if (Math.abs(sats) < 1) return null;
  const sign = sats > 0 ? "+" : "-";
  return {
    tone: sats > 0 ? "pos" : "neg",
    text: `pending ${sign}${Math.abs(sats).toLocaleString("en-US")} sats`,
  };
}
