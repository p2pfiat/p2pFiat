import test from "node:test";
import assert from "node:assert/strict";
import { createOracleWatch, fetchNewestByAuthor, ORACLE_SILENT_SECS } from "../src/oracle-watch.mjs";

const A = "a".repeat(64);
const B = "b".repeat(64);
const C = "c".repeat(64);
const oracles = [
  { name: "Nostracle-1", pubkey: A },
  { name: "Nostracle-2", pubkey: B },
  { name: "Nostracle-3", pubkey: C },
];
const quietLog = () => {
  const lines = [];
  return { lines, log: (s) => lines.push(s), warn: (s) => lines.push(s) };
};

test("oracle watch: nothing is silent before the first check", () => {
  const w = createOracleWatch({ oracles, threshold: 2, fetchNewest: async () => new Map(), nowSecs: () => 1000 });
  const st = w.status();
  assert.equal(st.checkedAt, null);
  assert.equal(st.quorumMissing, false);
  assert.ok(st.oracles.every((o) => !o.silent));
});

test("oracle watch: all three silent (the 17-19 Dec outage) is reported once, and the return too", async () => {
  let now = 2_000_000;
  let newest = new Map();
  const log = quietLog();
  const w = createOracleWatch({ oracles, threshold: 2, fetchNewest: async () => newest, nowSecs: () => now, log });

  let st = await w.check();
  assert.equal(st.live, 0);
  assert.equal(st.quorumMissing, true);
  assert.ok(st.oracles.every((o) => o.silent && o.lastSeenAt === null));
  const after1 = log.lines.length;
  assert.ok(log.lines.some((l) => /only 0 of 3 oracles publish prices \(2 needed\)/.test(l)));

  now += 600;
  await w.check(); // still silent: no new lines
  assert.equal(log.lines.length, after1);

  now += 600;
  newest = new Map([[A, now - 30], [B, now - 60]]);
  st = await w.check();
  assert.equal(st.live, 2);
  assert.equal(st.quorumMissing, false);
  assert.deepEqual(st.oracles.map((o) => o.silent), [false, false, true]);
  assert.ok(log.lines.some((l) => /enough oracles publish prices again \(2 of 3\)/.test(l)));
  assert.ok(log.lines.some((l) => /Nostracle-1 publishes prices again/.test(l)));
});

test("oracle watch: an oracle goes silent once its newest price is older than the limit", async () => {
  let now = 3_000_000;
  const at = now;
  const w = createOracleWatch({ oracles, threshold: 2, fetchNewest: async () => new Map([[A, at], [B, at], [C, at]]), nowSecs: () => now, log: quietLog() });
  assert.equal((await w.check()).live, 3);
  now = at + ORACLE_SILENT_SECS; // exactly at the limit: still live
  assert.equal(w.status().live, 3);
  now += 1;
  const st = w.status();
  assert.equal(st.live, 0);
  assert.equal(st.quorumMissing, true);
  // the time it was last seen is kept, also when a later read finds nothing in its window
  assert.ok(st.oracles.every((o) => o.lastSeenAt === at));
});

test("oracle watch: a failed read keeps the last answer and does not count as silence", async () => {
  let fail = false;
  const w = createOracleWatch({
    oracles,
    threshold: 2,
    fetchNewest: async () => {
      if (fail) throw new Error("relays down");
      return new Map([[A, 100], [B, 100], [C, 100]]);
    },
    nowSecs: () => 200,
    log: quietLog(),
  });
  await w.check();
  fail = true;
  const st = await w.check();
  assert.equal(st.lastError, "relays down");
  assert.equal(st.live, 3);
  assert.equal(st.checkedAt, 200);
});

test("fetchNewestByAuthor: newest attestation per oracle across relays, others ignored", async () => {
  const stored = {
    r1: [
      { kind: 89, pubkey: A, created_at: 500 },
      { kind: 89, pubkey: A, created_at: 700 },
      { kind: 88, pubkey: B, created_at: 900 }, // an announcement, not a price
      { kind: 89, pubkey: "d".repeat(64), created_at: 950 }, // not one of ours
    ],
    r2: [{ kind: 89, pubkey: B.toUpperCase(), created_at: 650 }, { kind: 89, pubkey: A, created_at: 600 }],
  };
  const sent = [];
  class FakeWs {
    constructor(url) {
      this.url = url;
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) {
      const [, sub, filter] = JSON.parse(raw);
      sent.push(filter);
      setTimeout(() => {
        for (const ev of stored[this.url]) this.onmessage?.({ data: JSON.stringify(["EVENT", sub, ev]) });
        this.onmessage?.({ data: JSON.stringify(["EOSE", sub]) });
      }, 0);
    }
    close() {}
  }
  const got = await fetchNewestByAuthor({ relays: ["r1", "r2"], authors: [A, B], since: 10, WebSocketImpl: FakeWs, timeoutMs: 1000, nowSecs: () => 1000 });
  assert.deepEqual(Object.fromEntries(got), { [A]: 700, [B]: 650 });
  assert.deepEqual(sent[0].kinds, [89]);
  assert.equal(sent[0].since, 10);
});

test("fetchNewestByAuthor: throws when no relay answers so oracle watch keeps last status", async () => {
  class DeadWs {
    constructor() {
      setTimeout(() => this.onerror?.(), 0);
    }
    send() {}
    close() {}
  }
  await assert.rejects(
    () => fetchNewestByAuthor({ relays: ["r1", "r2"], authors: [A], since: 10, WebSocketImpl: DeadWs, timeoutMs: 100 }),
    /no relay answered/
  );
  const log = quietLog();
  const w = createOracleWatch({
    oracles,
    threshold: 2,
    fetchNewest: (authors, since) => fetchNewestByAuthor({ relays: ["r1"], authors, since, WebSocketImpl: DeadWs, timeoutMs: 100 }),
    nowSecs: () => 2000,
    log,
  });
  const st = await w.check();
  assert.equal(st.lastError, "no relay answered");
  assert.equal(st.checkedAt, null);
  assert.equal(st.quorumMissing, false);
});

test("fetchNewestByAuthor: ignores created_at more than 300s in the future", async () => {
  const now = 1000;
  const events = [
    { kind: 89, pubkey: A, created_at: now + 301 }, // rogue future timestamp: ignored
    { kind: 89, pubkey: A, created_at: now + 300 }, // right at the boundary: accepted
    { kind: 89, pubkey: B, created_at: now + 99999 }, // far future: ignored
  ];
  class FakeWs {
    constructor() {
      setTimeout(() => this.onopen?.(), 0);
    }
    send(raw) {
      const [, sub] = JSON.parse(raw);
      setTimeout(() => {
        for (const ev of events) this.onmessage?.({ data: JSON.stringify(["EVENT", sub, ev]) });
        this.onmessage?.({ data: JSON.stringify(["EOSE", sub]) });
      }, 0);
    }
    close() {}
  }
  const got = await fetchNewestByAuthor({ relays: ["r1"], authors: [A, B], since: 0, nowSecs: () => now, WebSocketImpl: FakeWs, timeoutMs: 1000 });
  assert.deepEqual(Object.fromEntries(got), { [A]: now + 300 });
});
