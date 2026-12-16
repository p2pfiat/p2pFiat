import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as sdk from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex, base64 } from "@scure/base";
import { schnorr } from "@noble/curves/secp256k1.js";
import {
  attachTapscriptSig,
  keyFromHex,
  randomEvenKey,
  schnorrSign,
  tapLeafHash,
  tapscriptSighash,
} from "../src/crypto.mjs";
import { buildDefaultArkScript, buildDlcContractScript, buildDisputeManifest } from "../src/contract.mjs";
import { createLpServer } from "../src/lp.mjs";
import { wrapGift } from "../src/nip17.mjs";
import { createBlindExitWatcher } from "../src/lp-blind-watch.mjs";
import { DISPUTE_RECORD_KIND, parseOffchainDisputeArkTxs } from "../src/dispute-record.mjs";
import { computeEventId } from "../src/offerbook.mjs";
import {
  deprecatedServerXOnlyKeys,
  verifyFinalArkTx,
  verifyServerSignedCheckpoint,
} from "../web/src/ark-tx-verify.js";
import {
  attachOffchainDisputeArkSigs,
  attachOffchainDisputeCkSigs,
  collectOffchainDisputeCkSigs,
  collectOffchainDisputeSigs,
} from "../web/src/dispute-exit.js";
import {
  computeDisputeManifestHash,
  computeExitRequestHash,
  disputeLeavesFromTapTree,
} from "../web/src/dispute-manifest.js";

const DAY = 86_400;
const server = randomEvenKey();
const deprecatedServer = randomEvenKey();
const sweeper = randomEvenKey();
const user = randomEvenKey();
const lpKey = randomEvenKey();
const evilKey = randomEvenKey();

