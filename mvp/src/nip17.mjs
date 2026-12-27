/**
 * Pure ESM NIP-44 v2 (ChaCha20 + HMAC-SHA256 + HKDF-SHA256 + secp256k1 ECDH)
 * and NIP-59 / NIP-17 Gift-Wrapped encrypted P2P RPC over Nostr relays.
 *
 * Zero extra npm dependencies — works identically in Node.js 24+ and browsers.
 */

import { secp256k1, schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { extract as hkdfExtract, expand as hkdfExpand } from "@noble/hashes/hkdf.js";
import { hex, base64 } from "@scure/base";
import { computeEventId, DEFAULT_RELAYS, publishEventsToRelays } from "./offerbook.mjs";
import { randomEvenKey, schnorrSign } from "./crypto.mjs";

/** `err.code` of a NIP-17 request that failed because this peer reached no Nostr relay. */
export const NIP17_NO_RELAY = "NIP17_NO_RELAY";

export const KIND_DM_RUMOR = 14;
export const KIND_SEAL = 13;
export const KIND_GIFT_WRAP = 1059;

const enc = new TextEncoder();
const dec = new TextDecoder();
const NIP44_SALT = enc.encode("nip44-v2");

function concatBytes(...arrays) {
  const len = arrays.reduce((s, a) => s + a.length, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

function randomBytes(n) {
  const b = new Uint8Array(n);
  crypto.getRandomValues(b);
  return b;
}

// --- RFC 8439 ChaCha20 (counter = 0 for NIP-44 v2) ---
function rotl32(v, c) {
  return ((v << c) | (v >>> (32 - c))) >>> 0;
}

function quarterRound(s, a, b, c, d) {
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 7);
}

function chacha20Block(key32, counter, nonce12) {
  const dvKey = new DataView(key32.buffer, key32.byteOffset, 32);
  const dvNonce = new DataView(nonce12.buffer, nonce12.byteOffset, 12);
  const state = new Uint32Array([
    0x61707865, 0x3320646e, 0x79622d32, 0x6b206574,
    dvKey.getUint32(0, true), dvKey.getUint32(4, true), dvKey.getUint32(8, true), dvKey.getUint32(12, true),
    dvKey.getUint32(16, true), dvKey.getUint32(20, true), dvKey.getUint32(24, true), dvKey.getUint32(28, true),
    counter >>> 0,
    dvNonce.getUint32(0, true), dvNonce.getUint32(4, true), dvNonce.getUint32(8, true),
  ]);
  const w = new Uint32Array(state);
  for (let i = 0; i < 10; i++) {
    quarterRound(w, 0, 4, 8, 12);
    quarterRound(w, 1, 5, 9, 13);
    quarterRound(w, 2, 6, 10, 14);
    quarterRound(w, 3, 7, 11, 15);
    quarterRound(w, 0, 5, 10, 15);
    quarterRound(w, 1, 6, 11, 12);
    quarterRound(w, 2, 7, 8, 13);
    quarterRound(w, 3, 4, 9, 14);
  }
  const out = new Uint8Array(64);
  const dvOut = new DataView(out.buffer);
  for (let i = 0; i < 16; i++) {
    dvOut.setUint32(i * 4, (w[i] + state[i]) >>> 0, true);
  }
  return out;
}

function chacha20(key32, nonce12, data) {
  const out = new Uint8Array(data.length);
  for (let block = 0, off = 0; off < data.length; block++, off += 64) {
    const ks = chacha20Block(key32, block, nonce12);
    const end = Math.min(64, data.length - off);
    for (let i = 0; i < end; i++) out[off + i] = data[off + i] ^ ks[i];
  }
  return out;
}

// --- NIP-44 v2 padding & key derivation ---
function calcPaddedLen(unpaddedLen) {
  if (unpaddedLen < 1 || unpaddedLen > 65535) {
    throw new Error(`NIP-44 invalid plaintext length: ${unpaddedLen}`);
  }
  if (unpaddedLen <= 32) return 32;
  const nextPower = 1 << (Math.floor(Math.log2(unpaddedLen - 1)) + 1);
  const chunk = nextPower <= 256 ? 32 : nextPower / 8;
  return chunk * (Math.floor((unpaddedLen - 1) / chunk) + 1);
}

function padPlaintext(plaintext) {
  const bytes = enc.encode(plaintext);
  const paddedLen = calcPaddedLen(bytes.length);
  const out = new Uint8Array(2 + paddedLen);
  out[0] = (bytes.length >> 8) & 0xff;
  out[1] = bytes.length & 0xff;
  out.set(bytes, 2);
  return out;
}

function unpadPlaintext(padded) {
  if (padded.length < 34) throw new Error("NIP-44 padded buffer too short");
  const unpaddedLen = (padded[0] << 8) | padded[1];
  if (unpaddedLen < 1 || 2 + unpaddedLen > padded.length || padded.length !== 2 + calcPaddedLen(unpaddedLen)) {
    throw new Error("NIP-44 invalid padding");
  }
  return dec.decode(padded.subarray(2, 2 + unpaddedLen));
}

export function getConversationKey(privBytes, peerPubXOnlyHex) {
  const peerCompressed = concatBytes(new Uint8Array([0x02]), hex.decode(peerPubXOnlyHex));
  const shared = secp256k1.getSharedSecret(privBytes, peerCompressed, true);
  const sharedX = shared.subarray(1, 33);
  return hkdfExtract(sha256, sharedX, NIP44_SALT);
}

function getMessageKeys(conversationKey, nonce32) {
  const keys = hkdfExpand(sha256, conversationKey, nonce32, 76);
  return {
    chachaKey: keys.subarray(0, 32),
    chachaNonce: keys.subarray(32, 44),
    hmacKey: keys.subarray(44, 76),
  };
}

export function nip44Encrypt(plaintext, conversationKey, nonce32 = randomBytes(32)) {
  const { chachaKey, chachaNonce, hmacKey } = getMessageKeys(conversationKey, nonce32);
  const padded = padPlaintext(plaintext);
  const ciphertext = chacha20(chachaKey, chachaNonce, padded);
  const mac = hmac(sha256, hmacKey, concatBytes(nonce32, ciphertext));
  return base64.encode(concatBytes(new Uint8Array([0x02]), nonce32, ciphertext, mac));
}

export function nip44Decrypt(payloadB64, conversationKey) {
  if (!payloadB64 || payloadB64[0] === "#") throw new Error("NIP-44 unsupported version");
  const raw = base64.decode(payloadB64);
  if (raw.length < 99 || raw[0] !== 0x02) throw new Error("NIP-44 invalid payload");
  const nonce32 = raw.subarray(1, 33);
  const ciphertext = raw.subarray(33, raw.length - 32);
  const mac = raw.subarray(raw.length - 32);
  const { chachaKey, chachaNonce, hmacKey } = getMessageKeys(conversationKey, nonce32);
  const expectedMac = hmac(sha256, hmacKey, concatBytes(nonce32, ciphertext));
  if (!equalBytes(mac, expectedMac)) throw new Error("NIP-44 invalid MAC");
  const padded = chacha20(chachaKey, chachaNonce, ciphertext);
  return unpadPlaintext(padded);
}

function jitteredTimestamp(nowSecs, maxPastSecs = 180) {
  const r = new Uint32Array(1);
  crypto.getRandomValues(r);
  return nowSecs - (r[0] % (maxPastSecs + 1));
}

function verifyNostrSig(ev) {
  if (!ev || typeof ev !== "object") return false;
  if (computeEventId(ev) !== ev.id) return false;
  return schnorr.verify(hex.decode(ev.sig), hex.decode(ev.id), hex.decode(ev.pubkey));
}

/**
 * NIP-17 / NIP-59 Gift Wrap: wraps `contentStr` in a kind-14 rumor -> kind-13 seal -> kind-1059 gift wrap.
 */
export function wrapGift(senderKey, recipientPubHex, contentStr, extraRumorTags = []) {
  const now = Math.floor(Date.now() / 1000);
  const rumor = {
    pubkey: senderKey.pubHex,
    created_at: now,
    kind: KIND_DM_RUMOR,
    tags: [["p", recipientPubHex], ...extraRumorTags],
    content: contentStr,
  };
  rumor.id = computeEventId(rumor);

  const sealConvKey = getConversationKey(senderKey.privBytes, recipientPubHex);
  const seal = {
    pubkey: senderKey.pubHex,
    created_at: jitteredTimestamp(now, 120),
    kind: KIND_SEAL,
    tags: [],
    content: nip44Encrypt(JSON.stringify(rumor), sealConvKey),
  };
  seal.id = computeEventId(seal);
  seal.sig = hex.encode(schnorrSign(senderKey, hex.decode(seal.id)));

  const ephemeral = randomEvenKey();
  const wrapConvKey = getConversationKey(ephemeral.privBytes, recipientPubHex);
  const wrap = {
    pubkey: ephemeral.pubHex,
    created_at: jitteredTimestamp(now, 120),
    kind: KIND_GIFT_WRAP,
    tags: [["p", recipientPubHex]],
    content: nip44Encrypt(JSON.stringify(seal), wrapConvKey),
  };
  wrap.id = computeEventId(wrap);
  wrap.sig = hex.encode(schnorrSign(ephemeral, hex.decode(wrap.id)));
  return wrap;
}

/**
 * Unwrap & cryptographically verify a NIP-17 / NIP-59 kind-1059 Gift Wrap.
 */
export function unwrapGift(recipientKey, wrapEvent) {
  if (!wrapEvent || wrapEvent.kind !== KIND_GIFT_WRAP) {
    throw new Error("Not a kind-1059 gift wrap");
  }
  if (!verifyNostrSig(wrapEvent)) throw new Error("Invalid gift wrap signature");

  const wrapConvKey = getConversationKey(recipientKey.privBytes, wrapEvent.pubkey);
  const seal = JSON.parse(nip44Decrypt(wrapEvent.content, wrapConvKey));
  if (!seal || seal.kind !== KIND_SEAL) throw new Error("Invalid inner seal kind");
  if (!verifyNostrSig(seal)) throw new Error("Invalid seal signature");

  const sealConvKey = getConversationKey(recipientKey.privBytes, seal.pubkey);
  const rumor = JSON.parse(nip44Decrypt(seal.content, sealConvKey));
  if (!rumor || rumor.kind !== KIND_DM_RUMOR) throw new Error("Invalid rumor kind");
  if (rumor.pubkey !== seal.pubkey) {
    throw new Error("NIP-59 impersonation detected: rumor.pubkey !== seal.pubkey");
  }
  return {
    senderPubkey: seal.pubkey,
    rumor,
    content: rumor.content,
    wrapId: wrapEvent.id,
  };
}

/**
 * Persistent multi-relay NIP-17 encrypted RPC peer (used by both LP listeners and User wallets).
 */
/** Stored gift wraps to ask of each relay on connect. */
export const STORED_WRAPS_LIMIT = 50;
/**
 * A request older than this is not answered: its sender stopped waiting long ago (they wait at
 * most a minute or so). The time inside the wrap is the real one; the wrap's own is randomized.
 */
export const MAX_REQUEST_AGE_SECS = 300;

export class Nip17Peer {
  constructor(myKey, relays = DEFAULT_RELAYS, { onRequest } = {}) {
    this.myKey = myKey;
    this.relays = [...relays];
    this.onRequest = onRequest || null;
    this.sockets = new Map();
    this._connecting = new Map();
    this.lastActivity = new Map();
    this._msgSeq = new Map();
    this._relayBackoffUntil = new Map();
    this._probeTimers = new Map();
    this._recentReqs = new Map();
    this.seenWrapIds = new Set();
    this.pendingReqs = new Map();
    this.pendingPublishes = new Map();
    this.subId = `nip17-${hex.encode(randomBytes(4))}`;
    this.closed = false;
    this._healthTimer = null;
  }

  _subFilter() {
    // NIP-59 randomizes outer kind:1059 `created_at` up to 48 hours in the past (used by nostr-sdk).
    const since = Math.floor(Date.now() / 1000) - 172_800 - 600;
    // `limit` bounds only what is stored: relays kept thousands of old requests for a busy LP and
    // replayed them all at every (re)connect. Live messages are not limited.
    return { kinds: [KIND_GIFT_WRAP], "#p": [this.myKey.pubHex], since, limit: STORED_WRAPS_LIMIT };
  }

  _isBackedOff(relayUrl) {
    return (this._relayBackoffUntil.get(relayUrl) || 0) > Date.now();
  }

  _clearProbe(relayUrl) {
    const timer = this._probeTimers.get(relayUrl);
    if (timer) {
      clearTimeout(timer);
      this._probeTimers.delete(relayUrl);
    }
  }

  _probeSocket(relayUrl, ws, probeTimeoutMs = 8_000) {
    if (this.closed || this._isBackedOff(relayUrl)) return;
    if (this._probeTimers.has(relayUrl) || !ws || ws.readyState !== 1) return;
    const sentAt = Date.now();
    const sentSeq = this._msgSeq.get(relayUrl) || 0;
    try {
      const hbId = `hb-${(sentAt % 100000).toString(36)}`;
      ws.send(JSON.stringify(["REQ", hbId, { kinds: [KIND_GIFT_WRAP], "#p": [this.myKey.pubHex], limit: 1 }]));
    } catch {
      if (this.sockets.get(relayUrl) === ws) {
        this.sockets.delete(relayUrl);
        this.lastActivity.delete(relayUrl);
      }
      try { ws.close(); } catch {}
      this._connectSingle(relayUrl, 5000);
      return;
    }
    const timer = setTimeout(() => {
      if (this._probeTimers.get(relayUrl) === timer) this._probeTimers.delete(relayUrl);
      if (this.closed || this.sockets.get(relayUrl) !== ws) return;
      if ((this._msgSeq.get(relayUrl) || 0) !== sentSeq) return;
      this.sockets.delete(relayUrl);
      this.lastActivity.delete(relayUrl);
      try { ws.close(); } catch {}
      if (!this._isBackedOff(relayUrl)) {
        this._connectSingle(relayUrl, 5000);
      }
    }, probeTimeoutMs);
    timer.unref?.();
    this._probeTimers.set(relayUrl, timer);
  }

  _waitWithTimeout(promise, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (ok) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(Boolean(ok));
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      Promise.resolve(promise).then(finish, () => finish(false));
    });
  }

  _openCount() {
    let n = 0;
    for (const ws of this.sockets.values()) {
      if (ws && ws.readyState === 1) n++;
    }
    return n;
  }

  _startHealthCheck() {
    if (this._healthTimer) return;
    this._healthTimer = setInterval(() => {
      if (this.closed) return;
      const now = Date.now();
      for (const relayUrl of this.relays) {
        if (this._isBackedOff(relayUrl)) continue;
        const ws = this.sockets.get(relayUrl);
        const last = this.lastActivity.get(relayUrl) || 0;
        const isZombie = ws && ws.readyState === 1 && last > 0 && now - last > 120_000;
        const isStaleConnecting = ws && ws.readyState === 0 && !this._connecting.has(relayUrl);
        if (!ws || ws.readyState === 2 || ws.readyState === 3 || isZombie || isStaleConnecting) {
          if (isZombie || isStaleConnecting) {
            try { ws.close(); } catch {}
          }
          this._clearProbe(relayUrl);
          this.sockets.delete(relayUrl);
          this.lastActivity.delete(relayUrl);
          this._connectSingle(relayUrl, 5000);
        } else if (ws.readyState === 1 && now - last > 45_000) {
          this._probeSocket(relayUrl, ws, 8_000);
        }
      }
    }, 30_000);
    this._healthTimer.unref?.();
  }

  _connectSingle(relayUrl, timeoutMs = 5000) {
    if (this.closed) return Promise.resolve(false);
    if (this._isBackedOff(relayUrl)) return Promise.resolve(false);
    const existing = this.sockets.get(relayUrl);
    if (existing && existing.readyState === 1) {
      return Promise.resolve(true);
    }
    if (existing && existing.readyState === 0) {
      const inFlight = this._connecting.get(relayUrl);
      if (inFlight) return this._waitWithTimeout(inFlight, timeoutMs);
      if (this.sockets.get(relayUrl) === existing) {
        this.sockets.delete(relayUrl);
        this.lastActivity.delete(relayUrl);
      }
      try { existing.close(); } catch {}
    }
    const filter = this._subFilter();
    let ws = null;
    let settled = false;
    // Assigned once the executor returns: `new WebSocket()` can throw synchronously (a bad URL, or
    // ws:// on an https page), and `finish` then runs before `promise` exists.
    let promise = null;
    promise = new Promise((resolve) => {
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (promise && this._connecting.get(relayUrl) === promise) {
          this._connecting.delete(relayUrl);
        }
        resolve(ok);
      };
      const timer = setTimeout(() => {
        if (ws && ws.readyState === 0) {
          if (this.sockets.get(relayUrl) === ws) {
            this.sockets.delete(relayUrl);
            this.lastActivity.delete(relayUrl);
          }
          try { ws.close(); } catch {}
        }
        finish(false);
      }, timeoutMs);
      try {
        ws = new WebSocket(relayUrl);
        this.sockets.set(relayUrl, ws);
        ws.onopen = () => {
          if (this.closed) {
            try { ws.close(); } catch {}
            finish(false);
            return;
          }
          this.lastActivity.set(relayUrl, Date.now());
          ws.send(JSON.stringify(["REQ", this.subId, filter]));
          finish(true);
        };
        ws.onmessage = (msg) => {
          this.lastActivity.set(relayUrl, Date.now());
          this._msgSeq.set(relayUrl, (this._msgSeq.get(relayUrl) || 0) + 1);
          this._clearProbe(relayUrl);
          try {
            const parsed = JSON.parse(String(msg.data));
            if (Array.isArray(parsed) && parsed[0] === "OK" && typeof parsed[1] === "string") {
              const key = `${relayUrl}\0${parsed[1]}`;
              const pend = this.pendingPublishes.get(key);
              if (pend) {
                this.pendingPublishes.delete(key);
                clearTimeout(pend.timer);
                pend.resolve({
                  relayUrl,
                  eventId: parsed[1],
                  ok: Boolean(parsed[2]),
                  reason: String(parsed[3] || ""),
                });
              }
              return;
            }
            if (Array.isArray(parsed) && parsed[0] === "CLOSED" && parsed[1] === this.subId) {
              const reason = String(parsed[2] || "");
              if (/(auth-required|restricted|payment-required|blocked|pow)/i.test(reason)) {
                this._relayBackoffUntil.set(relayUrl, Date.now() + 5 * 60_000);
                if (this.sockets.get(relayUrl) === ws) {
                  this.sockets.delete(relayUrl);
                  this.lastActivity.delete(relayUrl);
                }
                this._clearProbe(relayUrl);
                try { ws.close(); } catch {}
                finish(false);
              } else if (ws.readyState === 1) {
                const now = Date.now();
                if (!ws._lastResubAt || now - ws._lastResubAt > 10_000) {
                  ws._lastResubAt = now;
                  try {
                    ws.send(JSON.stringify(["REQ", this.subId, this._subFilter()]));
                  } catch {}
                } else {
                  if (this.sockets.get(relayUrl) === ws) {
                    this.sockets.delete(relayUrl);
                    this.lastActivity.delete(relayUrl);
                  }
                  this._clearProbe(relayUrl);
                  try { ws.close(); } catch {}
                }
              }
              return;
            }
            if (Array.isArray(parsed) && parsed[0] === "EOSE" && typeof parsed[1] === "string" && parsed[1].startsWith("hb-")) {
              ws.send(JSON.stringify(["CLOSE", parsed[1]]));
              return;
            }
          } catch {}
          this._handleMessage(msg.data);
        };
        ws.onerror = () => {
          if (ws && ws.readyState !== 1 && this.sockets.get(relayUrl) === ws) {
            this.sockets.delete(relayUrl);
            this.lastActivity.delete(relayUrl);
          }
          finish(false);
        };
        ws.onclose = () => {
          this._clearProbe(relayUrl);
          for (const [key, pend] of this.pendingPublishes.entries()) {
            if (key.startsWith(`${relayUrl}\0`)) {
              this.pendingPublishes.delete(key);
              clearTimeout(pend.timer);
              pend.resolve({ relayUrl, eventId: key.slice(relayUrl.length + 1), ok: false, reason: "closed" });
            }
          }
          if (this.sockets.get(relayUrl) === ws) {
            this.sockets.delete(relayUrl);
            this.lastActivity.delete(relayUrl);
          }
          finish(false);
          if (!this.closed && !this._isBackedOff(relayUrl)) {
            setTimeout(() => {
              if (!this.closed && !this._isBackedOff(relayUrl) && !this.sockets.has(relayUrl)) {
                this._connectSingle(relayUrl, 5000);
              }
            }, 5000);
          }
        };
      } catch {
        finish(false);
      }
    });
    if (!settled) this._connecting.set(relayUrl, promise);
    return promise;
  }

  /** Also listen on these relays, without touching the ones already connected. */
  async ensureRelays(extraRelays = []) {
    if (this.closed) return;
    const toConnect = [];
    for (const raw of extraRelays) {
      const url = String(raw || "").trim();
      if (!/^wss?:\/\//.test(url)) continue;
      if (!this.relays.includes(url)) this.relays.push(url);
      const ws = this.sockets.get(url);
      if (!ws || ws.readyState !== 1) toConnect.push(url);
    }
    await Promise.all(toConnect.map((u) => this._connectSingle(u, 5000)));
  }

  getConnectedRelays() {
    const out = [];
    for (const [url, ws] of this.sockets.entries()) {
      if (ws && ws.readyState === 1) out.push(url);
    }
    return out;
  }

  /**
   * Publish a batch of signed Nostr events, reusing any already-open persistent
   * WebSocket connections and falling back to one batched socket per closed relay.
   */
  async publishEvents(events, { relays = this.relays, timeoutMs = 9000 } = {}) {
    const batch = Array.isArray(events) ? events.filter(Boolean) : [];
    const uniqueRelays = [...new Set(relays || [])];
    if (batch.length === 0 || uniqueRelays.length === 0) {
      return { okRelays: [], failedRelays: [] };
    }

    const openRelays = [];
    const fallbackRelays = [];
    for (const url of uniqueRelays) {
      const ws = this.sockets.get(url);
      if (ws && ws.readyState === 1) openRelays.push(url);
      else fallbackRelays.push(url);
    }

    const openPromise = Promise.all(
      openRelays.map(async (relayUrl) => {
        const ws = this.sockets.get(relayUrl);
        if (!ws || ws.readyState !== 1) {
          return { relayUrl, ok: false, reason: "closed" };
        }
        const evResults = await Promise.all(
          batch.map(
            (ev) =>
              new Promise((resolve) => {
                const key = `${relayUrl}\0${ev.id}`;
                const prev = this.pendingPublishes.get(key);
                if (prev) {
                  clearTimeout(prev.timer);
                  prev.resolve({ relayUrl, eventId: ev.id, ok: false, reason: "superseded" });
                }
                const timer = setTimeout(() => {
                  this.pendingPublishes.delete(key);
                  resolve({ relayUrl, eventId: ev.id, ok: false, reason: "timeout" });
                }, timeoutMs);
                this.pendingPublishes.set(key, { resolve, timer });
                try {
                  ws.send(JSON.stringify(["EVENT", ev]));
                } catch (err) {
                  this.pendingPublishes.delete(key);
                  clearTimeout(timer);
                  resolve({ relayUrl, eventId: ev.id, ok: false, reason: err?.message || "send failed" });
                }
              })
          )
        );
        const firstFail = evResults.find((r) => !r.ok);
        const anyOk = evResults.some((r) => r.ok);
        return {
          relayUrl,
          ok: anyOk && !firstFail,
          reason: firstFail?.reason || "",
        };
      })
    );

    const fallbackPromise =
      fallbackRelays.length > 0
        ? publishEventsToRelays(batch, fallbackRelays, timeoutMs)
        : Promise.resolve({ okRelays: [], failedRelays: [] });

    const [openResults, fallbackRes] = await Promise.all([openPromise, fallbackPromise]);
    const okSet = new Set([
      ...openResults.filter((r) => r.ok).map((r) => r.relayUrl),
      ...fallbackRes.okRelays,
    ]);
    const failedRelays = [
      ...openResults.filter((r) => !r.ok),
      ...fallbackRes.failedRelays,
    ];
    return { okRelays: [...okSet], failedRelays };
  }

  async connect(timeoutMs = 8000) {
    if (this.closed || this.relays.length === 0) return 0;
    this._startHealthCheck();
    const attempts = this.relays.map((relayUrl) => this._connectSingle(relayUrl, timeoutMs));
    const res = await Promise.all(attempts);
    return res.filter(Boolean).length;
  }

  async _handleMessage(rawData) {
    let frame;
    try {
      frame = JSON.parse(String(rawData));
    } catch {
      return;
    }
    if (!Array.isArray(frame) || frame[0] !== "EVENT" || !frame[2]) return;
    const wrap = frame[2];
    if (this.seenWrapIds.has(wrap.id)) return;
    this.seenWrapIds.add(wrap.id);

    let unwrapped;
    try {
      unwrapped = unwrapGift(this.myKey, wrap);
    } catch {
      return;
    }

    let msg;
    try {
      msg = JSON.parse(unwrapped.content);
    } catch {
      return;
    }

    if (msg?.type === "p2pfiat-rpc-res" && msg.reqId && this.pendingReqs.has(msg.reqId)) {
      const pend = this.pendingReqs.get(msg.reqId);
      if (pend.expectedPeer && pend.expectedPeer !== unwrapped.senderPubkey) return;
      this.pendingReqs.delete(msg.reqId);
      clearTimeout(pend.timer);
      if (msg.ok) pend.resolve(msg.result);
      else pend.reject(new Error(msg.error || "NIP-17 RPC error"));
      return;
    }

    if (msg?.type === "p2pfiat-rpc-req" && msg.reqId && msg.method && this.onRequest) {
      const age = Date.now() / 1000 - Number(unwrapped.rumor?.created_at || 0);
      if (!(age <= MAX_REQUEST_AGE_SECS)) return;
      const reply = await this._runRequest(unwrapped, msg);
      if (this._openCount() === 0 && this.relays.length > 0) {
        await this.connect(4000).catch(() => {});
      }
      try {
        await this.sendWrapped(unwrapped.senderPubkey, JSON.stringify(reply));
      } catch (err) {
        if (err?.code === NIP17_NO_RELAY) return;
        // e.g. a result above NIP-44's 65,535-byte limit: tell the caller instead of leaving it
        // waiting (and instead of an unhandled rejection in the daemon).
        const size = JSON.stringify(reply).length;
        console.warn(`[NIP-17] reply to ${msg.method} not sent (${size} bytes): ${err?.message || err}`);
        try {
          await this.sendWrapped(
            unwrapped.senderPubkey,
            JSON.stringify({
              type: "p2pfiat-rpc-res",
              reqId: msg.reqId,
              ok: false,
              error: `reply too large to send over NIP-17 (${size} bytes); narrow the request (e.g. offset/limit/positionId)`,
            })
          );
        } catch {}
      }
    }
  }

  /** Run a request once per (sender, reqId, method): a resend (over Nostr or iroh) shares the result. */
  _runRequest(unwrapped, msg) {
    const nowMs = Date.now();
    for (const [k, v] of this._recentReqs.entries()) {
      if (nowMs - v.at > 120_000) this._recentReqs.delete(k);
    }
    const dedupKey = `${unwrapped.senderPubkey}\0${msg.reqId}\0${msg.method}`;
    let entry = this._recentReqs.get(dedupKey);
    if (!entry) {
      while (this._recentReqs.size >= 256) {
        const oldest = this._recentReqs.keys().next().value;
        if (!oldest) break;
        this._recentReqs.delete(oldest);
      }
      const promise = (async () => {
        try {
          // only for a sender that asked: how far the request is, before its reply
          const progress = msg.progress === true
            ? (stage) => {
                this.sendWrapped(
                  unwrapped.senderPubkey,
                  JSON.stringify({ type: "p2pfiat-rpc-progress", reqId: msg.reqId, stage })
                ).catch(() => {});
              }
            : null;
          const result = await this.onRequest(msg.method, msg.params || {}, unwrapped.senderPubkey, { progress });
          return { type: "p2pfiat-rpc-res", reqId: msg.reqId, ok: true, result };
        } catch (err) {
          return {
            type: "p2pfiat-rpc-res",
            reqId: msg.reqId,
            ok: false,
            error: err?.message || String(err),
          };
        }
      })();
      entry = { promise, at: nowMs };
      this._recentReqs.set(dedupKey, entry);
    }
    return entry.promise;
  }

  /**
   * A request that arrived over a direct lane (iroh) as a gift wrap: same checks and dedup as over
   * Nostr. Returns the reply gift wrap, or null when the wrap is no request for us.
   */
  async handleDirectWrap(wrap) {
    if (!this.onRequest || !wrap || typeof wrap !== "object") return null;
    let unwrapped;
    let msg;
    try {
      unwrapped = unwrapGift(this.myKey, wrap);
      msg = JSON.parse(unwrapped.content);
    } catch {
      return null;
    }
    if (msg?.type !== "p2pfiat-rpc-req" || !msg.reqId || !msg.method) return null;
    const age = Date.now() / 1000 - Number(unwrapped.rumor?.created_at || 0);
    if (!(age <= MAX_REQUEST_AGE_SECS)) return null;
    const reply = await this._runRequest(unwrapped, msg);
    try {
      return wrapGift(this.myKey, unwrapped.senderPubkey, JSON.stringify(reply));
    } catch (err) {
      const size = JSON.stringify(reply).length;
      console.warn(`[iroh] reply to ${msg.method} not sent (${size} bytes): ${err?.message || err}`);
      return wrapGift(
        this.myKey,
        unwrapped.senderPubkey,
        JSON.stringify({
          type: "p2pfiat-rpc-res",
          reqId: msg.reqId,
          ok: false,
          error: `reply too large to send over NIP-17 (${size} bytes); narrow the request (e.g. offset/limit/positionId)`,
        })
      );
    }
  }

  async sendWrapped(recipientPubHex, contentStr) {
    const wrap = wrapGift(this.myKey, recipientPubHex, contentStr);
    const frame = JSON.stringify(["EVENT", wrap]);
    let sent = 0;
    for (const ws of this.sockets.values()) {
      if (ws.readyState === 1) {
        try {
          ws.send(frame);
          sent++;
        } catch {}
      }
    }
    if (sent === 0) {
      const err = new Error("No open Nostr relays for NIP-17 send");
      err.code = NIP17_NO_RELAY;
      throw err;
    }
    return wrap.id;
  }

  async request(recipientPubHex, method, params = {}, timeoutMs = 15_000) {
    if (this.closed) throw new Error("Nip17Peer closed");
    if (this._openCount() < Math.min(2, this.relays.length)) {
      await this.connect();
    }
    if (this._openCount() === 0) {
      const err = new Error("Could not connect to any Nostr relay for NIP-17 RPC");
      err.code = NIP17_NO_RELAY;
      throw err;
    }
    const reqId = `r-${hex.encode(randomBytes(6))}`;
    const payload = JSON.stringify({ type: "p2pfiat-rpc-req", reqId, method, params });

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingReqs.delete(reqId);
        reject(new Error(`NIP-17 RPC timeout for ${method}`));
      }, timeoutMs);
      this.pendingReqs.set(reqId, { resolve, reject, timer, expectedPeer: recipientPubHex });
      this.sendWrapped(recipientPubHex, payload).catch((err) => {
        clearTimeout(timer);
        this.pendingReqs.delete(reqId);
        reject(err);
      });
    });
  }

  close() {
    this.closed = true;
    this._connecting.clear();
    if (this._healthTimer) {
      clearInterval(this._healthTimer);
      this._healthTimer = null;
    }
    for (const t of this._probeTimers.values()) clearTimeout(t);
    this._probeTimers.clear();
    this._relayBackoffUntil.clear();
    this._recentReqs.clear();
    for (const pend of this.pendingPublishes.values()) {
      clearTimeout(pend.timer);
      pend.resolve({ ok: false, reason: "closed" });
    }
    this.pendingPublishes.clear();
    for (const pend of this.pendingReqs.values()) {
      clearTimeout(pend.timer);
      pend.reject(new Error("Nip17Peer closed"));
    }
    this.pendingReqs.clear();
    for (const ws of this.sockets.values()) {
      try {
        if (ws.readyState === 1) ws.send(JSON.stringify(["CLOSE", this.subId]));
        ws.close();
      } catch {}
    }
    this.sockets.clear();
  }
}
