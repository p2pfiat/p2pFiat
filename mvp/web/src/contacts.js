/**
 * Nostr Contacts (NIP-02 `kind: 3`), `npub` Connect Beacons (Sound / QR / Reckless Location),
 * and NIP-17 Encrypted Payment Requests & Address Exchange (`mvp/web/src/contacts.js`).
 */

import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hex, bech32 } from "@scure/base";
import { nip44Encrypt, nip44Decrypt, wrapGift, unwrapGift } from "./nip17.js";
import { parseNostrSecretKey } from "./nostr-account.js";
import {
  computeEventId,
  DEFAULT_RELAYS,
  pubkeyHexToNpub,
  publishOfferEvent,
  withLegacyReadRelays,
} from "./offerbook.js";
import {
  deriveGeoKeys,
  deriveNearbyKeys,
  encodeGeohash,
  geoScanSlots,
  geoTimeSlot,
  geohashWithNeighbors,
  isSafeNearbyUri,
  NEARBY_GEO_PRECISION,
  sanitizePictureUrl,
} from "./nearby-pay.js";

export const FOLLOW_LIST_KIND = 3;
export const CONNECT_BEACON_KIND = 30078;
export const CONNECT_TTL_SECS = 180;
export const CONNECT_GEO_TTL_SECS = 900;
/** How long to wait for relays when reading the follow list before changing it. */
export const FOLLOW_LIST_READ_TIMEOUT_MS = 8000;

export const CONTACT_MSG_PAY_REQUEST = "p2pfiat-pay-request";
export const CONTACT_MSG_ADDR_REQUEST = "p2pfiat-addr-request";
export const CONTACT_MSG_ADDR_RESPONSE = "p2pfiat-addr-response";
export const CONTACT_MSG_CONNECT_HELLO = "p2pfiat-connect-hello";

const VALID_CONTACT_MSG_TYPES = new Set([
  CONTACT_MSG_PAY_REQUEST,
  CONTACT_MSG_ADDR_REQUEST,
  CONTACT_MSG_ADDR_RESPONSE,
  CONTACT_MSG_CONNECT_HELLO,
]);

const enc = new TextEncoder();
const dec = new TextDecoder();

