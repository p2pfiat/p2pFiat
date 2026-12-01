// Pure tracker for instant pending balance deltas across the 4 wallet tiers
// (`stable`, `spending`, `vault`, `long`). Zero DOM/browser imports so Node tests
// can exercise it directly.

const TIERS = ["stable", "spending", "vault", "long"];

/**
 * Track optimistic pending balance deltas (`pending +XX` / `pending -XX`) while
 * transactions or L1 transfers are in flight or awaiting confirmation.
 */
export function createPendingDeltaTracker({ maxTtlMs = 30 * 60_000 } = {}) {
  let nextId = 1;
  const entries = new Map();

  function add({ deltas = {}, baseline = {}, sticky = false, nowMs = Date.now() } = {}) {
    const clean = {};
    for (const tier of TIERS) {
      const val = Number(deltas[tier]);
      if (Number.isFinite(val) && val !== 0) {
        clean[tier] = val;
      }
    }
    if (Object.keys(clean).length === 0) return null;
    const base = {};
    for (const tier of TIERS) {
      base[tier] = Number(baseline[tier] || 0);
    }
    const id = `pd-${nextId++}`;
    entries.set(id, {
      id,
      deltas: clean,
      baseline: base,
      sticky: Boolean(sticky),
      createdAtMs: Number(nowMs || Date.now()),
    });
    return id;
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

  function reconcile(currentBalances = {}, nowMs = Date.now()) {
    for (const [id, entry] of entries.entries()) {
      if (nowMs - entry.createdAtMs > maxTtlMs) {
        entries.delete(id);
        continue;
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

  function totals() {
    const sum = { stable: 0, spending: 0, vault: 0, long: 0 };
    for (const entry of entries.values()) {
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

  return { add, remove, updateAmount, reconcile, totals, clearAll, size };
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
