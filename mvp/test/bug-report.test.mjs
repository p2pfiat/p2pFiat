import { test } from "node:test";
import assert from "node:assert/strict";
import {
  scrubText,
  bugFingerprint,
  createBugReporter,
  fitReport,
  sendBugReportNostr,
  MAX_REPORT_BYTES,
  BUG_REPORT_TAG,
} from "../web/src/bug-report.js";
import { wrapGift, unwrapGift, randomEvenKey } from "../web/src/nip17.js";

test("scrubText removes secrets and shortens identifiers", () => {
  const nsec = "nsec1" + "q".repeat(58);
  const seed = "abandon ability able about above absent absorb abstract absurd abuse access accident";
  const txid = "a".repeat(64);
  const addr = "tark1" + "q".repeat(60);
  const out = scrubText(`key ${nsec} seed ${seed} tx ${txid} to ${addr}`);
  assert.ok(!out.includes(nsec));
  assert.ok(!out.includes("abandon ability"));
  assert.ok(out.includes("[nsec]"));
  assert.ok(out.includes("[words]"));
  assert.ok(out.includes("aaaaaaaa…") && !out.includes(txid));
  assert.ok(out.includes("tark1qqqqqq…") && !out.includes(addr));
  assert.ok(scrubText("x".repeat(5000)).length <= 2001);
});

test("fingerprint ignores numbers and ids but not the message shape", () => {
  const a = bugFingerprint("caught", "Quote error (LP 1): spot 91234 from aaaaaaaabbbbbbbbccccccccdddddddd");
  const b = bugFingerprint("caught", "Quote error (LP 2): spot 88000 from 1111111122222222333333334444444");
  const c = bugFingerprint("caught", "Renew failed: relay down");
  assert.equal(a, b);
  assert.notEqual(a, c);
});

test("reporter de-duplicates per bug and rate limits per hour", async () => {
  let t = 1_000_000;
  const sent = [];
  const r = createBugReporter({ send: async (rep) => sent.push(rep), now: () => t, maxPerHour: 3 });
  r.log("log", "opened app");
  assert.ok(await r.capture("caught", new Error("boom 1"), "x"));
  assert.equal(await r.capture("caught", new Error("boom 2"), "x"), null, "same bug, other number");
  await r.capture("caught", new Error("other a"));
  await r.capture("caught", new Error("other b"));
  assert.equal(await r.capture("caught", new Error("other c")), null, "over the hourly limit");
  assert.equal(sent.length, 3);
  assert.equal(sent[0].t, BUG_REPORT_TAG);
  assert.ok(sent[0].logs.some((l) => l.includes("opened app")));
  t += 3_600_001;
  assert.ok(await r.capture("caught", new Error("other c")));
});

test("disabled reporter sends nothing; manual report always sends with the note", async () => {
  const sent = [];
  const r = createBugReporter({ send: async (rep) => sent.push(rep), isEnabled: () => false });
  assert.equal(await r.capture("caught", new Error("x")), null);
  assert.equal(sent.length, 0);
  const rep = await r.reportManual("Open button does nothing nsec1" + "q".repeat(58));
  assert.equal(rep.kind, "manual");
  assert.ok(rep.note.startsWith("Open button does nothing") && rep.note.includes("[nsec]"));
});

test("a failed send lets the same bug be tried again", async () => {
  let fail = true;
  const r = createBugReporter({
    send: async () => {
      if (fail) throw new Error("no relay");
    },
  });
  assert.equal(await r.capture("caught", new Error("x")), null);
  fail = false;
  assert.ok(await r.capture("caught", new Error("x")));
});

test("fitReport keeps reports under the size cap", () => {
  const big = { t: BUG_REPORT_TAG, message: "m", stack: "s".repeat(3000), logs: Array(200).fill("l".repeat(300)) };
  const fitted = fitReport(big);
  assert.ok(new TextEncoder().encode(JSON.stringify(fitted)).length <= MAX_REPORT_BYTES);
});

test("report is gift-wrapped to the inbox and readable only with its key", async () => {
  const inbox = randomEvenKey();
  let published;
  const report = { t: BUG_REPORT_TAG, v: 1, kind: "caught", message: "boom", fp: "abc" };
  await sendBugReportNostr(report, inbox.pubHex, ["wss://example"], {
    wrapGift,
    randomEvenKey,
    publish: async (ev) => {
      published = ev;
      return { accepted: 1, total: 1 };
    },
  });
  assert.equal(published.kind, 1059);
  assert.ok(!published.content.includes("boom"));
  const { content } = unwrapGift(inbox, published);
  assert.deepEqual(JSON.parse(content), report);
  await assert.rejects(
    sendBugReportNostr(report, "", [], { wrapGift, randomEvenKey, publish: async () => ({ accepted: 1 }) }),
    /No bug-report npub/,
  );
});
