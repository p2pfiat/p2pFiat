import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchBlindExitRequestsByCoin, COINS_PER_REQ } from "../src/dispute-record.mjs";
import { createBlindExitWatcher } from "../src/lp-blind-watch.mjs";

const coin = (n) => `${String(n).padStart(64, "0")}:0`;
const AUTHOR = "a".repeat(64);

/** A relay with `events` ({ id, coin }) that answers as `answer(filter, id, hits)` says. */
function fakeRelays(relays) {
  const seen = { connections: 0, reqs: [], open: new Set() };
  const real = globalThis.WebSocket;
  globalThis.WebSocket = class {
    constructor(url) {
      seen.connections++;
      this.relay = relays[url];
      if (this.relay.dead) setTimeout(() => this.onerror?.(new Error("dead")), 0);
      else setTimeout(() => this.onopen?.(), 0);
    }
    send(text) {
      const [type, id, filter] = JSON.parse(text);
      if (type === "CLOSE") seen.open.delete(id);
      if (type !== "REQ") return;
      seen.reqs.push({ id, coins: filter["#x"].length });
      seen.open.add(id);
      const say = (...m) => setTimeout(() => this.onmessage?.({ data: JSON.stringify(m) }), this.relay.delay || 0);
      const refusal = this.relay.refuse?.(filter, id);
      if (refusal?.[0] === "CLOSED") seen.open.delete(id);
      if (refusal) return say(...refusal);
      if (this.relay.silent) return;
      const cap = Math.min(filter.limit, this.relay.cap ?? Infinity);
      const hits = this.relay.events.filter((e) => filter["#x"].includes(e.coin)).slice(0, cap);
      for (const e of hits) say("EVENT", id, { id: e.id, tags: [["x", e.coin.toUpperCase()]] });
      say("EOSE", id);
    }
    close() {}
  };
  return { seen, restore: () => void (globalThis.WebSocket = real) };
}

async function ask(relays, coins, timeoutMs = 2_000) {
  const { seen, restore } = fakeRelays(relays);
  try {
    const res = await fetchBlindExitRequestsByCoin(coins, Object.keys(relays), [AUTHOR], timeoutMs);
    return { seen, ids: Object.fromEntries([...res].map(([c, evs]) => [c, evs.map((e) => e.id).sort()]).filter(([, l]) => l.length)), size: res.size };
  } finally {
    restore();
  }
}

const COINS = Array.from({ length: 45 }, (_, i) => coin(i));

test("many coins take one connection per relay, and each gets its own records", async () => {
  const { seen, ids, size } = await ask(
    {
      "wss://one": { events: [{ id: "e1", coin: coin(3) }, { id: "e2", coin: coin(44) }] },
      "wss://two": { events: [{ id: "e1", coin: coin(3) }, { id: "e3", coin: coin(3) }] },
      "wss://dead": { dead: true, events: [] },
    },
    COINS
  );
  assert.equal(seen.connections, 3);
  assert.equal(seen.reqs.length, 2 * Math.ceil(COINS.length / COINS_PER_REQ));
  assert.deepEqual(ids, { [coin(3)]: ["e1", "e3"], [coin(44)]: ["e2"] });
  assert.equal(size, COINS.length, "a coin without records has an empty list");
});

test("a relay that takes only a few coins per question still answers for all", async () => {
  const events = COINS.map((c, i) => ({ id: `e${i}`, coin: c }));
  for (const refuse of [
    (f, id) => f["#x"].length > 3 && ["CLOSED", id, "invalid: too many tag values"],
    (f) => f["#x"].length > 3 && ["NOTICE", "ERROR: filter too large"],
  ]) {
    const { seen, ids } = await ask({ "wss://strict": { events, refuse } }, COINS);
    assert.equal(seen.connections, 1);
    assert.equal(Object.keys(ids).length, COINS.length);
    assert.equal(seen.open.size, 0, "no question is left open on the relay");
  }
});

test("a relay that is slow but keeps answering gets through its whole list", async () => {
  // three questions of 150 ms each, with at most 300 ms of silence
  const events = COINS.map((c, i) => ({ id: `e${i}`, coin: c }));
  const { ids } = await ask({ "wss://slow": { events, delay: 150 } }, COINS, 300);
  assert.equal(Object.keys(ids).length, COINS.length);
});

test("an answer that may be cut off is asked again in parts", async () => {
  // 20 coins with 9 records each, on a relay that never sends more than 100
  const events = COINS.slice(0, 20).flatMap((c, i) => Array.from({ length: 9 }, (_, k) => ({ id: `e${i}-${k}`, coin: c })));
  const { ids } = await ask({ "wss://capped": { events, cap: 100 } }, COINS.slice(0, 20));
  assert.deepEqual(Object.values(ids).map((l) => l.length), Array(20).fill(9));
});

test("a silent or limiting relay does not hold up the others for longer than the timeout", async () => {
  const events = [{ id: "e1", coin: coin(1) }];
  const t = Date.now();
  const { seen, ids } = await ask(
    {
      "wss://ok": { events },
      "wss://silent": { events, silent: true },
      "wss://limits": { events, refuse: (f, id) => ["CLOSED", id, "rate-limited: slow down"] },
      "wss://limits2": { events, refuse: () => ["NOTICE", "ERROR: Rate limited, slow down"] },
    },
    COINS,
    300
  );
  assert.ok(Date.now() - t < 1_500);
  assert.deepEqual(ids, { [coin(1)]: ["e1"] });
  assert.equal(seen.reqs.length, 3 + 1 + 1 + 1, "no more questions to the relays that limit");
});

test("one round of the watcher asks for all open positions at once", async () => {
  const pos = (n, status = "open") => ({
    positionId: `p${n}`,
    status,
    disputeManifest: { manifest_version: 7 },
    oracleQuorum: { threshold: 2, oracles: [{ pubkey: AUTHOR }] },
    vtxoTxid: String(n).padStart(64, "0"),
    vtxoVout: 0,
  });
  const positions = Object.fromEntries([pos(1), pos(2), pos(3, "closed"), pos(4)].map((p) => [p.positionId, p]));
  const asked = [];
  const base = {
    store: { read: () => ({ positions }), update: (fn) => fn({ positions }) },
    relays: ["wss://one"],
    lpKey: { pubHex: "c".repeat(64) },
    serverXOnly: new Uint8Array(32),
    requestDisputeSig: async () => ({}),
    log: { log() {}, warn() {} },
  };
  const single = async () => assert.fail("not asked per position");
  const watcher = createBlindExitWatcher({
    ...base,
    fetchExitRequests: single,
    fetchExitRequestsByCoin: async (coins, relays, authors) => {
      asked.push({ coins, authors: [...new Set(authors)] });
      return new Map(coins.map((c) => [c, []]));
    },
  });
  await watcher.tick();
  assert.deepEqual(asked, [{ coins: [coin(1), coin(2), coin(4)], authors: [AUTHOR] }]);
  // with more coins than fit in one question, each round starts with others
  for (let n = 10; n < 40; n++) positions[`p${n}`] = pos(n);
  asked.length = 0;
  for (let i = 0; i < 3; i++) await watcher.tick();
  assert.equal(new Set(asked.map((a) => a.coins[0])).size, 3);
  for (const a of asked) assert.equal(new Set(a.coins).size, 33, "and still asks about all");
  // the relays do not answer at all: no error, and the next round asks again
  const failing = createBlindExitWatcher({
    ...base,
    fetchExitRequests: single,
    fetchExitRequestsByCoin: async () => {
      throw new Error("offline");
    },
  });
  await failing.tick();
  assert.equal(failing.retryState("p1"), null);
});
