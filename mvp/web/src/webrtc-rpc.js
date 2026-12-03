/**
 * Shared pure-ESM WebRTC DataChannel RPC upgrade & lifecycle manager.
 *
 * Uses Nostr NIP-17 encrypted signaling to exchange a single non-trickle SDP
 * offer/answer pair (with DTLS fingerprint pinning), then sends subsequent RPC
 * traffic directly over an ordered SCTP DataChannel with transparent chunking
 * above 16 KiB and automatic fallback to NIP-17 whenever WebRTC is unavailable.
 */

export const LS_WEBRTC_DIRECT = "p2pfiat_webrtc_direct";

export const RTC_OFFER_TYPE = "p2pfiat-rtc-offer";
export const RTC_ANSWER_TYPE = "p2pfiat-rtc-answer";
export const RTC_CHUNK_TYPE = "p2pfiat-rtc-chunk";
export const RTC_CHANNEL_LABEL = "p2pfiat-rpc";

export const MAX_RTC_SIGNAL_AGE_SECS = 45;
export const MAX_RTC_SDP_BYTES = 32_768;
export const MAX_RTC_MSG_BYTES = 512 * 1024;
export const RTC_CHUNK_CHARS = 16_000;
export const MAX_RTC_CHUNKS = 40;

export const DEFAULT_ICE_SERVERS = [
  { urls: "stun:stun.l.google.com:19302" },
  { urls: "stun:stun.cloudflare.com:3478" },
];

const enc = new TextEncoder();
const dec = new TextDecoder();

const low = (s) => String(s || "").trim().toLowerCase();

function randomHex(byteCount) {
  const b = new Uint8Array(byteCount);
  crypto.getRandomValues(b);
  return Array.from(b, (v) => v.toString(16).padStart(2, "0")).join("");
}

/** Whether direct WebRTC P2P upgrades are enabled (on unless explicitly disabled in Settings). */
export function isWebRtcDirectEnabled(storage = globalThis.localStorage) {
  try {
    return storage?.getItem(LS_WEBRTC_DIRECT) !== "0";
  } catch {
    return true;
  }
}

export function setWebRtcDirectEnabled(on, storage = globalThis.localStorage) {
  try {
    storage?.setItem(LS_WEBRTC_DIRECT, on ? "1" : "0");
  } catch {}
}

/** Parse ICE server config from env JSON, comma-separated STUN/TURN URLs, or explicit `[]`. */
export function parseIceServers(raw, fallback = DEFAULT_ICE_SERVERS) {
  if (raw == null) return fallback;
  if (Array.isArray(raw)) {
    return raw
      .map((item) => (typeof item === "string" ? { urls: item.trim() } : item))
      .filter((item) => item && item.urls);
  }
  const s = String(raw).trim();
  if (!s) return fallback;
  if (s.startsWith("[")) {
    try {
      const parsed = JSON.parse(s);
      if (Array.isArray(parsed)) return parseIceServers(parsed, fallback);
    } catch {
      return fallback;
    }
  }
  const urls = s
    .split(",")
    .map((u) => u.trim())
    .filter((u) => /^(stuns?|turns?):/i.test(u));
  return urls.length > 0 ? urls.map((u) => ({ urls: u })) : fallback;
}

export function isValidRtcSdp(sdp) {
  if (typeof sdp !== "string" || !sdp) return false;
  if (enc.encode(sdp).length > MAX_RTC_SDP_BYTES) return false;
  return /^a=fingerprint:/im.test(sdp);
}

/** Wait until non-trickle ICE gathering finishes or `timeoutMs` elapses. */
export function waitForIceGathering(pc, timeoutMs = 1500) {
  if (!pc || pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const prevHandler = pc.onicegatheringstatechange;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (pc.onicegatheringstatechange === onChange) {
        pc.onicegatheringstatechange = prevHandler || null;
      }
      resolve();
    };
    const onChange = (ev) => {
      try {
        prevHandler?.call(pc, ev);
      } catch {}
      if (pc.iceGatheringState === "complete") finish();
    };
    pc.onicegatheringstatechange = onChange;
    timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
  });
}

