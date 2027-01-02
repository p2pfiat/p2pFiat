/**
 * Pure browser-native NIP-44 v2 + NIP-59 / NIP-17 Gift-Wrapped encrypted P2P RPC
 * over Nostr relays (zero extra npm dependencies).
 */

import { secp256k1, schnorr } from "@noble/curves/secp256k1.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import { extract as hkdfExtract, expand as hkdfExpand } from "@noble/hashes/hkdf.js";
import { hex, base64 } from "@scure/base";
import { computeEventId, DEFAULT_RELAYS } from "./offerbook.js";

/** `err.code` of a NIP-17 request that failed because this device reached no Nostr relay. */
export const NIP17_NO_RELAY = "NIP17_NO_RELAY";

export const KIND_DM_RUMOR = 14;
export const KIND_SEAL = 13;
export const KIND_GIFT_WRAP = 1059;

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = schnorr.Point.BASE;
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

function bytesToBigInt(b) {
  return BigInt("0x" + hex.encode(b));
}

function bigIntToBytes32(n) {
  const mod = ((n % N) + N) % N;
  return hex.decode(mod.toString(16).padStart(64, "0"));
}

function pointToXOnly(pt) {
  return hex.decode(pt.toAffine().x.toString(16).padStart(64, "0"));
}

function hasEvenY(pt) {
  return (pt.toAffine().y & 1n) === 0n;
}

function taggedHash(tag, ...parts) {
  const th = sha256(enc.encode(tag));
  return sha256(concatBytes(th, th, ...parts));
}

export function randomEvenKey() {
  while (true) {
    const priv = randomBytes(32);
    let d = bytesToBigInt(priv);
    if (d <= 0n || d >= N) continue;
    let pt = G.multiply(d);
    if (!hasEvenY(pt)) {
      d = N - d;
      pt = G.multiply(d);
    }
    const pubXOnly = pointToXOnly(pt);
    return {
      d,
      privBytes: bigIntToBytes32(d),
      pubXOnly,
      pubHex: hex.encode(pubXOnly),
    };
  }
}

function schnorrSign(signer, msg32) {
  while (true) {
    const k = bytesToBigInt(randomBytes(32));
    if (k <= 0n || k >= N) continue;
    const R = G.multiply(k);
    if (!hasEvenY(R)) continue;
    const rx = pointToXOnly(R);
    const e = bytesToBigInt(taggedHash("BIP0340/challenge", rx, signer.pubXOnly, msg32)) % N;
    const s = (k + e * signer.d) % N;
    const sig = new Uint8Array(64);
    sig.set(rx, 0);
    sig.set(bigIntToBytes32(s), 32);
    return sig;
  }
}

// --- RFC 8439 ChaCha20 ---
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
  return hkdfExtract(sha256, shared.subarray(1, 33), NIP44_SALT);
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
  return unpadPlaintext(chacha20(chachaKey, chachaNonce, ciphertext));
}

function jitteredTimestamp(nowSecs, maxPastSecs = 120) {
  const r = new Uint32Array(1);
  crypto.getRandomValues(r);
  return nowSecs - (r[0] % (maxPastSecs + 1));
}

function verifyNostrSig(ev) {
  if (!ev || typeof ev !== "object") return false;
  if (computeEventId(ev) !== ev.id) return false;
  return schnorr.verify(hex.decode(ev.sig), hex.decode(ev.id), hex.decode(ev.pubkey));
}

