/**
 * Pure browser-native Nostr Offer Book Protocol v1 (`kind: 38384`).
 * Subscribes to relays over WebSocket, cryptographically verifies BIP-340 Schnorr
 * signatures and NIP-40 expirations, ranks LPs locally, and computes an aggregated
 * orderbook median price as a decentralized oracle input.
 */

import { containsMarkup } from "./markup.js";
import { MAX_P2P_SPREAD_BPS } from "./p2p-close.js";
import { offerFitsSide, takerCostBps } from "./oracle-choice.js";
import { mostForCoin } from "./order-parts.js";
import { parseIrohRoute, rememberIrohRoute } from "./iroh-transport.js";
import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex, bech32 } from "@scure/base";

export const OFFER_KIND = 38384;
export const DEFAULT_RELAYS = [
  "wss://relay.primal.net",
  "wss://relay.snort.social",
  "wss://relay.ditto.pub",
  "wss://relay.satlantis.io",
  "wss://relay.nostr.net",
];
// Retired default relays kept for read-fallback (wallet seed backups & profiles)
// and automatic localStorage migration.
export const LEGACY_RELAYS = [
  "wss://relay.damus.io",
  "wss://nos.lol",
  "wss://nostr.oxtr.dev",
  "wss://nostr.bitcoiner.social",
];

// Former default that serves no events to a plain REQ (a search relay): not even read.
export const DROPPED_RELAYS = ["wss://relay.noswhere.com"];

/**
 * The relays to use for a saved comma-separated list. A list with retired or dropped defaults is
 * upgraded to `DEFAULT_RELAYS`, keeping the relays the user added.
 */
export function savedRelayList(raw) {
  const parsed = String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.startsWith("wss://") || s.startsWith("ws://"));
  if (parsed.length === 0) return [...DEFAULT_RELAYS];
  const retired = new Set([...LEGACY_RELAYS, ...DROPPED_RELAYS]);
  if (!parsed.some((r) => retired.has(r))) return parsed;
  return [...new Set([...DEFAULT_RELAYS, ...parsed.filter((r) => !retired.has(r))])];
}

/** Return `relays` (or `DEFAULT_RELAYS`) unioned with retired `LEGACY_RELAYS` for read-fallback. */
export function withLegacyReadRelays(relays) {
  const base = Array.isArray(relays) && relays.length > 0 ? relays : DEFAULT_RELAYS;
  return [...new Set([...base, ...LEGACY_RELAYS])];
}

const enc = new TextEncoder();

export function pubkeyHexToNpub(pubHex) {
  return bech32.encode("npub", bech32.toWords(hex.decode(pubHex.trim())));
}

// Fallback pool when the curated NIP-51 directory (p2pfiat-nostracles) cannot be fetched:
// the three live Nostracles from that directory. Never use small-scalar test keys here
// (1·G, 2·G, … have publicly known private keys, so anyone could sign a dispute payout).
export const NOSTRACLE_POOL = [
  { name: "Nostracle-1", pubkey: "32bf77878296c74d4ec5740a572b748c0a758d875aaf4429ccd268c1339b9e2a", feeSats: 100 },
  { name: "Nostracle-2", pubkey: "4d6247e2c75922d662be9e97c55f775f42735d32d954366f4ac16d1e13e83bee", feeSats: 150 },
  { name: "Nostracle-3", pubkey: "550a7fa2d48c5a5937f4b164d3377f7646b4617df3dc812d2bf9634e3dba2f68", feeSats: 200 },
].map((o) => ({ ...o, npub: pubkeyHexToNpub(o.pubkey) }));

export const QUORUM_PRESETS = {
  "2-of-3": {
    threshold: 2,
    total: 3,
    label: "2-of-3 (Default while 3 Nostracles are live)",
    note: "Tolerates 1 offline or 1 dishonest oracle. Lowest dispute zap cost.",
  },
  "3-of-5": {
    threshold: 3,
    total: 5,
    label: "3-of-5 (Balanced)",
    note: "Tolerates 2 offline AND 2 dishonest oracles. Strong fee competition (cheapest 3 win).",
  },
  "4-of-7": {
    threshold: 4,
    total: 7,
    label: "4-of-7 (Max Security — Exp 17)",
    note: "Tolerates 3 offline AND 3 dishonest oracles. Strongest fee competition (cheapest 4 win); highest resilience for larger balances.",
  },
};

export const DEFAULT_QUORUM_PRESET = "2-of-3";

// The pool quorums are built from: the curated directory plus custom Nostracles, online
// ones first (set by the UI after each relay scan), and how many of them are live.
let activePool = NOSTRACLE_POOL;
let availableCount = NOSTRACLE_POOL.length;

export function setActiveNostraclePool(pool, liveCount = pool?.length || 0) {
  if (Array.isArray(pool) && pool.length > 0) activePool = pool;
  availableCount = Math.max(0, Number(liveCount) || 0);
}

/** A preset is selectable when enough Nostracles are live; 2-of-3 is always allowed. */
export function isQuorumPresetAvailable(presetId, liveCount = availableCount) {
  const p = QUORUM_PRESETS[presetId];
  if (!p) return false;
  return presetId === DEFAULT_QUORUM_PRESET || p.total <= liveCount;
}