const INFO = {
  signerPubkey: `02${server.pubHex}`,
  deprecatedSigners: [{ pubkey: `02${deprecatedServer.pubHex}`, cutoffDate: 0n }],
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

function signPsbtWithKey(psbtTx, key, inputIdx, prevScripts, prevAmounts, leafScript, sighashType = btc.SigHash.DEFAULT) {
  const sh = psbtTx.preimageWitnessV1(inputIdx, prevScripts, sighashType, prevAmounts, -1, leafScript, 0xc0);
  const sig64 = schnorrSign(key, sh);
  const sig = sighashType === btc.SigHash.DEFAULT ? sig64 : Uint8Array.from([...sig64, sighashType]);
  attachTapscriptSig(psbtTx, inputIdx, key.pubXOnly, tapLeafHash(leafScript), sig);
  return psbtTx;
}

function buildTestSettleOffchain(srvKey = server) {
  const checkpointTapscript = sdk.CSVMultisigTapscript.decode(hex.decode(INFO.checkpointTapscript));
  const o1 = randomEvenKey();
  const o2 = randomEvenKey();
  const o3 = randomEvenKey();
  const quorum = {
    threshold: 2,
    oracles: [
      { name: "O1", pubkey: o1.pubHex },
      { name: "O2", pubkey: o2.pubHex },
      { name: "O3", pubkey: o3.pubHex },
    ],
  };
  const { vtxoScript, settleClosure } = buildDlcContractScript(
    user.pubXOnly,
    lpKey.pubXOnly,
    srvKey.pubXOnly,
    2048,
    quorum,
    { offchainDisputeV5: true }
  );
  const userArk = buildDefaultArkScript(user.pubXOnly, srvKey.pubXOnly, 2048);
  const lpArk = buildDefaultArkScript(lpKey.pubXOnly, srvKey.pubXOnly, 2048);
  const settleLeaf = vtxoScript.findLeaf(hex.encode(settleClosure.script));
  const { arkTx, checkpoints } = sdk.buildOffchainTx(
    [
      {
        txid: "aa".repeat(32),
        vout: 0,
        value: 200_000,
        tapLeafScript: settleLeaf,
        tapTree: vtxoScript.encode(),
      },
    ],
    [
      { script: userArk.pkScript, amount: 120_000n },
      { script: lpArk.pkScript, amount: 80_000n },
    ],
    checkpointTapscript
  );
  const ck = checkpoints[0];
  const ckOut = ck.getOutput(0);
  const finalArk = sdk.Transaction.fromPSBT(arkTx.toPSBT(), { allowUnknown: true });
  signPsbtWithKey(finalArk, user, 0, [ckOut.script], [ckOut.amount], settleClosure.script);
  signPsbtWithKey(finalArk, lpKey, 0, [ckOut.script], [ckOut.amount], settleClosure.script);
  signPsbtWithKey(finalArk, srvKey, 0, [ckOut.script], [ckOut.amount], settleClosure.script);

  const serverCk = sdk.Transaction.fromPSBT(ck.toPSBT(), { allowUnknown: true });
  signPsbtWithKey(serverCk, srvKey, 0, [vtxoScript.pkScript], [200_000n], settleClosure.script);

  return {
    arkTx,
    ck,
    finalArk,
    serverCk,
    settleScript: settleClosure.script,
    vtxoScript,
    userArk,
    lpArk,
    o1,
    o2,
    o3,
    quorum,
    checkpointTapscript,
  };
}

test("verifyFinalArkTx & verifyServerSignedCheckpoint accept valid 1-input, 2-input, dispute, and deprecated signer txs", () => {
  const { arkTx, ck, finalArk, serverCk } = buildTestSettleOffchain(server);
  const deprecated = deprecatedServerXOnlyKeys(INFO);
  assert.equal(deprecated.length, 1);

  const res = verifyFinalArkTx({
    finalArkTxB64: base64.encode(finalArk.toPSBT()),
    reportedArkTxid: arkTx.id,
    localArkTx: arkTx,
    localCheckpoints: [ck],
    requiredSignersByInput: [[user.pubHex, lpKey.pubHex]],
    serverXOnly: server.pubXOnly,
    deprecatedServerPubkeys: deprecated,
  });
  assert.equal(res.finalArkTx.id, arkTx.id);

  const ckRes = verifyServerSignedCheckpoint({
    serverCkB64: base64.encode(serverCk.toPSBT()),
    localCk: ck,
    serverXOnly: server.pubXOnly,
    deprecatedServerPubkeys: deprecated,
  });
  assert.equal(ckRes.serverCk.id, ck.id);

  // Deprecated server signer rotation is accepted when included in deprecatedServerPubkeys
  const rot = buildTestSettleOffchain(deprecatedServer);
  verifyFinalArkTx({
    finalArkTxB64: base64.encode(rot.finalArk.toPSBT()),
    reportedArkTxid: rot.arkTx.id,
    localArkTx: rot.arkTx,
    localCheckpoints: [rot.ck],
    requiredSignersByInput: [[user.pubHex, lpKey.pubHex]],
    serverXOnly: server.pubXOnly,
    deprecatedServerPubkeys: deprecated,
  });
  verifyServerSignedCheckpoint({
    serverCkB64: base64.encode(rot.serverCk.toPSBT()),
    localCk: rot.ck,
    serverXOnly: server.pubXOnly,
    deprecatedServerPubkeys: deprecated,
  });

  // 2-input open transaction verification
  const checkpointTapscript = sdk.CSVMultisigTapscript.decode(hex.decode(INFO.checkpointTapscript));
  const userArk = buildDefaultArkScript(user.pubXOnly, server.pubXOnly, 2048);
  const lpArk = buildDefaultArkScript(lpKey.pubXOnly, server.pubXOnly, 2048);
  const userLeaf = userArk.forfeit()[1].slice(0, -1);
  const lpLeaf = lpArk.forfeit()[1].slice(0, -1);
  const open = sdk.buildOffchainTx(
    [
      { txid: "11".repeat(32), vout: 0, value: 100_000, tapLeafScript: userArk.forfeit(), tapTree: userArk.encode() },
      { txid: "22".repeat(32), vout: 0, value: 100_000, tapLeafScript: lpArk.forfeit(), tapTree: lpArk.encode() },
    ],
    [{ script: rot.vtxoScript.pkScript, amount: 200_000n }],
    checkpointTapscript
  );
  const openFinal = sdk.Transaction.fromPSBT(open.arkTx.toPSBT(), { allowUnknown: true });
  const prevScripts = open.checkpoints.map((c) => c.getOutput(0).script);
  const prevAmounts = open.checkpoints.map((c) => c.getOutput(0).amount);
  signPsbtWithKey(openFinal, user, 0, prevScripts, prevAmounts, userLeaf);
  signPsbtWithKey(openFinal, server, 0, prevScripts, prevAmounts, userLeaf);
  signPsbtWithKey(openFinal, lpKey, 1, prevScripts, prevAmounts, lpLeaf);
  signPsbtWithKey(openFinal, server, 1, prevScripts, prevAmounts, lpLeaf);

  verifyFinalArkTx({
    finalArkTxB64: base64.encode(openFinal.toPSBT()),
    reportedArkTxid: open.arkTx.id,
    localArkTx: open.arkTx,
    localCheckpoints: open.checkpoints,
    requiredSignersByInput: [[user.pubHex], [lpKey.pubHex]],
    serverXOnly: server.pubXOnly,
  });
});

test("verifyFinalArkTx & verifyServerSignedCheckpoint reject all adversarial tampering vectors", () => {
  const { arkTx, ck, finalArk, serverCk, settleScript, userArk, lpArk } = buildTestSettleOffchain(server);
  const ckOut = ck.getOutput(0);

  // 1. Missing / empty finalArkTx
  assert.throws(
    () =>
      verifyFinalArkTx({
        finalArkTxB64: "",
        localArkTx: arkTx,
        localCheckpoints: [ck],
        requiredSignersByInput: [[user.pubHex, lpKey.pubHex]],
        serverXOnly: server.pubXOnly,
      }),
    /no finalArkTx/i
  );

  // 2. Unsigned finalArkTx (lacks server sig)
  const noServer = sdk.Transaction.fromPSBT(arkTx.toPSBT(), { allowUnknown: true });
  signPsbtWithKey(noServer, user, 0, [ckOut.script], [ckOut.amount], settleScript);
  signPsbtWithKey(noServer, lpKey, 0, [ckOut.script], [ckOut.amount], settleScript);
  assert.throws(
    () =>
      verifyFinalArkTx({
        finalArkTxB64: base64.encode(noServer.toPSBT()),
        localArkTx: arkTx,
        localCheckpoints: [ck],
        requiredSignersByInput: [[user.pubHex, lpKey.pubHex]],
        serverXOnly: server.pubXOnly,
      }),
    /lacks valid Arkade server signature/i
  );

  // 3. Forged server signature (signed by evilKey, placed under server pubKey)
  const forged = sdk.Transaction.fromPSBT(noServer.toPSBT(), { allowUnknown: true });
  const realSh = forged.preimageWitnessV1(0, [ckOut.script], btc.SigHash.DEFAULT, [ckOut.amount], -1, settleScript, 0xc0);
  attachTapscriptSig(forged, 0, server.pubXOnly, tapLeafHash(settleScript), schnorrSign(evilKey, realSh));
  assert.throws(
    () =>
      verifyFinalArkTx({
        finalArkTxB64: base64.encode(forged.toPSBT()),
        localArkTx: arkTx,
        localCheckpoints: [ck],
        requiredSignersByInput: [[user.pubHex, lpKey.pubHex]],
        serverXOnly: server.pubXOnly,
      }),
    /lacks valid Arkade server signature/i
  );

  // 4. reportedArkTxid mismatch
  assert.throws(
    () =>
      verifyFinalArkTx({
        finalArkTxB64: base64.encode(finalArk.toPSBT()),
        reportedArkTxid: "ff".repeat(32),
        localArkTx: arkTx,
        localCheckpoints: [ck],
        requiredSignersByInput: [[user.pubHex, lpKey.pubHex]],
        serverXOnly: server.pubXOnly,
      }),
    /does not match expected/i
  );

  // 5. Redirected output / different txid
  const checkpointTapscript = sdk.CSVMultisigTapscript.decode(hex.decode(INFO.checkpointTapscript));
  const evilBuild = sdk.buildOffchainTx(
    [
      {
        txid: "aa".repeat(32),
        vout: 0,
        value: 200_000,
        tapLeafScript: arkTx.getInput(0).tapLeafScript[0],
        tapTree: base64.decode(base64.encode(arkTx.getInput(0).unknown[0][1])),
      },
    ],
    [
      { script: userArk.pkScript, amount: 1_000n },
      { script: lpArk.pkScript, amount: 199_000n },
    ],
    checkpointTapscript
  );
  const evilCkOut = evilBuild.checkpoints[0].getOutput(0);
  signPsbtWithKey(evilBuild.arkTx, user, 0, [evilCkOut.script], [evilCkOut.amount], settleScript);
  signPsbtWithKey(evilBuild.arkTx, lpKey, 0, [evilCkOut.script], [evilCkOut.amount], settleScript);
  signPsbtWithKey(evilBuild.arkTx, server, 0, [evilCkOut.script], [evilCkOut.amount], settleScript);
  assert.throws(
    () =>
      verifyFinalArkTx({
        finalArkTxB64: base64.encode(evilBuild.arkTx.toPSBT()),
        localArkTx: arkTx,
        localCheckpoints: [ck],
        requiredSignersByInput: [[user.pubHex, lpKey.pubHex]],
        serverXOnly: server.pubXOnly,
      }),
    /finalArkTx txid .* does not match expected/i
  );

  // 6. Tampered witnessUtxo inside server-returned PSBT (server signed over fake prevout amount)
  const fakePrev = sdk.Transaction.fromPSBT(arkTx.toPSBT(), { allowUnknown: true });
  fakePrev.updateInput(0, { witnessUtxo: { script: ckOut.script, amount: 999_999n } }, true);
  signPsbtWithKey(fakePrev, user, 0, [ckOut.script], [ckOut.amount], settleScript);
  signPsbtWithKey(fakePrev, lpKey, 0, [ckOut.script], [ckOut.amount], settleScript);
  signPsbtWithKey(fakePrev, server, 0, [ckOut.script], [999_999n], settleScript);
  assert.throws(
    () =>
      verifyFinalArkTx({
        finalArkTxB64: base64.encode(fakePrev.toPSBT()),
        localArkTx: arkTx,
        localCheckpoints: [ck],
        requiredSignersByInput: [[user.pubHex, lpKey.pubHex]],
        serverXOnly: server.pubXOnly,
      }),
    /lacks valid Arkade server signature/i
  );

  // 7. Non-DEFAULT sighash byte (65-byte SIGHASH_ANYONECANPAY|ALL 0x81 or SIGHASH_NONE 0x02)
  for (const shType of [btc.SigHash.ALL_ANYONECANPAY, btc.SigHash.NONE]) {
    const nonDefault = sdk.Transaction.fromPSBT(noServer.toPSBT(), { allowUnknown: true });
    signPsbtWithKey(nonDefault, server, 0, [ckOut.script], [ckOut.amount], settleScript, shType);
    assert.throws(
      () =>
        verifyFinalArkTx({
          finalArkTxB64: base64.encode(nonDefault.toPSBT()),
          localArkTx: arkTx,
          localCheckpoints: [ck],
          requiredSignersByInput: [[user.pubHex, lpKey.pubHex]],
          serverXOnly: server.pubXOnly,
        }),
      /64-byte SigHash\.DEFAULT/i
    );
  }

  // 8. Forged server checkpoint signature & mismatched checkpoint txid
  const forgedCk = sdk.Transaction.fromPSBT(ck.toPSBT(), { allowUnknown: true });
  attachTapscriptSig(forgedCk, 0, server.pubXOnly, tapLeafHash(settleScript), new Uint8Array(64).fill(7));
  assert.throws(
    () =>
      verifyServerSignedCheckpoint({
        serverCkB64: base64.encode(forgedCk.toPSBT()),
        localCk: ck,
        serverXOnly: server.pubXOnly,
      }),
    /lacks valid Arkade server signature/i
  );
  const diffCkBuild = sdk.buildOffchainTx(
    [
      {
        txid: "bb".repeat(32),
        vout: 0,
        value: 200_000,
        tapLeafScript: arkTx.getInput(0).tapLeafScript[0],
        tapTree: base64.decode(base64.encode(arkTx.getInput(0).unknown[0][1])),
      },
    ],
    [{ script: userArk.pkScript, amount: 200_000n }],
    checkpointTapscript
  );
  assert.throws(
    () =>
      verifyServerSignedCheckpoint({
        serverCkB64: base64.encode(diffCkBuild.checkpoints[0].toPSBT()),
        localCk: ck,
        serverXOnly: server.pubXOnly,
      }),
    /Server checkpoint txid .* does not match expected/i
  );

  // Sanity: real serverCk still passes
  verifyServerSignedCheckpoint({
    serverCkB64: base64.encode(serverCk.toPSBT()),
    localCk: ck,
    serverXOnly: server.pubXOnly,
  });
});

test("LP 2-step close/roll/refund + malicious Ark refusal + finalize/recover server sig check", async () => {
  const mode = { maliciousArk: false, finalizeCalls: 0, submitCalls: 0, spot: "60000", virtualTxs: new Map() };
  const origGetInfo = sdk.RestArkProvider.prototype.getInfo;
  const origSubmitTx = sdk.RestArkProvider.prototype.submitTx;
  const origFinalizeTx = sdk.RestArkProvider.prototype.finalizeTx;
  const origGetVtxos = sdk.RestIndexerProvider.prototype.getVtxos;
  const origGetVirtualTxs = sdk.RestIndexerProvider.prototype.getVirtualTxs;
  const origGetVtxoChain = sdk.RestIndexerProvider.prototype.getVtxoChain;
  const origFetch = globalThis.fetch;

  sdk.RestArkProvider.prototype.getInfo = async () => INFO;
  sdk.RestArkProvider.prototype.submitTx = async (tx, cks) => {
    mode.submitCalls++;
    const parsed = sdk.Transaction.fromPSBT(base64.decode(tx));
    if (mode.submitGate) await mode.submitGate;
    if (mode.submitFail) throw new Error("Arkade unreachable");
    const prev = Array.from({ length: parsed.inputsLength }, (_, i) => parsed.getInput(i).witnessUtxo);
    const prevScripts = prev.map((w) => w.script);
    const prevAmounts = prev.map((w) => w.amount);
    if (!mode.maliciousArk) {
      for (let i = 0; i < parsed.inputsLength; i++) {
        const leaf = parsed.getInput(i).tapLeafScript[0][1].slice(0, -1);
        signPsbtWithKey(parsed, server, i, prevScripts, prevAmounts, leaf);
      }
    }
    const signedCks = cks.map((b64) => {
      const ck = sdk.Transaction.fromPSBT(base64.decode(b64));
      const leaf = ck.getInput(0).tapLeafScript[0][1].slice(0, -1);
      const w = ck.getInput(0).witnessUtxo;
      signPsbtWithKey(ck, server, 0, [w.script], [w.amount], leaf);
      const outB64 = base64.encode(ck.toPSBT());
      mode.virtualTxs.set(ck.id, outB64);
      return outB64;
    });
    const finalArkTx = base64.encode(parsed.toPSBT());
    mode.virtualTxs.set(parsed.id, finalArkTx);
    return { arkTxid: parsed.id, finalArkTx, signedCheckpointTxs: signedCks };
  };
  sdk.RestArkProvider.prototype.finalizeTx = async () => {
    mode.finalizeCalls++;
  };
  sdk.RestIndexerProvider.prototype.getVtxos = async ({ outpoints } = {}) => {
    const req = outpoints?.[0];
    if (!req) return { vtxos: [] };
    if (mode.virtualTxs.has(req.txid)) {
      const t = sdk.Transaction.fromPSBT(base64.decode(mode.virtualTxs.get(req.txid)));
      const out = t.getOutput(req.vout || 0);
      return {
        vtxos: [
          {
            txid: req.txid,
            vout: req.vout || 0,
            value: Number(out.amount),
            script: hex.encode(out.script),
            isSpent: false,
            expiresAt: new Date(Date.now() + 6 * DAY * 1000),
          },
        ],
      };
    }
    return { vtxos: [] };
  };
  sdk.RestIndexerProvider.prototype.getVirtualTxs = async (ids) => ({
    txs: ids.map((id) => mode.virtualTxs.get(id)).filter(Boolean),
  });
  sdk.RestIndexerProvider.prototype.getVtxoChain = async () => ({ chain: [] });
  globalThis.fetch = async (u) => {
    const url = String(u?.url || u);
    if (/coinbase\.com/.test(url)) return Response.json({ data: { amount: mode.spot } });
    if (/bitstamp/.test(url)) return Response.json({ last: mode.spot });
    return new Response("{}", { status: 503 });
  };

  let lp;
  const realDateNow = Date.now;
  try {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "lp-ck-hardening-"));
    const lpCoin = (c) => ({ txid: c.repeat(64), vout: 0, value: 400_000, expiresAt: new Date(Date.now() + 6 * DAY * 1000) });
    const startLp = async () => {
      const l = await createLpServer({
        enableHttp: false,
        dataDir,
        lpName: "hardening-lp",
        lpKeyHex: lpKey.privHex,
        relays: [],
      });
      l.wallet.getVtxos = async () => [lpCoin("a"), lpCoin("b"), lpCoin("c")];
      return l;
    };
    lp = await startLp();

    const userArk = buildDefaultArkScript(user.pubXOnly, server.pubXOnly, 2048n);
    const userLeaf = userArk.forfeit()[1].slice(0, -1);

    async function openPosition(userInputTxid) {
      const q = await lp.handleRpc("quote", { notional: 10, currency: "USD", side: "short", termSecs: DAY });
      const p = await lp.handleRpc("open/propose", {
        quoteId: q.quoteId,
        userPubHex: user.pubHex,
        manifestVersion: 4,
        userChangeScriptHex: hex.encode(userArk.pkScript),
        userInput: {
          txid: userInputTxid,
          vout: 0,
          value: 50_000,
          tapTreeHex: hex.encode(userArk.encode()),
          leafScriptHex: hex.encode(userLeaf),
        },
      });
      const arkTx = sdk.Transaction.fromPSBT(base64.decode(p.arkTxB64));
      const ck = sdk.Transaction.fromPSBT(base64.decode(p.userCkB64));
      const prev = [0, 1].map((i) => arkTx.getInput(i).witnessUtxo);
      signPsbtWithKey(arkTx, user, 0, prev.map((x) => x.script), prev.map((x) => x.amount), userLeaf);
      signPsbtWithKey(ck, user, 0, [userArk.pkScript], [50_000n], userLeaf);
      const manifestSig = p.disputeManifest
        ? hex.encode(schnorrSign(user, computeDisputeManifestHash(p.disputeManifest)))
        : undefined;
      return lp.handleRpc("open/finalize", {
        positionId: p.positionId,
        signedArkTxB64: base64.encode(arkTx.toPSBT()),
        signedUserCkB64: base64.encode(ck.toPSBT()),
        userManifestSigHex: manifestSig,
      });
    }

    // 1. Happy path open -> 2-step close/propose -> close/finalize(twoStep) -> close/finalize(signedCkB64)
    const pos1 = await openPosition("d".repeat(64));
    assert.equal(pos1.status, "open");
    assert.ok(pos1.finalArkTxB64);

    const cp = await lp.handleRpc("close/propose", { positionId: pos1.positionId });
    assert.equal(cp.checkpointTwoStep, true);
    const closeArk = sdk.Transaction.fromPSBT(base64.decode(cp.arkTxB64));
    const closeCk = sdk.Transaction.fromPSBT(base64.decode(cp.ckB64));
    const settleScript1 = hex.decode(pos1.settleScriptHex);
    const contractPk1 = hex.decode(pos1.contractPkScriptHex);
    signPsbtWithKey(closeArk, user, 0, [closeCk.getOutput(0).script], [closeCk.getOutput(0).amount], settleScript1);

    const finBefore = mode.finalizeCalls;
    const step1 = await lp.handleRpc("close/finalize", {
      positionId: pos1.positionId,
      signedArkTxB64: base64.encode(closeArk.toPSBT()),
      twoStep: true,
    });
    assert.equal(step1.step, "checkpoint");
    assert.equal(mode.finalizeCalls, finBefore, "LP did not finalize before user returned checkpoint sig");
    verifyFinalArkTx({
      finalArkTxB64: step1.finalArkTxB64,
      reportedArkTxid: step1.arkTxid,
      localArkTx: closeArk,
      localCheckpoints: [closeCk],
      requiredSignersByInput: [[user.pubHex, lpKey.pubHex]],
      serverXOnly: server.pubXOnly,
    });
    verifyServerSignedCheckpoint({
      serverCkB64: step1.serverCkB64,
      localCk: closeCk,
      serverXOnly: server.pubXOnly,
    });

    // User signs checkpoint only AFTER verifying finalArkTx
    signPsbtWithKey(closeCk, user, 0, [contractPk1], [BigInt(pos1.totalCollateralSats)], settleScript1);
    // Step 2 comes late (slow relays) and the LP restarted in between: the LP's half of the
    // checkpoint is in its store, so the submitted close still finalizes.
    await lp.close?.();
    lp = await startLp();
    Date.now = () => realDateNow() + 5 * 60_000;
    let closed1;
    try {
      closed1 = await lp.handleRpc("close/finalize", {
        positionId: pos1.positionId,
        arkTxid: step1.arkTxid,
        signedCkB64: base64.encode(closeCk.toPSBT()),
      });
    } finally {
      Date.now = realDateNow;
    }
    assert.equal(closed1.status, "closed");
    assert.equal(mode.finalizeCalls, finBefore + 1);

    // 2. Malicious Ark server omits serverArkSig during 2-step close -> LP refuses before storing checkpoint/finalizing
    const pos2 = await openPosition("e".repeat(64));
    const cp2 = await lp.handleRpc("close/propose", { positionId: pos2.positionId });
    const closeArk2 = sdk.Transaction.fromPSBT(base64.decode(cp2.arkTxB64));
    const closeCk2 = sdk.Transaction.fromPSBT(base64.decode(cp2.ckB64));
    signPsbtWithKey(closeArk2, user, 0, [closeCk2.getOutput(0).script], [closeCk2.getOutput(0).amount], hex.decode(pos2.settleScriptHex));
    mode.maliciousArk = true;
    const finBeforeMal = mode.finalizeCalls;
    await assert.rejects(
      () =>
        lp.handleRpc("close/finalize", {
          positionId: pos2.positionId,
          signedArkTxB64: base64.encode(closeArk2.toPSBT()),
          twoStep: true,
        }),
      /verification failed|lacks valid Arkade server signature/i
    );
    assert.equal(mode.finalizeCalls, finBeforeMal);
    mode.maliciousArk = false;

    // 3. Roll 2-step + Refund 2-step (using pos2)
    const rp = await lp.handleRpc("roll/propose", { positionId: pos2.positionId, manifestVersion: 4 });
    assert.equal(rp.checkpointTwoStep, true);
    const rollArk = sdk.Transaction.fromPSBT(base64.decode(rp.arkTxB64));
    const rollCk = sdk.Transaction.fromPSBT(base64.decode(rp.ckB64));
    const settleScript2 = hex.decode(pos2.settleScriptHex);
    signPsbtWithKey(rollArk, user, 0, [rollCk.getOutput(0).script], [rollCk.getOutput(0).amount], settleScript2);
    const rollManifestSig = rp.disputeManifest
      ? hex.encode(schnorrSign(user, computeDisputeManifestHash(rp.disputeManifest)))
      : undefined;
    const rollStep1 = await lp.handleRpc("roll/finalize", {
      positionId: pos2.positionId,
      signedArkTxB64: base64.encode(rollArk.toPSBT()),
      userManifestSigHex: rollManifestSig,
      twoStep: true,
    });
    assert.equal(rollStep1.step, "checkpoint");
    verifyFinalArkTx({
      finalArkTxB64: rollStep1.finalArkTxB64,
      reportedArkTxid: rollStep1.arkTxid,
      localArkTx: rollArk,
      localCheckpoints: [rollCk],
      requiredSignersByInput: [[user.pubHex, lpKey.pubHex]],
      serverXOnly: server.pubXOnly,
    });
    // The step-1 reply got lost: the same signed tx again gets the same reply from the LP's
    // store, without a second submit; an unsigned copy gets nothing.
    const submitsBefore = mode.submitCalls;
    const rollReplay = await lp.handleRpc("roll/finalize", {
      positionId: pos2.positionId,
      signedArkTxB64: base64.encode(rollArk.toPSBT()),
      userManifestSigHex: rollManifestSig,
      twoStep: true,
    });
    assert.equal(rollReplay.step, "checkpoint");
    assert.equal(rollReplay.replayed, true);
    assert.equal(rollReplay.arkTxid, rollStep1.arkTxid);
    assert.equal(rollReplay.finalArkTxB64, rollStep1.finalArkTxB64);
    assert.equal(rollReplay.serverCkB64, rollStep1.serverCkB64);
    assert.equal(mode.submitCalls, submitsBefore, "a replay submits nothing");
    await assert.rejects(
      () =>
        lp.handleRpc("roll/finalize", {
          positionId: pos2.positionId,
          signedArkTxB64: rp.arkTxB64,
          twoStep: true,
        }),
      /signature is missing or invalid/i
    );
    signPsbtWithKey(rollCk, user, 0, [hex.decode(pos2.contractPkScriptHex)], [BigInt(pos2.totalCollateralSats)], settleScript2);
    // Step 2 comes 30 min late (past the old 10-min limit) at an unchanged price: still finished
    Date.now = () => realDateNow() + 30 * 60_000;
    let rolled;
    try {
      rolled = await lp.handleRpc("roll/finalize", {
        positionId: pos2.positionId,
        arkTxid: rollStep1.arkTxid,
        signedCkB64: base64.encode(rollCk.toPSBT()),
      });
    } finally {
      Date.now = realDateNow;
    }
    assert.equal(rolled.vtxoTxid, rollStep1.arkTxid);

    // 4. Legacy 1-step close still works AND rejects malicious Ark server before finalizeTx
    const cpLegacy = await lp.handleRpc("close/propose", { positionId: pos2.positionId });
    const legArk = sdk.Transaction.fromPSBT(base64.decode(cpLegacy.arkTxB64));
    const legCk = sdk.Transaction.fromPSBT(base64.decode(cpLegacy.ckB64));
    const settleRolled = hex.decode(rolled.settleScriptHex);
    signPsbtWithKey(legArk, user, 0, [legCk.getOutput(0).script], [legCk.getOutput(0).amount], settleRolled);
    signPsbtWithKey(legCk, user, 0, [hex.decode(rolled.contractPkScriptHex)], [BigInt(rolled.totalCollateralSats)], settleRolled);
    const closedLegacy = await lp.handleRpc("close/finalize", {
      positionId: pos2.positionId,
      signedArkTxB64: base64.encode(legArk.toPSBT()),
      signedCkB64: base64.encode(legCk.toPSBT()),
    });
    assert.equal(closedLegacy.status, "closed");

    // 5. Orphan refund 2-step against an unrecorded contract created by open
    const orphanScript = buildDlcContractScript(user.pubXOnly, lpKey.pubXOnly, server.pubXOnly, 2048, null);
    const checkpointTap = sdk.CSVMultisigTapscript.decode(hex.decode(INFO.checkpointTapscript));
    const lpDefaultLeaf = lpKey;
    const lpArk = buildDefaultArkScript(lpKey.pubXOnly, server.pubXOnly, 2048);
    const create = sdk.buildOffchainTx(
      [
        { txid: "f1".repeat(32), vout: 0, value: 30_000, tapLeafScript: userArk.forfeit(), tapTree: userArk.encode() },
        { txid: "f2".repeat(32), vout: 0, value: 40_000, tapLeafScript: lpArk.forfeit(), tapTree: lpArk.encode() },
      ],
      [{ script: orphanScript.vtxoScript.pkScript, amount: 70_000n }],
      checkpointTap
    );
    mode.virtualTxs.set(create.checkpoints[0].id, base64.encode(create.checkpoints[0].toPSBT()));
    mode.virtualTxs.set(create.checkpoints[1].id, base64.encode(create.checkpoints[1].toPSBT()));
    mode.virtualTxs.set(create.arkTx.id, base64.encode(create.arkTx.toPSBT()));

    const refProp = await lp.handleRpc("refund/propose", {
      contractTxid: create.arkTx.id,
      contractVout: 0,
      contractTapTreeHex: hex.encode(orphanScript.vtxoScript.encode()),
      userPubHex: user.pubHex,
    });
    assert.equal(refProp.checkpointTwoStep, true);
    assert.equal(refProp.lpPubHex, lpKey.pubHex);
    const refArk = sdk.Transaction.fromPSBT(base64.decode(refProp.arkTxB64));
    const refCk = sdk.Transaction.fromPSBT(base64.decode(refProp.ckB64));
    const refSettle = hex.decode(refProp.settleScriptHex);
    signPsbtWithKey(refArk, user, 0, [refCk.getOutput(0).script], [refCk.getOutput(0).amount], refSettle);
    const refundStep1 = () =>
      lp.handleRpc("refund/finalize", {
        contractTxid: create.arkTx.id,
        signedArkTxB64: base64.encode(refArk.toPSBT()),
        twoStep: true,
      });
    // a failed submit leaves the proposal for another try
    mode.submitFail = true;
    await assert.rejects(refundStep1, /Arkade unreachable/);
    mode.submitFail = false;
    // a retry while the first submit is still running does not submit a second time
    const refSubmits = mode.submitCalls;
    let openGate;
    mode.submitGate = new Promise((r) => (openGate = r));
    const firstTry = refundStep1();
    await assert.rejects(refundStep1, /unknown pending refund/);
    openGate();
    mode.submitGate = null;
    const refStep1 = await firstTry;
    assert.equal(mode.submitCalls, refSubmits + 1);
    assert.equal((await refundStep1()).replayed, true);
    assert.equal(mode.submitCalls, refSubmits + 1);
    assert.equal(refStep1.step, "checkpoint");
    verifyFinalArkTx({
      finalArkTxB64: refStep1.finalArkTxB64,
      reportedArkTxid: refStep1.arkTxid,
      localArkTx: refArk,
      localCheckpoints: [refCk],
      requiredSignersByInput: [[user.pubHex, lpKey.pubHex]],
      serverXOnly: server.pubXOnly,
    });
    signPsbtWithKey(refCk, user, 0, [orphanScript.vtxoScript.pkScript], [70_000n], refSettle);
    const refDone = await lp.handleRpc("refund/finalize", {
      contractTxid: create.arkTx.id,
      arkTxid: refStep1.arkTxid,
      signedCkB64: base64.encode(refCk.toPSBT()),
    });
    assert.equal(refDone.refundTxid, refStep1.arkTxid);

    // 6. finalize/recover rejects pendingArkTx lacking a valid Arkade server signature
    const unSignedByServer = sdk.Transaction.fromPSBT(create.arkTx.toPSBT(), { allowUnknown: true });
    const prevS = create.checkpoints.map((c) => c.getOutput(0).script);
    const prevA = create.checkpoints.map((c) => c.getOutput(0).amount);
    signPsbtWithKey(unSignedByServer, lpDefaultLeaf, 1, prevS, prevA, lpArk.forfeit()[1].slice(0, -1));
    await assert.rejects(
      () =>
        lp.handleRpc("finalize/recover", {
          arkTxid: create.arkTx.id,
          finalArkTxB64: base64.encode(unSignedByServer.toPSBT()),
          checkpointsB64: create.checkpoints.map((c) => base64.encode(c.toPSBT())),
        }),
      /lacks valid Arkade server signature/i
    );

    // 7. A late step 2 of a close (short user) is refused while the price rose more than the LP's
    //    limit (0.5% by default) since step 1: that costs the LP. A fall costs only the user, whose
    //    wallet decides that for itself, so the LP finishes it.
    const pos3 = await openPosition("9".repeat(64));
    // The LP keeps the transactions of its own exit on the position (24 KB in a live test on
    // 2026-12-16). They are in no reply, so a position still fits in a NIP-17 message.
    const exitCache = { txid: pos3.vtxoTxid, chain: [{ txid: "ab".repeat(32) }], psbtsByTxid: { x: "A".repeat(40_000) } };
    lp.store.update((d) => void (d.positions[pos3.positionId].unrollCache = exitCache));
    const asked = await lp.handleRpc("positions", { userPubHex: user.pubHex, positionId: pos3.positionId }, user.pubHex);
    assert.equal(asked.positions[0].positionId, pos3.positionId);
    assert.equal("unrollCache" in asked.positions[0], false);
    assert.equal(asked.positions[0].contractTapTreeHex, pos3.contractTapTreeHex, "what the app needs is there");
    wrapGift(lpKey, user.pubHex, JSON.stringify({ type: "p2pfiat-rpc-res", reqId: "r", ok: true, result: asked }));
    assert.ok(lp.store.read().positions[pos3.positionId].unrollCache, "the LP itself keeps them while it is open");
    const cp3 = await lp.handleRpc("close/propose", { positionId: pos3.positionId });
    const closeArk3 = sdk.Transaction.fromPSBT(base64.decode(cp3.arkTxB64));
    const closeCk3 = sdk.Transaction.fromPSBT(base64.decode(cp3.ckB64));
    const settleScript3 = hex.decode(pos3.settleScriptHex);
    signPsbtWithKey(closeArk3, user, 0, [closeCk3.getOutput(0).script], [closeCk3.getOutput(0).amount], settleScript3);
    const step3 = await lp.handleRpc("close/finalize", {
      positionId: pos3.positionId,
      signedArkTxB64: base64.encode(closeArk3.toPSBT()),
      twoStep: true,
    });
    signPsbtWithKey(closeCk3, user, 0, [hex.decode(pos3.contractPkScriptHex)], [BigInt(pos3.totalCollateralSats)], settleScript3);
    const finish3 = () =>
      lp.handleRpc("close/finalize", {
        positionId: pos3.positionId,
        arkTxid: step3.arkTxid,
        signedCkB64: base64.encode(closeCk3.toPSBT()),
      });
    const fin3Before = mode.finalizeCalls;
    mode.spot = "63000";
    Date.now = () => realDateNow() + 20 * 60_000;
    await assert.rejects(finish3, /price moved 5\.00% against the LP/);
    // step 1 again is refused too, so the user's wallet never signs what the LP will not finish
    const replay3 = () =>
      lp.handleRpc("close/finalize", {
        positionId: pos3.positionId,
        signedArkTxB64: base64.encode(closeArk3.toPSBT()),
        twoStep: true,
      });
    await assert.rejects(replay3, /price moved 5\.00% against the LP/);
    assert.equal(mode.finalizeCalls, fin3Before);
    mode.spot = "57000";
    Date.now = () => realDateNow() + 40 * 60_000;
    assert.equal((await replay3()).replayed, true);
    const closed3 = await finish3();
    Date.now = realDateNow;
    assert.equal(closed3.status, "closed");
    assert.equal("unrollCache" in closed3, false);
    assert.equal("unrollCache" in lp.store.read().positions[pos3.positionId], false, "dropped once closed");
    assert.equal(mode.finalizeCalls, fin3Before + 1);

    // 8. Nor is step 1 answered again after the 7 days, or for a position no longer open
    for (const [change, refusal] of [
      [{ days: 8 }, /close checkpoint expired/],
      [{ status: "disputed" }, /the position is disputed/],
    ]) {
      const p = await openPosition((change.days ? "7" : "8").repeat(64));
      const prop = await lp.handleRpc("close/propose", { positionId: p.positionId });
      const tx = sdk.Transaction.fromPSBT(base64.decode(prop.arkTxB64));
      const ck = sdk.Transaction.fromPSBT(base64.decode(prop.ckB64));
      signPsbtWithKey(tx, user, 0, [ck.getOutput(0).script], [ck.getOutput(0).amount], hex.decode(p.settleScriptHex));
      const step1 = () =>
        lp.handleRpc("close/finalize", {
          positionId: p.positionId,
          signedArkTxB64: base64.encode(tx.toPSBT()),
          twoStep: true,
        });
      assert.equal((await step1()).step, "checkpoint");
      if (change.status) lp.store.update((d) => void (d.positions[p.positionId].status = change.status));
      if (change.days) Date.now = () => realDateNow() + change.days * 86_400_000;
      await assert.rejects(step1, refusal);
      Date.now = realDateNow;
    }
  } finally {
    Date.now = realDateNow;
    await lp?.close?.().catch?.(() => {});
    sdk.RestArkProvider.prototype.getInfo = origGetInfo;
    sdk.RestArkProvider.prototype.submitTx = origSubmitTx;
    sdk.RestArkProvider.prototype.finalizeTx = origFinalizeTx;
    sdk.RestIndexerProvider.prototype.getVtxos = origGetVtxos;
    sdk.RestIndexerProvider.prototype.getVirtualTxs = origGetVirtualTxs;
    sdk.RestIndexerProvider.prototype.getVtxoChain = origGetVtxoChain;
    globalThis.fetch = origFetch;
    setTimeout(() => process.exit(process.exitCode || 0), 200).unref();
  }
});

