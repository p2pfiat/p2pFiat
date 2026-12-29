// The LP's money on Bitcoin, and moving a chosen amount of it to Arkade.
import test from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { chooseBitcoinCoins, createLpBitcoin, MIN_TO_ARKADE_SATS } from "../src/lp-bitcoin.mjs";
import { buildDefaultArkScript } from "../src/contract.mjs";
import { randomEvenKey } from "../src/crypto.mjs";

const NET = btc.TEST_NETWORK;
const DELAY = 2_048;
const TIP = 1_800_000_000;
const lpKey = randomEvenKey();
const [server, former] = [randomEvenKey(), randomEvenKey()];
const scripts = [server, former].map((k) => buildDefaultArkScript(lpKey.pubXOnly, k.pubXOnly, BigInt(DELAY)));
const addressOf = (script) => btc.Address(NET).encode(btc.OutScript.decode(script));
const fee = btc.p2tr(lpKey.pubXOnly, undefined, NET);
const boarding = btc.p2tr(randomEvenKey().pubXOnly, undefined, NET).address;
const txid = (n) => String(n).padStart(64, "0");

/** A chain with the LP's coins on it: [n, sats, where, { age, confirmed, arkade }]. */
function lpOn(coins, { extraScripts = [], onBoarding, feesInUse = false, feeRate = 2, refuse = false } = {}) {
  const at = { pool: addressOf(scripts[0].pkScript), former: addressOf(scripts[1].pkScript), fees: fee.address, boarding };
  const utxos = (address) =>
    coins
      .filter(([, , where]) => at[where] === address)
      .map(([n, value, , { age = 100_000, confirmed = true } = {}]) => ({ txid: txid(n), vout: n, value, status: confirmed ? { confirmed, block_time: TIP - age } : { confirmed } }));
  const state = { sent: [], asked: 0, feeRate, feesInUse, now: 0 };
  const lp = createLpBitcoin({
    scripts: [...scripts, ...extraScripts], exitDelaySecs: DELAY, lpKey, feeAddress: fee.address, network: NET,
    getBoardingAddress: async () => (onBoarding?.(state), boarding),
    getFeeRate: async () => state.feeRate,
    feesInUse: () => state.feesInUse,
    now: () => state.now,
    esplora: async (path, body) => {
      state.asked += 1;
      const m = /^\/address\/(\w+)\/utxo$/.exec(path);
      if (m) return utxos(m[1]);
      if (path === "/blocks/tip/hash") return "tip";
      if (path === "/block/tip") return { mediantime: TIP };
      if (path === "/tx" && refuse) throw new Error("refused");
      if (path === "/tx" && body) return state.sent.push(body), "ok";
      throw new Error(`unexpected ${path}`);
    },
    indexerProvider: {
      getVtxos: async ({ outpoints }) => {
        assert.ok(outpoints.length <= 20);
        return { vtxos: outpoints.flatMap((o) => { const c = coins.find(([n]) => txid(n) === o.txid); return c[3]?.arkade === null ? [] : [{ ...o, isUnrolled: true, isSpent: false, ...c[3]?.arkade }]; }) };
      },
    },
  });
  return { lp, state };
}
const parse = (raw) => btc.Transaction.fromRaw(hex.decode(raw), { allowUnknownOutputs: true, allowUnknownInputs: true, disableScriptCheck: true });

test("only coins that Arkade still counts as the LP's are its money", async () => {
  const { lp } = lpOn([
    [1, 80_000, "pool"],
    [2, 37_000, "former"],
    [3, 50_000, "pool", { age: 600 }],
    [4, 11_000, "pool", { arkade: { isSpent: true, spentBy: txid(9) } }], // paid to somebody on Arkade
    [5, 12_000, "pool", { arkade: { arkTxId: txid(9) } }],
    [6, 13_000, "pool", { arkade: { settledBy: txid(9) } }],
    [7, 14_000, "pool", { arkade: { isUnrolled: false } }],
    [8, 15_000, "pool", { arkade: null }], // Arkade does not know it
    [10, 20_000, "fees"],
    [11, 5_000, "fees", { confirmed: false }],
    [12, 7_000, "boarding"],
  ]);
  const s = await lp.summary();
  assert.deepEqual(s, {
    readySats: 137_000, poolSats: 167_000, waitingSats: 50_000, waitingUntil: TIP - 600 + DELAY + 600, feeSats: 25_000, feesInUse: false, boardingSats: 7_000, minSats: MIN_TO_ARKADE_SATS,
  });
  const p = await lp.plan({ amountSats: "max" });
  assert.deepEqual(p.coins.map((c) => c.vout), [1, 2, 10]);
  assert.equal(p.amountSats + p.feeSats, 137_000);
});

