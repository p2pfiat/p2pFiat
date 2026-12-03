// Pure browser balance snapshot cache (`localStorage`), zero DOM imports so Node tests
// can exercise it directly. Scoped by account owner (`pubHex`) so switching accounts never
// flashes the previous wallet's balances.

export const LS_BALANCE_SNAPSHOT = "p2pfiat_balance_snapshot";
export const BALANCE_SNAPSHOT_VERSION = 1;

function nonNegSats(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function posSpot(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function normCurrency(cur) {
  return String(cur || "USD").toUpperCase() === "EUR" ? "EUR" : "USD";
}

function normOwner(owner) {
  return String(owner || "").trim().toLowerCase();
}

function parseSnapshot(storage, expectedOwner = null) {
  if (!storage || typeof storage.getItem !== "function") return null;
  let parsed;
  try {
    const raw = storage.getItem(LS_BALANCE_SNAPSHOT);
    if (!raw) return null;
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || parsed.v !== BALANCE_SNAPSHOT_VERSION) {
    return null;
  }
  const owner = normOwner(parsed.owner);
  const wantOwner = normOwner(expectedOwner);
  if (wantOwner && owner !== wantOwner) {
    return null;
  }
  const spotsIn = parsed.spots && typeof parsed.spots === "object" ? parsed.spots : {};
  return {
    v: BALANCE_SNAPSHOT_VERSION,
    owner,
    availSats: nonNegSats(parsed.availSats),
    vaultSats: nonNegSats(parsed.vaultSats),
    vaultUnconfirmedSats: nonNegSats(parsed.vaultUnconfirmedSats),
    spots: {
      USD: posSpot(spotsIn.USD),
      EUR: posSpot(spotsIn.EUR),
    },
    currency: normCurrency(parsed.currency),
    savedAt: nonNegSats(parsed.savedAt),
  };
}

/**
 * Load the last cached balance & spot snapshot for the active owner (if present and valid).
 */
export function loadBalanceSnapshot(storage, expectedOwner = null) {
  return parseSnapshot(storage, expectedOwner);
}

/**
 * Persist a balance & spot snapshot for the active owner. Preserves existing positive spots
 * only when the previous snapshot belongs to the same owner.
 */
export function saveBalanceSnapshot(storage, snapshot = {}) {
  if (!storage || typeof storage.setItem !== "function") return null;
  const owner = normOwner(snapshot.owner);
  const existing = parseSnapshot(storage, null);
  const sameOwner = Boolean(existing && existing.owner === owner);
  const inSpots = snapshot.spots && typeof snapshot.spots === "object" ? snapshot.spots : {};
  const next = {
    v: BALANCE_SNAPSHOT_VERSION,
    owner,
    availSats: nonNegSats(snapshot.availSats),
    vaultSats: nonNegSats(snapshot.vaultSats),
    vaultUnconfirmedSats: nonNegSats(snapshot.vaultUnconfirmedSats),
    spots: {
      USD: posSpot(inSpots.USD) || (sameOwner ? posSpot(existing?.spots?.USD) : 0),
      EUR: posSpot(inSpots.EUR) || (sameOwner ? posSpot(existing?.spots?.EUR) : 0),
    },
    currency: normCurrency(snapshot.currency),
    savedAt: nonNegSats(snapshot.savedAt || Date.now()),
  };
  try {
    storage.setItem(LS_BALANCE_SNAPSHOT, JSON.stringify(next));
    return next;
  } catch {
    return null;
  }
}

/** Remove any cached balance snapshot from browser storage. */
export function clearBalanceSnapshot(storage) {
  if (!storage || typeof storage.removeItem !== "function") return;
  try {
    storage.removeItem(LS_BALANCE_SNAPSHOT);
  } catch {}
}
