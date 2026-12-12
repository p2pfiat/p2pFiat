// Opening a position must not give the user a price option: the real LP, with Arkade simulated.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as sdk from "@arkade-os/sdk";
import { hex, base64 } from "@scure/base";
import { attachTapscriptSig, randomEvenKey, schnorrSign, tapLeafHash, tapscriptSighash } from "../src/crypto.mjs";
import { buildDefaultArkScript } from "../src/contract.mjs";
import { createLpServer } from "../src/lp.mjs";
import { watchtowerBountyTerms } from "../web/src/contract-check.js";
import { checkOpenProposal, OPEN_TTL_MS, QUOTE_TTL_SECS } from "../src/proposals.mjs";

const DAY = 86_400;
const server = randomEvenKey();
const sweeper = randomEvenKey();
const user = randomEvenKey();
const lpKey = randomEvenKey();
const watchtower = randomEvenKey();
let userCoinExpires = null; // null: the indexer does not know the coin
const INFO = {
  signerPubkey: `02${server.pubHex}`,
  forfeitPubkey: `02${sweeper.pubHex}`,
  forfeitAddress: "tb1qz5zgustrxzztljhfr5pm8s4m0a4v0pzqzct90v",
  checkpointTapscript: hex.encode(sdk.CSVMultisigTapscript.encode({ timelock: { type: "seconds", value: 4_096n }, pubkeys: [sweeper.pubXOnly] }).script),
  network: "mutinynet", unilateralExitDelay: "2048", boardingExitDelay: "604672", dust: "330", fees: { intentFee: {}, txFeeRate: "0" },
};
const submitted = [];
sdk.RestArkProvider.prototype.getInfo = async () => INFO;
sdk.RestArkProvider.prototype.submitTx = async (tx, cks) => {
  submitted.push(tx);
  const parsed = sdk.Transaction.fromPSBT(base64.decode(tx));
  const prev = Array.from({ length: parsed.inputsLength }, (_, i) => parsed.getInput(i).witnessUtxo);
  const prevScripts = prev.map((w) => w.script);
  const prevAmounts = prev.map((w) => w.amount);
  for (let i = 0; i < parsed.inputsLength; i++) {
    const leaf = parsed.getInput(i).tapLeafScript[0][1].slice(0, -1);
    const sh = tapscriptSighash(parsed, i, prevScripts, prevAmounts, leaf);
    attachTapscriptSig(parsed, i, server.pubXOnly, tapLeafHash(leaf), schnorrSign(server, sh));
  }
  const signed = cks.map((b64) => {
    const ck = sdk.Transaction.fromPSBT(base64.decode(b64));
    const leaf = ck.getInput(0).tapLeafScript[0][1].slice(0, -1);
    const w = ck.getInput(0).witnessUtxo;
    const sh = tapscriptSighash(ck, 0, [w.script], [w.amount], leaf);
    attachTapscriptSig(ck, 0, server.pubXOnly, tapLeafHash(leaf), schnorrSign(server, sh));
    return base64.encode(ck.toPSBT());
  });
  return { arkTxid: parsed.id, finalArkTx: base64.encode(parsed.toPSBT()), signedCheckpointTxs: signed };
};
sdk.RestArkProvider.prototype.finalizeTx = async () => {};
sdk.RestIndexerProvider.prototype.getVtxos = async ({ outpoints } = {}) => ({ vtxos: userCoinExpires ? (outpoints || []).map((o) => ({ ...o, expiresAt: userCoinExpires })) : [] });
sdk.RestIndexerProvider.prototype.getVtxoChain = async () => ({ chain: [] });
let price = 60_000;
globalThis.fetch = async (u) => {
  const url = String(u?.url || u);
  if (/coinbase\.com/.test(url)) return Response.json({ data: { amount: String(price) } });
  if (/bitstamp/.test(url)) return Response.json({ last: String(price) });
  return new Response("{}", { status: 503 });
};