export function buildQuorumForPreset(presetId = DEFAULT_QUORUM_PRESET, pool = activePool) {
  const id = isQuorumPresetAvailable(presetId) ? presetId : DEFAULT_QUORUM_PRESET;
  const p = QUORUM_PRESETS[id];
  return {
    preset: id,
    threshold: p.threshold,
    total: p.total,
    oracles: pool.slice(0, p.total),
  };
}

export const DEFAULT_NOSTRACLE_QUORUM = buildQuorumForPreset(DEFAULT_QUORUM_PRESET);

function randomSubId() {
  const b = new Uint8Array(4);
  crypto.getRandomValues(b);
  return `p2pfiat-${hex.encode(b)}`;
}

export function computeEventId(evt) {
  const serialized = JSON.stringify([
    0,
    evt.pubkey,
    evt.created_at,
    evt.kind,
    evt.tags,
    evt.content,
  ]);
  return hex.encode(sha256(enc.encode(serialized)));
}

/** What the key of an Arkade address signs to say that its coins are those of this maker. */
const arkKeyMessage = (makerPubHex) => sha256(enc.encode(`p2pfiat-ark-key:v1:${makerPubHex}`));
/** Whether the coins at `arkPubkey` are the maker's own: anybody can name the address of someone else. */
function ownsArkKey({ arkPubkey, arkProof }, makerPubHex) {
  if (!arkPubkey || arkPubkey === makerPubHex) return true; // the event itself is signed with that key
  try {
    return schnorr.verify(hex.decode(arkProof), arkKeyMessage(makerPubHex), hex.decode(arkPubkey));
  } catch {
    return false;
  }
}

/** The key of the address with the coins behind an offer. */
const coinKeyOf = (offer) => offer.arkPubkey || offer.pubkey;

/** The offers that one event can hold. */
export const MAX_ORDERS_PER_EVENT = 24;
/** The id of an order: says nothing about who made it. */
export const orderIdOf = (hexChars) => `order-${String(hexChars).slice(0, 10)}`;

/**
 * Build & sign the event for the order book. Everybody who offers something sends this same one, a user's
 * app and an LP: `orders` is a list of { id, takerSide, termSecs, fundingRateBpsPerDay (what the long pays
 * the short), lockFeeBps (what the short gives the long at the start), minNotional, maxNotional }, each for
 * one side and with the long locked for the term. There is no name or kind of maker in it. Without
 * `orders` it takes the place of an earlier one that no longer holds. `arkKey`: the key of the maker's
 * Arkade address, which signs that its coins are the maker's.
 */
export function buildOrdersEvent(
  nostrKey,
  {
    pair = "BTC-USD",
    network = "mutinynet",
    spotPrice,
    orders = [],
    availableLiquiditySats = 0,
    arkKey = nostrKey,
    nip17Relays = [],
    oracleQuorum = DEFAULT_NOSTRACLE_QUORUM,
    slot = 1, // a maker with more than fits in one event uses a second one
    ttlSecs = 300,
    createdAt = Math.floor(Date.now() / 1000), // relays keep the newest
  }
) {
  const content = {
    v: 1,
    lpPubkey: nostrKey.pubHex,
    arkPubkey: arkKey.pubHex,
    arkProof: hex.encode(schnorr.sign(arkKeyMessage(nostrKey.pubHex), hex.decode(arkKey.privHex))),
    network,
    pair,
    currency: pair.split("-")[1],
    spotPrice: Number(spotPrice),
    availableLiquiditySats: orders.length ? Math.floor(Number(availableLiquiditySats || 0)) : 0,
    nip17Relays,
    oracleQuorum: { threshold: oracleQuorum.threshold, oracles: oracleQuorum.oracles.map(({ pubkey }) => ({ pubkey })) },
    ...(orders.length
      ? {
          longLock: true,
          lockedOrders: orders.map(({ id, takerSide, termSecs, fundingRateBpsPerDay, lockFeeBps, minNotional, maxNotional }) => ({ id, takerSide, termSecs, fundingRateBpsPerDay, lockFeeBps, minNotional, maxNotional })),
        }
      : { cancelled: true }),
  };
  const unsigned = {
    pubkey: nostrKey.pubHex,
    created_at: createdAt,
    kind: OFFER_KIND,
    tags: [
      ["d", `p2pfiat:v1:${pair}:arkade-${network}:orders${slot > 1 ? `:${slot}` : ""}`],
      ["t", "p2pfiat-offer"],
      ["pair", pair],
      ["expiration", String(createdAt + ttlSecs)],
    ],
    content: JSON.stringify(content),
  };
  const id = computeEventId(unsigned);
  const sig = hex.encode(schnorr.sign(hex.decode(id), hex.decode(nostrKey.privHex)));
  return { ...unsigned, id, sig };
}

