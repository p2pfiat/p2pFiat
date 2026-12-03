import { test } from "node:test";
import assert from "node:assert/strict";
import { randomEvenKey } from "../src/crypto.mjs";
import { Nip17Peer as NodeNip17Peer, wrapGift } from "../src/nip17.mjs";
import { Nip17Peer as WebNip17Peer } from "../web/src/nip17.js";
import { createNodePeerConnectionFactory } from "../src/webrtc-node.mjs";
import {
  LS_WEBRTC_DIRECT,
  DEFAULT_ICE_SERVERS,
  RTC_OFFER_TYPE,
  RTC_ANSWER_TYPE,
  MAX_RTC_MSG_BYTES,
  MAX_RTC_SDP_BYTES,
  WebRtcRpcManager,
  isWebRtcDirectEnabled,
  setWebRtcDirectEnabled,
  parseIceServers,
  isValidRtcSdp,
} from "../web/src/webrtc-rpc.js";

/** In-memory NIP-17 relay bus delivering real NIP-59 gift-wraps directly between peers. */
function createMemoryGiftBus(peersByPubHex) {
  const sent = [];
  for (const [pubHex, peer] of peersByPubHex.entries()) {
    peer.sockets.set("wss://memory.local", { readyState: 1, send() {} });
    peer.sendWrapped = async (recipientPubHex, contentStr) => {
      const target = String(recipientPubHex).toLowerCase();
      const wrap = wrapGift(peer.myKey, target, contentStr);
      sent.push({ from: pubHex, to: target, wrapId: wrap.id });
      const dest = peersByPubHex.get(target);
      if (dest) {
        queueMicrotask(() => {
          dest._handleMessage(JSON.stringify(["EVENT", dest.subId, wrap]));
        });
      }
      return wrap.id;
    };
  }
  return sent;
}

/** Deterministic paired mock RTCPeerConnection factory for deterministic unit tests. */
function createMockRtcPairFactory() {
  const bySid = new Map();
  const instances = [];
  let nextSdpId = 1;

  return {
    instances,
    factory: () => {
      const pc = {
        localDescription: null,
        remoteDescription: null,
        iceGatheringState: "new",
        connectionState: "new",
        ondatachannel: null,
        onicegatheringstatechange: null,
        onconnectionstatechange: null,
        onicecandidate: null,
        _role: null,
        _sid: null,
        _dc: null,
        _remotePc: null,
        createDataChannel(label) {
          const dc = {
            label,
            readyState: "connecting",
            onopen: null,
            onmessage: null,
            onclose: null,
            onerror: null,
            failNextSend: false,
            send(data) {
              if (this.failNextSend || this.readyState !== "open") {
                throw new Error("Mock DataChannel send failed");
              }
              const remoteDc = pc._remotePc?._dc;
              if (remoteDc && remoteDc.readyState === "open") {
                queueMicrotask(() => remoteDc.onmessage?.({ data }));
              }
            },
            close() {
              this.readyState = "closed";
              this.onclose?.();
            },
          };
          pc._dc = dc;
          return dc;
        },
        async createOffer() {
          const id = `mock-ufrag-${nextSdpId++}`;
          pc._role = "offer";
          pc._sid = id;
          bySid.set(id, pc);
          return {
            type: "offer",
            sdp: `v=0\r\no=- ${nextSdpId} 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 AA:BB\r\na=mock-id:${id}\r\n`,
          };
        },
        async createAnswer() {
          return {
            type: "answer",
            sdp: `v=0\r\no=- ${nextSdpId++} 2 IN IP4 127.0.0.1\r\na=fingerprint:sha-256 CC:DD\r\na=mock-answer:${pc._sid}\r\n`,
          };
        },
        async setLocalDescription(desc) {
          pc.localDescription = desc;
          pc.iceGatheringState = "complete";
          pc.onicegatheringstatechange?.();
        },
        async setRemoteDescription(desc) {
          pc.remoteDescription = desc;
          if (desc.type === "offer") {
            const m = /a=mock-id:([^\r\n]+)/.exec(desc.sdp);
            const offerPc = m ? bySid.get(m[1]) : null;
            if (!offerPc) return;
            pc._sid = offerPc._sid;
            pc._remotePc = offerPc;
            offerPc._remotePc = pc;
            const dc2 = {
              label: "p2pfiat-rpc",
              readyState: "connecting",
              onopen: null,
              onmessage: null,
              onclose: null,
              onerror: null,
              send(data) {
                if (this.readyState !== "open") throw new Error("closed");
                const remoteDc = offerPc._dc;
                if (remoteDc && remoteDc.readyState === "open") {
                  queueMicrotask(() => remoteDc.onmessage?.({ data }));
                }
              },
              close() {
                this.readyState = "closed";
                this.onclose?.();
              },
            };
            pc._dc = dc2;
            queueMicrotask(() => pc.ondatachannel?.({ channel: dc2 }));
          } else if (desc.type === "answer" && pc._remotePc) {
            const peerPc = pc._remotePc;
            queueMicrotask(() => {
              pc.connectionState = "connected";
              peerPc.connectionState = "connected";
              if (pc._dc) {
                pc._dc.readyState = "open";
                pc._dc.onopen?.();
              }
              if (peerPc._dc) {
                peerPc._dc.readyState = "open";
                peerPc._dc.onopen?.();
              }
            });
          }
        },
        close() {
          pc.connectionState = "closed";
        },
      };
      instances.push(pc);
      return pc;
    },
  };
}