test("the chosen amount arrives exactly; the rest goes to the fee address", async () => {
  const { lp, state } = lpOn([[1, 80_000, "pool"], [2, 37_000, "former"], [10, 20_000, "fees"]]);
  const p = await lp.plan({ amountSats: 100_000 });
  assert.deepEqual([p.amountSats, p.coins.map((c) => c.vout)], [100_000, [1, 2]]);
  assert.equal(p.changeSats, 117_000 - 100_000 - p.feeSats);
  assert.equal(p.leftForFeesSats, 20_000 + p.changeSats);
  assert.deepEqual(state.sent, [], "a plan sends nothing");

  const r = await lp.move({ amountSats: 100_000, maxFee: p.feeSats });
  const tx = parse(state.sent[0]);
  assert.equal(tx.id, r.txid);
  assert.deepEqual([0, 1].map((i) => [tx.getOutputAddress(i, NET), Number(tx.getOutput(i).amount)]), [[boarding, 100_000], [fee.address, p.changeSats]]);

  // every input is signed for its own coin, with the exit delay
  const prev = scripts.map((x) => x.pkScript);
  for (const i of [0, 1]) {
    const [sig, leaf] = tx.getInput(i).finalScriptWitness;
    assert.equal(hex.encode(leaf), hex.encode(scripts[i].exit()[1].slice(0, -1)));
    assert.equal(tx.getInput(i).sequence, (1 << 22) | (DELAY / 512));
    assert.ok(schnorr.verify(sig, tx.preimageWitnessV1(i, prev, btc.SigHash.DEFAULT, [80_000n, 37_000n], -1, leaf, 0xc0), lpKey.pubXOnly));
  }
});

test("the fee address is used last, and not while an exit needs it", async () => {
  const { lp, state } = lpOn([[1, 30_000, "pool"], [10, 20_000, "fees"], [11, 60_000, "fees"]]);
  assert.deepEqual((await lp.plan({ amountSats: 20_000 })).coins.map((c) => c.vout), [1]);
  const p = await lp.move({ amountSats: 80_000, maxFee: 1_000, allowFees: true });
  assert.deepEqual(p.coins.map((c) => c.vout), [1, 11]);
  const tx = parse(state.sent[0]);
  const [sig] = tx.getInput(1).finalScriptWitness;
  const hash = tx.preimageWitnessV1(1, [scripts[0].pkScript, fee.script], btc.SigHash.DEFAULT, [30_000n, 60_000n]);
  assert.ok(schnorr.verify(sig, hash, fee.script.slice(2)));

  state.feesInUse = true;
  state.now = 600_000; // long after the first one
  await assert.rejects(lp.move({ amountSats: 80_000, maxFee: 1_000, allowFees: true }), /not enough on Bitcoin: 30000 sats can be used/);
  assert.equal((await lp.plan({ amountSats: "max" })).coins.length, 1);
  assert.equal(state.sent.length, 1);
});

test("a coin just used is not offered again, also when the explorer still shows it", async () => {
  const { lp, state } = lpOn([[1, 30_000, "pool"], [10, 20_000, "fees"]]);
  await lp.move({ amountSats: 25_000, maxFee: 1_000 });
  assert.equal((await lp.summary()).readySats, 20_000);
  await assert.rejects(lp.move({ amountSats: 25_000, maxFee: 1_000, allowFees: true }), /not enough on Bitcoin: 20000/);
  assert.equal(state.sent.length, 1);
  // refused by the explorer: the coin stays
  const other = lpOn([[1, 30_000, "pool"]], { refuse: true });
  await assert.rejects(other.lp.move({ amountSats: 25_000, maxFee: 1_000 }), /refused/);
  assert.equal((await other.lp.summary()).readySats, 30_000);
});

test("amounts and fees that cannot be are refused, and nothing is sent", async () => {
  const { lp, state } = lpOn([[1, 30_000, "pool"]]);
  for (const amountSats of [0, -5, 999, 1_000.5, "20000", "all", null, undefined, NaN, Infinity]) {
    await assert.rejects(lp.move({ amountSats, maxFee: 10_000 }), /whole number of at least 1000/, String(amountSats));
  }
  await assert.rejects(lp.move({ amountSats: 30_000, maxFee: 10_000 }), /not enough on Bitcoin/);
  // the fee rate went up between the plan and the yes
  const { feeSats } = await lp.plan({ amountSats: 20_000 });
  state.feeRate = 50;
  await assert.rejects(lp.move({ amountSats: 20_000, maxFee: Math.ceil(feeSats * 1.2) }), /the fee is \d+ sats now/);
  for (const maxFee of [undefined, null, NaN, "x"]) await assert.rejects(lp.move({ amountSats: 20_000, maxFee }), /the fee is/);
  assert.deepEqual(state.sent, []);
  await assert.rejects(lpOn([]).lp.plan({ amountSats: "max" }), /too little on Bitcoin/);
});