function decodeChannelPayload(data) {
  if (typeof data === "string") {
    if (enc.encode(data).length > MAX_RTC_MSG_BYTES) return null;
    return data;
  }
  if (data instanceof ArrayBuffer) {
    if (data.byteLength > MAX_RTC_MSG_BYTES) return null;
    return dec.decode(new Uint8Array(data));
  }
  if (ArrayBuffer.isView(data)) {
    if (data.byteLength > MAX_RTC_MSG_BYTES) return null;
    return dec.decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
  }
  return null;
}

export class WebRtcRpcManager {
  constructor({
    myPubHex = "",
    sendSignal,
    onRpcRequest = null,
    onRpcResponse = null,
    createPeerConnection = null,
    isEnabled = () => true,
    iceServers = DEFAULT_ICE_SERVERS,
    maxPeers = 64,
    idleTimeoutMs = 300_000,
    gatherTimeoutMs = 1500,
    handshakeTimeoutMs = 10_000,
    retryCooldownMs = 30_000,
    chunkChars = RTC_CHUNK_CHARS,
    nowMs = () => Date.now(),
  } = {}) {
    this.myPubHex = low(myPubHex);
    this.sendSignal = sendSignal;
    this.onRpcRequest = onRpcRequest;
    this.onRpcResponse = onRpcResponse;
    this.createPeerConnection =
      createPeerConnection ||
      (typeof globalThis.RTCPeerConnection === "function"
        ? (cfg) => new globalThis.RTCPeerConnection(cfg)
        : null);
    this._isEnabled = isEnabled;
    this.iceServers = parseIceServers(iceServers, DEFAULT_ICE_SERVERS);
    this.maxPeers = Math.max(1, Number(maxPeers || 64));
    this.idleTimeoutMs = Math.max(1_000, Number(idleTimeoutMs || 300_000));
    this.gatherTimeoutMs = Math.max(50, Number(gatherTimeoutMs || 1500));
    this.handshakeTimeoutMs = Math.max(200, Number(handshakeTimeoutMs || 10_000));
    this.retryCooldownMs = Math.max(0, Number(retryCooldownMs ?? 30_000));
    this.chunkChars = Math.max(256, Number(chunkChars || RTC_CHUNK_CHARS));
    this.nowMs = nowMs;

    this.peers = new Map();
    this.cooldownUntil = new Map();
    this.closed = false;
    this._reapTimer = null;
    this._startReaper();
  }

  _startReaper() {
    if (this._reapTimer || typeof setInterval !== "function") return;
    const intervalMs = Math.min(60_000, Math.max(5_000, Math.floor(this.idleTimeoutMs / 2)));
    this._reapTimer = setInterval(() => this._reapIdle(), intervalMs);
    this._reapTimer.unref?.();
  }

  _reapIdle() {
    if (this.closed) return;
    const now = this.nowMs();
    for (const [peer, entry] of this.peers.entries()) {
      for (const [cid, buf] of entry.chunks.entries()) {
        if (now - buf.at > 15_000) entry.chunks.delete(cid);
      }
      if (now - entry.lastUsedAt > this.idleTimeoutMs) {
        this.closePeer(peer);
      }
    }
  }

  isEnabled() {
    if (this.closed || typeof this.createPeerConnection !== "function") return false;
    try {
      return Boolean(this._isEnabled());
    } catch {
      return false;
    }
  }

  hasOpenChannel(peerPubHex) {
    if (!this.isEnabled()) return false;
    const entry = this.peers.get(low(peerPubHex));
    return Boolean(entry && entry.dc?.readyState === "open");
  }

  getOpenPeers() {
    if (!this.isEnabled()) return [];
    const out = [];
    for (const [peer, entry] of this.peers.entries()) {
      if (entry.dc?.readyState === "open") out.push(peer);
    }
    return out;
  }

  _markCooldown(peer) {
    if (this.retryCooldownMs > 0) {
      this.cooldownUntil.set(peer, this.nowMs() + this.retryCooldownMs);
    }
  }