export async function publishOfferEvent(signedEvent, relays = DEFAULT_RELAYS, timeoutMs = 4000) {
  const list = Array.isArray(relays) && relays.length > 0 ? relays : DEFAULT_RELAYS;
  const results = await Promise.all(
    list.map(
      (relayUrl) =>
        new Promise((resolve) => {
          let ws;
          let done = false;
          const finish = (ok) => {
            if (done) return;
            done = true;
            try { ws?.close(); } catch {}
            resolve({ relay: relayUrl, ok });
          };
          const timer = setTimeout(() => finish(false), timeoutMs);
          try {
            ws = new WebSocket(relayUrl);
            ws.onopen = () => ws.send(JSON.stringify(["EVENT", signedEvent]));
            ws.onmessage = (msg) => {
              try {
                const frame = JSON.parse(String(msg.data));
                if (frame[0] === "OK" && frame[1] === signedEvent.id) {
                  clearTimeout(timer);
                  finish(Boolean(frame[2]));
                }
              } catch {}
            };
            ws.onerror = () => { clearTimeout(timer); finish(false); };
            ws.onclose = () => { clearTimeout(timer); finish(false); };
          } catch {
            clearTimeout(timer);
            finish(false);
          }
        })
    )
  );
  return {
    accepted: results.filter((r) => r.ok).length,
    total: results.length,
  };
}

/** A rate, an opening fee and a length. */
const validTerm = (t) =>
  Number.isInteger(t?.termSecs) &&
  t.termSecs > 0 &&
  Number.isFinite(t.fundingRateBpsPerDay) &&
  Number.isInteger(t.lockFeeBps) &&
  t.lockFeeBps >= 0 &&
  t.lockFeeBps <= MAX_P2P_SPREAD_BPS;
/** An order: also an id, one side for the taker, and the amounts it can be taken for. */
const validOrder = (o) =>
  validTerm(o) &&
  /^[a-z0-9-]{1,40}$/.test(typeof o.id === "string" ? o.id : "") &&
  ["short", "long"].includes(o.takerSide) &&
  [o.minNotional, o.maxNotional].every(Number.isFinite) &&
  o.minNotional > 0 &&
  o.maxNotional >= o.minNotional;
const validList = (list, valid, key) =>
  Array.isArray(list) && list.length > 0 && list.length <= MAX_ORDERS_PER_EVENT && list.every(valid) && new Set(list.map((x) => x[key])).size === list.length;

/** Whether an app or LP of before January 2027 made this: those still said who made an offer, in two other forms. */
const isOldForm = (c) => c.lockedTerms !== undefined || c.makerType === "p2p";
/** Such an offer as orders, or null when it is not valid. Without an id: its maker knows none. */
function ordersOfOldForm(c) {
  const sides = [c.minNotionalUsd, c.maxNotionalUsd];
  const list =
    c.makerType === "p2p"
      ? [{
          takerSide: c.takerSide,
          termSecs: c.termSecs,
          // a user's order said what the maker gets, and what the taker pays at the start
          fundingRateBpsPerDay: (c.makerSide === "long" ? -1 : 1) * c.fundingRateBpsPerDay + 0,
          lockFeeBps: (c.takerSide === "long" ? -1 : 1) * c.spreadBps + 0,
        }]
      : validList(c.lockedTerms, validTerm, "termSecs") && c.lockedOrders === undefined
        ? c.lockedTerms.flatMap((t) => ["short", "long"].map((takerSide) => ({ ...t, takerSide })))
        : [];
  if (c.makerType === "p2p" && (c.longLock !== true || !["long,short", "short,long"].includes(`${c.makerSide},${c.takerSide}`))) return null;
  const orders = list.map((o) => ({ ...o, minNotional: sides[0], maxNotional: sides[1] }));
  return orders.length && orders.every((o) => validOrder({ ...o, id: "x" })) ? orders : null;
}

/** The orders in an event, each as an offer of its own; an offer that is not an order as it is. */
export function offersPerTerm(offer) {
  const { orders, ...rest } = offer;
  if (!orders) return [offer];
  return orders.map(({ id, takerSide, termSecs, fundingRateBpsPerDay, lockFeeBps, minNotional, maxNotional }) => {
    // the fee lowers the entry price of both sides: the long gets it, the short gives it
    const entry = Math.round(offer.spotPrice * (1 - lockFeeBps / 10_000));
    return {
      ...rest,
      bidPrice: entry, askPrice: entry, bidUsd: entry, askUsd: entry,
      ...(id ? { orderId: id } : {}),
      takerSide,
      makerSide: takerSide === "long" ? "short" : "long",
      minNotionalUsd: minNotional,
      maxNotionalUsd: maxNotional,
      termSecs,
      fundingRateBpsPerDay,
      lockFeeBps,
      spreadBps: 0,
      longLock: true,
      offerKey: `${offer.offerKey}:${id ?? `${termSecs}:${takerSide}`}`,
    };
  });
}