let lp;
test("start the LP", async () => {
  lp = await createLpServer({ enableHttp: false, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "lp-open-")), lpName: "t", lpKeyHex: lpKey.privHex, relays: [],
    manifestV7: process.env.LP_V7 === "1", manifestV8: true });
  const coin = (c) => ({ txid: c.repeat(64), vout: 0, value: 400_000, expiresAt: new Date(Date.now() + 6 * DAY * 1000) });
  lp.wallet.getVtxos = async () => [coin("a"), coin("b"), coin("c")];
});
test.after(() => {
  lp?.close?.().catch?.(() => {});
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
});

const script = buildDefaultArkScript(user.pubXOnly, server.pubXOnly, 2048n);
const quote = (notional = 10) => lp.handleRpc("quote", { notional, currency: "USD", side: "short", termSecs: DAY });
const propose = (quoteId, extra = {}) =>
  lp.handleRpc("open/propose", {
    quoteId, userPubHex: user.pubHex, manifestVersion: 4, userChangeScriptHex: hex.encode(script.pkScript),
    userInput: { txid: "d".repeat(64), vout: 0, value: 50_000, tapTreeHex: hex.encode(script.encode()), leafScriptHex: hex.encode(script.forfeit()[1].slice(0, -1)) },
    ...extra,
  });
function userSigns(p) {
  const leaf = script.forfeit()[1].slice(0, -1);
  const arkTx = sdk.Transaction.fromPSBT(base64.decode(p.arkTxB64));
  const ck = sdk.Transaction.fromPSBT(base64.decode(p.userCkB64));
  const prev = [0, 1].map((i) => arkTx.getInput(i).witnessUtxo);
  attachTapscriptSig(arkTx, 0, user.pubXOnly, tapLeafHash(leaf), schnorrSign(user, tapscriptSighash(arkTx, 0, prev.map((x) => x.script), prev.map((x) => x.amount), leaf)));
  attachTapscriptSig(ck, 0, user.pubXOnly, tapLeafHash(leaf), schnorrSign(user, tapscriptSighash(ck, 0, [script.pkScript], [50_000n], leaf)));
  return { positionId: p.positionId, signedArkTxB64: base64.encode(arkTx.toPSBT()), signedUserCkB64: base64.encode(ck.toPSBT()) };
}
const later = async (ms, fn) => {
  const real = Date.now;
  Date.now = () => real() + ms;
  try {
    return await fn();
  } finally {
    Date.now = real;
  }
};

test("a proposal carries no signature of the LP, which signs last", async () => {
  const p = await propose((await quote()).quoteId);
  const tx = sdk.Transaction.fromPSBT(base64.decode(p.arkTxB64));
  for (let i = 0; i < tx.inputsLength; i++) assert.equal(tx.getInput(i).tapScriptSig, undefined, `input ${i}`);
  const pos = await lp.handleRpc("open/finalize", userSigns(p));
  assert.equal(pos.status, "open");
  const sent = sdk.Transaction.fromPSBT(base64.decode(submitted.at(-1)));
  sdk.verifyTapscriptSignatures(sent, 0, [user.pubHex]);
  sdk.verifyTapscriptSignatures(sent, 1, [lpKey.pubHex]);
});

test("a proposal cannot be finished late, whatever the price did", async () => {
  const p = await propose((await quote()).quoteId);
  price = 45_000;
  await assert.rejects(later(OPEN_TTL_MS + 1_000, () => lp.handleRpc("open/finalize", userSigns(p))), /expired/);
  price = 60_000;
  const q = await propose((await quote()).quoteId);
  assert.equal((await later(OPEN_TTL_MS - 2_000, () => lp.handleRpc("open/finalize", userSigns(q)))).status, "open");
});