  _evictIfFull() {
    if (this.peers.size < this.maxPeers) return;
    let oldestPeer = null;
    let oldestAt = Infinity;
    for (const [peer, entry] of this.peers.entries()) {
      if (entry.lastUsedAt < oldestAt) {
        oldestAt = entry.lastUsedAt;
        oldestPeer = peer;
      }
    }
    if (oldestPeer) this.closePeer(oldestPeer);
  }

  _clearHandshakeTimer(entry) {
    if (entry.handshakeTimer) {
      clearTimeout(entry.handshakeTimer);
      entry.handshakeTimer = null;
    }
  }

  _attachPcEvents(entry, pc) {
    pc.onconnectionstatechange = () => {
      if (this.peers.get(entry.peer) !== entry) return;
      if (pc.connectionState === "failed" || pc.connectionState === "closed") {
        if (!entry.handshaked) this._markCooldown(entry.peer);
        this.closePeer(entry.peer);
      }
    };
  }

  _attachChannel(entry, dc) {
    if (dc.label && dc.label !== RTC_CHANNEL_LABEL) {
      try {
        dc.close?.();
      } catch {}
      return;
    }
    entry.dc = dc;
    const markOpen = () => {
      if (this.peers.get(entry.peer) !== entry) return;
      entry.state = "open";
      entry.handshaked = true;
      entry.lastUsedAt = this.nowMs();
      this._clearHandshakeTimer(entry);
      this.cooldownUntil.delete(entry.peer);
    };
    if (dc.readyState === "open") markOpen();
    dc.onopen = markOpen;
    dc.onclose = () => {
      if (this.peers.get(entry.peer) !== entry) return;
      if (!entry.handshaked) this._markCooldown(entry.peer);
      this.closePeer(entry.peer);
    };
    dc.onerror = () => {
      if (this.peers.get(entry.peer) !== entry) return;
      if (!entry.handshaked) this._markCooldown(entry.peer);
      this.closePeer(entry.peer);
    };
    dc.onmessage = (ev) => {
      if (this.peers.get(entry.peer) !== entry) return;
      this._onChannelMessage(entry, ev?.data !== undefined ? ev.data : ev);
    };
  }