function randomBytes(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

function generateEphemeralKey() {
  const privBytes = randomBytes(32);
  return { privHex: hex.encode(privBytes), pubHex: hex.encode(schnorr.getPublicKey(privBytes)) };
}

function signOuterEvent(unsigned, privHex) {
  const id = computeEventId(unsigned);
  const sig = hex.encode(schnorr.sign(hex.decode(id), hex.decode(privHex)));
  return { ...unsigned, id, sig };
}

export function verifyNostrEventSig(ev) {
  try {
    if (!ev || typeof ev !== "object") return false;
    const pub = String(ev.pubkey || "").trim().toLowerCase();
    const id = String(ev.id || "").trim().toLowerCase();
    const sig = String(ev.sig || "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(pub) || !/^[0-9a-f]{64}$/.test(id) || !/^[0-9a-f]{128}$/.test(sig)) {
      return false;
    }
    if (computeEventId(ev) !== id) return false;
    return schnorr.verify(hex.decode(sig), hex.decode(id), hex.decode(pub));
  } catch {
    return false;
  }
}

/**
 * Parse a 64-hex pubkey, `npub1...`, `nostr:npub1...`, or `nprofile1...` into `{ pubHex, npub, relays }`.
 * Returns `null` when invalid.
 */
export function parseNostrPubkeyInput(raw) {
  let s = String(raw || "").trim();
  if (!s) return null;
  if (/^nostr:/i.test(s)) s = s.slice(6).trim();
  if (/^[0-9a-f]{64}$/i.test(s)) {
    const pubHex = s.toLowerCase();
    return { pubHex, npub: pubkeyHexToNpub(pubHex), relays: [] };
  }
  const low = s.toLowerCase();
  if (low.startsWith("npub1")) {
    try {
      const { prefix, words } = bech32.decode(low, 1000);
      if (prefix !== "npub") return null;
      const bytes = new Uint8Array(bech32.fromWords(words));
      if (bytes.length !== 32) return null;
      const pubHex = hex.encode(bytes);
      return { pubHex, npub: pubkeyHexToNpub(pubHex), relays: [] };
    } catch {
      return null;
    }
  }
  if (low.startsWith("nprofile1")) {
    try {
      const { prefix, words } = bech32.decode(low, 2000);
      if (prefix !== "nprofile") return null;
      const bytes = new Uint8Array(bech32.fromWords(words));
      let pubHex = "";
      const relays = [];
      let i = 0;
      while (i + 2 <= bytes.length) {
        const type = bytes[i++];
        const len = bytes[i++];
        if (i + len > bytes.length) return null;
        const val = bytes.subarray(i, i + len);
        i += len;
        if (type === 0 && val.length === 32) {
          pubHex = hex.encode(val);
        } else if (type === 1 && val.length > 0) {
          const url = dec.decode(val).trim();
          if (/^wss?:\/\//i.test(url)) relays.push(url);
        }
      }
      if (!/^[0-9a-f]{64}$/.test(pubHex)) return null;
      return { pubHex, npub: pubkeyHexToNpub(pubHex), relays };
    } catch {
      return null;
    }
  }
  return null;
}

/** Verify and parse a NIP-02 `kind: 3` follow list event. */
export function parseFollowListEvent(ev) {
  if (!ev || Number(ev.kind) !== FOLLOW_LIST_KIND) return null;
  if (!verifyNostrEventSig(ev)) return null;
  const following = [];
  const seen = new Set();
  for (const t of Array.isArray(ev.tags) ? ev.tags : []) {
    if (!Array.isArray(t) || t[0] !== "p" || typeof t[1] !== "string") continue;
    const pk = t[1].trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(pk) || seen.has(pk)) continue;
    seen.add(pk);
    following.push(pk);
  }
  return {
    pubkey: String(ev.pubkey).toLowerCase(),
    createdAt: Number(ev.created_at || 0),
    following,
    tags: Array.isArray(ev.tags) ? ev.tags.map((r) => [...r]) : [],
    content: typeof ev.content === "string" ? ev.content : "",
  };
}

/** Add `targetPubHex` to a `kind: 3` event while keeping all existing tags & content intact. */
export function mergeFollowTag(existingEvent, targetPubHex, { relayHint = "", petname = "" } = {}) {
  const target = String(targetPubHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(target)) throw new Error("Invalid Nostr pubkey");
  const owner = String(existingEvent?.pubkey || "").trim().toLowerCase();
  if (owner && owner === target) throw new Error("Cannot follow yourself");

  const tags = Array.isArray(existingEvent?.tags) ? existingEvent.tags.map((r) => [...r]) : [];
  const content = typeof existingEvent?.content === "string" ? existingEvent.content : "";
  const already = tags.some(
    (t) => Array.isArray(t) && t[0] === "p" && String(t[1] || "").trim().toLowerCase() === target
  );
  if (already) return { tags, content, changed: false };

  const newTag = ["p", target];
  const relay = String(relayHint || "").trim();
  const pet = String(petname || "").trim();
  if (relay || pet) newTag.push(relay);
  if (pet) newTag.push(pet);
  tags.push(newTag);
  return { tags, content, changed: true };
}

/** Remove `targetPubHex` from a `kind: 3` event while keeping all other tags & content intact. */
export function removeFollowTag(existingEvent, targetPubHex) {
  const target = String(targetPubHex || "").trim().toLowerCase();
  const tags = Array.isArray(existingEvent?.tags) ? existingEvent.tags.map((r) => [...r]) : [];
  const content = typeof existingEvent?.content === "string" ? existingEvent.content : "";
  const filtered = tags.filter(
    (t) => !(Array.isArray(t) && t[0] === "p" && String(t[1] || "").trim().toLowerCase() === target)
  );
  return { tags: filtered, content, changed: filtered.length !== tags.length };
}

export function buildFollowListUnsignedEvent({
  pubHex,
  existingEvent = null,
  targetPubHex,
  action = "follow",
  relayHint = "",
  petname = "",
  createdAt = Math.floor(Date.now() / 1000),
} = {}) {
  const owner = String(pubHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(owner)) throw new Error("Signer pubkey required");
  const target = String(targetPubHex || "").trim().toLowerCase();
  if (owner === target) throw new Error("Cannot follow yourself");

  const merged =
    action === "unfollow"
      ? removeFollowTag(existingEvent, target)
      : mergeFollowTag(existingEvent, target, { relayHint, petname });

  return {
    changed: merged.changed,
    unsigned: {
      pubkey: owner,
      created_at: createdAt,
      kind: FOLLOW_LIST_KIND,
      tags: merged.tags,
      content: merged.content,
    },
  };
}

/** Merge Following + Followers + Profiles + incoming NIP-17 state into a sorted contact list. */
export function mergeContactLists({
  myPubHex = "",
  followingPubs = [],
  followerPubs = [],
  profilesByPub = new Map(),
  payRequestsByPub = new Map(),
  verifiedUrisByPub = new Map(),
} = {}) {
  const me = String(myPubHex || "").trim().toLowerCase();
  const fSet = new Set(Array.from(followingPubs || [], (p) => String(p || "").trim().toLowerCase()).filter(Boolean));
  const rSet = new Set(Array.from(followerPubs || [], (p) => String(p || "").trim().toLowerCase()).filter(Boolean));
  const all = new Set([...fSet, ...rSet]);
  all.delete(me);

  const getMap = (m, k) => (m instanceof Map ? m.get(k) : m?.[k]) || null;

  const list = [];
  for (const pubHex of all) {
    if (!/^[0-9a-f]{64}$/.test(pubHex)) continue;
    const prof = getMap(profilesByPub, pubHex) || {};
    const isFollowing = fSet.has(pubHex);
    const isFollower = rSet.has(pubHex);
    list.push({
      pubHex,
      npub: pubkeyHexToNpub(pubHex),
      name: String(prof.displayName || prof.name || prof.username || "").trim().slice(0, 80),
      nip05: String(prof.nip05 || "").trim().slice(0, 80),
      picture: sanitizePictureUrl(prof.picture),
      isFollowing,
      isFollower,
      isMutual: isFollowing && isFollower,
      payRequest: getMap(payRequestsByPub, pubHex),
      verifiedUri: getMap(verifiedUrisByPub, pubHex) || "",
    });
  }

  list.sort((a, b) => {
    const reqDiff = Number(Boolean(b.payRequest)) - Number(Boolean(a.payRequest));
    if (reqDiff !== 0) return reqDiff;
    const mutDiff = Number(b.isMutual) - Number(a.isMutual);
    if (mutDiff !== 0) return mutDiff;
    const folDiff = Number(b.isFollowing) - Number(a.isFollowing);
    if (folDiff !== 0) return folDiff;
    const nameA = (a.name || a.npub).toLowerCase();
    const nameB = (b.name || b.npub).toLowerCase();
    return nameA.localeCompare(nameB);
  });
  return list;
}

export function filterContacts(contacts, { tab = "all", query = "" } = {}) {
  const q = String(query || "").trim().toLowerCase();
  return (contacts || []).filter((c) => {
    if (tab === "following" && !c.isFollowing) return false;
    if (tab === "followers" && !c.isFollower) return false;
    if (tab === "mutual" && !c.isMutual) return false;
    if (!q) return true;
    return (
      c.name.toLowerCase().includes(q) ||
      c.nip05.toLowerCase().includes(q) ||
      c.npub.toLowerCase().includes(q) ||
      c.pubHex.includes(q)
    );
  });
}

// ── Contact Connect Beacons (Sound & Reckless Location) ──────────────────────

export function connectProofHash({ channelTag, pubHex, expiresAt }) {
  return sha256(enc.encode(`p2pfiat-connect-v1:${channelTag}:${pubHex}:${expiresAt}`));
}

function buildEncryptedConnectBeacon({
  dPrefix,
  tPrefix,
  channelTag,
  encKey32,
  pubHex,
  privHex = null,
  name = "",
  picture = "",
  nowSecs = Math.floor(Date.now() / 1000),
  ttlSecs = CONNECT_TTL_SECS,
  ephemeralKey = null,
  mode = "sound",
}) {
  const cleanPub = String(pubHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanPub)) throw new Error("Valid pubHex required for Connect beacon");
  const eph = ephemeralKey || generateEphemeralKey();
  const expiresAt = nowSecs + Math.max(30, Number(ttlSecs || CONNECT_TTL_SECS));
  const tagVal = `${tPrefix}${channelTag}`;
  const proofSig =
    privHex && /^[0-9a-f]{64}$/i.test(String(privHex).trim())
      ? hex.encode(
          schnorr.sign(connectProofHash({ channelTag, pubHex: cleanPub, expiresAt }), hex.decode(privHex))
        )
      : null;

  const payload = {
    v: 1,
    purpose: "connect",
    mode,
    pubHex: cleanPub,
    npub: pubkeyHexToNpub(cleanPub),
    name: String(name || "").trim().slice(0, 80),
    picture: sanitizePictureUrl(picture),
    expiresAt,
    ...(proofSig ? { proofSig } : {}),
  };

  const unsigned = {
    pubkey: eph.pubHex,
    created_at: nowSecs,
    kind: CONNECT_BEACON_KIND,
    tags: [
      ["d", `${dPrefix}${channelTag}`],
      ["t", tagVal],
      ["expiration", String(expiresAt)],
    ],
    content: nip44Encrypt(JSON.stringify(payload), encKey32),
  };
  return { event: signOuterEvent(unsigned, eph.privHex), ephemeralKey: eph, channelTag, tagVal, expiresAt };
}