test("the chosen coins always add up", () => {
  const coins = [40_000, 9_000, 2_500, 300].map((value, i) => ({ kind: i % 2 ? "fees" : "pool", vout: i, value, ready: true }));
  const total = 51_800;
  for (const rate of [0, 1, 3.7, 20]) {
    for (let amount = 1_000; amount < total; amount += 487) {
      let p;
      try {
        p = chooseBitcoinCoins(coins, amount, rate);
      } catch (err) {
        assert.match(err.message, /not enough/);
        continue;
      }
      const used = p.coins.reduce((n, c) => n + c.value, 0);
      assert.equal(p.amountSats, amount);
      assert.equal(used, p.amountSats + p.feeSats + p.changeSats);
      assert.ok(p.changeSats === 0 || p.changeSats >= 546);
      assert.ok(p.feeSats >= 100 * Math.max(1, rate) && p.feeSats < 420 * Math.max(1, rate) + 600, `${amount} at ${rate}: ${p.feeSats}`);
    }
  }
  // at a high rate, a coin that costs more to spend than it holds stays out of "max"
  assert.ok(!chooseBitcoinCoins(coins, "max", 20).coins.some((c) => c.value === 300));
});

test("a coin that costs more to spend than it holds is not used for a fixed amount either", () => {
  const c = (kind, value) => ({ kind, value, ready: true });
  const coins = [c("pool", 40_000), c("pool", 300), c("fees", 9_000)];
  for (const amount of [42_000, 44_000]) {
    const p = chooseBitcoinCoins(coins, amount, 20);
    assert.deepEqual(p.coins.map((x) => x.value), [40_000, 9_000]);
    assert.equal(p.amountSats + p.feeSats + p.changeSats, 49_000);
  }
});

test("a server key named twice does not count a coin twice", async () => {
  const { lp, state } = lpOn([[1, 30_000, "pool"]], { extraScripts: [scripts[0], scripts[1]] });
  assert.equal((await lp.summary()).poolSats, 30_000);
  await lp.move({ amountSats: "max", maxFee: 1_000 });
  assert.equal(parse(state.sent[0]).inputsLength, 1);
});

test("the fee address is only used when the plan the operator agreed to used it", async () => {
  const { lp, state } = lpOn([[1, 30_000, "pool"], [10, 20_000, "fees"]], { feesInUse: true });
  const p = await lp.plan({ amountSats: "max" });
  assert.deepEqual([p.usesFees, p.leftForFeesSats], [false, 20_000]);
  state.feesInUse = false; // the exit ended while the operator was reading
  const r = await lp.move({ amountSats: "max", maxFee: Math.ceil(p.feeSats * 1.2), allowFees: p.usesFees });
  assert.deepEqual([r.amountSats, r.leftForFeesSats], [p.amountSats, 20_000]);
  assert.equal(parse(state.sent[0]).inputsLength, 1);
});

test("an exit that starts meanwhile keeps the fee address for itself", async () => {
  const coins = [[1, 30_000, "pool"], [10, 20_000, "fees"]];
  const onBoarding = (state) => (state.feesInUse = true);
  const a = lpOn(coins, { onBoarding });
  assert.equal((await a.lp.plan({ amountSats: 40_000 })).usesFees, true);
  await assert.rejects(a.lp.move({ amountSats: 40_000, maxFee: 1_000, allowFees: true }), /an exit has started/);
  assert.deepEqual(a.state.sent, []);
  const b = lpOn(coins, { onBoarding });
  await b.lp.move({ amountSats: 20_000, maxFee: 1_000, allowFees: true });
  assert.equal(b.state.sent.length, 1, "a coin of the pool may go");
});

test("the console's question does not go to the chain each time, but does after a move", async () => {
  const { lp, state } = lpOn([[1, 30_000, "pool"]]);
  await lp.summary();
  const { asked } = state;
  await lp.summary();
  assert.equal(state.asked, asked);
  state.now = 60_000;
  await lp.summary();
  assert.ok(state.asked > asked);
  await lp.move({ amountSats: 20_000, maxFee: 1_000 });
  const after = state.asked;
  await lp.summary();
  assert.ok(state.asked > after);
});
