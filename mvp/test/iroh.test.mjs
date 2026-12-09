/**
 * The iroh fast lane: routes only from signed LP offers, the same gift wraps as over Nostr, one run
 * per request id across both lanes, and (with P2PFIAT_IROH_LIVE=1) a real exchange over iroh's
 * public relays in which neither side shares an IP address.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomEvenKey } from "../src/crypto.mjs";
import { createSignedOfferEvent } from "../src/offerbook.mjs";
import { Nip17Peer as LpPeer } from "../src/nip17.mjs";
import { Nip17Peer as WebPeer, unwrapGift } from "../web/src/nip17.js";
import { verifyOfferEvent } from "../web/src/offerbook.js";
import {
  parseIrohRoute,
  rememberIrohRoute,
  irohRouteFor,
  irohDirectFor,
  forgetIrohRoutes,
  irohEnabled,
  isLowEndDevice,
} from "../web/src/iroh-transport.js";

const ID = "a".repeat(64);
const RELAY = "https://euc1-1.relay.n0.iroh.link./";

test("parseIrohRoute accepts only a 64-hex endpoint id and a plain https relay", () => {
  assert.deepEqual(parseIrohRoute({ endpointId: ID.toUpperCase(), relayUrl: RELAY }), { endpointId: ID, relayUrl: RELAY });
  assert.equal(parseIrohRoute({ endpointId: "abc", relayUrl: RELAY }), null);
  assert.equal(parseIrohRoute({ endpointId: ID, relayUrl: "http://relay.example/" }), null);
  assert.equal(parseIrohRoute({ endpointId: ID, relayUrl: "https://user:pw@relay.example/" }), null);
  assert.equal(parseIrohRoute({ endpointId: ID, relayUrl: "javascript:alert(1)" }), null);
  assert.equal(parseIrohRoute(null), null);
});

test("an older offer seen later does not replace a newer iroh route", () => {
  forgetIrohRoutes();
  const lp = "b".repeat(64);
  rememberIrohRoute(lp, { endpointId: ID, relayUrl: RELAY }, 200);
  rememberIrohRoute(lp, { endpointId: "c".repeat(64), relayUrl: RELAY }, 100);
  assert.equal(irohRouteFor(lp).endpointId, ID);
  rememberIrohRoute(lp, { endpointId: "d".repeat(64), relayUrl: RELAY }, 300);
  assert.equal(irohRouteFor(lp).endpointId, "d".repeat(64));
});

test("a signed LP offer carries its iroh route to the wallet; an offer without one adds none", () => {
  forgetIrohRoutes();
  const now = Math.floor(Date.now() / 1000);
  const base = { lpName: "LP", pair: "BTC-USD", currency: "USD", spotPrice: 60_000, spreadBps: 1, fundingRateBpsPerDay: 3, availableLiquiditySats: 1, termSecs: 86_400 };
  const withIroh = randomEvenKey();
  const ev = createSignedOfferEvent(withIroh, { ...base, iroh: { endpointId: ID, relayUrl: RELAY } }, { createdAt: now, ttlSecs: 300 });
  const offer = verifyOfferEvent(ev, now);
  assert.deepEqual(offer.iroh, { endpointId: ID, relayUrl: RELAY });
  assert.deepEqual(irohRouteFor(withIroh.pubHex), { endpointId: ID, relayUrl: RELAY });

  const without = randomEvenKey();
  const ev2 = createSignedOfferEvent(without, base, { createdAt: now, ttlSecs: 300 });
  assert.equal(verifyOfferEvent(ev2, now).iroh, null);
  assert.equal(irohRouteFor(without.pubHex), null);
  assert.equal(irohDirectFor(without.pubHex), null);
});

/** A wallet peer whose direct lane goes straight into the LP's handleDirectWrap (no network). */
function pair({ onRequest, exchange } = {}) {
  const lpKey = randomEvenKey();
  const userKey = randomEvenKey();
  const lp = new LpPeer(lpKey, [], { onRequest });
  const seen = [];
  const direct = {
    async exchange(bytes) {
      const wrap = JSON.parse(new TextDecoder().decode(bytes));
      seen.push(JSON.parse(unwrapGift(lpKey, wrap).content));
      if (exchange) return exchange(wrap);
      const reply = await lp.handleDirectWrap(wrap);
      return new TextEncoder().encode(JSON.stringify(reply));
    },
  };
  const user = new WebPeer(userKey, [], { directTransport: (pub) => (pub === lpKey.pubHex ? direct : null) });
  return { lp, lpKey, user, userKey, seen };
}

test("a request goes over the direct lane as a gift wrap and the reply comes back the same way", async () => {
  const calls = [];
  const { user, lpKey, userKey, seen } = pair({
    onRequest: async (method, params, sender) => {
      calls.push({ method, params, sender });
      return { pong: params.n };
    },
  });
  assert.deepEqual(await user.request(lpKey.pubHex, "health", { n: 7 }), { pong: 7 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].sender, userKey.pubHex, "the LP sees the user's Nostr key, as over Nostr");
  assert.equal(seen[0].type, "p2pfiat-rpc-req");
});

test("an error the LP returns over the direct lane is final, not retried over Nostr", async () => {
  const { user, lpKey } = pair({ onRequest: async () => { throw new Error("quote expired"); } });
  let nostrSends = 0;
  user._sendWrappedDetailed = () => { nostrSends++; throw new Error("no relays in test"); };
  await assert.rejects(user.request(lpKey.pubHex, "open", {}), /quote expired/);
  assert.equal(nostrSends, 0);
});