function parseEncryptedConnectBeacon(ev, { encKey32, channelTag, expectedTagVal, via, nowSecs }) {
  try {
    if (!ev || Number(ev.kind) !== CONNECT_BEACON_KIND || !ev.content) return null;
    if (!verifyNostrEventSig(ev)) return null;
    const hasTag = (ev.tags || []).some(
      (t) => Array.isArray(t) && (t[0] === "d" || t[0] === "t") && t[1] === expectedTagVal
    );
    if (!hasTag) return null;
    const p = JSON.parse(nip44Decrypt(ev.content, encKey32));
    if (!p || p.v !== 1 || p.purpose !== "connect") return null;
    const expiresAt = Number(p.expiresAt || 0);
    if (!Number.isFinite(expiresAt) || expiresAt < nowSecs) return null;
    const pubHex = String(p.pubHex || "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(pubHex)) return null;

    let verified = false;
    if (p.proofSig) {
      if (!/^[0-9a-f]{128}$/i.test(String(p.proofSig))) return null;
      verified = schnorr.verify(
        hex.decode(String(p.proofSig)),
        connectProofHash({ channelTag, pubHex, expiresAt }),
        hex.decode(pubHex)
      );
      if (!verified) return null;
    }

    return {
      pubHex,
      npub: pubkeyHexToNpub(pubHex),
      name: String(p.name || "").trim().slice(0, 80),
      picture: sanitizePictureUrl(p.picture),
      expiresAt,
      verified,
      via,
    };
  } catch {
    return null;
  }
}

export function buildConnectBeacon(tokenBytes, opts = {}) {
  const { encKey32, channelTag } = deriveNearbyKeys(tokenBytes);
  return buildEncryptedConnectBeacon({
    dPrefix: "connect-",
    tPrefix: "p2pfiat-connect-",
    channelTag,
    encKey32,
    ttlSecs: CONNECT_TTL_SECS,
    mode: "sound",
    ...opts,
  });
}

export function parseConnectBeacon(ev, tokenBytes, { nowSecs = Math.floor(Date.now() / 1000) } = {}) {
  try {
    const { encKey32, channelTag } = deriveNearbyKeys(tokenBytes);
    return parseEncryptedConnectBeacon(ev, {
      encKey32,
      channelTag,
      expectedTagVal: `p2pfiat-connect-${channelTag}`,
      via: "sound",
      nowSecs,
    });
  } catch {
    return null;
  }
}

export function buildGeoConnectBeacon({
  lat,
  lon,
  geohash = "",
  slot = null,
  nowSecs = Math.floor(Date.now() / 1000),
  ...rest
} = {}) {
  const cell = geohash ? String(geohash).trim().toLowerCase() : encodeGeohash(lat, lon, NEARBY_GEO_PRECISION);
  const useSlot = slot !== null && slot !== undefined ? Number(slot) : geoTimeSlot(nowSecs);
  const { encKey32, channelTag } = deriveGeoKeys(cell, useSlot);
  const built = buildEncryptedConnectBeacon({
    dPrefix: "connect-geo-",
    tPrefix: "p2pfiat-connect-geo-",
    channelTag,
    encKey32,
    nowSecs,
    ttlSecs: CONNECT_GEO_TTL_SECS,
    mode: "geo",
    ...rest,
  });
  return { ...built, geohash: cell, slot: useSlot };
}

export function parseGeoConnectBeacon(
  ev,
  { geohash, slot, nowSecs = Math.floor(Date.now() / 1000) } = {}
) {
  try {
    const clean = String(geohash || "").trim().toLowerCase();
    const { encKey32, channelTag } = deriveGeoKeys(clean, slot);
    const parsed = parseEncryptedConnectBeacon(ev, {
      encKey32,
      channelTag,
      expectedTagVal: `p2pfiat-connect-geo-${channelTag}`,
      via: "geo",
      nowSecs,
    });
    return parsed ? { ...parsed, geohash: clean } : null;
  } catch {
    return null;
  }
}

// ── NIP-17 Contact Messages ──────────────────────────────────────────────────

export function buildContactPayRequestPayload({
  uri,
  amountSats = 0,
  currency = "USD",
  network = "mutinynet",
  name = "",
  picture = "",
  note = "",
  sentAt = Math.floor(Date.now() / 1000),
} = {}) {
  const cleanUri = String(uri || "").trim();
  if (!isSafeNearbyUri(cleanUri)) throw new Error("Invalid payment URI");
  return {
    v: 1,
    type: CONTACT_MSG_PAY_REQUEST,
    uri: cleanUri,
    amountSats: Math.max(0, Math.round(Number(amountSats) || 0)),
    currency: String(currency || "USD").toUpperCase(),
    network: String(network || "mutinynet").trim().toLowerCase(),
    name: String(name || "").trim().slice(0, 80),
    picture: sanitizePictureUrl(picture),
    note: String(note || "").trim().slice(0, 140),
    sentAt,
  };
}

export function buildContactAddrRequestPayload({
  network = "mutinynet",
  name = "",
  sentAt = Math.floor(Date.now() / 1000),
} = {}) {
  return {
    v: 1,
    type: CONTACT_MSG_ADDR_REQUEST,
    network: String(network || "mutinynet").trim().toLowerCase(),
    name: String(name || "").trim().slice(0, 80),
    sentAt,
  };
}

export function buildContactAddrResponsePayload({
  uri,
  network = "mutinynet",
  name = "",
  picture = "",
  sentAt = Math.floor(Date.now() / 1000),
} = {}) {
  const cleanUri = String(uri || "").trim();
  if (!isSafeNearbyUri(cleanUri)) throw new Error("Invalid payment URI");
  return {
    v: 1,
    type: CONTACT_MSG_ADDR_RESPONSE,
    uri: cleanUri,
    network: String(network || "mutinynet").trim().toLowerCase(),
    name: String(name || "").trim().slice(0, 80),
    picture: sanitizePictureUrl(picture),
    sentAt,
  };
}

export function buildConnectHelloPayload({
  name = "",
  picture = "",
  sentAt = Math.floor(Date.now() / 1000),
} = {}) {
  return {
    v: 1,
    type: CONTACT_MSG_CONNECT_HELLO,
    name: String(name || "").trim().slice(0, 80),
    picture: sanitizePictureUrl(picture),
    sentAt,
  };
}

export function parseContactMessage(rawContent, senderPubHex, { expectedNetwork = "" } = {}) {
  try {
    const pubHex = String(senderPubHex || "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(pubHex)) return null;
    const msg = typeof rawContent === "string" ? JSON.parse(rawContent) : rawContent;
    if (!msg || msg.v !== 1 || !VALID_CONTACT_MSG_TYPES.has(msg.type)) return null;

    const net = String(msg.network || "").trim().toLowerCase();
    if (msg.type === CONTACT_MSG_PAY_REQUEST || msg.type === CONTACT_MSG_ADDR_RESPONSE) {
      if (!isSafeNearbyUri(msg.uri)) return null;
      if (expectedNetwork && net && net !== String(expectedNetwork).trim().toLowerCase()) return null;
    } else if (msg.type === CONTACT_MSG_ADDR_REQUEST) {
      if (expectedNetwork && net && net !== String(expectedNetwork).trim().toLowerCase()) return null;
    }

    return {
      type: msg.type,
      senderPubHex: pubHex,
      senderNpub: pubkeyHexToNpub(pubHex),
      uri: msg.uri ? String(msg.uri).trim() : "",
      amountSats: Math.max(0, Math.round(Number(msg.amountSats || 0))),
      currency: String(msg.currency || "USD").toUpperCase(),
      network: net,
      name: String(msg.name || "").trim().slice(0, 80),
      picture: sanitizePictureUrl(msg.picture),
      note: String(msg.note || "").trim().slice(0, 140),
      sentAt: Number(msg.sentAt || 0),
      // The npub an extension login claims when it writes from its inbox key; see verifyContactSender.
      claimedFrom: /^[0-9a-f]{64}$/.test(String(msg.from || "").toLowerCase()) ? String(msg.from).toLowerCase() : "",
    };
  } catch {
    return null;
  }
}

// ── Relay Queries & Publishing ───────────────────────────────────────────────

function queryRelaysOnce(relays, filter, timeoutMs = 4000, onEvent) {
  const list = withLegacyReadRelays(relays && relays.length > 0 ? relays : DEFAULT_RELAYS);
  if (typeof WebSocket !== "function" || list.length === 0) return Promise.resolve(0);

  return new Promise((resolve) => {
    let settled = false;
    let remaining = list.length;
    let answered = 0;
    const sockets = [];
    const seenIds = new Set();

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const ws of sockets) {
        try { ws?.close(); } catch {}
      }
      resolve(answered);
    };

    const markDone = () => {
      remaining--;
      if (remaining <= 0) finish();
    };

    const timer = setTimeout(finish, timeoutMs);

    for (const relayUrl of list) {
      try {
        const ws = new WebSocket(relayUrl);
        sockets.push(ws);
        const subId = `ct-${Math.random().toString(16).slice(2, 10)}`;
        ws.onopen = () => {
          ws.send(JSON.stringify(["REQ", subId, filter]));
        };
        ws.onmessage = (msg) => {
          if (settled) return;
          try {
            const frame = JSON.parse(String(msg.data));
            if (frame[0] === "EVENT" && frame[2]?.id) {
              const ev = frame[2];
              if (!seenIds.has(ev.id)) {
                seenIds.add(ev.id);
                onEvent?.(ev);
              }
            } else if (frame[0] === "EOSE") {
              answered++;
              markDone();
            }
          } catch {}
        };
        ws.onerror = () => markDone();
        ws.onclose = () => markDone();
      } catch {
        markDone();
      }
    }
  });
}

