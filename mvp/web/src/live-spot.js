// Progressive GUI BTC spot price tracker & streaming feed / Nostracle subscriptions.
// Public exchange feeds bootstrap the UI immediately (strictly for GUI display, never for
// signing or validating transactions), and verified Nostracle readings progressively take over
// as soon as the first oracle responds and refine toward the multi-oracle median.

import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { computeEventId, withLegacyReadRelays } from "./offerbook.js";
import { parseKormirAttestation } from "./nostracle-client.js";
import { parseFeedSpot, GUARD_SOURCE_TIMEOUT_MS } from "./autoroll.js";
import {
  aggregateSpotPrices,
  fetchSpotReadings,
  medianOf,
  NOSTRACLE_EXCHANGES,
  nostracleMedian,
} from "./spot-methodology.js";

export const NOSTRACLE_SPOT_MAX_AGE_SECS = 2 * 3600;
/**
 * A Nostracle price goes before the public feeds only while it is this fresh. Nostracles attest
 * once an hour by default, so an older one can be a few percent off the market, and `spots` sets
 * amounts (a fiat send, Receive in USD/EUR, a forced exit's price), not only the header.
 */
export const NOSTRACLE_SPOT_FRESH_SECS = 10 * 60;
export const PUBLIC_SPOT_MAX_AGE_MS = 5 * 60_000;
export const LP_SPOT_MAX_AGE_MS = 10 * 60_000;

/**
 * Decode a kormir `OracleAttestation` from base64 Nostr `kind: 89` content.
 * Throws if truncated or malformed.
 */
export function parseKormirAttestationBrowser(base64Content) {
  return parseKormirAttestation(base64Content);
}

function normCur(cur) {
  const u = String(cur || "").trim().toUpperCase();
  return u === "USD" || u === "EUR" ? u : "";
}

function tagVal(tags, key) {
  for (const t of tags) {
    if (Array.isArray(t) && t[0] === key && typeof t[1] === "string") return t[1];
  }
  return "";
}

function inferAttestationCurrency(tags, eventId) {
  const nVals = [];
  for (const t of tags) {
    if (Array.isArray(t) && t[0] === "n" && typeof t[1] === "string") {
      nVals.push(t[1].trim().toUpperCase());
    }
  }
  if (nVals.length >= 2 && nVals[0] === "BTC") {
    const c = normCur(nVals[1]);
    if (c) return c;
  }
  const evLow = String(eventId || "").toLowerCase();
  if (evLow.startsWith("btcusd")) return "USD";
  if (evLow.startsWith("btceur")) return "EUR";
  return "";
}

function verifyNostrEventIntegrity(ev) {
  const pubHex = String(ev?.pubkey || "").trim().toLowerCase();
  const idHex = String(ev?.id || "").trim().toLowerCase();
  const sigHex = String(ev?.sig || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pubHex) || !/^[0-9a-f]{64}$/.test(idHex) || !/^[0-9a-f]{128}$/.test(sigHex)) {
    return false;
  }
  if (computeEventId(ev) !== idHex) return false;
  try {
    return schnorr.verify(hex.decode(sigHex), hex.decode(idHex), hex.decode(pubHex));
  } catch {
    return false;
  }
}

/**
 * The time a Nostracle price is for: the maturity in its event id (`btcusd-1796320800`), when
 * there is one. A social note (kind 1) can be published long after the attestation whose price it
 * repeats, so its `created_at` would make an old price look fresh. Returns 0 when unknown.
 */
export function priceTimeOfEventId(eventId) {
  const m = /-(\d{9,11})$/.exec(String(eventId || "").trim());
  return m ? Number(m[1]) : 0;
}

/**
 * Parse and verify a Nostracle spot price event (`kind: 89` kormir attestation or structured
 * `kind: 1` social price note) from an approved Nostracle pubkey. Returns `null` if invalid,
 * unapproved, expired, or unparseable.
 */
