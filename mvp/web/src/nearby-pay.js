// Privacy-preserving Pay Nearby over Nostr:
// Receivers generate a 40-bit one-time token + random ephemeral Nostr keypair, encrypt their
// identity (npub, name, photo, unified payment URI, proof signature) with NIP-44 under an
// HKDF-derived key, and share only the short token acoustically (or as a short code). Relays
// see no location, no persistent pubkey, and no plaintext payment details.

import { schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { extract as hkdfExtract, expand as hkdfExpand } from "@noble/hashes/hkdf.js";
import { hex } from "@scure/base";
import { nip44Encrypt, nip44Decrypt } from "./nip17.js";
import { computeEventId, DEFAULT_RELAYS, pubkeyHexToNpub, publishOfferEvent } from "./offerbook.js";

export const NEARBY_KIND = 30078;
export const NEARBY_TTL_SECS = 180;
export const NEARBY_GEO_TTL_SECS = 900;
export const NEARBY_GEO_SLOT_SECS = 3600;
export const NEARBY_GEO_PRECISION = 6;

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const GEOHASH_BASE32 = "0123456789bcdefghjkmnpqrstuvwxyz";
const enc = new TextEncoder();
const NEARBY_SALT = enc.encode("p2pfiat/nearby/v1");
const NEARBY_GEO_SALT = enc.encode("p2pfiat/nearby-geo/v1");
const INFO_ENC = enc.encode("enc");
const INFO_TAG = enc.encode("tag");
const SAFE_URI_RE = /^(bitcoin:|tark1|ark1|tb1|bc1|lnbc|lntb|lntbs)\S+$/i;

function randomBytes(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

/** 40-bit one-time token (5 random bytes). */
export function generateNearbyToken() {
  return randomBytes(5);
}

/** Encode a 5-byte token into a human-friendly 8-char Crockford Base32 code (`XXXX-XXXX`). */
export function formatNearbyCode(tokenBytes) {
  if (!(tokenBytes instanceof Uint8Array) || tokenBytes.length !== 5) {
    throw new Error("Expected 5-byte token");
  }
  let val = 0n;
  for (const b of tokenBytes) val = (val << 8n) | BigInt(b);
  let chars = "";
  for (let i = 7; i >= 0; i--) {
    const idx = Number((val >> BigInt(i * 5)) & 31n);
    chars += CROCKFORD[idx];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

/** Decode an 8-char Crockford Base32 code (`O->0`, `I/L->1` typo-tolerant) to 5 bytes, or null. */
export function parseNearbyCode(raw) {
  const clean = String(raw || "")
    .toUpperCase()
    .replace(/[\s-]+/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (clean.length !== 8) return null;
  let val = 0n;
  for (const ch of clean) {
    const idx = CROCKFORD.indexOf(ch);
    if (idx < 0) return null;
    val = (val << 5n) | BigInt(idx);
  }
  const out = new Uint8Array(5);
  for (let i = 4; i >= 0; i--) {
    out[i] = Number(val & 0xffn);
    val >>= 8n;
  }
  return out;
}

/** Derive the NIP-44 symmetric encryption key (32 bytes) and relay lookup tag from a 5-byte token. */
export function deriveNearbyKeys(tokenBytes) {
  if (!(tokenBytes instanceof Uint8Array) || tokenBytes.length !== 5) {
    throw new Error("Expected 5-byte token");
  }
  const prk = hkdfExtract(sha256, tokenBytes, NEARBY_SALT);
  const encKey32 = hkdfExpand(sha256, prk, INFO_ENC, 32);
  const channelTag = hex.encode(hkdfExpand(sha256, prk, INFO_TAG, 16));
  return { encKey32, channelTag };
}

/** Domain-separated hash signed by the receiver's real Nostr key to prevent spoofing. */
export function nearbyProofHash({ channelTag, uri, expiresAt }) {
  return sha256(enc.encode(`p2pfiat-nearby-v1:${channelTag}:${uri}:${expiresAt}`));
}

export function signNearbyProof(privHex, fields) {
  return hex.encode(schnorr.sign(nearbyProofHash(fields), hex.decode(String(privHex).trim().toLowerCase())));
}

export function verifyNearbyProof(pubHex, fields, proofSigHex) {
  try {
    if (!/^[0-9a-f]{64}$/i.test(String(pubHex || "")) || !/^[0-9a-f]{128}$/i.test(String(proofSigHex || ""))) {
      return false;
    }
    return schnorr.verify(hex.decode(proofSigHex), nearbyProofHash(fields), hex.decode(pubHex));
  } catch {
    return false;
  }
}

export function isSafeNearbyUri(uri) {
  const s = String(uri || "").trim();
  if (!s || /\s/.test(s)) return false;
  return SAFE_URI_RE.test(s);
}

/**
 * Image hosts a Nearby card may load its photo from. A beacon is written by whoever knows the
 * code (or, for location, by anyone), so a photo on any other host would tell that host the IP
 * address of every payer who looks.
 */
export const NEARBY_PICTURE_HOSTS = ["nostr.build", "blossom.primal.net", "cdn.satellite.earth"];

/** The photo URL if it is https on an allowed image host (or a subdomain of one), else "". */
export function sanitizePictureUrl(url) {
  const s = String(url || "").trim();
  if (!/^https:\/\/\S+$/i.test(s)) return "";
  let host;
  try {
    const u = new URL(s);
    if (u.username || u.password || u.port) return "";
    host = u.hostname.toLowerCase();
  } catch {
    return "";
  }
  return NEARBY_PICTURE_HOSTS.some((h) => host === h || host.endsWith(`.${h}`)) ? s : "";
}

/**
 * What payer and receiver compare before paying: the receiver's npub, shortened to its first 14
 * and last 8 characters (the same form the app shows elsewhere). Anyone who hears the code can
 * publish a card of their own for it, with the same name and photo, but not with an npub that
 * matches in about 85 bits, not even ground in advance for a receiver whose npub is known.
 */
export function nearbyFingerprint(npub) {
  const s = String(npub || "");
  return s.length < 23 ? s : `${s.slice(0, 14)}…${s.slice(-8)}`;
}

function generateEphemeralKey() {
  const privBytes = randomBytes(32);
  const pubBytes = schnorr.getPublicKey(privBytes);
  return { privHex: hex.encode(privBytes), pubHex: hex.encode(pubBytes) };
}

function signNostrEvent(unsigned, privHex) {
  const id = computeEventId(unsigned);
  const sig = hex.encode(schnorr.sign(hex.decode(id), hex.decode(privHex)));
  return { ...unsigned, id, sig };
}

function buildEncryptedBeacon({
  dTag,
  channelTag,
  encKey32,
  mode,
  uri,
  pubHex,
  privHex,
  name,
  picture,
  network,
  nowSecs,
  ttlSecs,
  defaultTtlSecs,
  ephemeralKey,
  clear,
}) {
  const eph = ephemeralKey || generateEphemeralKey();
  const baseTags = [
    ["d", dTag],
    ["t", channelTag],
  ];
  if (clear) {
    const expiresAt = nowSecs + 5;
    const unsigned = {
      pubkey: eph.pubHex,
      created_at: nowSecs,
      kind: NEARBY_KIND,
      tags: [...baseTags, ["expiration", String(expiresAt)]],
      content: "",
    };
    return { event: signNostrEvent(unsigned, eph.privHex), ephemeralKey: eph, channelTag, expiresAt };
  }

  const cleanUri = String(uri || "").trim();
  if (!isSafeNearbyUri(cleanUri)) throw new Error("Invalid payment URI for Pay Nearby broadcast");
  const cleanPub = String(pubHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanPub)) throw new Error("Invalid receiver pubkey");

  const expiresAt = nowSecs + Math.max(30, Number(ttlSecs || defaultTtlSecs));
  const proofSig =
    privHex && /^[0-9a-f]{64}$/i.test(String(privHex).trim())
      ? signNearbyProof(privHex, { channelTag, uri: cleanUri, expiresAt })
      : null;

  const payload = {
    v: 1,
    ...(mode ? { mode } : {}),
    uri: cleanUri,
    pubHex: cleanPub,
    npub: pubkeyHexToNpub(cleanPub),
    name: String(name || "").trim().slice(0, 80),
    picture: sanitizePictureUrl(picture),
    network: String(network || "mutinynet").trim().toLowerCase(),
    expiresAt,
    ...(proofSig ? { proofSig } : {}),
  };

  const unsigned = {
    pubkey: eph.pubHex,
    created_at: nowSecs,
    kind: NEARBY_KIND,
    tags: [...baseTags, ["expiration", String(expiresAt)]],
    content: nip44Encrypt(JSON.stringify(payload), encKey32),
  };

  return { event: signNostrEvent(unsigned, eph.privHex), ephemeralKey: eph, channelTag, expiresAt };
}

function decryptAndVerifyBeacon(event, { encKey32, channelTag, expectedNetwork = "", nowSecs }) {
  try {
    if (!event || event.kind !== NEARBY_KIND || !event.content) return null;
    if (computeEventId(event) !== event.id) return null;
    if (!schnorr.verify(hex.decode(event.sig), hex.decode(event.id), hex.decode(event.pubkey))) return null;

    const hasTag = (event.tags || []).some(
      (t) => Array.isArray(t) && (t[0] === "d" || t[0] === "t") && t[1] === channelTag
    );
    if (!hasTag) return null;

    const p = JSON.parse(nip44Decrypt(event.content, encKey32));
    if (!p || p.v !== 1) return null;

    const expiresAt = Number(p.expiresAt || 0);
    if (!Number.isFinite(expiresAt) || expiresAt < nowSecs) return null;
    if (!isSafeNearbyUri(p.uri)) return null;

    const pubHex = String(p.pubHex || "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(pubHex)) return null;

    const net = String(p.network || "").trim().toLowerCase();
    if (expectedNetwork && net !== String(expectedNetwork).trim().toLowerCase()) return null;

    const cleanUri = String(p.uri).trim();
    if (p.proofSig && !verifyNearbyProof(pubHex, { channelTag, uri: cleanUri, expiresAt }, p.proofSig)) {
      return null;
    }

    return {
      pubHex,
      npub: pubkeyHexToNpub(pubHex),
      name: String(p.name || "").trim().slice(0, 80),
      picture: sanitizePictureUrl(p.picture),
      uri: cleanUri,
      network: net,
      expiresAt,
      verified: Boolean(p.proofSig),
    };
  } catch {
    return null;
  }
}

/**
 * Build and sign an ephemeral-key replaceable `kind: 30078` Pay Nearby beacon.
 * When `clear: true`, emits an empty replacement event to clear the beacon from relays.
 */
export function buildNearbyEvent(
  tokenBytes,
  {
    uri = "",
    pubHex = "",
    privHex = null,
    name = "",
    picture = "",
    network = "mutinynet",
    nowSecs = Math.floor(Date.now() / 1000),
    ttlSecs = NEARBY_TTL_SECS,
    ephemeralKey = null,
    clear = false,
  } = {}
) {
  const { encKey32, channelTag } = deriveNearbyKeys(tokenBytes);
  return buildEncryptedBeacon({
    dTag: channelTag,
    channelTag,
    encKey32,
    uri,
    pubHex,
    privHex,
    name,
    picture,
    network,
    nowSecs,
    ttlSecs,
    defaultTtlSecs: NEARBY_TTL_SECS,
    ephemeralKey,
    clear,
  });
}

/**
 * Verify and decrypt a Pay Nearby Nostr event using `tokenBytes`.
 * Returns null if tampered, wrong token, expired, unsafe URI, wrong network, or invalid proofSig.
 */
export function parseNearbyEvent(
  event,
  tokenBytes,
  { expectedNetwork = "", nowSecs = Math.floor(Date.now() / 1000) } = {}
) {
  try {
    const { encKey32, channelTag } = deriveNearbyKeys(tokenBytes);
    return decryptAndVerifyBeacon(event, { encKey32, channelTag, expectedNetwork, nowSecs });
  } catch {
    return null;
  }
}

// --- Geohash + rotating ephemeral Location Nearby beacons ---

export function encodeGeohash(lat, lon, precision = NEARBY_GEO_PRECISION) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) throw new Error("Invalid coordinates");
  const clampedLat = Math.max(-90, Math.min(90, lat));
  const clampedLon = Math.max(-180, Math.min(180, lon));
  let latMin = -90;
  let latMax = 90;
  let lonMin = -180;
  let lonMax = 180;
  let isLon = true;
  let bit = 0;
  let ch = 0;
  let hash = "";

  while (hash.length < precision) {
    if (isLon) {
      const mid = (lonMin + lonMax) / 2;
      if (clampedLon >= mid) {
        ch = (ch << 1) | 1;
        lonMin = mid;
      } else {
        ch <<= 1;
        lonMax = mid;
      }
    } else {
      const mid = (latMin + latMax) / 2;
      if (clampedLat >= mid) {
        ch = (ch << 1) | 1;
        latMin = mid;
      } else {
        ch <<= 1;
        latMax = mid;
      }
    }
    isLon = !isLon;
    bit++;
    if (bit === 5) {
      hash += GEOHASH_BASE32[ch];
      bit = 0;
      ch = 0;
    }
  }
  return hash;
}

export function decodeGeohashBounds(hash) {
  const s = String(hash || "").trim().toLowerCase();
  if (!s) throw new Error("Empty geohash");
  let minLat = -90;
  let maxLat = 90;
  let minLon = -180;
  let maxLon = 180;
  let isLon = true;

  for (const c of s) {
    const idx = GEOHASH_BASE32.indexOf(c);
    if (idx < 0) throw new Error(`Invalid geohash character: ${c}`);
    for (let mask = 16; mask > 0; mask >>= 1) {
      if (isLon) {
        const mid = (minLon + maxLon) / 2;
        if (idx & mask) minLon = mid;
        else maxLon = mid;
      } else {
        const mid = (minLat + maxLat) / 2;
        if (idx & mask) minLat = mid;
        else maxLat = mid;
      }
      isLon = !isLon;
    }
  }
  return { minLat, maxLat, minLon, maxLon };
}

/** Encode `(lat, lon)` as center geohash plus its 8 bordering cells (`[center, ...neighbors]`). */
export function geohashWithNeighbors(lat, lon, precision = NEARBY_GEO_PRECISION) {
  const center = encodeGeohash(lat, lon, precision);
  const { minLat, maxLat, minLon, maxLon } = decodeGeohashBounds(center);
  const dLat = maxLat - minLat;
  const dLon = maxLon - minLon;
  const cLat = (minLat + maxLat) / 2;
  const cLon = (minLon + maxLon) / 2;
  const cells = new Set([center]);

  for (const dy of [0, -1, 1]) {
    for (const dx of [0, -1, 1]) {
      if (dx === 0 && dy === 0) continue;
      const nLat = Math.max(-89.9999, Math.min(89.9999, cLat + dy * dLat));
      const nLon = ((((cLon + dx * dLon + 180) % 360) + 360) % 360) - 180;
      cells.add(encodeGeohash(nLat, nLon, precision));
    }
  }
  return [...cells];
}

export function geoTimeSlot(nowSecs = Math.floor(Date.now() / 1000)) {
  return Math.floor(nowSecs / NEARBY_GEO_SLOT_SECS);
}

/** Include the previous hourly slot during the first 15m after an hour boundary. */
export function geoScanSlots(nowSecs = Math.floor(Date.now() / 1000)) {
  const slot = geoTimeSlot(nowSecs);
  const inSlot = nowSecs - slot * NEARBY_GEO_SLOT_SECS;
  return inSlot < NEARBY_GEO_TTL_SECS ? [slot, slot - 1] : [slot];
}

export function deriveGeoKeys(geohash, slot) {
  const clean = String(geohash || "").trim().toLowerCase();
  if (!clean) throw new Error("Geohash required");
  const prk = hkdfExtract(sha256, enc.encode(`${clean}:${slot}`), NEARBY_GEO_SALT);
  const encKey32 = hkdfExpand(sha256, prk, INFO_ENC, 32);
  const channelTag = hex.encode(hkdfExpand(sha256, prk, INFO_TAG, 16));
  return { encKey32, channelTag };
}

/** Build an ephemeral-key encrypted Location Nearby beacon with rotating opaque relay tags. */
export function buildGeoNearbyEvent({
  lat,
  lon,
  geohash = "",
  slot = null,
  uri = "",
  pubHex = "",
  privHex = null,
  name = "",
  picture = "",
  network = "mutinynet",
  nowSecs = Math.floor(Date.now() / 1000),
  ttlSecs = NEARBY_GEO_TTL_SECS,
  ephemeralKey = null,
  clear = false,
} = {}) {
  const cell = geohash ? String(geohash).trim().toLowerCase() : encodeGeohash(lat, lon, NEARBY_GEO_PRECISION);
  const useSlot = slot !== null && slot !== undefined ? Number(slot) : geoTimeSlot(nowSecs);
  const { encKey32, channelTag } = deriveGeoKeys(cell, useSlot);
  const built = buildEncryptedBeacon({
    dTag: `geo-${channelTag}`,
    channelTag,
    encKey32,
    mode: "geo",
    uri,
    pubHex,
    privHex,
    name,
    picture,
    network,
    nowSecs,
    ttlSecs,
    defaultTtlSecs: NEARBY_GEO_TTL_SECS,
    ephemeralKey,
    clear,
  });
  return { ...built, geohash: cell, slot: useSlot };
}

export function parseGeoNearbyEvent(
  event,
  { geohash, slot, expectedNetwork = "", nowSecs = Math.floor(Date.now() / 1000) }
) {
  try {
    const clean = String(geohash || "").trim().toLowerCase();
    const { encKey32, channelTag } = deriveGeoKeys(clean, slot);
    const parsed = decryptAndVerifyBeacon(event, { encKey32, channelTag, expectedNetwork, nowSecs });
    if (!parsed) return null;
    return { ...parsed, via: "geo", geohash: clean };
  } catch {
    return null;
  }
}

const GENERIC_GEO_DENIED_RE = /^(?:user denied geolocation(?: prompt)?|location permission denied)\.?$/i;

/** Query the browser geolocation permission state without hanging on non-compliant implementations. */
async function queryGeoPermissionState(nav, timeoutMs = 500) {
  const query = nav?.permissions?.query;
  if (typeof query !== "function") return null;
  let timer = null;
  try {
    const status = await Promise.race([
      Promise.resolve(query.call(nav.permissions, { name: "geolocation" })),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    const state = status?.state;
    return state === "granted" || state === "prompt" || state === "denied" ? state : null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function geoErrorText(err, { isSecureContext } = {}) {
  const msg = String(err?.message || "").trim();
  if (err?.code === "INSECURE_CONTEXT" || isSecureContext === false || /secure origin|only secure|https/i.test(msg)) {
    return "Location requires HTTPS (or localhost). Open this app over https:// or use Sound / code instead.";
  }
  if (err?.code === "UNSUPPORTED") {
    return "Geolocation is not supported in this browser — use Sound / code instead.";
  }
  switch (err?.code) {
    case 1: {
      if (/permissions?[- ]policy|feature[- ]policy/i.test(msg)) {
        return "Location is blocked by this page's Permissions-Policy header — use Sound / code instead.";
      }
      if (err?.permissionState === "denied") {
        return "Location is blocked for this site. Click the lock/settings icon in the address bar → Location → Allow (then retry), or use Sound / code instead.";
      }
      if (err?.permissionState === "granted") {
        return "Location is allowed for this site, but blocked by your device/OS Location Services. Enable Location for your browser in OS Settings, or use Sound / code instead.";
      }
      const detail = msg && !GENERIC_GEO_DENIED_RE.test(msg) ? ` (${msg.slice(0, 120)})` : "";
      return `Location permission denied${detail}. Allow location in your browser site settings (and OS Location Services) to retry, or use Sound / code instead.`;
    }
    case 2:
      return "Location unavailable right now — check OS Location Services or use Sound / code instead.";
    case 3:
      return "Location lookup timed out — try again or use Sound / code instead.";
    default:
      return msg || "Location unavailable — use Sound or code instead.";
  }
}

export function getBrowserLocation({
  timeoutMs = 10_000,
  nav = globalThis.navigator,
  isSecureContext = globalThis.isSecureContext,
} = {}) {
  return new Promise((resolve, reject) => {
    if (isSecureContext === false) {
      const err = new Error("Location requires HTTPS (or localhost)");
      err.code = "INSECURE_CONTEXT";
      reject(err);
      return;
    }
    if (!nav?.geolocation?.getCurrentPosition) {
      const err = new Error("Geolocation is not supported in this browser");
      err.code = "UNSUPPORTED";
      reject(err);
      return;
    }
    // Trigger getCurrentPosition synchronously within the click handler so Safari/iOS keeps user-gesture activation.
    nav.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lon: pos.coords.longitude }),
      (err) => {
        if (err?.code === 1) {
          queryGeoPermissionState(nav).then((permissionState) => {
            const wrapped = new Error(err?.message || "Location permission denied");
            wrapped.code = 1;
            wrapped.permissionState = permissionState;
            reject(wrapped);
          });
          return;
        }
        reject(err);
      },
      { enableHighAccuracy: false, maximumAge: 60_000, timeout: timeoutMs }
    );
  });
}

export async function publishNearbyEvent(event, relays = DEFAULT_RELAYS, timeoutMs = 4000) {
  return publishOfferEvent(event, relays, timeoutMs);
}

/** Query relays across center + 8 neighbor geohashes (and recent slot boundary) for nearby receivers. */
export async function fetchGeoNearbyBeacons({
  lat,
  lon,
  relays = DEFAULT_RELAYS,
  expectedNetwork = "",
  nowSecs = Math.floor(Date.now() / 1000),
  timeoutMs = 4500,
} = {}) {
  const cells = geohashWithNeighbors(lat, lon);
  const center = cells[0];
  const slots = geoScanSlots(nowSecs);
  const tagMap = new Map();
  for (const slot of slots) {
    for (const geohash of cells) {
      const { channelTag } = deriveGeoKeys(geohash, slot);
      tagMap.set(channelTag, { geohash, slot, isCenter: geohash === center });
    }
  }
  const tags = [...tagMap.keys()];
  const list = Array.isArray(relays) && relays.length > 0 ? relays : DEFAULT_RELAYS;

  return await new Promise((resolve) => {
    let settled = false;
    let remaining = list.length;
    const byPub = new Map();
    const sockets = [];

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const ws of sockets) {
        try { ws?.close(); } catch {}
      }
      const out = [...byPub.values()].sort(
        (a, b) => Number(b.isCenter) - Number(a.isCenter) || Number(b.createdAt || 0) - Number(a.createdAt || 0)
      );
      resolve(out);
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
        const subId = `nbg-${Math.random().toString(16).slice(2, 10)}`;
        ws.onopen = () => {
          ws.send(JSON.stringify(["REQ", subId, { kinds: [NEARBY_KIND], "#t": tags, limit: 40 }]));
        };
        ws.onmessage = (msg) => {
          if (settled) return;
          try {
            const frame = JSON.parse(String(msg.data));
            if (frame[0] === "EVENT" && frame[2]) {
              const ev = frame[2];
              const matchTag = (ev.tags || [])
                .map((t) => (Array.isArray(t) && t[0] === "t" ? tagMap.get(t[1]) : null))
                .find(Boolean);
              if (!matchTag) return;
              const parsed = parseGeoNearbyEvent(ev, {
                geohash: matchTag.geohash,
                slot: matchTag.slot,
                expectedNetwork,
                nowSecs,
              });
              if (!parsed) return;
              const createdAt = Number(ev.created_at || 0);
              const prev = byPub.get(parsed.pubHex);
              if (!prev || createdAt >= prev.createdAt) {
                byPub.set(parsed.pubHex, {
                  ...parsed,
                  createdAt,
                  isCenter: Boolean(matchTag.isCenter || prev?.isCenter),
                });
              }
            } else if (frame[0] === "EOSE") {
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

/**
 * Query relays by the code's derived `channelTag`, decrypt and verify, and return every receiver
 * that answered: one entry per receiver pubkey (its newest beacon), newest first. More than one
 * means someone who heard the code published a card of their own; the payer must compare the
 * npub with the receiver's screen (`nearbyFingerprint`).
 */
export async function fetchNearbyBeacons(
  tokenBytes,
  { relays = DEFAULT_RELAYS, expectedNetwork = "", timeoutMs = 4500 } = {}
) {
  const { channelTag } = deriveNearbyKeys(tokenBytes);
  const list = Array.isArray(relays) && relays.length > 0 ? relays : DEFAULT_RELAYS;

  return await new Promise((resolve) => {
    let settled = false;
    let remaining = list.length;
    const byPub = new Map();
    const sockets = [];

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const ws of sockets) {
        try { ws?.close(); } catch {}
      }
      resolve([...byPub.values()].sort((a, b) => b.createdAt - a.createdAt));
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
        const subId = `nb-${Math.random().toString(16).slice(2, 10)}`;
        ws.onopen = () => {
          ws.send(JSON.stringify(["REQ", subId, { kinds: [NEARBY_KIND], "#d": [channelTag], limit: 20 }]));
        };
        ws.onmessage = (msg) => {
          if (settled) return;
          try {
            const frame = JSON.parse(String(msg.data));
            if (frame[0] === "EVENT" && frame[2]) {
              const parsed = parseNearbyEvent(frame[2], tokenBytes, { expectedNetwork });
              if (!parsed) return;
              const createdAt = Number(frame[2].created_at || 0);
              const prev = byPub.get(parsed.pubHex);
              if (!prev || createdAt >= prev.createdAt) byPub.set(parsed.pubHex, { ...parsed, createdAt });
            } else if (frame[0] === "EOSE") {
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