export async function fetchFollowListEvent(pubHex, relays = DEFAULT_RELAYS, timeoutMs = 4000) {
  const cleanPub = String(pubHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanPub)) return { event: null, following: [], answered: 0 };
  let latest = null;
  let parsed = null;
  const answered = await queryRelaysOnce(
    relays,
    { kinds: [FOLLOW_LIST_KIND], authors: [cleanPub], limit: 2 },
    timeoutMs,
    (ev) => {
      const p = parseFollowListEvent(ev);
      if (!p || p.pubkey !== cleanPub) return;
      if (!latest || p.createdAt >= Number(latest.created_at || 0)) {
        latest = ev;
        parsed = p;
      }
    }
  );
  return {
    event: latest,
    following: parsed ? parsed.following : [],
    answered,
  };
}

export async function fetchFollowersPubkeys(pubHex, relays = DEFAULT_RELAYS, timeoutMs = 4000) {
  const cleanPub = String(pubHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanPub)) return [];
  const byAuthor = new Map();
  await queryRelaysOnce(
    relays,
    { kinds: [FOLLOW_LIST_KIND], "#p": [cleanPub], limit: 150 },
    timeoutMs,
    (ev) => {
      const p = parseFollowListEvent(ev);
      if (!p || p.pubkey === cleanPub) return;
      const prev = byAuthor.get(p.pubkey);
      if (!prev || p.createdAt >= prev.createdAt) {
        byAuthor.set(p.pubkey, p);
      }
    }
  );
  // Keep only authors whose newest verified follow list still contains `cleanPub`.
  return [...byAuthor.values()]
    .filter((p) => p.following.includes(cleanPub))
    .map((p) => p.pubkey);
}