export function parseNostraclePriceEvent(
  ev,
  allowedPubkeys,
  { nowSecs = Math.floor(Date.now() / 1000), maxAgeSecs = NOSTRACLE_SPOT_MAX_AGE_SECS } = {}
) {
  if (!ev || typeof ev !== "object") return null;
  const kind = Number(ev.kind);
  if (kind !== 89 && kind !== 1) return null;

  const allowed = new Set(
    Array.from(allowedPubkeys || [], (pk) => String(pk || "").trim().toLowerCase()).filter(Boolean)
  );
  const pubkey = String(ev.pubkey || "").trim().toLowerCase();
  if (!allowed.has(pubkey)) return null;

  const createdAt = Number(ev.created_at);
  if (!Number.isFinite(createdAt) || createdAt > nowSecs + 300 || nowSecs - createdAt > maxAgeSecs) {
    return null;
  }
  if (!verifyNostrEventIntegrity(ev)) return null;

  const tags = Array.isArray(ev.tags) ? ev.tags : [];

  if (kind === 89) {
    try {
      const att = parseKormirAttestationBrowser(ev.content);
      if (att.oraclePubkeyHex.toLowerCase() !== pubkey) return null;
      const bits = att.outcomes.join("");
      if (!bits || !/^[01]+$/.test(bits)) return null;
      const price = parseInt(bits, 2);
      if (!Number.isFinite(price) || price <= 0) return null;
      const currency = inferAttestationCurrency(tags, att.eventId);
      if (!currency) return null;
      const at = priceTimeOfEventId(att.eventId);
      const priceAt = at > 0 && at <= createdAt + 300 ? Math.min(at, createdAt) : createdAt;
      if (nowSecs - priceAt > maxAgeSecs) return null;
      return { pubkey, currency, price, createdAt: priceAt, kind: 89 };
    } catch {
      return null;
    }
  }

  // kind: 1 structured Nostracle price post (`pair` + `unit` + `price` tags from nostracle/src/social.rs)
  const unit = normCur(tagVal(tags, "unit"));
  const pair = tagVal(tags, "pair").trim().toUpperCase();
  const price = Number(tagVal(tags, "price"));
  if (!unit || pair !== `BTC/${unit}`) return null;
  if (!Number.isFinite(price) || price <= 0) return null;
  // the note repeats the price of the attestation in its `event_id` tag: date it by that
  const at = priceTimeOfEventId(tagVal(tags, "event_id"));
  const priceAt = at > 0 && at <= createdAt + 300 ? Math.min(at, createdAt) : createdAt;
  if (nowSecs - priceAt > maxAgeSecs) return null;
  return { pubkey, currency: unit, price, createdAt: priceAt, kind: 1 };
}

function fmtAgeShort(secs) {
  const s = Math.max(0, Math.round(Number(secs) || 0));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  return `${h}h ago`;
}

/**
 * The status light next to the price: green for a recent price, yellow while an older one is
 * shown, red when no price feed or Nostracle answers. `connecting` is grey for the first seconds.
 */
export function spotLight(res, { connecting = false } = {}) {
  const src = res?.source || "none";
  const price = Number(res?.price || 0);
  if (!(price > 0) || src === "none") {
    if (connecting) {
      return { level: "grey", title: "Connecting…", detail: "Looking for a BTC price from the Nostracles and public price feeds." };
    }
    return {
      level: "red",
      title: "No BTC price",
      detail:
        "No price feed and no Nostracle answers, so the app has no price of its own. It retries by itself. Opening, rolling and closing wait until a price is back.",
    };
  }
  if (src === "cache") {
    return {
      level: "yellow",
      title: "Old price",
      detail: "Shown: the last price from a previous session. No live price has arrived yet; the app keeps trying.",
    };
  }
  if (src === "nostracle" && res.stale) {
    return {
      level: "yellow",
      title: "Old price",
      detail: `Shown: the last Nostracle price (${res.tooltip || "older than 10 min"}). No fresher price from the Nostracles or public feeds.`,
    };
  }
  const via =
    src === "own"
      ? `the app's own median of ${(res.sources || []).join(", ")}, the Nostracles' sources and method (3+ sources within 1%)`
      : src === "nostracle"
        ? `${res.tooltip || "Nostracles"}. Too few price sources answered for an own median`
        : src === "public"
          ? `public price feeds: ${(res.sources || []).join(", ") || "exchanges"} (too few for an own median, no recent Nostracle)`
          : "the LP's own quote (no price source or Nostracle answered)";
  return { level: "green", title: "Recent price", detail: `From ${via}.` };
}

