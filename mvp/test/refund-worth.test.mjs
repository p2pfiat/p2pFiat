// A position the LP says it does not know is paid back. That may only be an open that failed at the
// LP: after a move of the price, or a roll, what each side "put in" is not what the user is owed.
import test from "node:test";
import assert from "node:assert/strict";

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => mem.get(k) ?? null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

import * as sdk from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { randomEvenKey } from "../src/crypto.mjs";
import { buildDefaultArkScript } from "../src/contract.mjs";
import { checkRefundPayout } from "../web/src/settle-check.js";
const W = await import("../web/src/wallet.js");

const now = Math.floor(Date.now() / 1000);
const pos = (extra = {}) => ({
  positionId: "a", status: "open", side: "short", currency: "USD", notional: 100, openedAt: now, lastRolledAt: now, fundingRateBpsPerDay: 0,
  userCollateralSats: 166_667, lpCollateralSats: 166_667, totalCollateralSats: 333_334, vtxoVout: 0, lpTransport: "nostr-nip17", ...extra,
});

test("a refund pays about what the position is worth", () => {
  const check = (payoutSats, spot, extra) => checkRefundPayout(pos(extra), { spot, payoutSats, nowSecs: now });
  check(166_667, 60_000); // the open just failed
  check(166_667, 59_600); // the price moved a little meanwhile
  check(166_667, 70_000); // more than it is worth
  assert.throws(() => check(166_667, 45_000), /worth 222222 .*Nostracles/);
  assert.throws(() => check(330, 60_000), /refusing to sign/);
  assert.throws(() => check(166_667, 80_000, { side: "long" }), /refusing to sign/);
  assert.throws(() => check(166_667, 0), (e) => e.noIndependentSpot === true);
});

const user = randomEvenKey();
const lp = randomEvenKey();
const server = randomEvenKey();
const mine = buildDefaultArkScript(user.pubXOnly, server.pubXOnly, 2048n);
const theirs = buildDefaultArkScript(lp.pubXOnly, server.pubXOnly, 2048n).pkScript;
const contract = buildDefaultArkScript(server.pubXOnly, server.pubXOnly, 2048n); // any script will do
const tx = (inputs, outputs) => {
  const t = new sdk.Transaction({ version: 3, allowUnknown: true });
  for (const [i, [script, amount]] of inputs.entries()) t.addInput({ txid: String(i + 1).repeat(64), index: 0, witnessUtxo: { script, amount } });
  for (const [script, amount] of outputs) t.addOutput({ script, amount });
  return t;
};
const b64 = (t) => base64.encode(t.toPSBT());

/** A wallet whose LP does not know the position; its contract was made from `inputs`. */
function setup({ inputs, extras = [], payout, spot, position = {} }) {
  const createTx = tx(inputs, [[contract.pkScript, 333_334n], ...extras]);
  const checkpoints = inputs.map((c) => tx([c], [c]));
  const asked = [];
  let signed = false;
  mem.clear();
  W.savePositions({
    a: pos({ vtxoTxid: createTx.id, contractPkScriptHex: hex.encode(contract.pkScript), contractTapTreeHex: "00", lpPubkey: lp.pubHex, ...position }),
  });
  const w = Object.create(W.BrowserP2pFiatWallet.prototype);
  Object.assign(w, {
    userKey: W.keyFromHex(user.privHex),
    userArkScript: mine,
    wallet: {},
    _spotGuard: async () => spot,
    _outpointExists: async () => true,
    _assertNoHalfDoneStep: async () => {},
    _assertWentThrough: async () => {},
    _twoStepFinalize: async () => ((signed = true), { reply: null }),
    indexerProvider: { getVirtualTxs: async ([id]) => ({ txs: id === createTx.id ? [b64(createTx)] : checkpoints.map(b64) }) },
    callLp: async (_, method) => {
      asked.push(method);
      if (method === "close/propose") throw new Error("unknown positionId");
      const out = [mine.pkScript, BigInt(payout)];
      return {
        checkpointTwoStep: true,
        lpPubHex: lp.pubHex,
        settleScriptHex: "51",
        ckB64: b64(tx([[contract.pkScript, 333_334n]], [[contract.pkScript, 333_334n]])),
        arkTxB64: b64(tx([[contract.pkScript, 333_334n]], [out, [theirs, 333_334n - BigInt(payout)]])),
      };
    },
  });
  return { w, asked, signed: () => signed, position: () => W.loadPositions().a };
}
const opened = [[mine.pkScript, 166_667n], [theirs, 166_667n]];

test("an open that failed at the LP is refunded when the user closes it", async () => {
  const s = setup({ inputs: opened, payout: 166_667, spot: 60_000 });
  await s.w.closePosition("a");
  assert.deepEqual([s.asked, s.signed(), s.position().status, s.position().refunded], [["close/propose", "refund/propose"], true, "closed", true]);
});

test("an LP that lost by the price cannot pay back only what was put in", async () => {
  const s = setup({ inputs: opened, payout: 166_667, spot: 45_000 });
  await assert.rejects(s.w.closePosition("a"), /worth 222222/);
  assert.deepEqual([s.signed(), s.position().status], [false, "open"]);
});

test("after a roll the wallet put nothing in: the refund still pays what it is worth", async () => {
  // the roll paid the yield out, so its own share even counts as less than nothing
  const roll = { inputs: [[contract.pkScript, 334_334n]], extras: [[mine.pkScript, 1_000n]], spot: 60_000 };
  let s = setup({ ...roll, payout: 330 });
  await assert.rejects(s.w.closePosition("a"), /pays 330 sats; the position is worth 166667/);
  assert.deepEqual([s.signed(), s.position().status], [false, "open"]);
  // the same for a contract without a position: nothing here says what is owed
  await assert.rejects(
    s.w.refundOrphanContract({ contractTxid: "00", createTx: tx(roll.inputs, [[contract.pkScript, 1_000n], ...roll.extras]), checkpoints: [], target: {} }),
    /share is not known/
  );
  s = setup({ ...roll, payout: 166_667 });
  await s.w.closePosition("a");
  assert.equal(s.position().status, "closed");
});

test("without a price of its own the wallet signs no refund", async () => {
  const s = setup({ inputs: opened, payout: 166_667, spot: 0 });
  await assert.rejects(s.w.closePosition("a"), /No independent BTC price/);
  assert.equal(s.signed(), false);
});