export async function fetchProfilesBatch(pubkeys, relays = DEFAULT_RELAYS, timeoutMs = 4000) {
  const list = Array.from(
    new Set((pubkeys || []).map((p) => String(p || "").trim().toLowerCase()).filter((p) => /^[0-9a-f]{64}$/.test(p)))
  );
  const profiles = new Map();
  if (list.length === 0) return profiles;

  for (let i = 0; i < list.length; i += 80) {
    const batch = list.slice(i, i + 80);
    await queryRelaysOnce(
      relays,
      { kinds: [0], authors: batch, limit: batch.length * 2 },
      timeoutMs,
      (ev) => {
        if (Number(ev.kind) !== 0 || !verifyNostrEventSig(ev)) return;
        const pk = String(ev.pubkey).toLowerCase();
        const ts = Number(ev.created_at || 0);
        const prev = profiles.get(pk);
        if (prev && ts <= prev.updatedAt) return;
        try {
          const meta = JSON.parse(ev.content || "{}");
          profiles.set(pk, {
            name: String(meta.display_name || meta.name || "").trim(),
            nip05: String(meta.nip05 || "").trim(),
            picture: String(meta.picture || "").trim(),
            lud16: String(meta.lud16 || "").trim(),
            updatedAt: ts,
          });
        } catch {}
      }
    );
  }
  return profiles;
}