export function verifyOfferEvent(event, nowSecs = Math.floor(Date.now() / 1000)) {
  try {
    if (!event || typeof event !== "object") return null;
    if (event.kind !== OFFER_KIND) return null;
    if (typeof event.pubkey !== "string" || !/^[0-9a-f]{64}$/.test(event.pubkey)) return null;
    if (typeof event.id !== "string" || !/^[0-9a-f]{64}$/.test(event.id)) return null;
    if (typeof event.sig !== "string" || !/^[0-9a-f]{128}$/.test(event.sig)) return null;
    if (!Number.isInteger(event.created_at) || !Array.isArray(event.tags) || typeof event.content !== "string") {
      return null;
    }

    if (computeEventId(event) !== event.id) return null;
    const okSig = schnorr.verify(
      hex.decode(event.sig),
      hex.decode(event.id),
      hex.decode(event.pubkey)
    );
    if (!okSig) return null;

    const expTag = event.tags.find((t) => Array.isArray(t) && t[0] === "expiration");
    const expiresAt = Number(expTag?.[1]);
    if (!Number.isFinite(expiresAt) || expiresAt <= nowSecs) return null;

    const content = JSON.parse(event.content);
    if (!content || typeof content !== "object") return null;
    if (content.lpPubkey !== event.pubkey) return null;
    if (containsMarkup(content) || containsMarkup(event.tags)) return null;
    const spotVal = Number(content.spotPrice ?? content.spotUsd);
    if (!Number.isFinite(spotVal) || spotVal <= 0) return null;
    if (!Number.isFinite(content.availableLiquiditySats) || content.availableLiquiditySats < 0) return null;
    // who made it, and under which name, is not for the order book
    const { makerType, makerSide, takerSide, lpName, lockedTerms, lockedOrders, orders: _, arkProof, ...rest } = content;
    // no longer offered: kept out of the lists, and older copies of it out of the book
    const cancelled = lockedTerms === undefined && lockedOrders === undefined && (content.cancelled === true || (makerType === "p2p" && content.availableLiquiditySats === 0));
    let orders = null;
    if (!cancelled && (isOldForm(content) || lockedOrders !== undefined)) {
      orders = isOldForm(content) ? ordersOfOldForm(content) : validList(lockedOrders, validOrder, "id") ? lockedOrders : null;
      if (!orders) return null;
    }
    if (!orders && !cancelled && !(content.spreadBps >= 0 && Number.isFinite(content.spreadBps) && Number.isFinite(content.fundingRateBpsPerDay))) return null;

    const pair = content.pair || "BTC-USD";
    const currency = content.currency || (pair.includes("-") ? pair.split("-")[1] : "USD");
    const bidVal = Number(content.bidPrice ?? content.bidUsd ?? spotVal);
    const askVal = Number(content.askPrice ?? content.askUsd ?? spotVal);
    const dTag = event.tags.find((t) => Array.isArray(t) && t[0] === "d")?.[1] || "";
    const offerKey = `${event.pubkey}:${dTag || pair}`;
    // the LP's iroh lane: bound to the LP by this offer's signature
    const iroh = parseIrohRoute(content.iroh);
    if (iroh) rememberIrohRoute(event.pubkey, iroh, event.created_at);

    return {
      ...rest,
      coinsProven: ownsArkKey(content, event.pubkey),
      cancelled,
      ...(orders ? { orders } : {}),
      iroh,
      pair,
      currency,
      dTag,
      offerKey,
      spotPrice: spotVal,
      spotUsd: spotVal,
      bidPrice: bidVal,
      askPrice: askVal,
      bidUsd: bidVal,
      askUsd: askVal,
      eventId: event.id,
      pubkey: event.pubkey,
      createdAt: event.created_at,
      expiresAt,
      rawEvent: event,
    };
  } catch {
    return null;
  }
}

function weightedMedian(items) {
  const sorted = [...items].sort((a, b) => a.value - b.value);
  const totalWeight = sorted.reduce((s, it) => s + it.weight, 0);
  if (totalWeight <= 0) return null;
  const half = totalWeight / 2;
  let acc = 0;
  for (let i = 0; i < sorted.length; i++) {
    acc += sorted[i].weight;
    if (acc > half) return sorted[i].value;
    if (acc === half && i + 1 < sorted.length) {
      return (sorted[i].value + sorted[i + 1].value) / 2;
    }
  }
  return sorted[sorted.length - 1].value;
}

/**
 * Status text while no LP can be selected. "Scanning" only until a relay has answered; after
 * that, say plainly that there is no live offer and when the most recent LP was last seen.
 */
export function noLiveOfferText({ answered = false, lastSeen = null, nowSecs = Math.floor(Date.now() / 1000) } = {}) {
  if (!answered) return "Scanning Nostr relays…";
  if (!lastSeen) return "No offers on Nostr relays";
  const mins = Math.max(0, Math.round((nowSecs - Number(lastSeen.createdAt)) / 60));
  const ago = mins < 1 ? "just now" : mins < 120 ? `${mins} min ago` : `${Math.round(mins / 60)} h ago`;
  return `No live offers on Nostr relays — the last one was seen ${ago}`;
}

/**
 * The network an offer trades on: its `network` field (P2P offers), else its rail
 * (`arkade-<network>`, LP offers), else Mutinynet, the only network LPs have published on so far.
 */
export function offerNetwork(offer) {
  const explicit = String(offer?.network || "").trim().toLowerCase();
  if (explicit) return explicit;
  const rail = String(offer?.rail || "").trim().toLowerCase();
  if (rail.startsWith("arkade-") && rail.length > 7) return rail.slice(7);
  return "mutinynet";
}

export class LocalOrderBook {
  constructor() {
    this.offers = new Map();
    this.verifications = new Map();
    // Every validly signed offer seen, expired or not: { createdAt } per maker's pubkey.
    this.lastSeen = new Map();
    // True once at least one relay finished sending its stored offers (EOSE).
    this.relaysAnswered = false;
    // Only offers for this network are shown and traded (null: all)
    this.network = null;
  }