/**
 * Progressive per-currency GUI spot aggregator:
 *   1. Own median of the Nostracles' exchanges, by the Nostracles' rule (3+ quotes, 3+ within 1%)
 *   2. Verified Nostracles (fresh within `nostracleFreshSecs`, median of all answering oracles)
 *   3. Public exchange feeds that answered, when too few for 1 (median of answering feeds)
 *   4. LP /health or quote fallback, then older Nostracle prices
 *   5. Instant cached browser snapshot from last session
 */
export function createLiveSpotTracker({
  nostracleMaxAgeSecs = NOSTRACLE_SPOT_MAX_AGE_SECS,
  nostracleFreshSecs = NOSTRACLE_SPOT_FRESH_SECS,
  publicMaxAgeMs = PUBLIC_SPOT_MAX_AGE_MS,
  lpMaxAgeMs = LP_SPOT_MAX_AGE_MS,
} = {}) {
  const emptyState = () => ({
    nostracles: new Map(), // pubkey -> { price, createdAt, kind }
    publicFeeds: new Map(), // name -> { price, atMs }
    lp: { price: 0, atMs: 0 },
    cache: { price: 0 },
  });
  const byCur = {
    USD: emptyState(),
    EUR: emptyState(),
  };

  const stateFor = (cur) => {
    const u = normCur(cur);
    return u ? byCur[u] : null;
  };

  function getSpot(currency, nowMs = Date.now()) {
    const st = stateFor(currency);
    if (!st) return { price: 0, source: "none", count: 0, tooltip: "Loading BTC spot…" };

    const nowSecs = Math.floor(nowMs / 1000);
    // Order: own median by the Nostracles' rule, fresh Nostracles, the public feeds that
    // answered, the LP, older Nostracles, the cache
    const publicPrices = [];
    const publicNames = [];
    for (const [name, entry] of st.publicFeeds.entries()) {
      if (nowMs - entry.atMs > publicMaxAgeMs) {
        st.publicFeeds.delete(name);
        continue;
      }
      if (entry.price > 0) {
        publicPrices.push(entry.price);
        publicNames.push(name);
      }
    }
    const ownNames = publicNames.filter((n) => NOSTRACLE_EXCHANGES.includes(n));
    const own = nostracleMedian(ownNames.map((n) => st.publicFeeds.get(n).price));
    if (own) {
      const keptNames = ownNames.filter((n) => own.kept.includes(st.publicFeeds.get(n).price));
      return {
        price: Math.round(own.price),
        source: "own",
        count: own.kept.length,
        sources: keptNames,
        tooltip: `Own median of ${keptNames.join(" + ")} (the Nostracles' method: 3+ sources within 1%)`,
      };
    }

    const fresh = [];
    const stale = [];
    let freshAt = 0;
    let staleAt = 0;
    for (const [pk, entry] of st.nostracles.entries()) {
      const age = nowSecs - entry.createdAt;
      if (age > nostracleMaxAgeSecs) {
        st.nostracles.delete(pk);
        continue;
      }
      if (!(entry.price > 0)) continue;
      if (age <= nostracleFreshSecs) {
        fresh.push(entry.price);
        if (entry.createdAt > freshAt) freshAt = entry.createdAt;
      } else {
        stale.push(entry.price);
        if (entry.createdAt > staleAt) staleAt = entry.createdAt;
      }
    }
    const fromNostracles = (prices, latestAtSecs, note) => {
      const count = prices.length;
      const age = fmtAgeShort(nowSecs - latestAtSecs);
      return {
        price: Math.round(medianOf(prices)),
        source: "nostracle",
        count,
        latestAtSecs,
        stale: note !== "",
        tooltip:
          (count === 1
            ? `Nostracle (1 oracle · ${age} — refining as more arrive)`
            : `Nostracles (${count}-oracle median · ${age})`) + note,
      };
    };
    if (fresh.length > 0) return fromNostracles(fresh, freshAt, "");

    if (publicPrices.length > 0) {
      const agg = aggregateSpotPrices(publicPrices);
      const price = Math.round(agg.price);
      return {
        price,
        source: "public",
        count: agg.kept.length,
        sources: publicNames,
        tooltip: `${publicNames.join(" + ")} (too few sources for the Nostracles' method, and no Nostracle price in the last ${Math.round(nostracleFreshSecs / 60)} min)`,
      };
    }

    if (st.lp.price > 0 && nowMs - st.lp.atMs <= lpMaxAgeMs) {
      return {
        price: Math.round(st.lp.price),
        source: "lp",
        count: 1,
        tooltip: "LP quote fallback (GUI — awaiting Nostracles)",
      };
    }

    if (stale.length > 0) {
      return fromNostracles(stale, staleAt, " — no fresher price available");
    }

    if (st.cache.price > 0) {
      return {
        price: Math.round(st.cache.price),
        source: "cache",
        count: 1,
        tooltip: "Cached spot from last session (updating…)",
      };
    }

    return { price: 0, source: "none", count: 0, tooltip: "Loading BTC spot…" };
  }

  function recordNostracle({ pubkey, currency, price, createdAt, kind } = {}, nowMs = Date.now()) {
    const st = stateFor(currency);
    const pk = String(pubkey || "").trim().toLowerCase();
    const p = Number(price);
    const ts = Number(createdAt || 0);
    const nowSecs = Math.floor(nowMs / 1000);
    if (!st || !pk || !Number.isFinite(p) || p <= 0 || !Number.isFinite(ts)) {
      return getSpot(currency, nowMs);
    }
    if (ts > nowSecs + 300 || nowSecs - ts > nostracleMaxAgeSecs) {
      return getSpot(currency, nowMs);
    }
    const prev = st.nostracles.get(pk);
    if (!prev || ts >= prev.createdAt) {
      st.nostracles.set(pk, { price: p, createdAt: ts, kind: Number(kind || 89) });
    }
    return getSpot(currency, nowMs);
  }

  function recordPublic({ name, currency, price } = {}, nowMs = Date.now()) {
    const st = stateFor(currency);
    const p = Number(price);
    const srcName = String(name || "").trim();
    if (!st || !srcName || !Number.isFinite(p) || p <= 0) return getSpot(currency, nowMs);
    st.publicFeeds.set(srcName, { price: p, atMs: nowMs });
    return getSpot(currency, nowMs);
  }

  function recordLp({ currency, price } = {}, nowMs = Date.now()) {
    const st = stateFor(currency);
    const p = Number(price);
    if (!st || !Number.isFinite(p) || p <= 0) return getSpot(currency, nowMs);
    st.lp = { price: p, atMs: nowMs };
    return getSpot(currency, nowMs);
  }

  function recordCache({ currency, price } = {}) {
    const st = stateFor(currency);
    const p = Number(price);
    if (!st || !Number.isFinite(p) || p <= 0) return getSpot(currency);
    st.cache = { price: p };
    return getSpot(currency);
  }

  function clearNostracles() {
    byCur.USD.nostracles.clear();
    byCur.EUR.nostracles.clear();
  }

  function reset() {
    byCur.USD = emptyState();
    byCur.EUR = emptyState();
  }

  return {
    recordNostracle,
    recordPublic,
    recordLp,
    recordCache,
    clearNostracles,
    reset,
    getSpot,
  };
}