export async function publishFollowUpdate(
  nostrAccount,
  targetPubHex,
  {
    action = "follow",
    relays = DEFAULT_RELAYS,
    relayHint = "",
    petname = "",
    timeoutMs = 4000,
    readTimeoutMs = FOLLOW_LIST_READ_TIMEOUT_MS,
    confirmNewList = null,
    fetchFn = fetchFollowListEvent,
    publishFn = publishOfferEvent,
  } = {}
) {
  if (!nostrAccount?.pubHex) throw new Error("Nostr account required");
  const current = await fetchFn(nostrAccount.pubHex, relays, Math.max(timeoutMs, readTimeoutMs));
  if (!current.event && current.answered === 0) {
    throw new Error("Could not read your current Nostr follow list from any relay, so nothing was changed. Try again.");
  }
  // No follow list found. A kind 3 replaces the previous one on every relay, so publishing now would
  // replace a list that only slower or other relays hold with a list of one contact. Ask first.
  if (!current.event) {
    const ok =
      action === "follow" &&
      typeof confirmNewList === "function" &&
      (await confirmNewList({ answered: current.answered }));
    if (!ok) {
      return { changed: false, cancelled: true, accepted: 0, following: [], event: null };
    }
  }

  const { unsigned, changed } = buildFollowListUnsignedEvent({
    pubHex: nostrAccount.pubHex,
    existingEvent: current.event,
    targetPubHex,
    action,
    relayHint,
    petname,
  });
  if (!changed) {
    return { changed: false, accepted: 0, following: current.following, event: current.event };
  }

  let signedEvent;
  if (nostrAccount.mode === "nip07" || !nostrAccount.privHex) {
    if (!globalThis.window?.nostr?.signEvent) {
      throw new Error("Nostr extension required to sign follow list update");
    }
    signedEvent = await globalThis.window.nostr.signEvent(unsigned);
  } else {
    signedEvent = signOuterEvent(unsigned, nostrAccount.privHex);
  }

  const res = await publishFn(signedEvent, relays, timeoutMs);
  const parsed = parseFollowListEvent(signedEvent);
  return {
    changed: true,
    accepted: Number(res?.accepted ?? res?.okRelays?.length ?? (res ? 1 : 0)),
    event: signedEvent,
    following: parsed ? parsed.following : current.following,
  };
}

export async function publishConnectBeacon(event, relays = DEFAULT_RELAYS, timeoutMs = 4000) {
  return publishOfferEvent(event, relays, timeoutMs);
}

export async function fetchConnectBeacons(tokenBytes, { relays = DEFAULT_RELAYS, timeoutMs = 4000 } = {}) {
  const { channelTag } = deriveNearbyKeys(tokenBytes);
  const tagVal = `p2pfiat-connect-${channelTag}`;
  const byPub = new Map();
  await queryRelaysOnce(
    relays,
    { kinds: [CONNECT_BEACON_KIND], "#t": [tagVal], limit: 20 },
    timeoutMs,
    (ev) => {
      const parsed = parseConnectBeacon(ev, tokenBytes);
      if (!parsed) return;
      const createdAt = Number(ev.created_at || 0);
      const prev = byPub.get(parsed.pubHex);
      if (!prev || createdAt >= prev.createdAt) byPub.set(parsed.pubHex, { ...parsed, createdAt });
    }
  );
  return [...byPub.values()].sort((a, b) => b.createdAt - a.createdAt);
}

export async function fetchGeoConnectBeacons({ lat, lon, relays = DEFAULT_RELAYS, timeoutMs = 4500 } = {}) {
  const cells = geohashWithNeighbors(lat, lon);
  const center = cells[0];
  const slots = geoScanSlots();
  const tagMap = new Map();
  for (const slot of slots) {
    for (const geohash of cells) {
      const { channelTag } = deriveGeoKeys(geohash, slot);
      const tagVal = `p2pfiat-connect-geo-${channelTag}`;
      tagMap.set(tagVal, { geohash, slot, isCenter: geohash === center });
    }
  }
  const byPub = new Map();
  await queryRelaysOnce(
    relays,
    { kinds: [CONNECT_BEACON_KIND], "#t": [...tagMap.keys()], limit: 40 },
    timeoutMs,
    (ev) => {
      const matchTag = (ev.tags || [])
        .map((t) => (Array.isArray(t) && t[0] === "t" ? tagMap.get(t[1]) : null))
        .find(Boolean);
      if (!matchTag) return;
      const parsed = parseGeoConnectBeacon(ev, { geohash: matchTag.geohash, slot: matchTag.slot });
      if (!parsed) return;
      const createdAt = Number(ev.created_at || 0);
      const prev = byPub.get(parsed.pubHex);
      if (!prev || createdAt >= prev.createdAt) {
        byPub.set(parsed.pubHex, { ...parsed, createdAt, isCenter: Boolean(matchTag.isCenter || prev?.isCenter) });
      }
    }
  );
  return [...byPub.values()].sort(
    (a, b) => Number(b.isCenter) - Number(a.isCenter) || Number(b.createdAt || 0) - Number(a.createdAt || 0)
  );
}

export async function sendContactNip17Message(senderKey, recipientPubHex, payloadObj, relays = DEFAULT_RELAYS) {
  if (!senderKey?.privHex) {
    throw new Error("Signing key required for private NIP-17 message");
  }
  const normalizedSender =
    senderKey.d !== undefined && senderKey.pubXOnly ? senderKey : parseNostrSecretKey(senderKey.privHex);
  const cleanRecipient = String(recipientPubHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanRecipient)) throw new Error("Invalid recipient pubkey");
  const wrap = wrapGift(normalizedSender, cleanRecipient, JSON.stringify(payloadObj));
  return publishOfferEvent(wrap, relays);
}

// ── Contact inbox (extension logins) ─────────────────────────────────────────
//
// An extension login cannot read gift wraps sent to its npub without a prompt per message. It reads
// them with an inbox key derived from the wallet seed instead, and announces that key once, signed by
// the npub (kind 30078, d "p2pfiat-contact-inbox"). Senders look the announcement up and wrap to the
// inbox; a message sent from an inbox carries `from` (the npub), which the receiver accepts only when
// that npub's own announcement names the inbox the message came from.

export const CONTACT_INBOX_KIND = 30078;
export const CONTACT_INBOX_D_TAG = "p2pfiat-contact-inbox";
const CONTACT_INBOX_CACHE_MS = 10 * 60 * 1000;
const CONTACT_INBOX_REANNOUNCE_MS = 24 * 3600 * 1000;
const HEX64 = /^[0-9a-f]{64}$/;