  /** Show only offers for the wallet's network (`mutinynet`, `bitcoin`, ...). */
  setNetwork(network) {
    const n = String(network || "").trim().toLowerCase();
    this.network = n || null;
  }

  /** The most recently seen LP (from any signed offer, even an expired one), or null. */
  getLastSeenLp() {
    let best = null;
    for (const v of this.lastSeen.values()) if (!best || v.createdAt > best.createdAt) best = v;
    return best;
  }

  _noteSeen(offer) {
    if (!offer?.pubkey) return;
    const prev = this.lastSeen.get(offer.pubkey);
    if (!prev || offer.createdAt > prev.createdAt) {
      this.lastSeen.set(offer.pubkey, { createdAt: offer.createdAt });
    }
  }

  ingest(event, nowSecs = Math.floor(Date.now() / 1000)) {
    const offer = verifyOfferEvent(event, nowSecs);
    if (!offer) {
      // Expired offers are not tradeable, but still tell when that LP was last online.
      const stale = verifyOfferEvent(event, 0);
      if (stale) this._noteSeen(stale);
      return false;
    }
    this._noteSeen(offer);
    const key = offer.offerKey || `${offer.pubkey}:${offer.dTag || offer.pair}`;
    const prev = this.offers.get(key);
    if (prev) {
      if (offer.createdAt < prev.createdAt) return false;
      if (offer.createdAt === prev.createdAt && offer.eventId === prev.eventId) return false;
    }
    this.offers.set(key, offer);
    return true;
  }

  /** The offer with this key, also one of several in an event of an LP (see offersPerTerm), or undefined. */
  get(offerKey) {
    for (const offer of this.offers.values()) {
      if (offer.cancelled || !String(offerKey).startsWith(offer.offerKey)) continue;
      const found = offersPerTerm(offer).find((o) => o.offerKey === offerKey);
      if (found) return this._withMost(found);
    }
    return undefined;
  }

  /** What Arkade said of the coins behind this offer, or null: not asked yet, or not proven to be the maker's. */
  _coinsOf(offer) {
    return (offer.coinsProven && this.verifications.get(coinKeyOf(offer))) || null;
  }

  /** An order with `mostNow`: what it can be taken for with the largest coin of its maker. */
  _withMost(offer) {
    if (!offer.takerSide) return offer;
    const ver = this._coinsOf(offer);
    return { ...offer, mostNow: mostForCoin(offer, ver ? ver.maxVtxoSats : offer.availableLiquiditySats) };
  }

  /** `arkPubkey`: the key of the address that holds the coins. */
  setVerification(arkPubkey, record) {
    this.verifications.set(arkPubkey, {
      verifiedLiquiditySats: Number(record.verifiedLiquiditySats || 0),
      maxVtxoSats: Number(record.maxVtxoSats || 0),
      vtxoCount: Number(record.vtxoCount || 0),
      verifiedAt: record.verifiedAt || Date.now(),
    });
  }

  async verifyOffersOnArkade({
    indexerProvider,
    serverXOnly,
    exitDelaySecs,
    DefaultVtxo,
    cacheTtlMs = 30_000,
    force = false,
  }) {
    this.pruneExpired();
    const nowMs = Date.now();
    const checkedKeys = new Set();
    const toCheck = [];
    for (const offer of this.offers.values()) {
      const coinKey = coinKeyOf(offer);
      if (!offer.coinsProven || checkedKeys.has(coinKey)) continue;
      checkedKeys.add(coinKey);
      const existing = this.verifications.get(coinKey);
      if (!force && existing && nowMs - existing.verifiedAt < cacheTtlMs) continue;
      toCheck.push(offer);
    }
    if (toCheck.length === 0) return 0;

    let updated = 0;
    await Promise.all(
      toCheck.map(async (offer) => {
        try {
          const script = new DefaultVtxo.Script({
            pubKey: hex.decode(coinKeyOf(offer)),
            serverPubKey: serverXOnly,
            csvTimelock: { type: "seconds", value: exitDelaySecs },
          });
          const res = await indexerProvider.getVtxos({
            scripts: [hex.encode(script.pkScript)],
            spendableOnly: true,
          });
          const vtxos = res?.vtxos || [];
          let total = 0;
          let maxVtxo = 0;
          for (const v of vtxos) {
            const val = Number(v.value || 0);
            total += val;
            if (val > maxVtxo) maxVtxo = val;
          }
          this.setVerification(coinKeyOf(offer), {
            verifiedLiquiditySats: total,
            maxVtxoSats: maxVtxo,
            vtxoCount: vtxos.length,
            verifiedAt: Date.now(),
          });
          updated++;
        } catch {}
      })
    );
    return updated;
  }

  pruneExpired(nowSecs = Math.floor(Date.now() / 1000)) {
    for (const [pk, offer] of this.offers.entries()) {
      if (offer.expiresAt <= nowSecs) this.offers.delete(pk);
    }
  }

