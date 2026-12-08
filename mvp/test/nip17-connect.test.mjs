/**
 * Offline unit tests for Nip17Peer connection lifecycle, concurrent connect/request dedup,
 * hung-socket cleanup, backup relay fallback, and transient renewal error classification.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as node from "../src/nip17.mjs";
import * as web from "../web/src/nip17.js";
import { isTransientRenewRelayError } from "../web/src/renew.js";
import { randomEvenKey } from "../src/crypto.mjs";

for (const [name, mod] of [["node", node], ["web", web]]) {
  test(`${name}: concurrent request() awaits in-flight CONNECTING handshake without duplicating sockets`, async () => {
    const me = randomEvenKey();
    const lp = randomEvenKey();
    const createdUrls = [];
    const realWs = globalThis.WebSocket;

    globalThis.WebSocket = class FakeWS {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.subId = null;
        createdUrls.push(url);
        setTimeout(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.onopen?.();
        }, 40);
      }
      send(raw) {
        const frame = JSON.parse(raw);
        if (frame[0] === "REQ") {
          this.subId = frame[1];
          return;
        }
        if (frame[0] === "EVENT") {
          const unwrapped = mod.unwrapGift(lp, frame[1]);
          const req = JSON.parse(unwrapped.content);
          const reply = mod.wrapGift(
            lp,
            me.pubHex,
            JSON.stringify({ type: "p2pfiat-rpc-res", reqId: req.reqId, ok: true, result: { pong: req.method } })
          );
          setTimeout(() => {
            if (this.readyState === 1 && this.subId) {
              this.onmessage?.({ data: JSON.stringify(["EVENT", this.subId, reply]) });
            }
          }, 5);
        }
      }
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose?.();
      }
    };

    const peer = new mod.Nip17Peer(me, ["wss://r1.test", "wss://r2.test"]);
    try {
      // Kick off connect() (sockets sit in readyState === 0 for ~40ms) and immediately fire request()
      const connectP = peer.connect(1000);
      const res = await peer.request(lp.pubHex, "health", {}, 2000);
      assert.deepEqual(res, { pong: "health" });
      assert.equal(await connectP, 2);
      assert.equal(createdUrls.length, 2, "must reuse the single in-flight WebSocket per relay");
    } finally {
      peer.close();
      globalThis.WebSocket = realWs;
    }
  });

  test(`${name}: timed-out CONNECTING socket is closed and cleaned up so next connect succeeds`, async () => {
    const me = randomEvenKey();
    let attempt = 0;
    let closedTimedOut = false;
    const realWs = globalThis.WebSocket;

    globalThis.WebSocket = class FakeWS {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.attempt = ++attempt;
        if (this.attempt >= 2) {
          setTimeout(() => {
            if (this.readyState !== 0) return;
            this.readyState = 1;
            this.onopen?.();
          }, 10);
        }
      }
      send() {}
      close() {
        if (this.attempt === 1) closedTimedOut = true;
        this.readyState = 3;
        this.onclose?.();
      }
    };

    const peer = new mod.Nip17Peer(me, ["wss://flaky.test"]);
    try {
      assert.equal(await peer.connect(35), 0);
      assert.equal(closedTimedOut, true, "hung CONNECTING socket must be closed on timeout");
      assert.equal(peer.sockets.has("wss://flaky.test"), false);
      assert.equal(peer._connecting.has("wss://flaky.test"), false);

      assert.equal(await peer.connect(200), 1);
      assert.equal(peer.sockets.get("wss://flaky.test")?.readyState, 1);
    } finally {
      peer.close();
      globalThis.WebSocket = realWs;
    }
  });

  test(`${name}: close() prevents subsequent connect() and ensureRelays() from opening sockets`, async () => {
    const me = randomEvenKey();
    let opened = 0;
    const realWs = globalThis.WebSocket;

    globalThis.WebSocket = class FakeWS {
      constructor() {
        opened++;
        this.readyState = 1;
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    };

    const peer = new mod.Nip17Peer(me, ["wss://one.test"]);
    try {
      peer.close();
      assert.equal(await peer.connect(100), 0);
      await peer.ensureRelays(["wss://two.test"]);
      assert.equal(opened, 0);
    } finally {
      peer.close();
      globalThis.WebSocket = realWs;
    }
  });
}

test("web: ensureConnected resolves early once 2 relays open without waiting for a hung 3rd relay", async () => {
  const me = randomEvenKey();
  const realWs = globalThis.WebSocket;

  globalThis.WebSocket = class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      if (url !== "wss://hung.test") {
        setTimeout(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.onopen?.();
        }, 15);
      }
    }
    send() {}
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  };

  const peer = new web.Nip17Peer(me, ["wss://hung.test", "wss://fast1.test", "wss://fast2.test"]);
  try {
    const t0 = Date.now();
    const open = await peer.ensureConnected(1500);
    const elapsed = Date.now() - t0;
    assert.ok(open >= 2);
    assert.ok(elapsed < 600, `expected early resolve once 2 relays opened, took ${elapsed}ms`);
  } finally {
    peer.close();
    globalThis.WebSocket = realWs;
  }
});

test("web: request() falls back to backup relays when all configured relays fail, and respects disabled top-up", async () => {
  const me = randomEvenKey();
  const lp = randomEvenKey();
  const dead = new Set(["wss://dead1.test", "wss://dead2.test"]);
  const dialed = [];
  const realWs = globalThis.WebSocket;

  globalThis.WebSocket = class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.subId = null;
      dialed.push(url);
      setTimeout(() => {
        if (this.readyState !== 0) return;
        if (dead.has(url)) {
          this.readyState = 3;
          this.onerror?.();
          this.onclose?.();
        } else {
          this.readyState = 1;
          this.onopen?.();
        }
      }, 10);
    }
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame[0] === "REQ") {
        this.subId = frame[1];
        return;
      }
      if (frame[0] === "EVENT") {
        const unwrapped = web.unwrapGift(lp, frame[1]);
        const req = JSON.parse(unwrapped.content);
        const reply = web.wrapGift(
          lp,
          me.pubHex,
          JSON.stringify({ type: "p2pfiat-rpc-res", reqId: req.reqId, ok: true, result: { ok: true } })
        );
        setTimeout(() => {
          if (this.readyState === 1 && this.subId) {
            this.onmessage?.({ data: JSON.stringify(["EVENT", this.subId, reply]) });
          }
        }, 5);
      }
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  };

  const peerWithFallback = new web.Nip17Peer(me, ["wss://dead1.test", "wss://dead2.test"], {
    fallbackRelays: ["wss://backup1.test"],
  });
  const peerNoFallback = new web.Nip17Peer(me, ["wss://dead1.test", "wss://dead2.test"], {
    fallbackRelays: () => [],
  });
  try {
    const res = await peerWithFallback.request(lp.pubHex, "renew/propose", {}, 1500);
    assert.deepEqual(res, { ok: true });
    assert.ok(dialed.includes("wss://backup1.test"));

    dialed.length = 0;
    await assert.rejects(
      peerNoFallback.request(lp.pubHex, "renew/propose", {}, 1500),
      (err) => err?.code === web.NIP17_NO_RELAY
    );
    assert.equal(dialed.includes("wss://backup1.test"), false);
  } finally {
    peerWithFallback.close();
    peerNoFallback.close();
    globalThis.WebSocket = realWs;
  }
});

test("isTransientRenewRelayError matches only pre-batch NIP17_NO_RELAY errors", () => {
  assert.equal(
    isTransientRenewRelayError(Object.assign(new Error("Could not connect"), { code: "NIP17_NO_RELAY", beforeBatch: true })),
    true
  );
  assert.equal(
    isTransientRenewRelayError(Object.assign(new Error("Could not connect"), { code: "NIP17_NO_RELAY", beforeBatch: false })),
    false,
    "mid-batch failure must still trigger cooldown"
  );
  assert.equal(
    isTransientRenewRelayError(Object.assign(new Error("Could not connect"), { code: "NIP17_NO_RELAY" })),
    false
  );
  assert.equal(
    isTransientRenewRelayError(Object.assign(new Error("NIP-17 RPC timeout for renew/propose"), { beforeBatch: true })),
    false
  );
  assert.equal(isTransientRenewRelayError(null), false);
});

for (const [name, mod] of [["node", node], ["web", web]]) {
  test(`${name}: a relay whose WebSocket constructor throws is skipped, not fatal`, async () => {
    const me = randomEvenKey();
    const realWs = globalThis.WebSocket;
    const opened = [];
    globalThis.WebSocket = class FakeWS {
      constructor(url) {
        // e.g. a URL with a space, or ws:// on an https page (SecurityError)
        if (url.includes("bad")) throw new SyntaxError(`invalid url ${url}`);
        this.url = url;
        this.readyState = 0;
        opened.push(url);
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.();
        }, 10);
      }
      send() {}
      close() {
        this.readyState = 3;
      }
    };
    const peer = new mod.Nip17Peer(me, ["wss://bad relay", "wss://good.example"]);
    try {
      assert.equal(await peer.connect(1000), 1);
      await peer.ensureRelays(["wss://bad other"]);
      assert.deepEqual(opened, ["wss://good.example"]);
      assert.equal(peer._connecting.size, 0);
    } finally {
      peer.close();
      globalThis.WebSocket = realWs;
    }
  });

  test(`${name}: auth-required CLOSED removes relay from active sockets, backs off, and lets healthy relay serve RPC`, async () => {
    const me = randomEvenKey();
    const lp = randomEvenKey();
    const realWs = globalThis.WebSocket;
    const dialed = [];

    globalThis.WebSocket = class FakeWS {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.subId = null;
        dialed.push(url);
        setTimeout(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.onopen?.();
        }, 5);
      }
      send(raw) {
        const frame = JSON.parse(raw);
        if (frame[0] === "REQ") {
          this.subId = frame[1];
          if (this.url === "wss://auth-only.test") {
            setTimeout(() => {
              if (this.readyState === 1) {
                this.onmessage?.({
                  data: JSON.stringify(["CLOSED", this.subId, "ERROR: auth-required: requested filter requires authentication"]),
                });
              }
            }, 5);
          }
          return;
        }
        if (frame[0] === "EVENT" && this.url === "wss://healthy.test") {
          const unwrapped = mod.unwrapGift(lp, frame[1]);
          const req = JSON.parse(unwrapped.content);
          const reply = mod.wrapGift(
            lp,
            me.pubHex,
            JSON.stringify({ type: "p2pfiat-rpc-res", reqId: req.reqId, ok: true, result: { spotPrice: 95_000 } })
          );
          setTimeout(() => {
            if (this.readyState === 1 && this.subId) {
              this.onmessage?.({ data: JSON.stringify(["EVENT", this.subId, reply]) });
            }
          }, 5);
        }
      }
      close() {
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose?.();
      }
    };

    const peer = new mod.Nip17Peer(me, ["wss://auth-only.test", "wss://healthy.test"]);
    try {
      await peer.connect(1000);
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(peer.getConnectedRelays(), ["wss://healthy.test"]);
      assert.equal(peer._isBackedOff("wss://auth-only.test"), true);

      dialed.length = 0;
      await peer.ensureRelays(["wss://auth-only.test"]);
      assert.equal(dialed.includes("wss://auth-only.test"), false, "backed-off relay must not be redialed");

      const res = await peer.request(lp.pubHex, "quote", { currency: "USD" }, 1000);
      assert.deepEqual(res, { spotPrice: 95_000 });
    } finally {
      peer.close();
      globalThis.WebSocket = realWs;
    }
  });

  test(`${name}: transient CLOSED triggers re-subscribe without backing off socket`, async () => {
    const me = randomEvenKey();
    const realWs = globalThis.WebSocket;
    const reqSubs = [];

    globalThis.WebSocket = class FakeWS {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.();
        }, 5);
      }
      send(raw) {
        const frame = JSON.parse(raw);
        if (frame[0] === "REQ") {
          reqSubs.push(frame[1]);
          if (reqSubs.length === 1) {
            setTimeout(() => {
              if (this.readyState === 1) {
                this.onmessage?.({ data: JSON.stringify(["CLOSED", frame[1], "relay restarting"]) });
              }
            }, 5);
          }
        }
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    };

    const peer = new mod.Nip17Peer(me, ["wss://transient.test"]);
    try {
      assert.equal(await peer.connect(1000), 1);
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(reqSubs.length, 2, "must re-send REQ on transient CLOSED");
      assert.equal(peer._isBackedOff("wss://transient.test"), false);
      assert.deepEqual(peer.getConnectedRelays(), ["wss://transient.test"]);
    } finally {
      peer.close();
      globalThis.WebSocket = realWs;
    }
  });

  test(`${name}: _probeSocket closes and reconnects a silent half-open zombie socket`, async () => {
    const me = randomEvenKey();
    const realWs = globalThis.WebSocket;
    let closedFirst = false;
    let attempts = 0;

    globalThis.WebSocket = class FakeWS {
      constructor(url) {
        this.url = url;
        this.readyState = 0;
        this.attempt = ++attempts;
        setTimeout(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.onopen?.();
        }, 5);
      }
      send() {}
      close() {
        if (this.attempt === 1) closedFirst = true;
        if (this.readyState === 3) return;
        this.readyState = 3;
        this.onclose?.();
      }
    };

    const peer = new mod.Nip17Peer(me, ["wss://zombie.test"]);
    try {
      assert.equal(await peer.connect(1000), 1);
      const firstWs = peer.sockets.get("wss://zombie.test");
      peer._probeSocket("wss://zombie.test", firstWs, 25);
      await new Promise((r) => setTimeout(r, 70));
      assert.equal(closedFirst, true, "unanswered probe must close zombie socket");
      assert.ok(attempts >= 2, "must reconnect after closing zombie socket");
    } finally {
      peer.close();
      globalThis.WebSocket = realWs;
    }
  });
}

test("web: request() closes silent zombie & OK-false sockets, expands to fallback relays, and resolves on retry", async () => {
  const me = randomEvenKey();
  const lp = randomEvenKey();
  const realWs = globalThis.WebSocket;
  const closedUrls = [];
  const dialed = [];

  globalThis.WebSocket = class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.subId = null;
      dialed.push(url);
      setTimeout(() => {
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.onopen?.();
      }, 5);
    }
    send(raw) {
      const frame = JSON.parse(raw);
      if (frame[0] === "REQ") {
        this.subId = frame[1];
        return;
      }
      if (frame[0] === "EVENT") {
        if (this.url === "wss://reject.test") {
          setTimeout(() => {
            if (this.readyState === 1) {
              this.onmessage?.({ data: JSON.stringify(["OK", frame[1].id, false, "blocked"]) });
            }
          }, 5);
          return;
        }
        if (this.url === "wss://zombie.test") {
          // Completely silent: never sends OK and never forwards to LP.
          return;
        }
        if (this.url === "wss://backup-good.test") {
          const unwrapped = web.unwrapGift(lp, frame[1]);
          const req = JSON.parse(unwrapped.content);
          const reply = web.wrapGift(
            lp,
            me.pubHex,
            JSON.stringify({ type: "p2pfiat-rpc-res", reqId: req.reqId, ok: true, result: { spotPrice: 88_888 } })
          );
          setTimeout(() => {
            if (this.readyState === 1 && this.subId) {
              this.onmessage?.({ data: JSON.stringify(["EVENT", this.subId, reply]) });
            }
          }, 5);
        }
      }
    }
    close() {
      closedUrls.push(this.url);
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.onclose?.();
    }
  };

  const peer = new web.Nip17Peer(me, ["wss://zombie.test", "wss://reject.test"], {
    fallbackRelays: ["wss://backup-good.test"],
  });
  try {
    const res = await peer.request(lp.pubHex, "quote", { currency: "USD" }, 1000, { retryDelaysMs: [35] });
    assert.deepEqual(res, { spotPrice: 88_888 });
    assert.ok(closedUrls.includes("wss://zombie.test"), "silent zombie must be closed on retry");
    assert.ok(closedUrls.includes("wss://reject.test"), "OK-false relay must be closed on retry");
    assert.ok(dialed.includes("wss://backup-good.test"), "retry must expand to fallback relays");
  } finally {
    peer.close();
    globalThis.WebSocket = realWs;
  }
});

test("web: ensureRelays does not stall on a hung 4th relay once 3 LP relays are open", async () => {
  const me = randomEvenKey();
  const realWs = globalThis.WebSocket;

  globalThis.WebSocket = class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      if (url !== "wss://hung4.test") {
        setTimeout(() => {
          if (this.readyState !== 0) return;
          this.readyState = 1;
          this.onopen?.();
        }, 10);
      }
    }
    send() {}
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  };

  const peer = new web.Nip17Peer(me, []);
  try {
    const t0 = Date.now();
    await peer.ensureRelays(["wss://hung4.test", "wss://ok1.test", "wss://ok2.test", "wss://ok3.test"]);
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 600, `expected early return once 3 relays opened, took ${elapsed}ms`);
  } finally {
    peer.close();
    globalThis.WebSocket = realWs;
  }
});

test("node: _handleMessage deduplicates retried (senderPubkey, reqId, method) without re-executing handler", async () => {
  const lp = randomEvenKey();
  const userA = randomEvenKey();
  const userB = randomEvenKey();
  const calls = [];
  const replies = [];

  const peer = new node.Nip17Peer(lp, [], {
    onRequest: async (method, _params, sender) => {
      calls.push(`${sender}:${method}`);
      return { calls: calls.length, method };
    },
  });
  peer.sendWrapped = async (to, str) => {
    replies.push({ to, msg: JSON.parse(str) });
    return "wrap-id";
  };

  try {
    const sendReq = (from, reqId, method) => {
      const wrap = node.wrapGift(from, lp.pubHex, JSON.stringify({ type: "p2pfiat-rpc-req", reqId, method, params: {} }));
      return peer._handleMessage(JSON.stringify(["EVENT", "s1", wrap]));
    };

    // Same sender, reqId, method retried twice -> handler runs once, cached reply resent
    await Promise.all([sendReq(userA, "r-dup", "quote"), sendReq(userA, "r-dup", "quote")]);
    assert.equal(calls.length, 1);
    assert.equal(replies.length, 2);
    assert.deepEqual(replies[0].msg, replies[1].msg);

    // Same reqId with different method or different sender -> runs handler separately
    await sendReq(userA, "r-dup", "health");
    await sendReq(userB, "r-dup", "quote");
    assert.equal(calls.length, 3);
  } finally {
    peer.close();
  }
});