function cleanHex64(v) {
  const s = String(v || "").trim().toLowerCase();
  return HEX64.test(s) ? s : "";
}

export function buildContactInboxAnnouncement(npubPubHex, inboxPubHex, createdAt = Math.floor(Date.now() / 1000)) {
  const author = cleanHex64(npubPubHex);
  const inbox = cleanHex64(inboxPubHex);
  if (!author || !inbox) throw new Error("Invalid pubkey for contact inbox announcement");
  return {
    pubkey: author,
    created_at: createdAt,
    kind: CONTACT_INBOX_KIND,
    tags: [["d", CONTACT_INBOX_D_TAG]],
    content: JSON.stringify({ v: 1, inbox }),
  };
}

/** The inbox pubkey an announcement names, or "" when it is not a valid announcement by `expectedAuthor`. */
export function parseContactInboxAnnouncement(ev, expectedAuthor = "") {
  try {
    if (!ev || ev.kind !== CONTACT_INBOX_KIND) return "";
    const author = cleanHex64(ev.pubkey);
    if (!author || (expectedAuthor && author !== cleanHex64(expectedAuthor))) return "";
    const d = (ev.tags || []).find((t) => Array.isArray(t) && t[0] === "d");
    if (!d || d[1] !== CONTACT_INBOX_D_TAG) return "";
    if (!verifyNostrEventSig(ev)) return "";
    const body = JSON.parse(String(ev.content || ""));
    if (!body || body.v !== 1) return "";
    return cleanHex64(body.inbox);
  } catch {
    return "";
  }
}

/** Latest valid announcement of `npubPubHex`: `{ inbox, createdAt, answered }`; inbox "" when none. */
export async function fetchContactInbox(npubPubHex, relays = DEFAULT_RELAYS, timeoutMs = 7000, { queryFn = queryRelaysOnce } = {}) {
  const author = cleanHex64(npubPubHex);
  if (!author) return { inbox: "", createdAt: 0, answered: 0 };
  let best = { inbox: "", createdAt: 0 };
  const answered = await queryFn(
    relays,
    { kinds: [CONTACT_INBOX_KIND], authors: [author], "#d": [CONTACT_INBOX_D_TAG], limit: 4 },
    timeoutMs,
    (ev) => {
      const inbox = parseContactInboxAnnouncement(ev, author);
      const createdAt = Number(ev.created_at || 0);
      if (inbox && createdAt >= best.createdAt) best = { inbox, createdAt };
    }
  );
  return { ...best, answered: Number(answered || 0) };
}

const inboxCache = new Map(); // npub hex -> { inbox, atMs }

export function clearContactInboxCache() {
  inboxCache.clear();
}

async function cachedContactInbox(npubPubHex, relays, fetchFn) {
  const hit = inboxCache.get(npubPubHex);
  if (hit && Date.now() - hit.atMs < CONTACT_INBOX_CACHE_MS) return hit.inbox;
  const res = await fetchFn(npubPubHex, relays);
  // Do not cache a miss when no relay answered: the next message should look again.
  if (res.inbox || res.answered > 0) inboxCache.set(npubPubHex, { inbox: res.inbox, atMs: Date.now() });
  return res.inbox;
}

/** Where to wrap a message for `npubPubHex`: its announced inbox, else the npub itself. */
export async function resolveContactInbox(npubPubHex, relays = DEFAULT_RELAYS, { fetchFn = fetchContactInbox } = {}) {
  const npub = cleanHex64(npubPubHex);
  if (!npub) throw new Error("Invalid recipient pubkey");
  return (await cachedContactInbox(npub, relays, fetchFn)) || npub;
}

/**
 * The npub a received message is from. Without a `from` claim (or one equal to the sender key) the sender
 * key is the npub. A claim counts only when the claimed npub's announcement names the sender key as its
 * inbox; otherwise returns "" and the message is dropped.
 */
export async function verifyContactSender(senderPubHex, claimedFrom = "", relays = DEFAULT_RELAYS, { fetchFn = fetchContactInbox } = {}) {
  const sender = cleanHex64(senderPubHex);
  if (!sender) return "";
  const claim = cleanHex64(claimedFrom);
  if (!claim || claim === sender) return sender;
  const inbox = await cachedContactInbox(claim, relays, fetchFn);
  return inbox === sender ? claim : "";
}

/**
 * Send a contact message. `identity` is the active identity (`pubHex`, `mode`, `rpcKey`, `inboxKey`). An
 * nsec login sends from its npub key; an extension login sends from its inbox key with `from` set.
 */
export async function sendContactMessage(identity, recipientPubHex, payloadObj, relays = DEFAULT_RELAYS, {
  resolveFn = resolveContactInbox,
  sendFn = sendContactNip17Message,
} = {}) {
  const npub = cleanHex64(identity?.pubHex);
  if (!npub) throw new Error("No Nostr identity to send from");
  const senderKey = contactSenderKey(identity);
  if (!senderKey) throw new Error("No key to send contact messages with");
  const target = await resolveFn(recipientPubHex, relays);
  const payload = cleanHex64(senderKey.pubHex) === npub ? payloadObj : { ...payloadObj, from: npub };
  return sendFn(senderKey, target, payload, relays);
}

