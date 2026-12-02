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

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const enc = new TextEncoder();
const NEARBY_SALT = enc.encode("p2pfiat/nearby/v1");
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

export function sanitizePictureUrl(url) {
  const s = String(url || "").trim();
  return /^https?:\/\/\S+$/i.test(s) ? s : "";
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
  const eph = ephemeralKey || generateEphemeralKey();
  const { encKey32, channelTag } = deriveNearbyKeys(tokenBytes);

  if (clear) {
    const expiresAt = nowSecs + 5;
    const unsigned = {
      pubkey: eph.pubHex,
      created_at: nowSecs,
      kind: NEARBY_KIND,
      tags: [
        ["d", channelTag],
        ["t", channelTag],
        ["expiration", String(expiresAt)],
      ],
      content: "",
    };
    return { event: signNostrEvent(unsigned, eph.privHex), ephemeralKey: eph, channelTag, expiresAt };
  }

  const cleanUri = String(uri || "").trim();
  if (!isSafeNearbyUri(cleanUri)) throw new Error("Invalid payment URI for Pay Nearby broadcast");
  const cleanPub = String(pubHex || "").trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(cleanPub)) throw new Error("Invalid receiver pubkey");

  const expiresAt = nowSecs + Math.max(30, Number(ttlSecs || NEARBY_TTL_SECS));
  const proofSig =
    privHex && /^[0-9a-f]{64}$/i.test(String(privHex).trim())
      ? signNearbyProof(privHex, { channelTag, uri: cleanUri, expiresAt })
      : null;

  const payload = {
    v: 1,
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
    tags: [
      ["d", channelTag],
      ["t", channelTag],
      ["expiration", String(expiresAt)],
    ],
    content: nip44Encrypt(JSON.stringify(payload), encKey32),
  };

  return { event: signNostrEvent(unsigned, eph.privHex), ephemeralKey: eph, channelTag, expiresAt };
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
    if (!event || event.kind !== NEARBY_KIND || !event.content) return null;
    if (computeEventId(event) !== event.id) return null;
    if (!schnorr.verify(hex.decode(event.sig), hex.decode(event.id), hex.decode(event.pubkey))) return null;

    const { encKey32, channelTag } = deriveNearbyKeys(tokenBytes);
    const hasTag = (event.tags || []).some((t) => Array.isArray(t) && (t[0] === "d" || t[0] === "t") && t[1] === channelTag);
    if (!hasTag) return null;

    const raw = nip44Decrypt(event.content, encKey32);
    const p = JSON.parse(raw);
    if (!p || p.v !== 1) return null;

    const expiresAt = Number(p.expiresAt || 0);
    if (!Number.isFinite(expiresAt) || expiresAt < nowSecs) return null;
    if (!isSafeNearbyUri(p.uri)) return null;

    const pubHex = String(p.pubHex || "").trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(pubHex)) return null;

    const net = String(p.network || "").trim().toLowerCase();
    if (expectedNetwork && net !== String(expectedNetwork).trim().toLowerCase()) return null;

    const cleanUri = String(p.uri).trim();
    if (p.proofSig) {
      if (!verifyNearbyProof(pubHex, { channelTag, uri: cleanUri, expiresAt }, p.proofSig)) {
        return null;
      }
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

export async function publishNearbyEvent(event, relays = DEFAULT_RELAYS, timeoutMs = 4000) {
  return publishOfferEvent(event, relays, timeoutMs);
}

/** Query relays by derived `channelTag`, decrypt, verify, and return the newest matching beacon or null. */
export async function fetchNearbyBeacon(
  tokenBytes,
  { relays = DEFAULT_RELAYS, expectedNetwork = "", timeoutMs = 4500 } = {}
) {
  const { channelTag } = deriveNearbyKeys(tokenBytes);
  const list = Array.isArray(relays) && relays.length > 0 ? relays : DEFAULT_RELAYS;

  return await new Promise((resolve) => {
    let settled = false;
    let remaining = list.length;
    let newest = null;
    const sockets = [];

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      for (const ws of sockets) {
        try { ws?.close(); } catch {}
      }
      resolve(result);
    };

    const markDone = () => {
      remaining--;
      if (remaining <= 0) finish(newest);
    };

    const timer = setTimeout(() => finish(newest), timeoutMs);

    for (const relayUrl of list) {
      try {
        const ws = new WebSocket(relayUrl);
        sockets.push(ws);
        const subId = `nb-${Math.random().toString(16).slice(2, 10)}`;
        ws.onopen = () => {
          ws.send(JSON.stringify(["REQ", subId, { kinds: [NEARBY_KIND], "#d": [channelTag], limit: 3 }]));
        };
        ws.onmessage = (msg) => {
          if (settled) return;
          try {
            const frame = JSON.parse(String(msg.data));
            if (frame[0] === "EVENT" && frame[2]) {
              const parsed = parseNearbyEvent(frame[2], tokenBytes, { expectedNetwork });
              if (parsed) {
                if (!newest || Number(frame[2].created_at || 0) >= Number(newest.createdAt || 0)) {
                  newest = { ...parsed, createdAt: Number(frame[2].created_at || 0) };
                }
                if (parsed.verified) finish(parsed);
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
