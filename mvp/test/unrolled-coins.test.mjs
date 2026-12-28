import test from "node:test";
import assert from "node:assert/strict";
import * as W from "../web/src/wallet.js";
import { createOfflineUnrollStore } from "../web/src/l1-exit.js";

const memory = () => {
  const m = new Map();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) };
};
globalThis.localStorage = memory();

const TX = (n) => n.repeat(32);

/** The cache method on a wallet that is only its coins and its exit store. */
function harness(coins) {
  const wallet = Object.assign(Object.create(W.BrowserP2pFiatWallet.prototype), {
    arkOnline: true,
    esploraUrl: "http://esplora",
    unrollStore: createOfflineUnrollStore(memory(), "ab".repeat(32)),
    wallet: { getVtxos: async () => coins() },
    _fetchChainAndPsbts: async (txid) => ({ chain: [{ txid }], psbtsByTxid: {} }),
  });
  const listed = () => wallet.listCachedSpendingVtxos().filter((v) => v.exitState?.stage !== "claimed");
  return { wallet, listed };
}

async function withSpends(spent, run, { status = 200 } = {}) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (!status) throw new Error("explorer unreachable");
    return {
      ok: status === 200,
      status,
      json: async () => ({ spent: spent.has(String(url).split("/tx/")[1].split("/")[0]) }),
    };
  };
  try {
    await run();
  } finally {
    globalThis.fetch = real;
  }
}

test("a coin that went onchain along with a contract stays listed for claiming", async () => {
  let coins = [{ txid: TX("a1"), vout: 1, value: 1136 }];
  const { wallet, listed } = harness(() => coins);
  await wallet.cacheUnrollDataForWallet();
  assert.equal(listed().length, 1);

  coins = [{ ...coins[0], isUnrolled: true }]; // the contract was unrolled, its change with it
  await withSpends(new Set(), async () => {
    await wallet.cacheUnrollDataForWallet();
    await wallet.cacheUnrollDataForWallet();
  });
  assert.equal(listed().length, 1);
  assert.equal(listed()[0].value, 1136);
  assert.equal(listed()[0].exitState.stage, "waiting_csv");
});

test("a browser that never cached the coin lists it too, unless it was claimed or spent", async () => {
  const coins = [
    { txid: TX("b1"), vout: 0, value: 5000, isUnrolled: true },
    { txid: TX("b2"), vout: 0, value: 6000, isUnrolled: true }, // claimed on another device
    { txid: TX("b3"), vout: 0, value: 7000, isUnrolled: true, isSpent: true },
  ];
  const { wallet, listed } = harness(() => coins);
  await withSpends(new Set([TX("b2")]), () => wallet.cacheUnrollDataForWallet());
  assert.deepEqual(listed().map((v) => v.value), [5000]);
});

test("a coin list that cannot be read drops nothing from the cache", async () => {
  let fail = false;
  const { wallet, listed } = harness(() => {
    if (fail) throw new Error("indexer down");
    return [{ txid: TX("c1"), vout: 0, value: 900 }];
  });
  await wallet.cacheUnrollDataForWallet();
  fail = true;
  await wallet.cacheUnrollDataForWallet();
  assert.equal(listed().length, 1);
});

test("an explorer that does not answer decides nothing, and nothing cached is dropped", async () => {
  for (const status of [429, 503, 0]) {
    let coins = [{ txid: TX("d1"), vout: 0, value: 4000 }];
    const { wallet, listed } = harness(() => coins);
    await wallet.cacheUnrollDataForWallet();
    coins = [{ ...coins[0], isUnrolled: true }];
    await withSpends(new Set(), () => wallet.cacheUnrollDataForWallet(), { status });
    const op = `${TX("d1")}:0`;
    assert.equal(wallet.unrollStore.getSpendingExit(op), null, `not judged on HTTP ${status}`);
    assert.equal(wallet.unrollStore.getSpending(op)?.value, 4000, "still cached");
    // it was claimed elsewhere: learnt once the explorer answers
    await withSpends(new Set([TX("d1")]), () => wallet.cacheUnrollDataForWallet());
    assert.equal(wallet.unrollStore.getSpendingExit(op).stage, "claimed");
    assert.equal(listed().length, 0);
  }
});

test("a coin whose exit chain cannot be fetched is listed with its value all the same", async () => {
  const coins = [{ txid: TX("e1"), vout: 0, value: 8000, isUnrolled: true }];
  const { wallet, listed } = harness(() => coins);
  wallet._fetchChainAndPsbts = async () => {
    throw new Error("no virtual txs");
  };
  let result;
  await withSpends(new Set(), async () => (result = await wallet.cacheUnrollDataForWallet()));
  assert.equal(result.listed, 1);
  assert.deepEqual(listed().map((v) => [v.value, v.exitState.stage]), [[8000, "waiting_csv"]]);
  // the panel asks for the chain later: the value stays
  wallet._fetchChainAndPsbts = async (txid) => ({ chain: [{ txid }], psbtsByTxid: {} });
  await wallet._resolveUnrollChain(`${TX("e1")}:0`, "spending");
  assert.equal(listed()[0].value, 8000);
});

test("a coin spent through a later transaction is not looked up", async () => {
  const coins = [
    { txid: TX("f1"), vout: 0, value: 1000, isUnrolled: true, spentBy: TX("aa") },
    { txid: TX("f2"), vout: 0, value: 1000, isUnrolled: true, settledBy: TX("bb") },
  ];
  const { wallet, listed } = harness(() => coins);
  await withSpends(new Set(), () => wallet.cacheUnrollDataForWallet(), { status: 0 });
  assert.equal(listed().length, 0);
});
