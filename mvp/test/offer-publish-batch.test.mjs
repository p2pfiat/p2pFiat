import test from "node:test";
import assert from "node:assert/strict";
import { randomEvenKey } from "../src/crypto.mjs";
import { createSignedOfferEvent, publishEventsToRelays } from "../src/offerbook.mjs";
import { Nip17Peer } from "../src/nip17.mjs";

function makeOffer(lp, pair, termSecs) {
  return createSignedOfferEvent(
    lp,
    {
      pair,
      termSecs,
      spotUsd: 80_000,
      availableLiquiditySats: 1_000_000,
      spreadBps: 1,
      fundingRateBpsPerDay: 3,
    },
    { ttlSecs: 300 }
  );
}

test("publishEventsToRelays opens at most one WebSocket per relay for a batch of events", async () => {
  const lp = randomEvenKey();
  const events = [
    makeOffer(lp, "BTC-USD", 86_400),
    makeOffer(lp, "BTC-USD", 604_800),
    makeOffer(lp, "BTC-EUR", 86_400),
    makeOffer(lp, "BTC-EUR", 604_800),
  ];
  const relays = ["wss://relay-a.example", "wss://relay-b.example"];

  const OrigWebSocket = globalThis.WebSocket;
  const created = [];
  const sentByRelay = new Map();

  globalThis.WebSocket = class MockWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      created.push(url);
      sentByRelay.set(url, []);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(raw) {
      const frame = JSON.parse(raw);
      sentByRelay.get(this.url).push(frame);
      if (frame[0] === "EVENT") {
        const ev = frame[1];
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify(["OK", ev.id, true, ""]) });
        });
      }
    }
    close() {
      this.readyState = 3;
    }
  };

  try {
    const res = await publishEventsToRelays(events, relays, 2000);
    assert.deepEqual(res.okRelays, relays);
    assert.deepEqual(res.failedRelays, []);
    // 4 events across 2 relays = 2 connections (1 per relay), not 8
    assert.equal(created.length, 2);
    for (const relay of relays) {
      assert.equal(sentByRelay.get(relay).length, 4);
    }
  } finally {
    globalThis.WebSocket = OrigWebSocket;
  }
});

test("Nip17Peer.publishEvents reuses open sockets and batches only fallback relays", async () => {
  const lp = randomEvenKey();
  const events = [
    makeOffer(lp, "BTC-USD", 86_400),
    makeOffer(lp, "BTC-EUR", 86_400),
  ];
  const openRelay = "wss://open-relay.example";
  const closedRelay = "wss://closed-relay.example";

  const peer = new Nip17Peer(lp, [openRelay, closedRelay]);
  const openSent = [];
  const fallbackCreated = [];
  const fallbackSent = [];

  // Simulate an already-open persistent socket registered via _connectSingle's handlers
  const fakeOpenWs = {
    readyState: 1,
    send(raw) {
      const frame = JSON.parse(raw);
      openSent.push(frame);
      if (frame[0] === "EVENT") {
        const ev = frame[1];
        queueMicrotask(() => {
          const pend = peer.pendingPublishes.get(`${openRelay}\0${ev.id}`);
          if (pend) {
            peer.pendingPublishes.delete(`${openRelay}\0${ev.id}`);
            clearTimeout(pend.timer);
            pend.resolve({ relayUrl: openRelay, eventId: ev.id, ok: true, reason: "" });
          }
        });
      }
    },
    close() {
      this.readyState = 3;
    },
  };
  peer.sockets.set(openRelay, fakeOpenWs);

  const OrigWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = class MockFallbackWebSocket {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      fallbackCreated.push(url);
      queueMicrotask(() => {
        this.readyState = 1;
        this.onopen?.();
      });
    }
    send(raw) {
      const frame = JSON.parse(raw);
      fallbackSent.push(frame);
      if (frame[0] === "EVENT") {
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify(["OK", frame[1].id, true, ""]) });
        });
      }
    }
    close() {
      this.readyState = 3;
    }
  };

  try {
    const res = await peer.publishEvents(events, {
      relays: [openRelay, closedRelay],
      timeoutMs: 2000,
    });
    assert.deepEqual(res.okRelays.sort(), [closedRelay, openRelay].sort());
    assert.deepEqual(res.failedRelays, []);
    assert.equal(openSent.length, 2);
    // Only the disconnected relay opened 1 fallback WebSocket
    assert.deepEqual(fallbackCreated, [closedRelay]);
    assert.equal(fallbackSent.length, 2);
  } finally {
    globalThis.WebSocket = OrigWebSocket;
    peer.close();
  }
});