  /** The offers, best first. `side` is what the user wants: the orders that match it come first. */
  getOffers({
    pair = null,
    side = null,
    minSats = 0,
    notionalUsd = 0,
    notionalFiat = 0,
    verifiedOnly = false,
    nowSecs = Math.floor(Date.now() / 1000),
  } = {}) {
    this.pruneExpired(nowSecs);
    const notional = notionalFiat || notionalUsd;
    const list = [];
    for (const rawOffer of [...this.offers.values()].filter((o) => !o.cancelled).flatMap(offersPerTerm)) {
      if (pair && rawOffer.pair !== pair) continue;
      if (this.network && offerNetwork(rawOffer) !== this.network) continue;
      const ver = this._coinsOf(rawOffer);
      const pofVerified = ver !== null;
      const verifiedLiquiditySats = ver ? ver.verifiedLiquiditySats : null;
      const maxVtxoSats = ver ? ver.maxVtxoSats : null;
      const vtxoCount = ver ? ver.vtxoCount : null;
      const effectiveLiquiditySats = pofVerified
        ? verifiedLiquiditySats
        : rawOffer.availableLiquiditySats;

      if (verifiedOnly && (!pofVerified || verifiedLiquiditySats <= 0)) continue;
      if (effectiveLiquiditySats < minSats) continue;
      if (notional > 0) {
        if (Number.isFinite(rawOffer.minNotionalUsd) && notional < rawOffer.minNotionalUsd) continue;
        if (Number.isFinite(rawOffer.maxNotionalUsd) && notional > rawOffer.maxNotionalUsd) continue;
      }

      const spotRef = rawOffer.spotPrice || rawOffer.spotUsd;
      const requiredSats =
        notional > 0 && spotRef > 0
          ? Math.max(1_000, Math.round((notional / spotRef) * 1e8))
          : minSats;
      const { mostNow } = this._withMost(rawOffer);
      const canFill = mostNow !== undefined
        ? mostNow > 0 && notional <= mostNow
        : pofVerified
        ? verifiedLiquiditySats > 0 && maxVtxoSats >= requiredSats
        : rawOffer.availableLiquiditySats >= requiredSats;

      list.push({
        ...rawOffer,
        pofVerified,
        verifiedLiquiditySats,
        maxVtxoSats,
        vtxoCount,
        effectiveLiquiditySats,
        ...(mostNow !== undefined ? { mostNow } : {}),
        canFill,
      });
    }

    const fits = (o) => !side || offerFitsSide(o, side);
    // an order that only the other side can take costs what it costs that side
    const cost = (o) => takerCostBps(o, fits(o) ? side : o.takerSide);
    list.sort((a, b) => {
      if (fits(a) !== fits(b)) return fits(a) ? -1 : 1;
      if (a.canFill !== b.canFill) return a.canFill ? -1 : 1;
      if (a.pofVerified !== b.pofVerified) return a.pofVerified ? -1 : 1;
      const costDiff = cost(a) - cost(b);
      if (costDiff !== 0) return costDiff;
      const liqDiff = b.effectiveLiquiditySats - a.effectiveLiquiditySats;
      if (liqDiff !== 0) return liqDiff;
      return b.createdAt - a.createdAt;
    });
    return list;
  }

  getBestOffer(notionalUsd = 0, minSats = 0, pair = null) {
    return this.getOffers({ pair, notionalUsd, minSats })[0] || null;
  }