test("a failed direct lane falls back to Nostr with the same request id", async () => {
  const { user, lpKey, seen } = pair({
    onRequest: async () => ({}),
    exchange: async () => { throw new Error("relay down"); },
  });
  let nostrPayload = null;
  user._openCount = () => 1;
  user._sendWrappedDetailed = (_pub, content) => {
    nostrPayload = JSON.parse(content);
    throw new Error("stop here");
  };
  await assert.rejects(user.request(lpKey.pubHex, "open", { a: 1 }, 20_000), /stop here/);
  assert.equal(seen.length, 1);
  assert.equal(nostrPayload.reqId, seen[0].reqId);
  assert.equal(nostrPayload.method, "open");
});

test("a reply wrapped by another key is rejected", async () => {
  const intruder = randomEvenKey();
  const { user, lpKey, userKey } = pair({
    onRequest: async () => ({}),
    exchange: async (wrap) => {
      const req = JSON.parse(unwrapGift(lpKey, wrap).content);
      const { wrapGift } = await import("../web/src/nip17.js");
      const fake = wrapGift(intruder, userKey.pubHex, JSON.stringify({ type: "p2pfiat-rpc-res", reqId: req.reqId, ok: true, result: { evil: 1 } }));
      return new TextEncoder().encode(JSON.stringify(fake));
    },
  });
  user._openCount = () => 1;
  user._sendWrappedDetailed = () => { throw new Error("fell back"); };
  await assert.rejects(user.request(lpKey.pubHex, "health", {}), /fell back/);
});

test("the LP runs a request id once, whichever lane delivers it", async () => {
  let runs = 0;
  const lpKey = randomEvenKey();
  const userKey = randomEvenKey();
  const lp = new LpPeer(lpKey, [], { onRequest: async () => ({ n: ++runs }) });
  const { wrapGift } = await import("../web/src/nip17.js");
  const payload = JSON.stringify({ type: "p2pfiat-rpc-req", reqId: "r-1", method: "open", params: {} });
  const a = await lp.handleDirectWrap(wrapGift(userKey, lpKey.pubHex, payload));
  const b = await lp.handleDirectWrap(wrapGift(userKey, lpKey.pubHex, payload));
  assert.equal(runs, 1);
  assert.deepEqual(JSON.parse(unwrapGift(userKey, a).content), JSON.parse(unwrapGift(userKey, b).content));
  assert.equal(await lp.handleDirectWrap({ kind: 1059, content: "junk" }), null);
});

test("live: LP and wallet talk over iroh's public relay without sharing an IP", { skip: process.env.P2PFIAT_IROH_LIVE !== "1" }, async () => {
  const { startIrohServer, bindIroh } = await import("../src/iroh-lp.mjs");
  const lpKey = randomEvenKey();
  const userKey = randomEvenKey();
  const lp = new LpPeer(lpKey, [], { onRequest: async (m, p) => ({ echo: p.x }) });
  const server = await startIrohServer({ handleWrap: (w) => lp.handleDirectWrap(w) });
  const client = await bindIroh();
  try {
    const route = server.route();
    assert.ok(route?.relayUrl?.startsWith("https://"));
    assert.deepEqual(server.sharedIpAddrs(), []);
    assert.deepEqual(client.sharedIpAddrs(), []);
    const user = new WebPeer(userKey, [], {
      directTransport: () => ({ exchange: (bytes) => client.request(route.endpointId, route.relayUrl, bytes) }),
    });
    const times = [];
    for (let i = 0; i < 3; i++) {
      const t = Date.now();
      assert.deepEqual(await user.request(lpKey.pubHex, "health", { x: i }), { echo: i });
      times.push(Date.now() - t);
    }
    console.log(`iroh round trips: ${times.join(", ")} ms`);
  } finally {
    await client.close();
    await server.close();
  }
});

test("no direct lane until the endpoint is online, and none for a route that just failed", async () => {
  forgetIrohRoutes();
  const lp = "e".repeat(64);
  rememberIrohRoute(lp, { endpointId: ID, relayUrl: RELAY }, 1);
  let calls = 0;
  const endpoint = async () => {
    calls++;
    return { request: async () => { throw new Error("relay down"); } };
  };
  assert.equal(irohDirectFor(lp, { endpoint, ready: () => false }), null);
  const d = irohDirectFor(lp, { endpoint, ready: () => true });
  await assert.rejects(d.exchange(new Uint8Array(), 1_000), /relay down/);
  assert.equal(calls, 1);
  assert.equal(irohDirectFor(lp, { endpoint, ready: () => true }), null, "skipped for a while after a failure");
  assert.ok(irohDirectFor(lp, { endpoint, ready: () => true, now: Date.now() + 6 * 60_000 }), "tried again later");
});

test("iroh is on by default, off on a low-end device, and the user's choice wins", () => {
  const store = (v) => ({ getItem: () => v });
  const fast = { connection: { effectiveType: "4g" }, deviceMemory: 8 };
  assert.equal(isLowEndDevice(fast), false);
  assert.equal(isLowEndDevice({ connection: { saveData: true } }), true);
  assert.equal(isLowEndDevice({ connection: { effectiveType: "3g" } }), true);
  assert.equal(isLowEndDevice({ deviceMemory: 2 }), true);
  assert.equal(isLowEndDevice({}), false, "unknown (Safari, Firefox): no reason to switch it off");
  assert.equal(irohEnabled({ storage: store(null), nav: fast }), true);
  assert.equal(irohEnabled({ storage: store(null), nav: { deviceMemory: 1 } }), false);
  assert.equal(irohEnabled({ storage: store("1"), nav: { deviceMemory: 1 } }), true);
  assert.equal(irohEnabled({ storage: store("0"), nav: fast }), false);
});
