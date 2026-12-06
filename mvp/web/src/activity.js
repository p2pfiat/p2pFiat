// The activity log: what each wallet transaction was (lock, roll, close) and the BTC price when
// it happened. Arkade's history has neither, and a roll that pays nothing out does not appear
// there at all, because it only spends the contract coin. The log lives beside the positions in
// localStorage and is keyed by txid: { [txid]: { kind, positionId, ..., at, px: { USD, EUR } } }.
// A price is only stored when it is known for that moment; it is never guessed later.
// Pure and DOM-free so it can be unit-tested in Node.

export const LS_ACTIVITY = "p2pfiat_activity_log";
export const ACTIVITY_MAX_ENTRIES = 500;
/** A live price may be stored for a transaction at most this old, and itself be this old. */
export const PRICE_MAX_AGE_MS = 10 * 60_000;

const HEX_64 = /^[0-9a-f]{64}$/;
const CURRENCIES = ["USD", "EUR"];
const normTxid = (t) => String(t || "").trim().toLowerCase();

/** The txid a wallet history entry is known by. */
export function historyTxid(tx) {
  return normTxid(tx?.key?.arkTxid || tx?.key?.commitmentTxid || tx?.key?.boardingTxid);
}

// Fill in what is missing; a stored field (the first price included) is never replaced.
function put(log, txid, fields) {
  const id = normTxid(txid);
  if (!HEX_64.test(id)) return false;
  const old = log[id] || {};
  const next = { ...old };
  for (const [k, v] of Object.entries(fields)) {
    if (k === "px" || v === undefined || v === null) continue;
    if (next[k] === undefined) next[k] = v;
  }
  for (const [cur, v] of Object.entries(fields.px || {})) {
    if (Number(v) > 0 && !next.px?.[cur]) next.px = { ...next.px, [cur]: Number(v) };
  }
  if (JSON.stringify(next) === JSON.stringify(old)) return false;
  log[id] = next;
  return true;
}

/** Record the lock, rolls and close of every position. Mutates `log`; true when it changed. */
export function recordPositions(log, positions) {
  let changed = false;
  const add = (txid, fields) => {
    if (put(log, txid, fields)) changed = true;
  };
  for (const p of Object.values(positions || {})) {
    if (!p || p.status === "pending") continue;
    const cur = String(p.currency || "USD").toUpperCase();
    const base = {
      positionId: p.positionId,
      side: p.side === "long" ? "long" : "short",
      currency: cur,
      notional: Number(p.notional ?? p.notionalUsd ?? 0) || undefined,
    };
    const ms = (secs) => (Number(secs) > 0 ? Number(secs) * 1000 : undefined);
    const spot = Number(p.openSpotPrice ?? p.openSpotUsd ?? 0);
    const rolls = Number(p.rollCount || 0);
    if (p.renewedTxid && p.renewedTxid === p.vtxoTxid) {
      // the coin was renewed, nothing else; what came before was logged before
      add(p.vtxoTxid, { ...base, kind: "renew", at: ms(p.renewedAt) });
    } else if (rolls > 0) {
      add(p.vtxoTxid, {
        ...base,
        kind: "roll",
        roll: rolls,
        at: ms(p.lastRolledAt),
        paidSats: Number(p.lastRollUserSurplusSats || 0),
        px: { [cur]: spot },
      });
      // openSpotPrice is the roll's price now, so the transaction before it gets no price here
      add(
        p.prevVtxoTxid,
        rolls === 1
          ? { ...base, kind: "open", at: ms(p.openedAt) }
          : { ...base, kind: "roll", roll: rolls - 1 }
      );
    } else {
      add(p.vtxoTxid, { ...base, kind: "open", at: ms(p.openedAt), px: { [cur]: spot } });
    }
    add(p.closeTxid, {
      ...base,
      kind: "close",
      at: ms(p.closedAt),
      px: { [cur]: Number(p.closeSpotUsd || 0) },
    });
  }
  return changed;
}