async function waitUntil(fn, timeoutMs = 4000, stepMs = 10) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out waiting for condition");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

test("isWebRtcDirectEnabled and parseIceServers handle defaults, persistence, and ICE specs", () => {
  const map = new Map();
  const store = {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
  };
  assert.equal(isWebRtcDirectEnabled(store), true);
  setWebRtcDirectEnabled(false, store);
  assert.equal(map.get(LS_WEBRTC_DIRECT), "0");
  assert.equal(isWebRtcDirectEnabled(store), false);
  setWebRtcDirectEnabled(true, store);
  assert.equal(isWebRtcDirectEnabled(store), true);

  const throwing = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("denied");
    },
  };
  assert.equal(isWebRtcDirectEnabled(throwing), true);
  assert.doesNotThrow(() => setWebRtcDirectEnabled(false, throwing));

  assert.deepEqual(parseIceServers(undefined), DEFAULT_ICE_SERVERS);
  assert.deepEqual(parseIceServers("[]"), []);
  assert.deepEqual(parseIceServers("stun:a.example:3478, turns:b.example:5349"), [
    { urls: "stun:a.example:3478" },
    { urls: "turns:b.example:5349" },
  ]);
  assert.deepEqual(parseIceServers('[{"urls":"stun:x:3478"}]'), [{ urls: "stun:x:3478" }]);
  assert.equal(isValidRtcSdp("v=0\r\na=fingerprint:sha-256 00\r\n"), true);
  assert.equal(isValidRtcSdp("v=0\r\na=no-fingerprint\r\n"), false);
  assert.equal(isValidRtcSdp("v=0\r\na=fingerprint:sha-256 00\r\n" + "x".repeat(MAX_RTC_SDP_BYTES)), false);
});

test("NIP-17 upgrades to WebRTC DataChannel, chunks large payloads, falls back cleanly, and honors closeAll()", async () => {
  const aliceKey = randomEvenKey();
  const bobKey = randomEvenKey();
  const mock = createMockRtcPairFactory();
  let directEnabled = true;

  const alice = new WebNip17Peer(aliceKey, ["wss://memory.local"], {
    webrtc: {
      createPeerConnection: mock.factory,
      iceServers: [],
      isEnabled: () => directEnabled,
    },
  });
  const bob = new NodeNip17Peer(bobKey, ["wss://memory.local"], {
    onRequest: async (method, params) => {
      if (method === "health") return { ok: true, echo: params.n };
      if (method === "big") return { blob: "B".repeat(params.size) };
      throw new Error("unknown");
    },
    webrtc: { createPeerConnection: mock.factory, iceServers: [] },
  });

  const bus = createMemoryGiftBus(
    new Map([
      [aliceKey.pubHex, alice],
      [bobKey.pubHex, bob],
    ])
  );

  try {
    // 1. First RPC runs over NIP-17 and kicks off opportunistic WebRTC upgrade
    const h1 = await alice.request(bobKey.pubHex, "health", { n: 1 }, 5000);
    assert.deepEqual(h1, { ok: true, echo: 1 });
    await waitUntil(() => alice.isDirectPeer(bobKey.pubHex) && bob.isDirectPeer(aliceKey.pubHex));

    // 2. Subsequent RPC + 80 KB payload go purely over WebRTC DataChannel with zero extra Nostr gift wraps
    const wrapsBefore = bus.length;
    const h2 = await alice.request(bobKey.pubHex, "health", { n: 2 }, 5000);
    assert.deepEqual(h2, { ok: true, echo: 2 });

    const big = await alice.request(bobKey.pubHex, "big", { size: 80_000 }, 5000);
    assert.equal(big.blob.length, 80_000);
    assert.equal(bus.length, wrapsBefore, "direct RPC and chunked 80 KB reply must send 0 NIP-17 wraps");

    // 3. Dead / failing DataChannel falls back cleanly to NIP-17
    const entry = alice.rtc.peers.get(bobKey.pubHex);
    entry.dc.failNextSend = true;
    const h3 = await alice.request(bobKey.pubHex, "health", { n: 3 }, 5000);
    assert.deepEqual(h3, { ok: true, echo: 3 });
    assert.ok(bus.length > wrapsBefore, "fallback RPC uses NIP-17 wraps");

    // Wait for upgrade or re-open via direct, then disable via closeAll()
    directEnabled = false;
    alice.rtc.closeAll();
    assert.equal(alice.isDirectPeer(bobKey.pubHex), false);
    const wrapsBeforeOff = bus.length;
    const h4 = await alice.request(bobKey.pubHex, "health", { n: 4 }, 5000);
    assert.deepEqual(h4, { ok: true, echo: 4 });
    assert.ok(bus.length > wrapsBeforeOff);
  } finally {
    alice.close();
    bob.close();
  }
});