  getOrderbookPrice({
    pair = null,
    nowSecs = Math.floor(Date.now() / 1000),
    verifiedOnly = false,
    maxOfferDeviation = 0.02,
  } = {}) {
    const ts = typeof arguments[0] === "number" ? arguments[0] : nowSecs;
    // Deduplicate by LP pubkey so an LP publishing multiple term tiers never double-counts
    // its verified liquidity or oracle weight.
    const seenPubs = new Set();
    const offers = [];
    // one offer of each LP, a locked term only when it has nothing else: the spread is in the others
    const all = this.getOffers({ pair, nowSecs: ts });
    const spreadMin = (list) => {
      const spreads = list.filter((o) => o.lockFeeBps === undefined).map((o) => o.spreadBps);
      return spreads.length ? Math.min(...spreads) : null;
    };
    for (const o of [...all.filter((x) => x.lockFeeBps === undefined), ...all.filter((x) => x.lockFeeBps !== undefined)]) {
      if (seenPubs.has(o.pubkey)) continue;
      seenPubs.add(o.pubkey);
      offers.push(o);
    }
    if (offers.length === 0) {
      return {
        medianMidUsd: null,
        shortMedianUsd: null,
        longMedianUsd: null,
        lpCount: 0,
        verifiedLpCount: 0,
        totalVerifiedSats: 0,
        spreadMinBps: null,
        isSybilResistant: false,
      };
    }

    // Outlier-resistant liquidity-weighted median per side (drops offers > maxOfferDeviation from raw median)
    const robustWeightedMedian = (items) => {
      if (!items.length) return null;
      const rawMed = weightedMedian(items);
      if (!Number.isFinite(rawMed) || rawMed <= 0) return null;
      const inliers = items.filter(
        (it) => Math.abs(it.value - rawMed) / rawMed <= maxOfferDeviation
      );
      return weightedMedian(inliers.length > 0 ? inliers : items);
    };

    // Split offers into Short (Stable) and Long (2x) books so APR/spread bias cancels out
    const computeBalancedMid = (pool, weightFn) => {
      const shortItems = [];
      const longItems = [];
      for (const o of pool) {
        const w = weightFn(o);
        if (!Number.isFinite(w) || w <= 0) continue;
        const spot = o.spotPrice ?? o.spotUsd;
        if (o.lockFeeBps !== undefined) {
          // its price has the opening fee in it, which says nothing about the market
          shortItems.push({ value: spot, weight: w });
          longItems.push({ value: spot, weight: w });
          continue;
        }
        const bid = Number.isFinite(o.bidPrice ?? o.bidUsd) ? (o.bidPrice ?? o.bidUsd) : spot;
        const ask = Number.isFinite(o.askPrice ?? o.askUsd) ? (o.askPrice ?? o.askUsd) : spot;
        // an offer without a lock is for both sides: short (bid) and long (ask)
        shortItems.push({ value: bid, weight: w });
        longItems.push({ value: ask, weight: w });
      }
      const shortMed = robustWeightedMedian(shortItems);
      const longMed = robustWeightedMedian(longItems);
      const mid =
        shortMed !== null && longMed !== null
          ? (shortMed + longMed) / 2
          : shortMed ?? longMed;
      return { mid, shortMed, longMed };
    };

    const verifiedFunded = offers.filter((o) => o.pofVerified && o.verifiedLiquiditySats > 0);
    if (verifiedFunded.length > 0) {
      const totalVerifiedSats = verifiedFunded.reduce((s, o) => s + o.verifiedLiquiditySats, 0);
      const { mid, shortMed, longMed } = computeBalancedMid(
        verifiedFunded,
        (o) => o.verifiedLiquiditySats
      );
      return {
        medianMidUsd: mid !== null ? Math.round(mid) : null,
        shortMedianUsd: shortMed !== null ? Math.round(shortMed) : null,
        longMedianUsd: longMed !== null ? Math.round(longMed) : null,
        lpCount: offers.length,
        verifiedLpCount: verifiedFunded.length,
        totalVerifiedSats,
        spreadMinBps: spreadMin(verifiedFunded),
        isSybilResistant: true,
      };
    }

    if (verifiedOnly) {
      return {
        medianMidUsd: null,
        shortMedianUsd: null,
        longMedianUsd: null,
        lpCount: offers.length,
        verifiedLpCount: 0,
        totalVerifiedSats: 0,
        spreadMinBps: null,
        isSybilResistant: false,
      };
    }

    const { mid, shortMed, longMed } = computeBalancedMid(offers, () => 1);
    return {
      medianMidUsd: mid !== null ? Math.round(mid) : null,
      shortMedianUsd: shortMed !== null ? Math.round(shortMed) : null,
      longMedianUsd: longMed !== null ? Math.round(longMed) : null,
      lpCount: offers.length,
      verifiedLpCount: 0,
      totalVerifiedSats: 0,
      spreadMinBps: spreadMin(offers),
      isSybilResistant: false,
    };
  }