test("two-phase v5/v6 offchain dispute + BlindExitWatcher refusal on missing serverArkSig + kind:8881 parser", async () => {
  const fx = buildTestSettleOffchain(server);
  const oraclesByPub = new Map([
    [fx.o1.pubHex, fx.o1],
    [fx.o2.pubHex, fx.o2],
    [fx.o3.pubHex, fx.o3],
  ]);
  const openedAt = 1_795_000_000;
  const endsAt = openedAt + 86_400;
  const targetSlot = openedAt + 600;
  const txid = "cc".repeat(32);

  const { vtxoScript, disputeClosure } = buildDlcContractScript(
    user.pubXOnly,
    lpKey.pubXOnly,
    server.pubXOnly,
    2048,
    fx.quorum,
    { offchainDisputeV5: true, blindOracleV6: true }
  );
  const manifest = buildDisputeManifest({
    contractId: "pos-2phase-1",
    txid,
    currency: "USD",
    side: "short",
    totalSats: 200_000,
    notional: 100,
    openedAt,
    fundingBps: 3,
    userPubHex: user.pubHex,
    lpKey,
    contractScript: vtxoScript,
    disputeClosure,
    endsAt,
    userArkScriptHex: hex.encode(fx.userArk.pkScript),
    lpArkScriptHex: hex.encode(fx.lpArk.pkScript),
    arkServerPubkeyHex: server.pubHex,
  });
  manifest.user_manifest_sig_hex = hex.encode(schnorrSign(user, computeDisputeManifestHash(manifest)));

  const leaves = disputeLeavesFromTapTree({
    tapTreeHex: hex.encode(vtxoScript.encode()),
    pkScriptHex: hex.encode(vtxoScript.pkScript),
    oracleQuorum: fx.quorum,
    serverPubHex: server.pubHex,
  });

  // 2-phase mock Nostracle: refuses ck_signature_hex in stage "ark"; requires valid server sig on final_ark_tx_b64 in stage "checkpoint"
  const published8881 = [];
  const twoPhaseOracleRequest = async (pub, params) => {
    const oKey = oraclesByPub.get(pub.toLowerCase());
    if (params.ark_stage === "checkpoint") {
      assert.ok(params.final_ark_tx_b64, "checkpoint phase must include final_ark_tx_b64");
      const finalTx = sdk.Transaction.fromPSBT(base64.decode(params.final_ark_tx_b64));
      const inp0 = finalTx.getInput(0);
      const leafScript = inp0.tapLeafScript[0][1].subarray(0, -1);
      const leafHashHex = hex.encode(tapLeafHash(leafScript));
      const w = inp0.witnessUtxo;
      const sh = finalTx.preimageWitnessV1(0, [w.script], btc.SigHash.DEFAULT, [w.amount], -1, leafScript, 0xc0);
      const srvSig = (inp0.tapScriptSig || []).find(
        ([k]) => hex.encode(k.pubKey) === server.pubHex && hex.encode(k.leafHash) === leafHashHex
      )?.[1];
      assert.ok(srvSig && schnorr.verify(srvSig, sh, server.pubXOnly), "oracle verifies server signature on final_ark_tx_b64");

      // Publish kind:8881 record with final_ark_tx_b64
      const content = JSON.stringify({
        type: "p2pfiat-dispute-signature",
        oracle_pubkey_hex: oKey.pubHex,
        vtxo_outpoint: manifest.vtxo_outpoint,
        dispute_mode: "ark",
        dispute_script_hex: hex.encode(leafScript),
        dispute_timestamp: params.dispute_timestamp,
        final_ark_tx_b64: params.final_ark_tx_b64,
      });
      const ev = {
        kind: DISPUTE_RECORD_KIND,
        pubkey: oKey.pubHex,
        created_at: targetSlot,
        tags: [["x", manifest.vtxo_outpoint]],
        content,
      };
      ev.id = computeEventId(ev);
      ev.sig = hex.encode(schnorrSign(oKey, hex.decode(ev.id)));
      published8881.push(ev);

      return { ck_signature_hex: hex.encode(schnorrSign(oKey, hex.decode(params.ck_sighash_hex))) };
    }
    assert.equal(params.ark_stage, "ark");
    return { ark_signature_hex: hex.encode(schnorrSign(oKey, hex.decode(params.ark_sighash_hex))) };
  };

  // Phase 2a: collect ONLY ark_signature_hex
  const collected = await collectOffchainDisputeSigs({
    manifest,
    disputeTimestamp: targetSlot,
    spot: 100_000,
    tapTreeHex: hex.encode(vtxoScript.encode()),
    checkpointTapscript: fx.checkpointTapscript,
    leaves,
    oracles: fx.quorum.oracles,
    request: twoPhaseOracleRequest,
    partyPubHex: user.pubHex,
    signParty: (h) => schnorrSign(user, h),
    targetSlotEpoch: targetSlot,
    slotAttestations: [],
  });
  assert.equal(collected.needsCkPhase, true);
  assert.equal(collected.oracleSigsByPub.get(collected.leaf.pubkeysHex[0]).ckSig, null);

  // Attach ONLY arkTx sigs -> submitTx -> server signs finalArkTx & ck -> verify -> Phase 2b -> finalize
  const { signedArkTx } = attachOffchainDisputeArkSigs({
    built: collected.built,
    leaf: collected.leaf,
    partyPubHex: user.pubHex,
    partyArkSig: collected.partyArkSig,
    oracleSigsByPub: collected.oracleSigsByPub,
  });
  const finalArkServerSigned = sdk.Transaction.fromPSBT(signedArkTx.toPSBT(), { allowUnknown: true });
  signPsbtWithKey(
    finalArkServerSigned,
    server,
    0,
    [collected.built.ck.getOutput(0).script],
    [collected.built.ck.getOutput(0).amount],
    collected.leaf.script
  );
  const finalArkTxB64 = base64.encode(finalArkServerSigned.toPSBT());
  verifyFinalArkTx({
    finalArkTxB64,
    reportedArkTxid: collected.built.arkTx.id,
    localArkTx: collected.built.arkTx,
    localCheckpoints: [collected.built.ck],
    requiredSignersByInput: [[user.pubHex, ...collected.leaf.pubkeysHex]],
    serverXOnly: server.pubXOnly,
  });

  // collectOffchainDisputeCkSigs rejects unsigned final_ark_tx_b64 via the oracle gate
  await assert.rejects(
    () =>
      collectOffchainDisputeCkSigs({
        built: collected.built,
        leaf: collected.leaf,
        finalArkTxB64: base64.encode(signedArkTx.toPSBT()),
        partyArkSig: collected.partyArkSig,
        partyCkSig: collected.partyCkSig,
        oracleSigsByPub: collected.oracleSigsByPub,
        oracles: fx.quorum.oracles,
        request: twoPhaseOracleRequest,
      }),
    /oracle verifies server signature|Missing checkpoint signatures/i
  );

  // Happy Phase 2b
  const ckPhase = await collectOffchainDisputeCkSigs({
    built: collected.built,
    leaf: collected.leaf,
    finalArkTxB64,
    partyArkSig: collected.partyArkSig,
    partyCkSig: collected.partyCkSig,
    oracleSigsByPub: collected.oracleSigsByPub,
    oracles: fx.quorum.oracles,
    request: twoPhaseOracleRequest,
  });
  const { signedCk } = attachOffchainDisputeCkSigs({
    built: collected.built,
    leaf: collected.leaf,
    partyPubHex: user.pubHex,
    partyCkSig: collected.partyCkSig,
    oracleSigsByPub: ckPhase.oracleSigsByPub,
  });
  signPsbtWithKey(signedCk, server, 0, [vtxoScript.pkScript], [200_000n], collected.leaf.script);
  sdk.verifyTapscriptSignatures(signedCk, 0, [user.pubHex, ...collected.leaf.pubkeysHex, server.pubHex]);

  // parseOffchainDisputeArkTxs verifies published kind:8881 records & rejects tampering
  const parsed8881 = parseOffchainDisputeArkTxs(published8881, manifest.vtxo_outpoint, fx.quorum.oracles, manifest, {
    serverXOnly: server.pubXOnly,
  });
  assert.equal(parsed8881.length, 2);
  assert.equal(parsed8881[0].arkTxid, collected.built.arkTx.id);

  // Rejects forged Nostr event sig, tampered payout script, or missing server sig
  const badEvSig = { ...published8881[0], sig: "00".repeat(64) };
  const badServerManifest = { ...manifest, ark_server_pubkey_hex: evilKey.pubHex };
  const badPayoutManifest = { ...manifest, user_ark_script_hex: `5120${"99".repeat(32)}` };
  assert.equal(
    parseOffchainDisputeArkTxs([badEvSig], manifest.vtxo_outpoint, fx.quorum.oracles, manifest, {
      serverXOnly: server.pubXOnly,
    }).length,
    0
  );
  assert.equal(
    parseOffchainDisputeArkTxs([published8881[0]], manifest.vtxo_outpoint, fx.quorum.oracles, badServerManifest, {
      serverXOnly: evilKey.pubXOnly,
    }).length,
    0
  );
  assert.equal(
    parseOffchainDisputeArkTxs([published8881[0]], manifest.vtxo_outpoint, fx.quorum.oracles, badPayoutManifest, {
      serverXOnly: server.pubXOnly,
    }).length,
    0
  );

  // BlindExitWatcher: 2-phase happy path AND refusal when Ark server omits serverArkSig on finalArkTx
  const mHashHex = hex.encode(computeDisputeManifestHash(manifest));
  const exitSigHex = hex.encode(
    schnorrSign(user, computeExitRequestHash(mHashHex, user.pubHex, targetSlot))
  );
  const make8882 = (oKey) => {
    const ev = {
      kind: 8882,
      pubkey: oKey.pubHex,
      created_at: targetSlot - 60,
      tags: [["x", manifest.vtxo_outpoint]],
      content: JSON.stringify({
        type: "p2pfiat-exit-request",
        oracle_pubkey_hex: oKey.pubHex,
        vtxo_outpoint: manifest.vtxo_outpoint,
        requester_pubkey_hex: user.pubHex,
        target_slot_epoch: targetSlot,
        manifest_hash_hex: mHashHex,
        exit_request_sig_hex: exitSigHex,
        dispute_mode: "ark",
      }),
    };
    ev.id = computeEventId(ev);
    ev.sig = hex.encode(schnorrSign(oKey, hex.decode(ev.id)));
    return ev;
  };
  const basePos = {
    positionId: "pos-bw-1",
    status: "open",
    vtxoTxid: txid,
    vtxoVout: 0,
    contractTapTreeHex: hex.encode(vtxoScript.encode()),
    contractPkScriptHex: hex.encode(vtxoScript.pkScript),
    oracleQuorum: fx.quorum,
    disputeManifest: manifest,
  };

  for (const maliciousArk of [true, false]) {
    const pos = structuredClone(basePos);
    let finalized = false;
    const watcher = createBlindExitWatcher({
      store: {
        read: () => ({ positions: { [pos.positionId]: pos } }),
        update: (fn) => fn({ positions: { [pos.positionId]: pos } }),
      },
      arkProvider: {
        submitTx: async (arkB64, cks) => {
          const parsedArk = sdk.Transaction.fromPSBT(base64.decode(arkB64));
          const lpLeaf = leaves.find((l) => l.mode === "ark" && l.partyPubHex === lpKey.pubHex);
          if (!maliciousArk) {
            const w = parsedArk.getInput(0).witnessUtxo;
            signPsbtWithKey(parsedArk, server, 0, [w.script], [w.amount], lpLeaf.script);
          }
          const ck = sdk.Transaction.fromPSBT(base64.decode(cks[0]));
          signPsbtWithKey(ck, server, 0, [vtxoScript.pkScript], [200_000n], lpLeaf.script);
          return {
            arkTxid: parsedArk.id,
            finalArkTx: base64.encode(parsedArk.toPSBT()),
            signedCheckpointTxs: [base64.encode(ck.toPSBT())],
          };
        },
        finalizeTx: async () => {
          finalized = true;
        },
      },
      lpKey,
      serverXOnly: server.pubXOnly,
      checkpointTapscript: fx.checkpointTapscript,
      fetchExitRequests: async () => [make8882(fx.o1), make8882(fx.o2), make8882(fx.o3)],
      requestDisputeSig: twoPhaseOracleRequest,
      fetchSlotProofs: async () => ({
        proofs: [],
        pricesByOracle: new Map([
          [fx.o1.pubHex, 100_000],
          [fx.o2.pubHex, 100_000],
          [fx.o3.pubHex, 100_000],
        ]),
      }),
      nowSecs: () => targetSlot + 10,
      log: {},
    });

    if (maliciousArk) {
      await assert.rejects(() => watcher.checkPosition(pos), /lacks valid Arkade server signature/i);
      assert.equal(finalized, false);
      assert.equal(pos.status, "open");
    } else {
      const out = await watcher.checkPosition(pos);
      assert.equal(out.status, "settled");
      assert.equal(finalized, true);
      assert.equal(pos.status, "closed");
      assert.ok(pos.finalArkTxB64);
    }
  }
});
