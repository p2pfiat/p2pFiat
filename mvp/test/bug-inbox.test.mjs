import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBugInbox, loadOrCreateBugKey, parseReport, MAX_GROUPS, ingestReport, FIRST_FETCH_SECS, FETCH_OVERLAP_SECS } from "../src/bug-inbox.mjs";
import { wrapGift, randomEvenKey } from "../web/src/nip17.js";
import { buildOverview } from "../src/lp-overview.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "bug-inbox-"));
const report = (over = {}) => ({ t: "p2pfiat-bug-report", v: 1, kind: "caught", fp: "0123456789abcdef", message: "boom", build: "abc1234", network: "mutinynet", at: 1_000, logs: ["a"], ...over });

test("inbox key is made once, owner-only, and reused", () => {
  const dir = tmp();
  const file = path.join(dir, "k.json");
  const a = loadOrCreateBugKey(file);
  const b = loadOrCreateBugKey(file);
  assert.equal(a.pubHex, b.pubHex);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("poll unwraps, groups by bug, skips duplicates and foreign messages, and persists", async () => {
  const dir = tmp();
  const key = loadOrCreateBugKey(path.join(dir, "k.json"));
  const wraps = [
    wrapGift(randomEvenKey(), key.pubHex, JSON.stringify(report({ at: 1_000 }))),
    wrapGift(randomEvenKey(), key.pubHex, JSON.stringify(report({ at: 2_000, build: "def5678", message: "boom 2" }))),
    wrapGift(randomEvenKey(), key.pubHex, JSON.stringify(report({ fp: "fedcba9876543210", message: "other" }))),
    wrapGift(randomEvenKey(), key.pubHex, JSON.stringify(report({ kind: "manual", note: "Open does nothing" }))),
    wrapGift(randomEvenKey(), key.pubHex, JSON.stringify({ hello: "not a report" })),
    wrapGift(randomEvenKey(), randomEvenKey().pubHex, JSON.stringify(report())), // not for us
  ];
  let now = 10_000;
  const sinces = [];
  const fetch = async (pub, relays, since) => {
    assert.equal(pub, key.pubHex);
    sinces.push(since);
    return [...wraps, wraps[0]];
  };
  const file = path.join(dir, "bug-reports.json");
  const inbox = createBugInbox({ key, relays: ["wss://x"], file, now: () => now, fetch });
  assert.deepEqual(await inbox.poll(), { added: 4 });
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600, "reports are owner-only");
  const snap = inbox.snapshot();
  assert.ok(snap.npub.startsWith("npub1"));
  assert.equal(snap.groups.length, 2);
  const g = snap.groups.find((x) => x.fp === "0123456789abcdef");
  assert.equal(g.count, 2);
  assert.equal(g.message, "boom 2");
  assert.deepEqual(g.builds, ["abc1234", "def5678"]);
  assert.equal(snap.manual.length, 1);
  assert.equal(snap.manual[0].note, "Open does nothing");
  assert.equal(snap.total, 3);

  now = 20_000;
  assert.deepEqual(await inbox.poll(), { added: 0 }, "already seen");
  assert.deepEqual(sinces, [10_000 - FIRST_FETCH_SECS, 10_000 - FETCH_OVERLAP_SECS]);

  const again = createBugInbox({ key, relays: [], file, fetch: async () => [] });
  assert.equal(again.snapshot().groups.length, 2, "state survives a restart");
  again.dismiss({ fp: "fedcba9876543210" });
  assert.equal(again.snapshot().groups.length, 1);
  assert.throws(() => again.dismiss({ fp: "nope" }), /unknown/);
});

test("parseReport rejects non-reports and cuts fields to size", () => {
  assert.equal(parseReport("not json"), null);
  assert.equal(parseReport(JSON.stringify({ t: "other" })), null);
  assert.equal(parseReport(JSON.stringify(report({ fp: "../../etc" }))), null);
  const r = parseReport(JSON.stringify(report({ message: "m".repeat(5_000), logs: Array(200).fill("l") })));
  assert.equal(r.message.length, 600);
  assert.equal(r.logs.length, 50);
});

test("groups are capped, oldest dropped first", () => {
  const state = {};
  for (let i = 0; i < MAX_GROUPS + 5; i++) {
    ingestReport(state, parseReport(JSON.stringify(report({ fp: i.toString(16).padStart(16, "0"), at: i + 1 }))), 1e9);
  }
  assert.equal(Object.keys(state.groups).length, MAX_GROUPS);
  assert.ok(!state.groups["0000000000000000"]);
});

test("overview carries the bug reports", () => {
  const o = buildOverview({ lp: {}, list: { positions: [] }, positions: {}, bugReports: { npub: "npub1x", groups: [] } });
  assert.equal(o.bugReports.npub, "npub1x");
});