test("WebRtcRpcManager rejects stale signals, missing fingerprints, bad sid/messages, and resolves glare", async () => {
  const mock = createMockRtcPairFactory();
  const kLow = "00".repeat(31) + "01";
  const kHigh = "ff".repeat(31) + "fe";
  const nowSecs = 1_800_000_000;
  let clockMs = nowSecs * 1000;

  const sentLow = [];
  const sentHigh = [];
  const mgrLow = new WebRtcRpcManager({
    myPubHex: kLow,
    createPeerConnection: mock.factory,
    iceServers: [],
    nowMs: () => clockMs,
    sendSignal: async (to, s) => sentLow.push({ to, msg: JSON.parse(s) }),
  });
  const mgrHigh = new WebRtcRpcManager({
    myPubHex: kHigh,
    createPeerConnection: mock.factory,
    iceServers: [],
    nowMs: () => clockMs,
    sendSignal: async (to, s) => sentHigh.push({ to, msg: JSON.parse(s) }),
  });

  try {
    // Reject stale signal (> 45s old), missing fingerprint, oversized SDP, and self signal
    assert.equal(
      await mgrLow.handleSignal(
        { type: RTC_OFFER_TYPE, sid: "s1", sdp: "v=0\r\na=fingerprint:sha-256 00\r\n" },
        kHigh,
        nowSecs - 46
      ),
      false
    );
    assert.equal(
      await mgrLow.handleSignal({ type: RTC_OFFER_TYPE, sid: "s1", sdp: "v=0\r\na=ice-ufrag:x\r\n" }, kHigh, nowSecs),
      false
    );
    assert.equal(
      await mgrLow.handleSignal({ type: RTC_OFFER_TYPE, sid: "s1", sdp: "v=0\r\na=fingerprint:sha-256 00\r\n" }, kLow, nowSecs),
      false
    );
    assert.equal(
      await mgrLow.handleSignal(
        { type: RTC_ANSWER_TYPE, sid: "wrong", sdp: "v=0\r\na=fingerprint:sha-256 00\r\n" },
        kHigh,
        nowSecs
      ),
      false
    );

    // Simultaneous glare: both send offers at once; kLow yields (kLow < kHigh), kHigh answers kLow's yield cleanly
    await Promise.all([mgrLow.ensureConnected(kHigh), mgrHigh.ensureConnected(kLow)]);
    assert.equal(sentLow.length, 1);
    assert.equal(sentHigh.length, 1);

    // Deliver both offers crosswise
    const lowAcceptedHighOffer = await mgrLow.handleSignal(sentHigh[0].msg, kHigh, nowSecs);
    const highAcceptedLowOffer = await mgrHigh.handleSignal(sentLow[0].msg, kLow, nowSecs);
    assert.equal(lowAcceptedHighOffer, true, "lower pubkey yields and accepts incoming offer");
    assert.equal(highAcceptedLowOffer, false, "higher pubkey keeps its offer on glare");

    const answerFromLow = sentLow.find((x) => x.msg.type === RTC_ANSWER_TYPE);
    assert.ok(answerFromLow);
    assert.equal(await mgrHigh.handleSignal(answerFromLow.msg, kLow, nowSecs), true);
    await waitUntil(() => mgrLow.hasOpenChannel(kHigh) && mgrHigh.hasOpenChannel(kLow));

    // Reject oversized outgoing JSON and oversized incoming DataChannel payload > MAX_RTC_MSG_BYTES
    assert.equal(mgrHigh.sendJson(kLow, { big: "X".repeat(MAX_RTC_MSG_BYTES + 10) }), false);
    let bogusCalled = 0;
    mgrLow.onRpcRequest = () => {
      bogusCalled++;
    };
    const lowEntry = mgrLow.peers.get(kHigh);
    mgrLow._onChannelMessage(lowEntry, "X".repeat(MAX_RTC_MSG_BYTES + 10));
    assert.equal(bogusCalled, 0, "oversized incoming DataChannel payload must be dropped");

    // Reject oversized SDP > MAX_RTC_SDP_BYTES
    assert.equal(
      await mgrLow.handleSignal(
        { type: RTC_OFFER_TYPE, sid: "s-huge", sdp: "v=0\r\na=fingerprint:sha-256 00\r\n" + "x".repeat(MAX_RTC_SDP_BYTES) },
        kHigh,
        nowSecs
      ),
      false
    );
  } finally {
    mgrLow.close();
    mgrHigh.close();
  }
});

