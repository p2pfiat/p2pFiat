/**
 * What the wallet refuses when a contract is rolled or renewed: an LP that takes collateral out of
 * the pool or changes the terms. And that the real LP's roll passes, at any price.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as sdk from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex, base64 } from "@scure/base";
import { attachTapscriptSig, randomEvenKey, schnorrSign, tapLeafHash } from "../src/crypto.mjs";
import { buildDefaultArkScript } from "../src/contract.mjs";
import { createLpServer } from "../src/lp.mjs";
import { checkKeptTerms, dropsBounty } from "../web/src/contract-check.js";
import { checkRollSplit, coverPrice, coverWarning, liquidationPriceOf } from "../web/src/settle-check.js";
import { createRollCoordinator } from "../web/src/roll-flow.js";
import { formatRollReason, worseRateText } from "../web/src/autoroll.js";
import { computeDisputeManifestHash } from "../web/src/dispute-manifest.js";

const DAY = 86_400;
const NOW = 1_795_000_000;
const position = (extra = {}) => ({
  positionId: "pos-1",
  status: "open",
  side: "short",
  notional: 100,
  fundingRateBpsPerDay: 3,
  openedAt: NOW,
  totalCollateralSats: 333_334,
  ...extra,
});

test("a roll that takes the LP's collateral out of the pool is refused", () => {
  const pos = position();
  // the user's share at $60,000 is 166,667 sats; this pool holds 500 sats more than that
  assert.throws(
    () => checkRollSplit(pos, { spot: 60_000, newTotalSats: 167_167, userPaidSats: 0, nowSecs: NOW }),
    /takes 166167 sats of collateral/
  );
  // after a fall to $48,000 the pool is short already: nothing of it is free
  assert.throws(
    () => checkRollSplit(pos, { spot: 48_000, newTotalSats: 320_000, userPaidSats: 0, nowSecs: NOW }),
    /takes 13334 sats of collateral/
  );
  checkRollSplit(pos, { spot: 48_000, newTotalSats: 333_334, userPaidSats: 0, nowSecs: NOW });
});

test("a roll that pays a long's margin out of the pool is refused", () => {
  const pos = position({ side: "long", fundingRateBpsPerDay: -3 });
  assert.throws(
    () => checkRollSplit(pos, { spot: 60_000, newTotalSats: 183_334, userPaidSats: 150_000, nowSecs: NOW }),
    /of your own collateral/
  );
});

const agreed = {
  manifest_version: 8,
  early_exit_fee_bps: 0,
  opening_fee_bps: 0,
  fee_payer_role: "user",
  exit_reserve_sats: 3_000,
  oracle_fee_sats: 500,
  oracle_payout_scripts: [{ pubkey_hex: "aa", l1_script_hex: "5120", ark_script_hex: "5121" }],
  wipeout_threshold_bps: 1_000,
};

test("a roll or renewal keeps the terms of the position", () => {
  const pos = { disputeManifest: agreed };
  checkKeptTerms({ ...agreed }, pos, { roll: true });
  checkKeptTerms({ ...agreed }, pos);
  // an LP that stops paying the bounty rolls to v7; a lower early exit fee is no harm
  checkKeptTerms({ ...agreed, manifest_version: 7 }, pos, { roll: true });
  const changed = {
    manifest_version: 4,
    early_exit_fee_bps: 100,
    opening_fee_bps: 200,
    fee_payer_role: "lp",
    exit_reserve_sats: 4_000,
    oracle_fee_sats: 2_000,
    oracle_payout_scripts: [{ pubkey_hex: "aa", l1_script_hex: "5199", ark_script_hex: "5121" }],
    wipeout_threshold_bps: 2_500,
  };
  for (const [term, value] of Object.entries(changed)) {
    assert.throws(() => checkKeptTerms({ ...agreed, [term]: value }, pos, { roll: true }), /refusing to sign/, term);
  }
});

test("a renewal keeps an opening fee, a new term has none", () => {
  const pos = { disputeManifest: { ...agreed, opening_fee_bps: 10 } };
  checkKeptTerms({ ...agreed, opening_fee_bps: 10 }, pos);
  assert.throws(() => checkKeptTerms({ ...agreed, opening_fee_bps: 0 }, pos), /opening fee/);
  checkKeptTerms({ ...agreed, opening_fee_bps: 0 }, pos, { roll: true });
  assert.throws(() => checkKeptTerms({ ...agreed, opening_fee_bps: 10 }, pos, { roll: true }), /opening fee/);
});

test("a roll that stops paying the watchtower is noticed", () => {
  const pos = { disputeManifest: { ...agreed, watchtower_bounty_sats: 3_000 } };
  const wt = { watchtowerPubHex: "ab".repeat(32) };
  const next = { ...agreed, manifest_version: 7, total_collateral_sats: 333_334 };
  assert.equal(dropsBounty(next, pos, wt), true);
  assert.equal(dropsBounty({ ...next, watchtower_bounty_sats: 3_000 }, pos, wt), false);
  assert.equal(dropsBounty(next, pos, { watchtowerPubHex: null }), false, "no watchtower to pay");
  assert.equal(dropsBounty(next, { disputeManifest: agreed }, wt), false, "there was none");
  assert.equal(dropsBounty({ ...next, total_collateral_sats: 2_000 }, pos, wt), false, "too small a pool");
});

test("a roll of an older contract takes no new fee or reserve", () => {
  const pos = { disputeManifest: { manifest_version: 4 } };
  checkKeptTerms({ ...agreed, exit_reserve_sats: 0, oracle_fee_sats: 0 }, pos, { roll: true });
  assert.throws(() => checkKeptTerms({ ...agreed, exit_reserve_sats: 3_000 }, pos, { roll: true }), /exit reserve/);
  assert.throws(
    () => checkKeptTerms({ ...agreed, exit_reserve_sats: 0, early_exit_fee_bps: 50 }, pos, { roll: true }),
    /early exit fee/
  );
});

test("a quote and the position made from it show the same liquidation price", () => {
  const quote = { side: "long", notional: 100, userCollateralSats: 167_000, lpCollateralSats: 167_000, liquidationPrice: 1 };
  const pos = { ...quote, totalCollateralSats: 334_000 };
  assert.equal(liquidationPriceOf(quote, 60_000), liquidationPriceOf(pos, 60_000));
  assert.ok(Math.abs(liquidationPriceOf(quote, 60_000) - 30_000) < 100, "half the entry price, whatever the LP says");
  assert.equal(liquidationPriceOf({ liquidationPrice: 31_000 }, 60_000), 31_000, "an old position without the amounts");
});

test("the card warns once the pool covers clearly less than a new contract", () => {
  const pos = position();
  assert.equal(Math.round(coverPrice(pos, 60_000).dropPct), 50);
  assert.equal(coverWarning(pos, 60_000), null);
  assert.match(coverWarning(pos, 45_000), /down to BTC \$30,0\d\d \(33% below now\)/);
  assert.match(coverWarning(pos, 29_000), /no longer covers/);
  const long = position({ side: "long", fundingRateBpsPerDay: -3 });
  assert.equal(coverWarning(long, 60_000), null);
  assert.match(coverWarning(long, 45_000), /margin lasts down to/);
  assert.match(formatRollReason(pos, [], NOW).text, /Roll extends 1d$/);
});

test("a click at a worse rate asks first, and no means nothing is signed", async () => {
  assert.match(worseRateText(3, -7), /-25\.6% a year, now \+10\.9% a year/);
  let committed = 0;
  const flow = createRollCoordinator({
    prepare: async () => ({ newRate: -7, baseRate: 3 }),
    commit: async () => ++committed,
    runInQueue: async (_label, fn) => fn(),
  });
  assert.equal(await flow.run("pos-1", { confirm: () => false }), null);
  assert.equal(committed, 0);
  assert.equal(await flow.run("pos-1", { confirm: () => true }), 1);
  // while the user is asked, the position still counts as being prepared
  await flow.run("pos-1", {
    confirm: async () => {
      assert.equal(flow.isPreparing("pos-1"), true);
      return false;
    },
  });
  assert.equal(flow.isPreparing("pos-1"), false);
});

// ── The real LP's roll, against a stand-in Arkade ────────────────────────────

const [server, sweeper, user, lpKey] = [0, 1, 2, 3].map(() => randomEvenKey());

const INFO = {
  signerPubkey: `02${server.pubHex}`,
  deprecatedSigners: [],
  forfeitPubkey: `02${sweeper.pubHex}`,
  forfeitAddress: "tb1qz5zgustrxzztljhfr5pm8s4m0a4v0pzqzct90v",
  checkpointTapscript: hex.encode(
    sdk.CSVMultisigTapscript.encode({ timelock: { type: "seconds", value: 4_096n }, pubkeys: [sweeper.pubXOnly] }).script
  ),
  network: "mutinynet",
  unilateralExitDelay: "2048",
  boardingExitDelay: "604672",
  dust: "330",
  fees: { intentFee: {}, txFeeRate: "0" },
};

function sign(tx, key, i, scripts, amounts, leaf) {
  const sighash = tx.preimageWitnessV1(i, scripts, btc.SigHash.DEFAULT, amounts, -1, leaf, 0xc0);
  attachTapscriptSig(tx, i, key.pubXOnly, tapLeafHash(leaf), schnorrSign(key, sighash));
}

test("the real LP's roll passes the wallet's checks, after a fall and a rise, both sides", async () => {
  const virtualTxs = new Map();
  let spot = 60_000;
  const proto = sdk.RestArkProvider.prototype;
  const indexer = sdk.RestIndexerProvider.prototype;
  const saved = [proto.getInfo, proto.submitTx, proto.finalizeTx, indexer.getVtxos, indexer.getVirtualTxs, indexer.getVtxoChain, globalThis.fetch, Date.now];
  const realNow = Date.now;
  let offset = 0;
  Date.now = () => realNow() + offset;

  proto.getInfo = async () => INFO;
  proto.submitTx = async (tx, cks) => {
    const parsed = sdk.Transaction.fromPSBT(base64.decode(tx));
    const prev = Array.from({ length: parsed.inputsLength }, (_, i) => parsed.getInput(i).witnessUtxo);
    prev.forEach((_, i) =>
      sign(parsed, server, i, prev.map((w) => w.script), prev.map((w) => w.amount), parsed.getInput(i).tapLeafScript[0][1].slice(0, -1))
    );
    const signedCheckpointTxs = cks.map((b64) => {
      const ck = sdk.Transaction.fromPSBT(base64.decode(b64));
      const w = ck.getInput(0).witnessUtxo;
      sign(ck, server, 0, [w.script], [w.amount], ck.getInput(0).tapLeafScript[0][1].slice(0, -1));
      virtualTxs.set(ck.id, base64.encode(ck.toPSBT()));
      return virtualTxs.get(ck.id);
    });
    const finalArkTx = base64.encode(parsed.toPSBT());
    virtualTxs.set(parsed.id, finalArkTx);
    return { arkTxid: parsed.id, finalArkTx, signedCheckpointTxs };
  };
  proto.finalizeTx = async () => {};
  indexer.getVtxos = async ({ outpoints } = {}) => {
    const req = outpoints?.[0];
    if (!req || !virtualTxs.has(req.txid)) return { vtxos: [] };
    const out = sdk.Transaction.fromPSBT(base64.decode(virtualTxs.get(req.txid))).getOutput(req.vout || 0);
    const coin = { txid: req.txid, vout: req.vout || 0, value: Number(out.amount), script: hex.encode(out.script) };
    return { vtxos: [{ ...coin, isSpent: false, expiresAt: new Date(Date.now() + 6 * DAY * 1000) }] };
  };
  indexer.getVirtualTxs = async (ids) => ({ txs: ids.map((id) => virtualTxs.get(id)).filter(Boolean) });
  indexer.getVtxoChain = async () => ({ chain: [] });
  globalThis.fetch = async (u) => {
    const url = String(u?.url || u);
    if (/coinbase\.com/.test(url)) return Response.json({ data: { amount: String(spot) } });
    if (/bitstamp/.test(url)) return Response.json({ last: String(spot) });
    return new Response("{}", { status: 503 });
  };

  let lp;
  try {
    lp = await createLpServer({
      enableHttp: false,
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), "lp-roll-guards-")),
      lpName: "roll-guards-lp",
      lpKeyHex: lpKey.privHex,
      relays: [],
      manifestV7: true,
      openingFeeBps: 10,
      exitReserveBps: 200,
    });
    lp.wallet.getVtxos = async () =>
      ["a", "b", "c"].map((c) => ({ txid: c.repeat(64), vout: 0, value: 5_000_000, expiresAt: new Date(Date.now() + 6 * DAY * 1000) }));

    const userArk = buildDefaultArkScript(user.pubXOnly, server.pubXOnly, 2048n);
    const userLeaf = userArk.forfeit()[1].slice(0, -1);
    const open = async (side, coin) => {
      const q = await lp.handleRpc("quote", { notional: 100, currency: "USD", side, termSecs: DAY });
      const p = await lp.handleRpc("open/propose", {
        quoteId: q.quoteId,
        userPubHex: user.pubHex,
        manifestVersion: 4,
        maxManifestVersion: 8,
        userChangeScriptHex: hex.encode(userArk.pkScript),
        userInput: {
          txid: coin.repeat(64),
          vout: 0,
          value: 1_000_000,
          tapTreeHex: hex.encode(userArk.encode()),
          leafScriptHex: hex.encode(userLeaf),
        },
      });
      const arkTx = sdk.Transaction.fromPSBT(base64.decode(p.arkTxB64));
      const ck = sdk.Transaction.fromPSBT(base64.decode(p.userCkB64));
      const prev = [0, 1].map((i) => arkTx.getInput(i).witnessUtxo);
      sign(arkTx, user, 0, prev.map((x) => x.script), prev.map((x) => x.amount), userLeaf);
      sign(ck, user, 0, [userArk.pkScript], [1_000_000n], userLeaf);
      return lp.handleRpc("open/finalize", {
        positionId: p.positionId,
        signedArkTxB64: base64.encode(arkTx.toPSBT()),
        signedUserCkB64: base64.encode(ck.toPSBT()),
        userManifestSigHex: hex.encode(schnorrSign(user, computeDisputeManifestHash(p.disputeManifest))),
      });
    };

    for (const [side, coin] of [["short", "d"], ["long", "e"]]) {
      const pos = await open(side, coin);
      assert.equal(pos.disputeManifest.manifest_version, 7);
      // half a day later, at a fall, the same price and a rise
      for (const price of [30_000, 48_000, 60_000, 75_000, 150_000]) {
        spot = price;
        offset += DAY / 2 * 1000;
        const rp = await lp.handleRpc("roll/propose", { positionId: pos.positionId, manifestVersion: 4, maxManifestVersion: 8 });
        assert.equal(rp.rollSpotUsd, price, "the LP prices the roll at the new spot");
        const nowSecs = Math.floor(Date.now() / 1000);
        checkRollSplit(pos, { spot: price, newTotalSats: rp.newTotalCollateralSats, userPaidSats: rp.userSurplusSats, nowSecs });
        checkKeptTerms(rp.disputeManifest, pos, { roll: true });
      }
      spot = 60_000;
      offset += DAY * 1000;
    }
  } finally {
    await lp?.close?.();
    [proto.getInfo, proto.submitTx, proto.finalizeTx, indexer.getVtxos, indexer.getVirtualTxs, indexer.getVtxoChain, globalThis.fetch, Date.now] = saved;
  }
});