/**
 * Fetch public exchange spot feeds concurrently for `currency` (GUI-only). Fires `onPrice`
 * immediately for each individual feed as soon as it responds so the UI never waits on the
 * slowest feed before displaying a price.
 */
export async function streamPublicSpotFeeds(
  currency,
  {
    feeds = null,
    fetchFn = fetch,
    timeoutMs = GUARD_SOURCE_TIMEOUT_MS,
    onPrice = null,
    // wait for every feed instead of stopping after the first three, so the own median by the
    // Nostracles' rule gets all of their sources (a non-Nostracle feed may be among the first three)
    waitForAll = false,
  } = {}
) {
  const cur = normCur(currency) || "USD";
  if (!Array.isArray(feeds)) {
    const res = await fetchSpotReadings(cur, {
      browserOnly: true,
      fetchFn,
      timeoutMs,
      onReading: onPrice,
      ...(waitForAll ? { quorumCount: 0, softTimeoutMs: 0 } : {}),
    });
    return res.readings.map((r) => ({ name: r.name, currency: cur, price: r.price }));
  }

  const list = feeds.filter((f) => f?.url?.(cur));
  const results = [];
  await Promise.allSettled(
    list.map(async (f) => {
      const targetUrl = f.url(cur);
      if (!targetUrl) return;
      const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
      const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
      try {
        const res = await fetchFn(targetUrl, ctrl ? { signal: ctrl.signal } : undefined);
        if (!res?.ok) return;
        const price = parseFeedSpot(f, await res.json(), cur);
        if (price > 0) {
          const item = { name: f.name, currency: cur, price };
          results.push(item);
          onPrice?.(item);
        }
      } catch {
        // Ignore individual feed errors; remaining feeds still update the UI.
      } finally {
        if (timer) clearTimeout(timer);
      }
    })
  );
  return results;
}