/** The key this identity sends contact messages from: the npub key for nsec logins, else the inbox key. */
export function contactSenderKey(identity) {
  const npub = cleanHex64(identity?.pubHex);
  if (!npub) return null;
  const rpc = identity?.rpcKey;
  if (identity?.mode !== "nip07" && rpc?.privHex && cleanHex64(rpc.pubHex) === npub) return rpc;
  return identity?.inboxKey?.privHex ? identity.inboxKey : null;
}

/**
 * The keys to read contact messages with: an nsec login reads its npub and its inbox (the same seed may
 * have announced one from an extension login); an extension login reads only its inbox.
 */
export function contactReceiveKeys(identity) {
  const keys = [];
  const sender = contactSenderKey(identity);
  if (sender) keys.push(sender);
  const inbox = identity?.inboxKey;
  if (inbox?.privHex && !keys.some((k) => k.pubHex === inbox.pubHex)) keys.push(inbox);
  return keys;
}

/**
 * Make sure an extension login's inbox is announced. Publishes (one signature prompt) only when relays
 * answered and none holds a matching announcement, and at most once a day per inbox.
 * Returns "ok", "published", "skipped" or "unavailable".
 */
export async function ensureContactInboxAnnounced(identity, relays = DEFAULT_RELAYS, {
  fetchFn = fetchContactInbox,
  publishFn = publishOfferEvent,
  signFn = (ev) => globalThis.window?.nostr?.signEvent?.(ev),
  storage = globalThis.localStorage,
  nowMs = Date.now(),
} = {}) {
  if (identity?.mode !== "nip07") return "skipped";
  const npub = cleanHex64(identity.pubHex);
  const inbox = cleanHex64(identity.inboxKey?.pubHex);
  if (!npub || !inbox) return "skipped";
  const current = await fetchFn(npub, relays);
  if (current.inbox === inbox) {
    inboxCache.set(npub, { inbox, atMs: nowMs });
    return "ok";
  }
  if (!current.answered) return "unavailable";
  const lsKey = `p2pfiat_contact_inbox_announced__${npub}`;
  try {
    const last = JSON.parse(storage?.getItem(lsKey) || "null");
    if (last?.inbox === inbox && nowMs - Number(last.atMs || 0) < CONTACT_INBOX_REANNOUNCE_MS) return "skipped";
  } catch {}
  const signed = await signFn(buildContactInboxAnnouncement(npub, inbox, Math.floor(nowMs / 1000)));
  if (parseContactInboxAnnouncement(signed, npub) !== inbox) throw new Error("Extension returned an invalid announcement");
  await publishFn(signed, relays);
  try { storage?.setItem(lsKey, JSON.stringify({ inbox, atMs: nowMs })); } catch {}
  inboxCache.set(npub, { inbox, atMs: nowMs });
  return "published";
}

/**
 * Read contact messages sent to `myKey` or any of `myKeys`. Each message's sender is resolved to an npub
 * with `resolveSender` (default: verifyContactSender); a message whose `from` claim fails is dropped.
 */
export function subscribeContactMessages({
  myKey,
  myKeys = null,
  relays = DEFAULT_RELAYS,
  expectedNetwork = "",
  onMessage = null,
  resolveSender = null,
} = {}) {
  const keyByPub = new Map();
  for (const k of myKeys || [myKey]) {
    if (!k?.privHex) continue;
    const nk = k.d !== undefined && k.pubXOnly ? k : parseNostrSecretKey(k.privHex);
    const pub = String(nk?.pubHex || "").trim().toLowerCase();
    if (pub) keyByPub.set(pub, nk);
  }
  const relayList = withLegacyReadRelays(relays && relays.length > 0 ? relays : DEFAULT_RELAYS);
  if (keyByPub.size === 0 || relayList.length === 0 || typeof WebSocket !== "function") {
    return { close() {} };
  }
  const resolve = resolveSender || ((pub, claim) => verifyContactSender(pub, claim, relays));

  let closed = false;
  const seenWraps = new Set();
  const sockets = [];
  const subId = `cmsg-${Math.random().toString(16).slice(2, 10)}`;
  const since = Math.floor(Date.now() / 1000) - 3600;

  for (const relayUrl of relayList) {
    let ws;
    try {
      ws = new WebSocket(relayUrl);
      sockets.push(ws);
      ws.onopen = () => {
        if (closed) {
          try { ws.close(); } catch {}
          return;
        }
        try {
          ws.send(JSON.stringify(["REQ", subId, { kinds: [1059], "#p": [...keyByPub.keys()], since, limit: 40 }]));
        } catch {}
      };
      ws.onmessage = (msg) => {
        if (closed) return;
        try {
          const frame = JSON.parse(String(msg.data));
          if (frame[0] !== "EVENT" || !frame[2]?.id) return;
          const wrap = frame[2];
          if (seenWraps.has(wrap.id)) return;
          seenWraps.add(wrap.id);
          const pTag = (wrap.tags || []).find((t) => Array.isArray(t) && t[0] === "p");
          const key = keyByPub.get(String(pTag?.[1] || "").toLowerCase());
          if (!key) return;
          const unwrapped = unwrapGift(key, wrap);
          const parsed = parseContactMessage(unwrapped.content, unwrapped.senderPubkey, { expectedNetwork });
          if (!parsed) return;
          Promise.resolve(resolve(parsed.senderPubHex, parsed.claimedFrom))
            .then((npubHex) => {
              if (closed || !npubHex) return;
              const pub = String(npubHex).toLowerCase();
              onMessage?.({ ...parsed, senderPubHex: pub, senderNpub: pubkeyHexToNpub(pub) });
            })
            .catch(() => {});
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
