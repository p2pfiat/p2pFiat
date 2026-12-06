// The wallet with the Arkade server unreachable: a clear message instead of a technical error, and
// exit progress that survives a full browser storage.
import test from "node:test";
import assert from "node:assert/strict";

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => mem.get(k) ?? null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

const { BrowserP2pFiatWallet, ARK_OFFLINE_MESSAGE, ARK_ACTIONS } = await import("../web/src/wallet.js");
const { createOfflineUnrollStore } = await import("../web/src/l1-exit.js");

/** A wallet object with only what the guard looks at. */
function walletStub({ online, wallet = null, arkOnline = online }) {
  const w = Object.create(BrowserP2pFiatWallet.prototype);
  w.arkOnline = arkOnline;
  w.wallet = wallet;
  w.statusChecks = 0;
  w.checkArkStatus = async () => {
    w.statusChecks++;
    return { online };
  };
  return w;
}

test("an Arkade action says the server is unreachable instead of failing on a missing wallet", async () => {
  const w = walletStub({ online: false });
  for (const name of ["sendArk", "openPosition", "closePosition", "rollPosition", "renewPosition"]) {
    assert.ok(ARK_ACTIONS.includes(name), name);
    await assert.rejects(() => w[name]("x", 1000), { message: ARK_OFFLINE_MESSAGE }, name);
  }
  assert.ok(w.statusChecks >= 5, "the server is checked again before giving up");
});

test("an action runs as soon as the server is back", async () => {
  const sent = [];
  // offline at start; checkArkStatus finds it back and the SDK wallet exists by then
  const w = walletStub({ online: true, arkOnline: false, wallet: { send: async (o) => sent.push(o) || "txid" } });
  assert.equal(await w.sendArk(" tark1qdest ", 1500), 1);
  assert.deepEqual(sent, [{ address: "tark1qdest", amount: 1500 }]);
});

test("a request that loses its connection reports the server as unreachable, other errors stay", async () => {
  const lost = walletStub({ online: false, arkOnline: true, wallet: { send: async () => { throw new TypeError("Failed to fetch"); } } });
  await assert.rejects(() => lost.sendArk("tark1q", 1000), { message: ARK_OFFLINE_MESSAGE });

  // the connection dropped but the server answers again: the original error is kept
  const blip = walletStub({ online: true, arkOnline: true, wallet: { send: async () => { throw new TypeError("Failed to fetch"); } } });
  await assert.rejects(() => blip.sendArk("tark1q", 1000), { message: "Failed to fetch" });

  const other = walletStub({ online: true, arkOnline: true, wallet: { send: async () => { throw new Error("insufficient funds"); } } });
  await assert.rejects(() => other.sendArk("tark1q", 1000), { message: "insufficient funds" });
  await assert.rejects(() => other.sendArk("tark1q", 0), { message: "Amount must be > 0 sats" });
});

test("exit progress is saved even when the browser storage is full", () => {
  const LIMIT = 6_000;
  const store = new Map();
  const storage = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => {
      if (String(v).length > LIMIT) {
        const e = new Error("The quota has been exceeded.");
        e.name = "QuotaExceededError";
        throw e;
      }
      store.set(k, String(v));
    },
    removeItem: (k) => store.delete(k),
  };
  const s = createOfflineUnrollStore(storage, "ab".repeat(32));
  const big = "cHNidP8".padEnd(1_500, "A");
  // three spending coins with cached chains fit; the fourth would not
  for (let i = 0; i < 3; i++) {
    const txid = String(i).repeat(64);
    s.upsertSpending({ outpoint: `${txid}:0`, txid, vout: 0, value: 1000, chain: [{ txid, type: "ark" }], psbtsByTxid: { [txid]: big } });
  }
  const exiting = `${"0".repeat(64)}:0`;
  s.setSpendingExit(exiting, { stage: "unrolling", stepsDone: 1, vtxo: s.getSpending(exiting) });
  const fourth = "9".repeat(64);
  s.upsertSpending({ outpoint: `${fourth}:0`, txid: fourth, vout: 0, value: 1000, chain: [{ txid: fourth, type: "ark" }], psbtsByTxid: { [fourth]: big } });

  // the coin being exited keeps its chain and progress; the others' caches gave way
  assert.equal(s.getSpendingExit(exiting).stage, "unrolling");
  assert.ok(s.getSpending(exiting)?.chain?.length, "the exited coin's chain is kept");
  assert.ok(s.read().extraPsbts["0".repeat(64)], "and its PSBT");
  assert.equal(s.getSpending(`${"1".repeat(64)}:0`), null);

  // progress of a second step still saves
  s.setSpendingExit(exiting, { stepsDone: 2 });
  assert.equal(s.getSpendingExit(exiting).stepsDone, 2);
});

test("callLp keeps the code of a NIP-17 failure, so 'no relay reached' is not read as 'LP offline'", async () => {
  const { NIP17_NO_RELAY } = await import("../web/src/nip17.js");
  const w = Object.create(BrowserP2pFiatWallet.prototype);
  w._callLp = async () => {
    throw Object.assign(new Error("Could not connect to any Nostr relay for NIP-17 RPC"), { code: NIP17_NO_RELAY });
  };
  await assert.rejects(w.callLp({ pubkey: "a".repeat(64) }, "health"), (err) => {
    assert.equal(err.code, NIP17_NO_RELAY);
    assert.match(err.message, /Could not connect/);
    return true;
  });
});