/**
 * Subscribe directly to Nostracle `kind: 89` attestations & `kind: 1` structured price notes
 * across `relays`, verifying each event and invoking `onPrice` immediately upon arrival (without
 * waiting for EOSE or for the full quorum).
 */
export function subscribeNostracleSpots({
  pubkeys = [],
  relays = [],
  maxAgeSecs = NOSTRACLE_SPOT_MAX_AGE_SECS,
  WebSocketCtor = globalThis.WebSocket,
  onPrice = null,
} = {}) {
  const pks = Array.from(new Set(pubkeys.map((pk) => String(pk || "").trim().toLowerCase()).filter(Boolean)));
  const relayList = withLegacyReadRelays(relays);
  if (pks.length === 0 || relayList.length === 0 || typeof WebSocketCtor !== "function") {
    return { close() {} };
  }

  let closed = false;
  const seenIds = new Set();
  const sockets = [];
  const subId = `spot-${Math.random().toString(16).slice(2, 10)}`;
  const since = Math.floor(Date.now() / 1000) - maxAgeSecs;

  for (const relayUrl of relayList) {
    let ws;
    try {
      ws = new WebSocketCtor(relayUrl);
      sockets.push(ws);
      ws.onopen = () => {
        if (closed) {
          try { ws.close(); } catch {}
          return;
        }
        try {
          ws.send(JSON.stringify(["REQ", subId, { kinds: [89, 1], authors: pks, since, limit: 60 }]));
        } catch {}
      };
      ws.onmessage = (msg) => {
        if (closed) return;
        try {
          const frame = JSON.parse(String(msg.data));
          if (frame[0] !== "EVENT" || !frame[2]?.id) return;
          const ev = frame[2];
          if (seenIds.has(ev.id)) return;
          seenIds.add(ev.id);
          const parsed = parseNostraclePriceEvent(ev, pks, { maxAgeSecs });
          if (parsed) onPrice?.(parsed);
        } catch {}
      };
    } catch {}
  }

  return {
    close() {
      closed = true;
      for (const ws of sockets) {
        try { ws.close(); } catch {}
      }
      sockets.length = 0;
    },
  };
}