  subscribeRelays(
    relays = DEFAULT_RELAYS,
    { tag = "p2pfiat-offer", onUpdate, onStatus } = {}
  ) {
    const subId = randomSubId();
    const statuses = new Map();
    const sockets = new Map();
    const reconnectTimers = new Map();
    const list = [...relays];
    let closed = false;
    const emitStatus = () => onStatus?.(Object.fromEntries(statuses));

    const connectRelay = (relayUrl) => {
      if (closed || !list.includes(relayUrl)) return;
      const existing = sockets.get(relayUrl);
      if (existing && (existing.readyState === 0 || existing.readyState === 1)) return;
      statuses.set(relayUrl, "connecting");
      emitStatus();
      try {
        const ws = new WebSocket(relayUrl);
        sockets.set(relayUrl, ws);
        ws.onopen = () => {
          if (closed || !list.includes(relayUrl)) {
            try { ws.close(); } catch {}
            return;
          }
          statuses.set(relayUrl, "connected");
          emitStatus();
          ws.send(JSON.stringify(["REQ", subId, { kinds: [OFFER_KIND], "#t": [tag], limit: 50 }]));
        };
        ws.onmessage = (msg) => {
          try {
            const frame = JSON.parse(String(msg.data));
            if (!Array.isArray(frame)) return;
            if (frame[0] === "EVENT" && frame[2]) {
              if (this.ingest(frame[2])) {
                onUpdate?.(this.getOffers(), this.getOrderbookPrice());
              }
            } else if (frame[0] === "EOSE") {
              statuses.set(relayUrl, "live");
              emitStatus();
              if (!this.relaysAnswered) {
                this.relaysAnswered = true;
                onUpdate?.(this.getOffers(), this.getOrderbookPrice());
              }
            }
          } catch {}
        };
        ws.onerror = () => {
          if (!list.includes(relayUrl)) return;
          statuses.set(relayUrl, "error");
          emitStatus();
        };
        ws.onclose = () => {
          if (sockets.get(relayUrl) === ws) sockets.delete(relayUrl);
          if (!list.includes(relayUrl)) return;
          if (statuses.get(relayUrl) !== "error") statuses.set(relayUrl, "closed");
          emitStatus();
          if (!closed && !reconnectTimers.has(relayUrl)) {
            const t = setTimeout(() => {
              reconnectTimers.delete(relayUrl);
              connectRelay(relayUrl);
            }, 5000);
            reconnectTimers.set(relayUrl, t);
          }
        };
      } catch {
        statuses.set(relayUrl, "error");
        emitStatus();
      }
    };

    for (const relayUrl of list) connectRelay(relayUrl);

    const healthTimer = setInterval(() => {
      if (closed) return;
      for (const relayUrl of list) {
        const ws = sockets.get(relayUrl);
        if (!ws || ws.readyState === 2 || ws.readyState === 3) connectRelay(relayUrl);
      }
    }, 25_000);

    const onVisibility = () => {
      if (!closed && document.visibilityState === "visible") {
        for (const relayUrl of list) connectRelay(relayUrl);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
    }

    return {
      /** Subscribe to more relays without touching the ones already connected. */
      addRelays: (urls) => {
        for (const u of urls) {
          if (!list.includes(u)) list.push(u);
          connectRelay(u);
        }
      },
      removeRelays: (urls) => {
        for (const u of urls) {
          const i = list.indexOf(u);
          if (i < 0) continue;
          list.splice(i, 1);
          statuses.delete(u);
          clearTimeout(reconnectTimers.get(u));
          reconnectTimers.delete(u);
          const ws = sockets.get(u);
          sockets.delete(u);
          try { ws?.close(); } catch {}
        }
        emitStatus();
      },
      close: () => {
        closed = true;
        clearInterval(healthTimer);
        if (typeof document !== "undefined") {
          document.removeEventListener("visibilitychange", onVisibility);
        }
        for (const t of reconnectTimers.values()) clearTimeout(t);
        reconnectTimers.clear();
        for (const ws of sockets.values()) {
          try {
            if (ws.readyState === 1) ws.send(JSON.stringify(["CLOSE", subId]));
            ws.close();
          } catch {}
        }
        sockets.clear();
      },
    };
  }
}

/**
 * Cryptographically verify a public NIP-01 `kind: 1` LP status note tagged `#p2pfiat-status`.
 */
export function verifyLpStatusNote(event, expectedPubkey = null) {
  try {
    if (!event || typeof event !== "object" || event.kind !== 1) return null;
    if (typeof event.pubkey !== "string" || !/^[0-9a-f]{64}$/.test(event.pubkey)) return null;
    if (expectedPubkey && event.pubkey.toLowerCase() !== String(expectedPubkey).trim().toLowerCase()) {
      return null;
    }
    if (typeof event.id !== "string" || !/^[0-9a-f]{64}$/.test(event.id)) return null;
    if (typeof event.sig !== "string" || !/^[0-9a-f]{128}$/.test(event.sig)) return null;
    if (!Number.isInteger(event.created_at) || !Array.isArray(event.tags) || typeof event.content !== "string") {
      return null;
    }
    if (!event.tags.some((t) => Array.isArray(t) && t[0] === "t" && t[1] === "p2pfiat-status")) {
      return null;
    }
    if (computeEventId(event) !== event.id) return null;
    if (!schnorr.verify(hex.decode(event.sig), hex.decode(event.id), hex.decode(event.pubkey))) {
      return null;
    }
    const statusTag = event.tags.find((t) => Array.isArray(t) && t[0] === "status")?.[1] || "online";
    return {
      id: event.id,
      pubkey: event.pubkey,
      createdAt: event.created_at,
      content: event.content.trim(),
      status: String(statusTag).toLowerCase(),
    };
  } catch {
    return null;
  }
}

/**
 * A maintenance/shutdown note is out of date once the LP has shown signs of life after it:
 * a signed offer (or any later activity) newer than the note. `lpLastSeenSecs` is the newest
 * created_at of the LP's offers (expired ones included, see LocalOrderBook.lastSeen).
 */
export function isStatusNoteSuperseded(note, lpLastSeenSecs) {
  if (!note) return true;
  const isWarn = note.status === "maintenance" || note.status === "shutdown";
  if (!isWarn) return false;
  return Number.isFinite(Number(lpLastSeenSecs)) && Number(lpLastSeenSecs) > Number(note.createdAt);
}

/**
 * Fetch the latest verified `kind: 1` `#p2pfiat-status` lifecycle note published by `lpPubkey`.
 */
export async function fetchLpStatusNote(lpPubkey, relays = DEFAULT_RELAYS, timeoutMs = 3500) {
  const pk = String(lpPubkey || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(pk)) return null;
  const list = Array.isArray(relays) && relays.length > 0 ? relays : DEFAULT_RELAYS;
  let latest = null;
  await Promise.all(
    list.map(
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
            const subId = `lpst-${Math.random().toString(16).slice(2, 8)}`;
            ws.onopen = () => {
              ws.send(
                JSON.stringify([
                  "REQ",
                  subId,
                  { kinds: [1], authors: [pk], "#t": ["p2pfiat-status"], limit: 3 },
                ])
              );
            };
            ws.onmessage = (msg) => {
              try {
                const frame = JSON.parse(String(msg.data));
                if (frame[0] === "EVENT" && frame[2]) {
                  const note = verifyLpStatusNote(frame[2], pk);
                  if (note && (!latest || note.createdAt > latest.createdAt)) {
                    latest = note;
                  }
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
  return latest;
}
