import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createTrafficLedger, dayOf, KEEP_DAYS } from "../src/traffic-ledger.mjs";
import { createNetMonitor } from "../src/net-monitor.mjs";

const DEC19 = 1797638400; // 2026-12-19 00:00 UTC
const JAN1 = 1798761600; // 2027-01-01 00:00 UTC
const MB = 1048576;

function memLedger(extra = {}) {
  const files = {};
  const ledger = createTrafficLedger({
    file: "t.json",
    readFile: (f) => {
      if (!(f in files)) throw new Error("ENOENT");
      return files[f];
    },
    writeFile: (f, text) => {
      files[f] = text;
    },
    ...extra,
  });
  return { ledger, files };
}

test("days are UTC dates", () => {
  assert.equal(dayOf(0), "1970-01-01");
  assert.equal(dayOf(1797689400), "2026-12-19");
  assert.equal(dayOf(JAN1 - 1), "2026-12-31");
  assert.equal(dayOf(JAN1), "2027-01-01");
});

test("adds what moved per day, and survives a restart", () => {
  const { ledger } = memLedger();
  ledger.record({ rx: 100 * MB, tx: 10 * MB }, DEC19 + 60);
  ledger.record({ rx: 250 * MB, tx: 30 * MB }, DEC19 + 120);
  assert.deepEqual(ledger.summary(DEC19).today, { rx: 250, tx: 30 });
  // a new container: its counters start again
  ledger.record({ rx: 40 * MB, tx: 4 * MB }, DEC19 + 180);
  assert.deepEqual(ledger.summary(DEC19).today, { rx: 290, tx: 34 });
  ledger.record({ rx: 140 * MB, tx: 14 * MB }, DEC19 + 86400 + 5);
  const next = ledger.summary(DEC19 + 86400);
  assert.deepEqual(next.today, { rx: 100, tx: 10 });
  assert.deepEqual(next.month, { name: "2026-12", rx: 390, tx: 44 });
  assert.deepEqual(next.last30Days, { rx: 390, tx: 44 });
  ledger.record({ rx: 150 * MB, tx: 15 * MB }, JAN1);
  const jan = ledger.summary(JAN1);
  assert.deepEqual(jan.month, { name: "2027-01", rx: 10, tx: 1 });
  assert.equal(jan.last30Days.rx, 400);
  assert.deepEqual(jan.days.map((d) => d.day), ["2026-12-19", "2026-12-20", "2027-01-01"]);
});

test("keeps a bounded number of days", () => {
  const { ledger, files } = memLedger({ keepDays: 5 });
  for (let i = 0; i < 9; i++) ledger.record({ rx: i, tx: i }, i * 86400);
  assert.equal(Object.keys(JSON.parse(files["t.json"]).days).length, 5);
  assert.ok(KEEP_DAYS >= 365);
});

test("the file survives a restart of the LP, in the watchtower's format", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "traffic-"));
  const file = path.join(dir, "traffic.json");
  createTrafficLedger({ file }).record({ rx: 5 * MB, tx: 6 * MB }, DEC19);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual(saved, { days: { "2026-12-19": { rx: 5 * MB, tx: 6 * MB } }, last: { rx: 5 * MB, tx: 6 * MB } });
  const again = createTrafficLedger({ file });
  again.record({ rx: 7 * MB, tx: 6 * MB }, DEC19 + 60);
  assert.deepEqual(again.summary(DEC19).today, { rx: 7, tx: 6 });
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a write error is reported, not thrown", () => {
  const { ledger } = memLedger({
    writeFile: () => {
      throw new Error("disk full");
    },
  });
  ledger.record({ rx: 1, tx: 1 }, DEC19);
  assert.equal(ledger.summary(DEC19).lastError, "disk full");
});

test("the net monitor feeds the ledger with the LP's own counters", () => {
  const { ledger } = memLedger();
  let rx = 0;
  const dev = () => `h1\nh2\n  lo: 999 0 0 0 0 0 0 0 999 0 0 0 0 0 0 0\n  eth0: ${rx} 0 0 0 0 0 0 0 ${rx / 2} 0 0 0 0 0 0 0\n`;
  let t = DEC19;
  const mon = createNetMonitor({ readSelf: dev, ledger, nowSecs: () => t });
  rx = 2 * MB;
  mon.sample();
  t += 60;
  rx = 6 * MB;
  mon.sample();
  const snap = mon.snapshot();
  assert.deepEqual(snap.lpDays.today, { rx: 6, tx: 3 });
});