test("a quote lasts 45 seconds and is good for one proposal", async () => {
  const q = await quote();
  assert.ok(q.expiresAt - Date.now() / 1000 <= QUOTE_TTL_SECS);
  await assert.rejects(later((QUOTE_TTL_SECS + 2) * 1000, () => propose(q.quoteId)), /expired/);
  const r = await quote();
  await propose(r.quoteId);
  await assert.rejects(propose(r.quoteId), /unknown quoteId/);
});

test("another transaction than the proposed one is refused", async () => {
  const p = await propose((await quote()).quoteId);
  const other = await propose((await quote(12)).quoteId);
  const n = submitted.length;
  await assert.rejects(lp.handleRpc("open/finalize", { ...userSigns(p), positionId: other.positionId }), /not the proposed open/);
  await assert.rejects(lp.handleRpc("open/finalize", { ...userSigns(p), positionId: "pos-x" }), /unknown/);
  assert.equal(submitted.length, n);
  assert.throws(() => checkOpenProposal({ at: undefined, arkTxid: "a" }, "a"), /expired/);
});

test("nothing is submitted before the user signed both transactions", async () => {
  const p = await propose((await quote()).quoteId);
  const good = userSigns(p);
  const n = submitted.length;
  await assert.rejects(lp.handleRpc("open/finalize", { ...good, signedUserCkB64: p.userCkB64 }), /missing or invalid/);
  await assert.rejects(lp.handleRpc("open/finalize", { ...good, signedArkTxB64: p.arkTxB64 }), /missing or invalid/);
  const bad = sdk.Transaction.fromPSBT(base64.decode(p.userCkB64));
  attachTapscriptSig(bad, 0, user.pubXOnly, tapLeafHash(script.forfeit()[1].slice(0, -1)), new Uint8Array(64).fill(9));
  await assert.rejects(lp.handleRpc("open/finalize", { ...good, signedUserCkB64: base64.encode(bad.toPSBT()) }), /missing or invalid/);
  assert.equal(submitted.length, n);
  assert.equal((await lp.handleRpc("open/finalize", good)).status, "open");
});

test("the maximum is the LP's, not only the offer's", async () => {
  await assert.rejects(quote(100.01), /at most 100 USD/);
  assert.equal((await quote(100)).notional, 100);
});

test("v8 needs a v7 LP, an app that knows it, a watchtower and the expiry of both coins", async () => {
  let last;
  const version = async (extra) => (last = await propose((await quote(20)).quoteId, extra)).disputeManifest;
  const expires = Math.floor(Date.now() / 1000) + 5 * DAY; // before the LP's coin
  userCoinExpires = new Date(expires * 1000);
  const known = { maxManifestVersion: 8, watchtowerPubHex: watchtower.pubHex };
  const base = process.env.LP_V7 === "1" ? 7 : 4;
  const m = await version(known);
  assert.equal(m.manifest_version, base === 7 ? 8 : 4);
  if (base === 7) {
    const want = watchtowerBountyTerms(watchtower.pubHex, m.total_collateral_sats, expires - 1.5 * DAY);
    // which coin of the LP it spends is shown, and bound to the transaction
    const lpCk = sdk.Transaction.fromPSBT(base64.decode(last.lpCkB64));
    assert.equal(lpCk.id, hex.encode(sdk.Transaction.fromPSBT(base64.decode(last.arkTxB64)).getInput(1).txid));
    assert.equal(lpCk.getInput(0).tapScriptSig, undefined);
    assert.ok(want.watchtower_bounty_sats >= 330);
    for (const k of Object.keys(want)) assert.equal(m[k], want[k], k);
  }
  for (const extra of [{}, { ...known, maxManifestVersion: 7 }, { maxManifestVersion: 8 }]) {
    const older = await version(extra);
    assert.equal(older.manifest_version, base);
    assert.equal(older.watchtower_bounty_sats, undefined);
  }
  userCoinExpires = null;
  assert.equal((await version(known)).manifest_version, base);
});
