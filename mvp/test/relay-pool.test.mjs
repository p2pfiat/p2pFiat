/** Automatic relay top-up (`web/src/relay-pool.js`, used by the wallet and the LP). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { BACKUP_RELAYS, MIN_WORKING_RELAYS, createRelayPool } from "../web/src/relay-pool.js";
import {
  DEFAULT_RELAYS,
  DROPPED_RELAYS,
  LEGACY_RELAYS,
  LocalOrderBook,
  savedRelayList,
} from "../web/src/offerbook.js";
import { DEFAULT_RELAYS as LP_DEFAULT_RELAYS } from "../src/offerbook.mjs";
import { Nip17Peer } from "../src/nip17.mjs";

const conf = ["wss://a", "wss://b", "wss://c", "wss://d", "wss://e"];
const backups = ["wss://x", "wss://y", "wss://z"];
const pool = (extra = {}) => createRelayPool({ configured: conf, backups, retryMs: 1_000, ...extra });

test("no backups while enough relays work", () => {
  const p = pool();
  for (const u of conf) p.report(u, true);
  assert.deepEqual(p.topUp(0), { added: [], removed: [] });
  assert.deepEqual(p.urls(), conf);
});

test("adds exactly as many as are missing, in the fixed order", () => {
  const p = pool();
  for (const u of conf) p.report(u, u !== "wss://a" && u !== "wss://b");
  assert.deepEqual(p.topUp(0).added, ["wss://x", "wss://y"]);
  assert.deepEqual(p.topUp(1).added, [], "backups not answered yet count as pending");
  assert.deepEqual(p.workingBackups(), []);
  p.report("wss://x", true);
  p.report("wss://y", true);
  assert.equal(p.workingCount(), 5);
  assert.deepEqual(p.workingBackups(), ["wss://x", "wss://y"]);
});

test("a failing backup is replaced and retried later", () => {
  const p = pool();
  for (const u of conf) p.report(u, u !== "wss://a");
  assert.deepEqual(p.topUp(0).added, ["wss://x"]);
  p.report("wss://x", false);
  assert.deepEqual(p.topUp(10), { added: ["wss://y"], removed: ["wss://x"] });
  p.report("wss://y", false);
  assert.deepEqual(p.topUp(20), { added: ["wss://z"], removed: ["wss://y"] });
  p.report("wss://z", false);
  assert.deepEqual(p.topUp(30), { added: [], removed: ["wss://z"] }, "none left yet");
  assert.deepEqual(p.topUp(1_010).added, ["wss://x"], "retried after retryMs");
});

test("a working backup stays when a configured relay comes back", () => {
  const p = pool();
  for (const u of conf) p.report(u, u !== "wss://a");
  p.topUp(0);
  p.report("wss://x", true);
  p.report("wss://a", true);
  assert.deepEqual(p.topUp(10), { added: [], removed: [] });
  assert.ok(p.urls().includes("wss://x"));
});

test("a short own list is filled up, without duplicates", () => {
  const p = pool({ configured: ["wss://x/", "wss://a"] });
  p.report("wss://x", true);
  p.report("wss://a", true);
  assert.deepEqual(p.topUp(0).added, ["wss://y", "wss://z"]);
  assert.deepEqual(p.urls(), ["wss://x", "wss://a", "wss://y", "wss://z"]);
});

test("the shipped backups are distinct secure relays, enough of them beyond the defaults", () => {
  assert.equal(MIN_WORKING_RELAYS, 5);
  assert.equal(new Set(BACKUP_RELAYS).size, BACKUP_RELAYS.length);
  for (const u of BACKUP_RELAYS) {
    assert.match(u, /^wss:\/\/[a-z0-9.-]+$/);
  }
  // A backup may also be a default (for people with their own list), but is never added twice.
  const p = createRelayPool({ configured: DEFAULT_RELAYS });
  for (const u of DEFAULT_RELAYS) p.report(u, false);
  const { added } = p.topUp(0);
  assert.equal(added.length, MIN_WORKING_RELAYS);
  for (const u of added) assert.ok(!DEFAULT_RELAYS.includes(u), u);
});

test("the wallet and the LP have the same default relays, without dropped ones", () => {
  assert.deepEqual(DEFAULT_RELAYS, LP_DEFAULT_RELAYS);
  assert.equal(new Set(DEFAULT_RELAYS).size, 5);
  for (const u of [...DROPPED_RELAYS, ...LEGACY_RELAYS]) assert.ok(!DEFAULT_RELAYS.includes(u), u);
});

test("a saved list with a dropped or retired relay is upgraded, keeping the user's own", () => {
  assert.deepEqual(savedRelayList(null), DEFAULT_RELAYS);
  assert.deepEqual(savedRelayList("not a url"), DEFAULT_RELAYS);
  const oldDefaults =
    "wss://relay.primal.net,wss://relay.snort.social,wss://relay.noswhere.com,wss://relay.satlantis.io,wss://relay.nostr.net";
  assert.deepEqual(savedRelayList(oldDefaults), DEFAULT_RELAYS);
  assert.deepEqual(savedRelayList("wss://relay.noswhere.com, wss://mine.example"), [
    ...DEFAULT_RELAYS,
    "wss://mine.example",
  ]);
  assert.deepEqual(savedRelayList("wss://nos.lol"), DEFAULT_RELAYS);
  assert.deepEqual(savedRelayList("wss://mine.example,ws://localhost:7777"), [
    "wss://mine.example",
    "ws://localhost:7777",
  ], "an own list is left alone");
});

// A stand-in for WebSocket: opens and answers EOSE, or fails, by URL.
function fakeSockets(dead) {
  const opened = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      opened.push(url);
      setTimeout(() => {
        if (dead.has(url)) {
          this.readyState = 3;
          this.onerror?.();
          this.onclose?.();
        } else {
          this.readyState = 1;
          this.onopen?.();
        }
      }, 1);
    }
    send(raw) {
      const f = JSON.parse(raw);
      if (f[0] === "REQ") setTimeout(() => this.onmessage?.({ data: JSON.stringify(["EOSE", f[1]]) }), 1);
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
  }
  return { FakeWS, opened };
}
// wait for a state, not for a fixed time: timers run late on a busy machine
async function until(cond) {
  for (let i = 0; i < 500 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
}

test("order book: relays can be added and removed while subscribed", async () => {
  const { FakeWS, opened } = fakeSockets(new Set(["wss://dead"]));
  const real = globalThis.WebSocket;
  globalThis.WebSocket = FakeWS;
  let last = {};
  const sub = new LocalOrderBook().subscribeRelays(["wss://one", "wss://dead"], { onStatus: (s) => (last = s) });
  try {
    await until(() => last["wss://one"] === "live" && last["wss://dead"] === "error");
    assert.deepEqual(last, { "wss://one": "live", "wss://dead": "error" });
    sub.addRelays(["wss://two", "wss://one"]);
    await until(() => last["wss://two"] === "live");
    assert.equal(last["wss://two"], "live");
    assert.equal(opened.filter((u) => u === "wss://one").length, 1, "not connected twice");
    sub.removeRelays(["wss://two"]);
    await until(() => !("wss://two" in last));
    assert.deepEqual(Object.keys(last), ["wss://one", "wss://dead"], "a removed relay is gone from the status");
  } finally {
    sub.close();
    globalThis.WebSocket = real;
  }
});

test("LP peer: a backup can be added while listening", async () => {
  const { FakeWS } = fakeSockets(new Set());
  const real = globalThis.WebSocket;
  globalThis.WebSocket = FakeWS;
  const peer = new Nip17Peer({ pubHex: "00" }, ["wss://one"]);
  try {
    assert.equal(await peer.connect(500), 1);
    await peer.ensureRelays(["wss://two", "wss://one", "http://no"]);
    assert.deepEqual(peer.getConnectedRelays(), ["wss://one", "wss://two"]);
    await peer.ensureRelays(["wss://two"]);
    assert.deepEqual(peer.relays, ["wss://one", "wss://two"]);
  } finally {
    peer.close();
    globalThis.WebSocket = real;
  }
});
