// The refund as the last way out: it must work with everything else gone, and only then be used.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CSVMultisigTapscript } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import { randomEvenKey } from "../src/crypto.mjs";
import { computeEventId } from "../src/offerbook.mjs";
import { oraclesAnswering } from "../web/src/nostracle-client.js";
import { checkpointDelayOf, exitOnlyUntilArkade, loadArkInfo, saveArkInfo } from "../src/lp-exit-only.mjs";
import { askLp } from "../src/lp-admin-channel.mjs";

const NOW = 1_796_000_000;

function price(key, at, forge = false) {
  const ev = { pubkey: key.pubHex, created_at: at, kind: 89, tags: [], content: base64.encode(new Uint8Array(8)) };
  ev.id = computeEventId(ev);
  return { ...ev, sig: forge ? "11".repeat(64) : hex.encode(schnorr.sign(hex.decode(ev.id), hex.decode(key.privHex))) };
}

test("an oracle works when it signed a price in the last hours; silence and forgeries do not count", async () => {
  const [a, b, c, d] = Array.from({ length: 4 }, randomEvenKey);
  const events = [price(a, NOW - 600), price(b, NOW - 4 * 3_600), price(c, NOW - 600, true), price(d, NOW + 3_600)];
  // a relay that ignores the filter and hands out everything
  const ask = (query, relays = ["wss://r"]) =>
    oraclesAnswering({ oraclePubsHex: [a, b, c, d].map((k) => k.pubHex.toUpperCase()), relays, nowSecs: NOW, query });
  assert.deepEqual(await ask(async () => events), [a.pubHex]);
  assert.deepEqual(await ask(async () => []), [], "no relay answers: nobody works");
  assert.deepEqual(await ask(async () => events, []), [], "no relays at all");
});

function lpDir({ open = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lp-only-"));
  const key = randomEvenKey();
  const pos = { positionId: "pos-1", status: open ? "open" : "closed", vtxoTxid: "ab".repeat(32), vtxoVout: 0, totalCollateralSats: 10_000, side: "short" };
  fs.writeFileSync(path.join(dir, "lp.json"), JSON.stringify({ lpKeyHex: key.privHex, positions: { "pos-1": pos } }));
  return dir;
}
const INFO = { signerPubkey: "02" + "cd".repeat(32), network: "mutinynet", unilateralExitDelay: 2048n };
const start = (dataDir, getInfo, more = {}) =>
  exitOnlyUntilArkade({
    dataDir, arkUrl: "https://ark", arkProvider: { getInfo }, retryMs: 40, tickMs: 10_000, timeoutMs: 50,
    indexerProvider: { getVtxos: async () => { throw new Error("gone"); }, getVtxoChain: async () => { throw new Error("gone"); } },
    onchainProvider: { getFeeRate: async () => 1 }, esplora: async () => ({ confirmed: false }), getSpot: async () => 60_000,
    createBumper: async () => ({ address: "tb1lp", getBalance: async () => 5_000 }), log: { log: () => {}, warn: () => {} }, ...more,
  });

test("an LP that starts without Arkade still takes the operator's exits, and goes on when Arkade is back", async () => {
  const dir = lpDir();
  saveArkInfo(dir, "https://ark", INFO);
  let up = false;
  const back = start(dir, async () => {
    if (!up) throw new Error("fetch failed");
    return INFO;
  });
  const status = await askLp(path.join(dir, "admin"), "list", {}, { timeoutMs: 10_000 }).catch(async () => {
    await new Promise((r) => setTimeout(r, 300)); // the folder is made by the LP
    return askLp(path.join(dir, "admin"), "list", {}, { timeoutMs: 10_000 });
  });
  assert.deepEqual([status.positions.length, status.positions[0].positionId, status.feeSats], [1, "pos-1", 5_000]);
  up = true;
  assert.equal(await back, INFO);
});

test("a server that never answers is the same as one that is down", async () => {
  const dir = lpDir();
  saveArkInfo(dir, "https://ark", INFO);
  let calls = 0;
  assert.equal(await start(dir, () => (++calls < 3 ? new Promise(() => {}) : Promise.resolve(INFO))), INFO);
  assert.equal(calls, 3);
});

test("without open contracts, or without ever having reached Arkade, the LP fails as before", async () => {
  const down = async () => {
    throw new Error("fetch failed");
  };
  await assert.rejects(start(lpDir(), down), /fetch failed/);
  const idle = lpDir({ open: false });
  saveArkInfo(idle, "https://ark", INFO);
  await assert.rejects(start(idle, down), /fetch failed/);
  assert.equal(loadArkInfo(idle, "https://other"), null, "another server's data is not used");
});

test("without Arkade the LP keeps what a renewal on Bitcoin needs: the operator's delay, and records without an open position", async () => {
  const dir = lpDir({ open: false });
  const tapscript = (type, value) => hex.encode(CSVMultisigTapscript.encode({ timelock: { type, value }, pubkeys: [randomEvenKey().pubXOnly] }).script);
  assert.equal(checkpointDelayOf({ checkpointTapscript: tapscript("seconds", 4_096n) }), 4_096);
  assert.equal(checkpointDelayOf({ checkpointTapscript: tapscript("blocks", 7n) }), 4_200);
  saveArkInfo(dir, "https://ark", { ...INFO, checkpointTapscript: tapscript("seconds", 1_024n) });
  assert.equal(loadArkInfo(dir, "https://ark").checkpointDelaySecs, 1_024);
  const file = path.join(dir, "lp.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), pendingCheckpoints: { "roll:pos-1": { link: {}, finalizeSpec: { positionId: "pos-1" } } } }));
  let calls = 0;
  const info = await start(dir, async () => {
    if (++calls < 3) throw new Error("fetch failed");
    return INFO;
  });
  assert.equal(info, INFO);
});
