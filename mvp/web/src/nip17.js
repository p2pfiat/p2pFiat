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
import { WebRtcRpcManager, RTC_OFFER_TYPE, RTC_ANSWER_TYPE } from "./webrtc-rpc.js";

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

function randomEvenKey() {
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

export class Nip17Peer {
  constructor(myKey, relays = DEFAULT_RELAYS, { onRequest, onMessage, webrtc } = {}) {
    this.myKey = myKey;
    this.relays = [...relays];
    this.onRequest = onRequest || null;
    this.onMessage = onMessage || null; // (message, sender): everything that is no RPC
    this.sockets = new Map();
    this.lastActivity = new Map();
    this.seenWrapIds = new Set();
    this.pendingReqs = new Map();
    this.subId = `nip17-${hex.encode(randomBytes(4))}`;
    this.closed = false;
    this._healthTimer = null;
    this._onVisibility = null;
    const rtcCfg = webrtc && typeof webrtc === "object" ? webrtc : {};
    const hasPcFactory =
      typeof rtcCfg.createPeerConnection === "function" ||
      typeof globalThis.RTCPeerConnection === "function";
    this.rtc =
      webrtc !== false && hasPcFactory
        ? new WebRtcRpcManager({
            ...rtcCfg,
            myPubHex: myKey?.pubHex,
            sendSignal: (peerPubHex, contentStr) => this.sendWrapped(peerPubHex, contentStr),
            onRpcRequest: (msg, senderPubkey, replyFn) =>
              this._handleRpcRequest(msg, senderPubkey, replyFn),
            onRpcResponse: (msg, senderPubkey) => this._handleRpcResponse(msg, senderPubkey),
          })
        : null;
  }

  isDirectPeer(pubHex) {
    return Boolean(this.rtc?.hasOpenChannel(pubHex));
  }

  getDirectPeers() {
    return this.rtc ? this.rtc.getOpenPeers() : [];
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
    const checkAll = () => {
      if (this.closed) return;
      const now = Date.now();
      for (const relayUrl of this.relays) {
        const ws = this.sockets.get(relayUrl);
        const last = this.lastActivity.get(relayUrl) || 0;
        const isZombie = ws && ws.readyState === 1 && last > 0 && now - last > 180_000;
        if (!ws || ws.readyState === 2 || ws.readyState === 3 || isZombie) {
          if (isZombie) {
            try { ws.close(); } catch {}
          }
          this.sockets.delete(relayUrl);
          this.lastActivity.delete(relayUrl);
          this._connectSingle(relayUrl, 5000);
        } else if (ws.readyState === 1 && now - last > 60_000) {
          try {
            const hbId = `hb-${(now % 100000).toString(36)}`;
            ws.send(JSON.stringify(["REQ", hbId, { kinds: [KIND_GIFT_WRAP], "#p": [this.myKey.pubHex], limit: 1 }]));
          } catch {
            try { ws.close(); } catch {}
            this.sockets.delete(relayUrl);
            this._connectSingle(relayUrl, 5000);
          }
        }
      }
    };
    this._healthTimer = setInterval(checkAll, 25_000);
    if (typeof document !== "undefined" && !this._onVisibility) {
      this._onVisibility = () => {
        if (document.visibilityState === "visible") checkAll();
      };
      document.addEventListener("visibilitychange", this._onVisibility);
    }
  }

  _connectSingle(relayUrl, timeoutMs = 5000) {
    const existing = this.sockets.get(relayUrl);
    if (existing && (existing.readyState === 0 || existing.readyState === 1)) {
      return Promise.resolve(existing.readyState === 1);
    }
    // NIP-59 randomizes outer kind:1059 `created_at` up to 48 hours in the past (used by nostr-sdk).
    const since = Math.floor(Date.now() / 1000) - 172_800 - 600;
    // `limit` bounds only what is stored: relays kept thousands of old requests for a busy LP and
    // replayed them all at every (re)connect. Live messages are not limited.
    const filter = { kinds: [KIND_GIFT_WRAP], "#p": [this.myKey.pubHex], since, limit: STORED_WRAPS_LIMIT };

    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      try {
        const ws = new WebSocket(relayUrl);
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
          try {
            const parsed = JSON.parse(String(msg.data));
            if (Array.isArray(parsed) && parsed[0] === "EOSE" && typeof parsed[1] === "string" && parsed[1].startsWith("hb-")) {
              ws.send(JSON.stringify(["CLOSE", parsed[1]]));
              return;
            }
          } catch {}
          this._handleMessage(msg.data);
        };
        ws.onerror = () => finish(false);
        ws.onclose = () => {
          if (this.sockets.get(relayUrl) === ws) {
            this.sockets.delete(relayUrl);
            this.lastActivity.delete(relayUrl);
          }
          finish(false);
          if (!this.closed) {
            setTimeout(() => {
              if (!this.closed && !this.sockets.has(relayUrl)) {
                this._connectSingle(relayUrl, 5000);
              }
            }, 5000);
          }
        };
      } catch {
        finish(false);
      }
    });
  }

  async ensureRelays(extraRelays = []) {
    if (!Array.isArray(extraRelays) || extraRelays.length === 0) return;
    const toConnect = [];
    for (const raw of extraRelays) {
      const url = String(raw || "").trim();
      if (!url.startsWith("wss://") && !url.startsWith("ws://")) continue;
      if (!this.relays.includes(url)) this.relays.push(url);
      const ws = this.sockets.get(url);
      if (!ws || ws.readyState === 2 || ws.readyState === 3) {
        toConnect.push(url);
      }
    }
    if (toConnect.length > 0) {
      await Promise.all(toConnect.map((u) => this._connectSingle(u, 3500)));
    }
  }

  async connect(timeoutMs = 5000) {
    if (this.relays.length === 0) return 0;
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

    if (this._handleRpcResponse(msg, unwrapped.senderPubkey)) return;

    if (msg?.type === RTC_OFFER_TYPE || msg?.type === RTC_ANSWER_TYPE) {
      this.rtc?.handleSignal(msg, unwrapped.senderPubkey, unwrapped.rumor?.created_at).catch(() => {});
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
      await this._handleRpcRequest(msg, unwrapped.senderPubkey, async (reply) => {
        try {
          await this.sendWrapped(unwrapped.senderPubkey, JSON.stringify(reply));
        } catch {}
      });
    }
  }

  _handleRpcResponse(msg, senderPubkey) {
    if (msg?.type !== "p2pfiat-rpc-res" || !msg.reqId || !this.pendingReqs.has(msg.reqId)) return false;
    const pend = this.pendingReqs.get(msg.reqId);
    const sender = String(senderPubkey || "").toLowerCase();
    if (pend.expectedPeer && String(pend.expectedPeer).toLowerCase() !== sender) return false;
    this.pendingReqs.delete(msg.reqId);
    clearTimeout(pend.timer);
    if (msg.ok) pend.resolve(msg.result);
    else pend.reject(new Error(msg.error || "NIP-17 RPC error"));
    return true;
  }

  async _handleRpcRequest(msg, senderPubkey, sendReplyFn) {
    if (msg?.type !== "p2pfiat-rpc-req" || !msg.reqId || !msg.method || !this.onRequest) return;
    let reply;
    try {
      const result = await this.onRequest(msg.method, msg.params || {}, senderPubkey);
      reply = { type: "p2pfiat-rpc-res", reqId: msg.reqId, ok: true, result };
    } catch (err) {
      reply = {
        type: "p2pfiat-rpc-res",
        reqId: msg.reqId,
        ok: false,
        error: err?.message || String(err),
      };
    }
    await sendReplyFn(reply);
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
    if (sent === 0) throw new Error("No open Nostr relays for NIP-17 send");
    return wrap.id;
  }

  async request(recipientPubHex, method, params = {}, timeoutMs = 25_000, { direct = true } = {}) {
    const reqId = `r-${hex.encode(randomBytes(6))}`;
    const reqObj = { type: "p2pfiat-rpc-req", reqId, method, params };

    if (direct && this.rtc?.hasOpenChannel(recipientPubHex)) {
      let pend;
      const directPromise = new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingReqs.delete(reqId);
          reject(new Error(`WebRTC RPC timeout for ${method}`));
        }, timeoutMs);
        pend = { resolve, reject, timer, expectedPeer: recipientPubHex };
        this.pendingReqs.set(reqId, pend);
      });
      if (this.rtc.sendJson(recipientPubHex, reqObj)) {
        return directPromise;
      }
      clearTimeout(pend.timer);
      this.pendingReqs.delete(reqId);
    }

    if (this._openCount() < Math.min(2, this.relays.length)) {
      await this.connect(4000);
    }
    if (this._openCount() === 0) {
      throw new Error("Could not connect to any Nostr relay for NIP-17 RPC");
    }
    const payload = JSON.stringify(reqObj);

    if (direct && this.rtc?.isEnabled()) {
      this.rtc.ensureConnected(recipientPubHex).catch(() => {});
    }

    return new Promise((resolve, reject) => {
      let retryTimer = null;
      const cleanup = () => {
        clearTimeout(timer);
        if (retryTimer) clearTimeout(retryTimer);
      };
      const timer = setTimeout(() => {
        cleanup();
        this.pendingReqs.delete(reqId);
        reject(new Error(`NIP-17 RPC timeout for ${method}`));
      }, timeoutMs);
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
      });
      this.sendWrapped(recipientPubHex, payload).catch((err) => {
        cleanup();
        this.pendingReqs.delete(reqId);
        reject(err);
      });
      // If no reply arrives within 10s (e.g. relay dropped the event or tab just woke up),
      // refresh any dead relays and re-send the same reqId once.
      if (timeoutMs >= 16_000) {
        retryTimer = setTimeout(async () => {
          if (!this.pendingReqs.has(reqId) || this.closed) return;
          try {
            await this.connect(3000);
            if (this.pendingReqs.has(reqId)) {
              await this.sendWrapped(recipientPubHex, payload);
            }
          } catch {}
        }, 10_000);
      }
    });
  }

  close() {
    this.closed = true;
    this.rtc?.close();
    if (this._healthTimer) {
      clearInterval(this._healthTimer);
      this._healthTimer = null;
    }
    if (this._onVisibility && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this._onVisibility);
      this._onVisibility = null;
    }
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