export function wrapGift(senderKey, recipientPubHex, contentStr) {
  const privBytes = senderKey.privBytes || hex.decode(senderKey.privHex);
  const now = Math.floor(Date.now() / 1000);
  const rumor = {
    pubkey: senderKey.pubHex,
    created_at: now,
    kind: KIND_DM_RUMOR,
    tags: [["p", recipientPubHex]],
    content: contentStr,
  };
  rumor.id = computeEventId(rumor);

  const sealConvKey = getConversationKey(privBytes, recipientPubHex);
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

export function unwrapGift(recipientKey, wrapEvent) {
  const privBytes = recipientKey.privBytes || hex.decode(recipientKey.privHex);
  if (!wrapEvent || wrapEvent.kind !== KIND_GIFT_WRAP) throw new Error("Not a kind-1059 gift wrap");
  if (!verifyNostrSig(wrapEvent)) throw new Error("Invalid gift wrap signature");

  const wrapConvKey = getConversationKey(privBytes, wrapEvent.pubkey);
  const seal = JSON.parse(nip44Decrypt(wrapEvent.content, wrapConvKey));
  if (!seal || seal.kind !== KIND_SEAL) throw new Error("Invalid inner seal kind");
  if (!verifyNostrSig(seal)) throw new Error("Invalid seal signature");

  const sealConvKey = getConversationKey(privBytes, seal.pubkey);
  const rumor = JSON.parse(nip44Decrypt(seal.content, sealConvKey));
  if (!rumor || rumor.kind !== KIND_DM_RUMOR) throw new Error("Invalid rumor kind");
  if (rumor.pubkey !== seal.pubkey) throw new Error("NIP-59 impersonation detected");
  return { senderPubkey: seal.pubkey, rumor, content: rumor.content, wrapId: wrapEvent.id };
}

/** Stored gift wraps to ask of each relay on connect. */
export const STORED_WRAPS_LIMIT = 50;
/**
 * A request older than this is not answered: its sender stopped waiting long ago (they wait at
 * most a minute or so). The time inside the wrap is the real one; the wrap's own is randomized.
 */
export const MAX_REQUEST_AGE_SECS = 300;

/** How long and how many replies are kept for a request that is sent again. */
const REPLY_KEPT_MS = 120_000;
const REPLIES_KEPT = 256;

/**
 * What a user's app answers when it does not have the order, proposal or position that is asked for.
 * That user may have the app open twice (two tabs, two devices): each copy answers, and only one has it.
 */
const NOT_HERE = new RegExp(
  "^(no active p2p order|unknown pending p2p open|unknown or expired (?:p2p|renewal)|unknown positionid" +
    "|unknown or already finalized p2p close|signed close transaction does not match proposed|p2p close checkpoint arktxid mismatch)",
  "i"
);
/**
 * How long to wait for the other copy after such an answer. Refusing is instant, but the copy that has it
 * first looks things up on Arkade, maybe in a tab in the background. A finalize takes as long as Arkade does.
 */
export const OTHER_COPY_MS = 10_000;

export class Nip17Peer {
  constructor(myKey, relays = DEFAULT_RELAYS, { onRequest, onMessage, fallbackRelays = [], directTransport = null } = {}) {
    this.myKey = myKey;
    this.otherCopyMs = OTHER_COPY_MS;
    // (recipientPubHex) => { exchange(bytes, timeoutMs) } | null: a faster lane to some peers (iroh)
    this.directTransport = directTransport;
    this.relays = [...relays];
    this.onRequest = onRequest || null;
    this.onMessage = onMessage || null; // (message, sender): everything that is no RPC
    this._fallbackRelays = fallbackRelays;
    this.sockets = new Map();
    this._connecting = new Map();
    this.lastActivity = new Map();
    this._msgSeq = new Map();
    this._relayBackoffUntil = new Map();
    this._probeTimers = new Map();
    this._pendingAcks = new Map();
    this.seenWrapIds = new Set();
    this.pendingReqs = new Map();
    this._recentReqs = new Map(); // requests answered or in progress here, see _runRequest
    // reqId -> { peer, onProgress }; apart from pendingReqs: a direct-lane request has none
    this.progressListeners = new Map();
    this.subId = `nip17-${hex.encode(randomBytes(4))}`;
    this.closed = false;
    this._healthTimer = null;
    this._onVisibility = null;
    this._onOnline = null;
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

  getConnectedRelays() {
    const out = [];
    for (const [url, ws] of this.sockets.entries()) {
      if (ws && ws.readyState === 1) out.push(url);
    }
    return out;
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

  _isOffline() {
    return typeof navigator !== "undefined" && navigator.onLine === false;
  }

  _getFallbackRelays() {
    const raw = typeof this._fallbackRelays === "function" ? this._fallbackRelays() : this._fallbackRelays;
    if (!Array.isArray(raw)) return [];
    return raw
      .map((u) => String(u || "").trim())
      .filter((u) => u.startsWith("wss://") || u.startsWith("ws://"));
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
    const checkAll = (forceProbe = false) => {
      if (this.closed || this._isOffline()) return;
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
        } else if (ws.readyState === 1 && (forceProbe ? now - last > 10_000 : now - last > 45_000)) {
          this._probeSocket(relayUrl, ws, 8_000);
        }
      }
    };
    this._healthTimer = setInterval(() => checkAll(false), 25_000);
    this._healthTimer.unref?.();
    if (typeof document !== "undefined" && !this._onVisibility) {
      this._onVisibility = () => {
        if (document.visibilityState === "visible") checkAll(true);
      };
      document.addEventListener("visibilitychange", this._onVisibility);
    }
    if (typeof window !== "undefined" && !this._onOnline) {
      this._onOnline = () => checkAll(true);
      window.addEventListener("online", this._onOnline);
    }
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
            if (Array.isArray(parsed)) {
              if (parsed[0] === "OK" && typeof parsed[1] === "string") {
                const ack = this._pendingAcks.get(parsed[1]);
                if (ack) {
                  if (parsed[2]) ack.okRelays.add(relayUrl);
                  else ack.failedRelays.set(relayUrl, String(parsed[3] || ""));
                }
                return;
              }
              if (parsed[0] === "CLOSED" && parsed[1] === this.subId) {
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
              if (parsed[0] === "EOSE" && typeof parsed[1] === "string" && parsed[1].startsWith("hb-")) {
                ws.send(JSON.stringify(["CLOSE", parsed[1]]));
                return;
              }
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
          if (this.sockets.get(relayUrl) === ws) {
            this.sockets.delete(relayUrl);
            this.lastActivity.delete(relayUrl);
          }
          finish(false);
          if (!this.closed && !this._isOffline() && !this._isBackedOff(relayUrl)) {
            setTimeout(() => {
              if (!this.closed && !this._isOffline() && !this._isBackedOff(relayUrl) && !this.sockets.has(relayUrl)) {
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

  async _connectRace(urls, minReady, timeoutMs = 5000) {
    const list = (Array.isArray(urls) ? urls : []).filter(Boolean);
    if (list.length === 0 || this.closed) return this._openCount();
    this._startHealthCheck();
    return new Promise((resolve) => {
      let remaining = list.length;
      let settled = false;
      const check = () => {
        if (settled) return;
        if ((minReady > 0 && this._openCount() >= minReady) || remaining === 0) {
          settled = true;
          resolve(this._openCount());
        }
      };
      for (const u of list) {
        this._connectSingle(u, timeoutMs).then(
          () => {
            remaining--;
            check();
          },
          () => {
            remaining--;
            check();
          }
        );
      }
      check();
    });
  }

  async ensureConnected(timeoutMs = 5000, { minTarget = null, includeFallbacks = false } = {}) {
    if (this.closed) return 0;
    const desired = minTarget != null ? minTarget : 2;
    const usable = this.relays.filter((u) => !this._isBackedOff(u));
    const target = Math.min(desired, usable.length);
    if (usable.length > 0 && this._openCount() < target) {
      await this._connectRace(usable, target, timeoutMs);
    }
    if (this._openCount() === 0 || (includeFallbacks && this._openCount() < desired)) {
      const missing = this._getFallbackRelays().filter(
        (u) => !this.relays.includes(u) && !this._isBackedOff(u)
      );
      if (missing.length > 0) {
        this.relays.push(...missing);
        const totalUsable = this.relays.filter((u) => !this._isBackedOff(u)).length;
        await this._connectRace(missing, Math.min(Math.max(desired, 2), totalUsable), timeoutMs);
      }
    }
    return this._openCount();
  }

  async ensureRelays(extraRelays = []) {
    if (this.closed || !Array.isArray(extraRelays) || extraRelays.length === 0) return;
    const validExtras = [];
    for (const raw of extraRelays) {
      const url = String(raw || "").trim();
      if (!url.startsWith("wss://") && !url.startsWith("ws://")) continue;
      if (!validExtras.includes(url)) validExtras.push(url);
      if (!this.relays.includes(url)) this.relays.push(url);
    }
    const usableExtras = validExtras.filter((u) => !this._isBackedOff(u));
    if (usableExtras.length === 0) return;
    const isExtraOpen = (u) => {
      const ws = this.sockets.get(u);
      return Boolean(ws && ws.readyState === 1);
    };
    const toConnect = usableExtras.filter((u) => !isExtraOpen(u));
    if (toConnect.length === 0) return;
    const want = Math.min(3, usableExtras.length);
    const openExtras = () => usableExtras.filter(isExtraOpen).length;
    if (openExtras() >= want) {
      for (const u of toConnect) this._connectSingle(u, 3500);
      return;
    }
    this._startHealthCheck();
    await new Promise((resolve) => {
      let remaining = toConnect.length;
      let settled = false;
      const check = () => {
        if (settled) return;
        if (openExtras() >= want || remaining === 0) {
          settled = true;
          resolve();
        }
      };
      for (const u of toConnect) {
        this._connectSingle(u, 3500).then(
          () => {
            remaining--;
            check();
          },
          () => {
            remaining--;
            check();
          }
        );
      }
      check();
    });
  }

  async connect(timeoutMs = 5000) {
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

    if (msg?.type === "p2pfiat-rpc-progress" && msg.reqId) {
      const listener = this.progressListeners.get(msg.reqId);
      if (listener && listener.peer === unwrapped.senderPubkey) {
        try {
          listener.onProgress(String(msg.stage || ""));
        } catch {}
      }
      return;
    }

    if (msg?.type === "p2pfiat-rpc-res" && msg.reqId && this.pendingReqs.has(msg.reqId)) {
      const pend = this.pendingReqs.get(msg.reqId);
      if (pend.expectedPeer && pend.expectedPeer !== unwrapped.senderPubkey) return;
      if (!msg.ok && pend.notHere && NOT_HERE.test(msg.error)) return pend.notHere(new Error(msg.error));
      this.pendingReqs.delete(msg.reqId);
      clearTimeout(pend.timer);
      if (msg.ok) pend.resolve(msg.result);
      else pend.reject(new Error(msg.error || "NIP-17 RPC error"));
      return;
    }

    if (this.onMessage && typeof msg?.type === "string" && !msg.type.startsWith("p2pfiat-rpc-")) {
      try {
        this.onMessage(msg, unwrapped.senderPubkey);
      } catch {}
      return;
    }

    if (msg?.type === "p2pfiat-rpc-req" && msg.reqId && msg.method && this.onRequest) {
      const age = Date.now() / 1000 - Number(unwrapped.rumor?.created_at || 0);
      if (!(age <= MAX_REQUEST_AGE_SECS)) return;
      const reply = await this._runRequest(unwrapped.senderPubkey, msg);
      try {
        await this.sendWrapped(unwrapped.senderPubkey, JSON.stringify(reply));
      } catch {}
    }
  }

  /**
   * Runs a request once per (sender, reqId, method), as the LP does (`src/nip17.mjs`). A sender that
   * hears nothing for some seconds sends the same request again, and an open or close takes longer
   * than that: a second run would refuse what the first is doing.
   */
  _runRequest(sender, { reqId, method, params }) {
    const now = Date.now();
    for (const [k, v] of this._recentReqs) if (now - v.at > REPLY_KEPT_MS) this._recentReqs.delete(k);
    const key = `${sender}\0${reqId}\0${method}`;
    const known = this._recentReqs.get(key);
    if (known) return known.reply;
    while (this._recentReqs.size >= REPLIES_KEPT) this._recentReqs.delete(this._recentReqs.keys().next().value);
    const reply = (async () => this.onRequest(method, params || {}, sender))().then(
      (result) => ({ type: "p2pfiat-rpc-res", reqId, ok: true, result }),
      (err) => ({ type: "p2pfiat-rpc-res", reqId, ok: false, error: err?.message || String(err) })
    );
    this._recentReqs.set(key, { reply, at: now });
    return reply;
  }

  _sendWrappedDetailed(recipientPubHex, contentStr) {
    const wrap = wrapGift(this.myKey, recipientPubHex, contentStr);
    const frame = JSON.stringify(["EVENT", wrap]);
    const sentRelays = [];
    const sentSeqs = new Map();
    for (const [url, ws] of this.sockets.entries()) {
      if (ws.readyState === 1) {
        try {
          ws.send(frame);
          sentRelays.push(url);
          sentSeqs.set(url, this._msgSeq.get(url) || 0);
        } catch {}
      }
    }
    if (sentRelays.length === 0) {
      const err = new Error("No open Nostr relays for NIP-17 send");
      err.code = NIP17_NO_RELAY;
      throw err;
    }
    return { wrapId: wrap.id, sentRelays, sentSeqs, sentAt: Date.now() };
  }

  async sendWrapped(recipientPubHex, contentStr) {
    return this._sendWrappedDetailed(recipientPubHex, contentStr).wrapId;
  }

  /**
   * One request over the direct lane: the same gift wrap as on Nostr, and the reply must be a gift
   * wrap from the recipient for this reqId. An error the peer returned is final (`err.rpcError`);
   * any other failure lets the caller fall back to Nostr.
   */
  async _requestDirect(direct, recipientPubHex, reqId, payload, timeoutMs) {
    const wrap = wrapGift(this.myKey, recipientPubHex, payload);
    const replyBytes = await direct.exchange(new TextEncoder().encode(JSON.stringify(wrap)), timeoutMs);
    const replyWrap = JSON.parse(new TextDecoder().decode(replyBytes));
    const unwrapped = unwrapGift(this.myKey, replyWrap);
    if (unwrapped.senderPubkey !== recipientPubHex) throw new Error("direct reply from another key");
    const msg = JSON.parse(unwrapped.content);
    if (msg?.type !== "p2pfiat-rpc-res" || msg.reqId !== reqId) throw new Error("direct reply for another request");
    if (msg.ok) return msg.result;
    const err = new Error(msg.error || "NIP-17 RPC error");
    err.rpcError = true;
    throw err;
  }

  /**
   * `onProgress(stage)`: asks the peer to report how far it is, before its reply (an LP says
   * "committed" once it finishes the transaction on its own). Older peers report nothing.
   */
  async request(recipientPubHex, method, params = {}, timeoutMs = 25_000, { retryDelaysMs = null, onProgress = null } = {}) {
    if (this.closed) throw new Error("Nip17Peer closed");
    const reqId = `r-${hex.encode(randomBytes(6))}`;
    if (!onProgress) return this._request(recipientPubHex, method, params, reqId, timeoutMs, retryDelaysMs, false);
    this.progressListeners.set(reqId, { peer: recipientPubHex, onProgress });
    try {
      return await this._request(recipientPubHex, method, params, reqId, timeoutMs, retryDelaysMs, true);
    } finally {
      this.progressListeners.delete(reqId);
    }
  }

  async _request(recipientPubHex, method, params, reqId, timeoutMs, retryDelaysMs, progress) {
    const payload = JSON.stringify({ type: "p2pfiat-rpc-req", reqId, method, params, ...(progress ? { progress: true } : {}) });
    const direct = this.directTransport?.(recipientPubHex) || null;
    if (direct) {
      // progress comes over Nostr, also for a request on the direct lane
      if (progress && this._openCount() === 0) this.ensureConnected(2500).catch(() => {});
      const started = Date.now();
      try {
        return await this._requestDirect(direct, recipientPubHex, reqId, payload, Math.min(timeoutMs, 12_000));
      } catch (err) {
        if (err?.rpcError) throw err;
        // fall back to Nostr with the same reqId: the peer dedups it, so nothing runs twice
        timeoutMs = Math.max(8_000, timeoutMs - (Date.now() - started));
      }
    }
    const usableCount = this.relays.filter((u) => !this._isBackedOff(u)).length;
    if (this._openCount() === 0) {
      await this.ensureConnected(5000);
    } else if (this._openCount() < Math.min(2, usableCount)) {
      await this.ensureConnected(2500);
    }
    if (this._openCount() === 0) {
      // This device reaches no relay: says nothing about the peer, so callers can tell it apart
      const err = new Error("Could not connect to any Nostr relay for NIP-17 RPC");
      err.code = NIP17_NO_RELAY;
      throw err;
    }
    return new Promise((resolve, reject) => {
      const retryTimers = [];
      let lastSend = null;
      let lastAck = null;
      const cleanup = () => {
        clearTimeout(timer);
        for (const t of retryTimers) clearTimeout(t);
        retryTimers.length = 0;
        if (lastSend?.wrapId) this._pendingAcks.delete(lastSend.wrapId);
      };
      const sendOnce = () => {
        if (lastSend?.wrapId) this._pendingAcks.delete(lastSend.wrapId);
        lastSend = this._sendWrappedDetailed(recipientPubHex, payload);
        lastAck = { okRelays: new Set(), failedRelays: new Map() };
        this._pendingAcks.set(lastSend.wrapId, lastAck);
      };
      const silenceMs = Array.isArray(retryDelaysMs) ? Math.min(4_000, retryDelaysMs[0] ?? 0) : 4_000;
      const recoverAndResend = async () => {
        if (!this.pendingReqs.has(reqId) || this.closed) return;
        try {
          if (lastSend && lastAck) {
            const now = Date.now();
            for (const url of lastSend.sentRelays) {
              const ws = this.sockets.get(url);
              if (!ws || ws.readyState !== 1) continue;
              const rejected = lastAck.failedRelays.has(url);
              const silentZombie =
                now - lastSend.sentAt >= silenceMs &&
                !lastAck.okRelays.has(url) &&
                (this._msgSeq.get(url) || 0) <= (lastSend.sentSeqs.get(url) || 0);
              if (rejected || silentZombie) {
                this.sockets.delete(url);
                this.lastActivity.delete(url);
                this._clearProbe(url);
                try { ws.close(); } catch {}
              }
            }
          }
          await this.ensureConnected(3000, {
            minTarget: Math.min(4, Math.max(this.relays.length, 4)),
            includeFallbacks: true,
          });
          if (this.pendingReqs.has(reqId) && !this.closed) {
            sendOnce();
          }
        } catch {}
      };
      let refusal = null; // of a copy of the other app that does not have what is asked for
      const giveUp = () => {
        if (!this.pendingReqs.delete(reqId)) return;
        cleanup();
        // At a finalize the copy that has it may still be waiting for Arkade: that is no refusal
        const unknown = !refusal || method.endsWith("/finalize");
        reject(unknown ? new Error(`NIP-17 RPC timeout for ${method}${refusal ? ` (another copy of the other app: ${refusal.message})` : ""}`) : refusal);
      };
      const timer = setTimeout(giveUp, timeoutMs);
      this.pendingReqs.set(reqId, {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
        timer,
        expectedPeer: recipientPubHex,
        notHere: (err) => {
          if (refusal) return;
          refusal = err;
          if (!method.endsWith("/finalize")) retryTimers.push(setTimeout(giveUp, this.otherCopyMs));
        },
      });
      try {
        sendOnce();
      } catch (err) {
        cleanup();
        this.pendingReqs.delete(reqId);
        reject(err);
        return;
      }
      const delays = Array.isArray(retryDelaysMs)
        ? retryDelaysMs
        : [
            ...(timeoutMs >= 14_000 ? [Math.min(7_000, Math.floor(timeoutMs * 0.35))] : []),
            ...(timeoutMs >= 20_000 ? [Math.min(15_000, Math.floor(timeoutMs * 0.65))] : []),
          ];
      for (const delay of delays) {
        if (delay > 0 && delay < timeoutMs) {
          retryTimers.push(setTimeout(recoverAndResend, delay));
        }
      }
    });
  }

  close() {
    this.closed = true;
    if (this._healthTimer) {
      clearInterval(this._healthTimer);
      this._healthTimer = null;
    }
    for (const t of this._probeTimers.values()) clearTimeout(t);
    this._probeTimers.clear();
    this._pendingAcks.clear();
    this._recentReqs.clear();
    this._relayBackoffUntil.clear();
    if (this._onVisibility && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this._onVisibility);
      this._onVisibility = null;
    }
    if (this._onOnline && typeof window !== "undefined") {
      window.removeEventListener("online", this._onOnline);
      this._onOnline = null;
    }
    this._connecting.clear();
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
