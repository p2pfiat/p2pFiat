// An open must not wait for the watchtower: the position is shown as soon as Arkade has the coin.
import test from "node:test";
import assert from "node:assert/strict";

const mem = new Map();
globalThis.localStorage = {
  getItem: (k) => mem.get(k) ?? null,
  setItem: (k, v) => mem.set(k, String(v)),
  removeItem: (k) => mem.delete(k),
};

const { BrowserP2pFiatWallet, loadPositions, savePositions, setWatchtowerPubkey } = await import("../web/src/wallet.js");
const WT = "ab".repeat(32);

function stub(send) {
  const w = Object.create(BrowserP2pFiatWallet.prototype);
  w.calls = [];
  w.cachePositionUnroll = async () => {};
  w._registerWithWatchtower = (id, pub) => (w.calls.push([id, pub]), send());
  return w;
}

test("a strict open returns while the watchtower package is still on its way", { timeout: 2_000 }, async () => {
  setWatchtowerPubkey(WT);
  const w = stub(() => new Promise(() => {}));
  const pos = await w._afterStrictOpen({ positionId: "pos-a", vtxoTxid: "11".repeat(32), vtxoVout: 0 }, {}, {}, "LP");
  assert.equal(pos.status, "open");
  assert.equal(loadPositions()["pos-a"].status, "open", "saved before it returns");
  assert.deepEqual(w.calls, [["pos-a", WT]]);
});

test("a failed send does not fail the open", async () => {
  const w = stub(async () => {
    throw new Error("no relay");
  });
  const pos = await w._afterStrictOpen({ positionId: "pos-b", vtxoTxid: "22".repeat(32), vtxoVout: 0 }, {}, {}, "LP");
  assert.equal(pos.status, "open");
});

test("one send per coin at a time, and a new one for a new coin or after a failure", async () => {
  let fail;
  const w = stub(() => new Promise((_, reject) => (fail = reject)));
  savePositions({ "pos-c": { positionId: "pos-c", vtxoTxid: "33".repeat(32), vtxoVout: 0 } });
  const first = w.registerWithWatchtower("pos-c", WT);
  assert.equal(w.registerWithWatchtower("pos-c", WT), first, "the same send");
  const failFirst = fail;
  savePositions({ "pos-c": { positionId: "pos-c", vtxoTxid: "44".repeat(32), vtxoVout: 0 } });
  w.registerWithWatchtower("pos-c", WT).catch(() => {});
  assert.equal(w.calls.length, 2, "a renewed coin is sent too");
  savePositions({ "pos-c": { positionId: "pos-c", vtxoTxid: "33".repeat(32), vtxoVout: 0 } });
  failFirst(new Error("no relay"));
  await assert.rejects(first, /no relay/);
  w.registerWithWatchtower("pos-c", WT).catch(() => {});
  assert.equal(w.calls.length, 3, "tried again after a failure");
});