  _onChannelMessage(entry, rawData) {
    const str = decodeChannelPayload(rawData);
    if (!str) return;
    let msg;
    try {
      msg = JSON.parse(str);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    entry.lastUsedAt = this.nowMs();

    if (msg.type === RTC_CHUNK_TYPE) {
      const cid = typeof msg.cid === "string" ? msg.cid : "";
      const n = Number(msg.n);
      const i = Number(msg.i);
      if (
        !cid ||
        cid.length > 32 ||
        !Number.isInteger(n) ||
        !Number.isInteger(i) ||
        n < 1 ||
        n > MAX_RTC_CHUNKS ||
        i < 0 ||
        i >= n ||
        typeof msg.d !== "string"
      ) {
        return;
      }
      let buf = entry.chunks.get(cid);
      if (!buf) {
        if (entry.chunks.size >= 8) {
          const oldest = entry.chunks.keys().next().value;
          if (oldest) entry.chunks.delete(oldest);
        }
        buf = { n, parts: new Array(n).fill(null), received: 0, bytes: 0, at: this.nowMs() };
        entry.chunks.set(cid, buf);
      }
      if (buf.n !== n || buf.parts[i] !== null) return;
      buf.bytes += msg.d.length;
      if (buf.bytes > MAX_RTC_MSG_BYTES) {
        entry.chunks.delete(cid);
        return;
      }
      buf.parts[i] = msg.d;
      buf.received++;
      if (buf.received < n) return;
      entry.chunks.delete(cid);
      const fullStr = buf.parts.join("");
      if (enc.encode(fullStr).length > MAX_RTC_MSG_BYTES) return;
      try {
        msg = JSON.parse(fullStr);
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
    }

    if (msg.type === "p2pfiat-rpc-res" && this.onRpcResponse) {
      Promise.resolve(this.onRpcResponse(msg, entry.peer)).catch(() => {});
      return;
    }

    if (msg.type === "p2pfiat-rpc-req" && this.onRpcRequest) {
      const replyFn = async (replyObj) => {
        if (this.sendJson(entry.peer, replyObj)) return;
        await this.sendSignal(entry.peer, JSON.stringify(replyObj));
      };
      Promise.resolve(this.onRpcRequest(msg, entry.peer, replyFn)).catch(() => {});
    }
  }

  /** Opportunistically start a WebRTC DataChannel upgrade in the background. */
  ensureConnected(peerPubHex) {
    const peer = low(peerPubHex);
    if (!this.isEnabled() || !peer || peer === this.myPubHex || typeof this.sendSignal !== "function") {
      return Promise.resolve(false);
    }
    const existing = this.peers.get(peer);
    if (existing) {
      if (existing.dc?.readyState === "open") return Promise.resolve(true);
      if (existing.state === "offering" || existing.state === "answering" || existing.state === "connecting") {
        return Promise.resolve(false);
      }
      this.closePeer(peer);
    }
    const until = this.cooldownUntil.get(peer) || 0;
    if (this.nowMs() < until) return Promise.resolve(false);

    this._evictIfFull();
    let pc;
    let dc;
    try {
      pc = this.createPeerConnection({ iceServers: this.iceServers });
      dc = pc.createDataChannel(RTC_CHANNEL_LABEL, { ordered: true });
    } catch {
      this._markCooldown(peer);
      return Promise.resolve(false);
    }

    const sid = randomHex(8);
    const entry = {
      peer,
      sid,
      state: "offering",
      pc,
      dc,
      lastUsedAt: this.nowMs(),
      handshaked: false,
      chunks: new Map(),
      handshakeTimer: setTimeout(() => {
        if (this.peers.get(peer) === entry && !entry.handshaked) {
          this._markCooldown(peer);
          this.closePeer(peer);
        }
      }, this.handshakeTimeoutMs),
    };
    entry.handshakeTimer.unref?.();
    this.peers.set(peer, entry);
    this._attachPcEvents(entry, pc);
    this._attachChannel(entry, dc);

    return (async () => {
      try {
        const offer = await pc.createOffer();
        if (this.peers.get(peer) !== entry || this.closed) return false;
        await pc.setLocalDescription(offer);
        if (this.peers.get(peer) !== entry || this.closed) return false;
        await waitForIceGathering(pc, this.gatherTimeoutMs);
        if (this.peers.get(peer) !== entry || this.closed) return false;
        const sdp = pc.localDescription?.sdp;
        if (!isValidRtcSdp(sdp)) throw new Error("Invalid local WebRTC offer SDP");
        await this.sendSignal(peer, JSON.stringify({ type: RTC_OFFER_TYPE, sid, sdp }));
        return true;
      } catch {
        if (this.peers.get(peer) === entry) {
          this._markCooldown(peer);
          this.closePeer(peer);
        }
        return false;
      }
    })();
  }

  /** Process an authenticated incoming NIP-17 WebRTC offer or answer signal. */
  async handleSignal(msg, senderPubkey, createdAtSecs) {
    const peer = low(senderPubkey);
    if (!this.isEnabled() || !peer || peer === this.myPubHex) return false;
    if (msg?.type !== RTC_OFFER_TYPE && msg?.type !== RTC_ANSWER_TYPE) return false;

    const nowSecs = Math.floor(this.nowMs() / 1000);
    const ageSecs = nowSecs - Number(createdAtSecs || 0);
    if (!Number.isFinite(ageSecs) || ageSecs > MAX_RTC_SIGNAL_AGE_SECS || ageSecs < -120) {
      return false;
    }

    const sid = typeof msg.sid === "string" ? msg.sid.trim() : "";
    if (!sid || sid.length > 64) return false;
    if (!isValidRtcSdp(msg.sdp)) return false;

    if (msg.type === RTC_OFFER_TYPE) {
      const prev = this.peers.get(peer);
      if (prev) {
        if (prev.sid === sid) return false;
        if (prev.state === "offering" && this.myPubHex && this.myPubHex > peer) {
          // Glare tie-breaker: keep our own offer if our pubkey sorts higher; peer yields.
          return false;
        }
        this.closePeer(peer);
      }

      this._evictIfFull();
      let pc;
      try {
        pc = this.createPeerConnection({ iceServers: this.iceServers });
      } catch {
        this._markCooldown(peer);
        return false;
      }

      const entry = {
        peer,
        sid,
        state: "answering",
        pc,
        dc: null,
        lastUsedAt: this.nowMs(),
        handshaked: false,
        chunks: new Map(),
        handshakeTimer: setTimeout(() => {
          if (this.peers.get(peer) === entry && !entry.handshaked) {
            this._markCooldown(peer);
            this.closePeer(peer);
          }
        }, this.handshakeTimeoutMs),
      };
      entry.handshakeTimer.unref?.();
      this.peers.set(peer, entry);
      this._attachPcEvents(entry, pc);
      pc.ondatachannel = (ev) => {
        if (this.peers.get(peer) !== entry) return;
        const ch = ev?.channel || ev;
        if (ch) this._attachChannel(entry, ch);
      };

      try {
        await pc.setRemoteDescription({ type: "offer", sdp: msg.sdp });
        if (this.peers.get(peer) !== entry || this.closed) return false;
        const answer = await pc.createAnswer();
        if (this.peers.get(peer) !== entry || this.closed) return false;
        await pc.setLocalDescription(answer);
        if (this.peers.get(peer) !== entry || this.closed) return false;
        await waitForIceGathering(pc, this.gatherTimeoutMs);
        if (this.peers.get(peer) !== entry || this.closed) return false;
        const ansSdp = pc.localDescription?.sdp;
        if (!isValidRtcSdp(ansSdp)) throw new Error("Invalid local WebRTC answer SDP");
        await this.sendSignal(peer, JSON.stringify({ type: RTC_ANSWER_TYPE, sid, sdp: ansSdp }));
        return true;
      } catch {
        if (this.peers.get(peer) === entry) {
          this._markCooldown(peer);
          this.closePeer(peer);
        }
        return false;
      }
    }

    // RTC_ANSWER_TYPE
    const entry = this.peers.get(peer);
    if (!entry || entry.state !== "offering" || entry.sid !== sid) return false;
    entry.state = "connecting";
    entry.lastUsedAt = this.nowMs();
    try {
      await entry.pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
      return true;
    } catch {
      if (this.peers.get(peer) === entry) {
        this._markCooldown(peer);
        this.closePeer(peer);
      }
      return false;
    }
  }

  /** Send JSON directly over an open DataChannel (with chunking if > 16 KiB). Returns false if not sent. */
  sendJson(peerPubHex, obj) {
    if (!this.isEnabled()) return false;
    const peer = low(peerPubHex);
    const entry = this.peers.get(peer);
    if (!entry || entry.dc?.readyState !== "open") return false;

    const raw = JSON.stringify(obj);
    if (enc.encode(raw).length > MAX_RTC_MSG_BYTES) return false;

    try {
      if (raw.length <= this.chunkChars) {
        entry.dc.send(raw);
      } else {
        const n = Math.ceil(raw.length / this.chunkChars);
        if (n > MAX_RTC_CHUNKS) return false;
        const cid = randomHex(6);
        for (let i = 0; i < n; i++) {
          const d = raw.slice(i * this.chunkChars, (i + 1) * this.chunkChars);
          entry.dc.send(JSON.stringify({ type: RTC_CHUNK_TYPE, cid, i, n, d }));
        }
      }
      entry.lastUsedAt = this.nowMs();
      return true;
    } catch {
      this.closePeer(peer);
      return false;
    }
  }

  closePeer(peerPubHex) {
    const peer = low(peerPubHex);
    const entry = this.peers.get(peer);
    if (!entry) return;
    this.peers.delete(peer);
    this._clearHandshakeTimer(entry);
    entry.chunks.clear();
    try {
      entry.dc?.close?.();
    } catch {}
    try {
      const p = entry.pc?.close?.();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {}
  }

  closeAll() {
    for (const peer of [...this.peers.keys()]) {
      this.closePeer(peer);
    }
  }

  close() {
    this.closed = true;
    if (this._reapTimer) {
      clearInterval(this._reapTimer);
      this._reapTimer = null;
    }
    this.closeAll();
    this.cooldownUntil.clear();
  }
}