function isRecent(tx, now) {
  const at = Number(tx?.createdAt || 0);
  return at > 0 && Math.abs(now - at) <= PRICE_MAX_AGE_MS;
}

/** True when a recent transaction still lacks a price, so a fresh spot is worth fetching. */
export function needsPrice(log, txs, now = Date.now()) {
  return (txs || []).some((tx) => {
    const id = historyTxid(tx);
    return HEX_64.test(id) && isRecent(tx, now) && CURRENCIES.some((c) => !log[id]?.px?.[c]);
  });
}

/**
 * Store the live price with transactions that just happened.
 * `quotes` is { USD: { price, at }, EUR: {...} }. Mutates `log`; true when it changed.
 */
export function stampPrices(log, txs, quotes, now = Date.now()) {
  const px = {};
  for (const cur of CURRENCIES) {
    const q = quotes?.[cur];
    if (Number(q?.price) > 0 && now - Number(q.at || 0) <= PRICE_MAX_AGE_MS) px[cur] = Number(q.price);
  }
  if (Object.keys(px).length === 0) return false;
  let changed = false;
  for (const tx of txs || []) {
    if (!isRecent(tx, now)) continue;
    if (put(log, historyTxid(tx), { at: Number(tx.createdAt), px })) changed = true;
  }
  return changed;
}

/** Keep the newest entries. */
export function pruneLog(log, max = ACTIVITY_MAX_ENTRIES) {
  const entries = Object.entries(log);
  if (entries.length <= max) return log;
  return Object.fromEntries(entries.sort((a, b) => Number(b[1].at || 0) - Number(a[1].at || 0)).slice(0, max));
}

/** The stored price of an entry: in `currency`, else in any stored currency, else null. */
export function priceAt(entry, currency) {
  const px = entry?.px || {};
  const cur = px[currency] ? currency : CURRENCIES.find((c) => px[c]);
  return cur ? { currency: cur, price: px[cur] } : null;
}

/**
 * Rows for the feed, newest first: the wallet's history plus rolls that are not in it.
 * Only rolls that moved no money are filtered; one that paid out changed the balance, so it
 * always stays visible. `rollCount` counts the filterable rolls, shown or not.
 */
export function buildActivityRows({ txs = [], log = {}, showRolls = false, limit = 10 } = {}) {
  const rows = (txs || []).map((tx) => {
    const id = historyTxid(tx);
    return { id, tx, entry: log[id] || null, at: Number(tx.createdAt || 0) };
  });
  const seen = new Set(rows.map((r) => r.id));
  const rolls = Object.entries(log)
    .filter(([id, e]) => e.kind === "roll" && e.at && !seen.has(id))
    .map(([id, entry]) => ({ id, tx: null, entry, at: Number(entry.at) }));
  const paidOut = (r) => Number(r.entry.paidSats) > 0;
  const quiet = rolls.filter((r) => !paidOut(r));
  // a transaction without a time is not confirmed yet: on top
  const time = (r) => r.at || Number.MAX_SAFE_INTEGER;
  const all = [...rows, ...rolls.filter(paidOut), ...(showRolls ? quiet : [])].sort((a, b) => time(b) - time(a));
  return { rows: all.slice(0, limit), rollCount: quiet.length };
}

/** Splits sorted activity rows into the `limit` most recent items and any `older` items. */
export function splitRecentActivityRows(rows = [], limit = 5) {
  const list = Array.isArray(rows) ? rows : [];
  const max = Math.max(0, Math.floor(Number(limit) || 0));
  return {
    recent: list.slice(0, max),
    older: list.slice(max),
  };
}

export function loadActivity(storage = globalThis.localStorage) {
  try {
    const v = JSON.parse(storage.getItem(LS_ACTIVITY) || "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** Best effort: the log is never worth failing a wallet operation for. */
export function saveActivity(log, storage = globalThis.localStorage) {
  try {
    storage.setItem(LS_ACTIVITY, JSON.stringify(pruneLog(log)));
  } catch {}
}