test("real werift DTLS + SCTP DataChannel loopback via NIP-17 signaling (100% offline)", async () => {
  const lpKey = randomEvenKey();
  const userKey = randomEvenKey();
  const pcFactory = createNodePeerConnectionFactory();

  const lpPeer = new NodeNip17Peer(lpKey, ["wss://memory.local"], {
    onRequest: async (method, params) => {
      if (method === "health") return { ok: true, lpName: "Werift-LP", webrtc: lpPeer.rtc?.isEnabled() };
      if (method === "heavy_chain") return { txHex: "ab".repeat(42_000), echo: params.tag };
      throw new Error(`Unsupported method: ${method}`);
    },
    webrtc: { createPeerConnection: pcFactory, iceServers: [], gatherTimeoutMs: 600 },
  });

  const userPeer = new WebNip17Peer(userKey, ["wss://memory.local"], {
    webrtc: { createPeerConnection: pcFactory, iceServers: [], gatherTimeoutMs: 600 },
  });

  const bus = createMemoryGiftBus(
    new Map([
      [lpKey.pubHex, lpPeer],
      [userKey.pubHex, userPeer],
    ])
  );

  try {
    // 1. Initial health call over NIP-17 triggers real werift DTLS+SCTP negotiation
    const health = await userPeer.request(lpKey.pubHex, "health", {}, 10_000);
    assert.equal(health.ok, true);
    assert.equal(health.webrtc, true);

    await waitUntil(() => userPeer.isDirectPeer(lpKey.pubHex) && lpPeer.isDirectPeer(userKey.pubHex), 8000);

    // 2. Subsequent RPCs run over real DTLS/SCTP DataChannel without touching NIP-17 bus
    const wrapsBefore = bus.length;
    const h2 = await userPeer.request(lpKey.pubHex, "health", {}, 5000);
    assert.equal(h2.ok, true);

    const heavy = await userPeer.request(lpKey.pubHex, "heavy_chain", { tag: "rtc-chunk" }, 5000);
    assert.equal(heavy.txHex.length, 84_000);
    assert.equal(heavy.echo, "rtc-chunk");
    assert.equal(bus.length, wrapsBefore, "real werift DataChannel must send 0 NIP-17 wraps");
  } finally {
    userPeer.close();
    lpPeer.close();
  }
});
test("request(..., { direct: false }) stays relay-only without sending WebRTC offers or using open DataChannels", async () => {
  const aliceKey = randomEvenKey();
  const bobKey = randomEvenKey();
  const oracleKey = randomEvenKey();
  const mock = createMockRtcPairFactory();

  const alice = new WebNip17Peer(aliceKey, ["wss://memory.local"], {
    webrtc: { createPeerConnection: mock.factory, iceServers: [] },
  });
  const oracle = new NodeNip17Peer(oracleKey, ["wss://memory.local"], {
    onRequest: async (method) => ({ signedBy: "oracle", method }),
    webrtc: { createPeerConnection: mock.factory, iceServers: [] },
  });
  const bob = new NodeNip17Peer(bobKey, ["wss://memory.local"], {
    onRequest: async (method) => ({ signedBy: "lp", method }),
    webrtc: { createPeerConnection: mock.factory, iceServers: [] },
  });

  const bus = createMemoryGiftBus(
    new Map([
      [aliceKey.pubHex, alice],
      [oracleKey.pubHex, oracle],
      [bobKey.pubHex, bob],
    ])
  );

  try {
    const sig = await alice.request(oracleKey.pubHex, "sign_dispute", { step: 1 }, 5000, { direct: false });
    assert.equal(sig.signedBy, "oracle");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(mock.instances.length, 0, "direct: false must create zero RTCPeerConnections");
    assert.equal(alice.isDirectPeer(oracleKey.pubHex), false);

    // Upgrade connection to Bob via normal RPC, then verify { direct: false } still skips Bob's open DataChannel
    await alice.request(bobKey.pubHex, "health", {}, 5000);
    await waitUntil(() => alice.isDirectPeer(bobKey.pubHex));
    const wrapsBefore = bus.length;
    const relayOnly = await alice.request(bobKey.pubHex, "faucet", {}, 5000, { direct: false });
    assert.equal(relayOnly.method, "faucet");
    assert.ok(bus.length > wrapsBefore, "direct: false must bypass open DataChannel and use NIP-17");
  } finally {
    alice.close();
    oracle.close();
    bob.close();
  }
});
