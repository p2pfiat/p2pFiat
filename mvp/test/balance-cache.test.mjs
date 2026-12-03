/**
 * Unit tests for cached browser balance snapshots (`mvp/web/src/balance-cache.js`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  LS_BALANCE_SNAPSHOT,
  BALANCE_SNAPSHOT_VERSION,
  loadBalanceSnapshot,
  saveBalanceSnapshot,
  clearBalanceSnapshot,
  clearAllBalanceSnapshots,
} from "../web/src/balance-cache.js";

function makeMemoryStorage() {
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    key(i) {
      return Array.from(map.keys())[i] ?? null;
    },
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
  };
}

test("saveBalanceSnapshot + loadBalanceSnapshot roundtrips balances, spots, and currency", () => {
  const storage = makeMemoryStorage();
  const saved = saveBalanceSnapshot(storage, {
    owner: "AABBCC",
    availSats: 42_500,
    vaultSats: 120_000,
    vaultUnconfirmedSats: 15_000,
    spots: { USD: 95_000, EUR: 88_000 },
    currency: "EUR",
    savedAt: 1_700_000_000_000,
  });

  assert.equal(saved.v, BALANCE_SNAPSHOT_VERSION);
  assert.equal(saved.owner, "aabbcc");

  const loaded = loadBalanceSnapshot(storage, "aabbcc");
  assert.deepEqual(loaded, {
    v: 1,
    owner: "aabbcc",
    availSats: 42_500,
    vaultSats: 120_000,
    vaultUnconfirmedSats: 15_000,
    spots: { USD: 95_000, EUR: 88_000 },
    currency: "EUR",
    savedAt: 1_700_000_000_000,
  });
});

test("saveBalanceSnapshot preserves positive spots for the same owner when omitted/zero", () => {
  const storage = makeMemoryStorage();
  saveBalanceSnapshot(storage, {
    owner: "owner1",
    availSats: 10_000,
    vaultSats: 20_000,
    spots: { USD: 90_000, EUR: 83_000 },
    currency: "USD",
  });

  saveBalanceSnapshot(storage, {
    owner: "owner1",
    availSats: 12_345,
    vaultSats: 20_000,
    spots: { USD: 0, EUR: 0 },
    currency: "USD",
  });

  const loaded = loadBalanceSnapshot(storage, "owner1");
  assert.equal(loaded.availSats, 12_345);
  assert.deepEqual(loaded.spots, { USD: 90_000, EUR: 83_000 });
});

test("owner mismatch hides prior account balances and refuses spot inheritance", () => {
  const storage = makeMemoryStorage();
  saveBalanceSnapshot(storage, {
    owner: "ownerA",
    availSats: 50_000,
    vaultSats: 75_000,
    spots: { USD: 91_000, EUR: 84_000 },
    currency: "USD",
  });

  assert.equal(loadBalanceSnapshot(storage, "ownerB"), null);

  saveBalanceSnapshot(storage, {
    owner: "ownerB",
    availSats: 1_000,
    vaultSats: 0,
    spots: { USD: 0, EUR: 0 },
    currency: "USD",
  });

  const loadedB = loadBalanceSnapshot(storage, "ownerB");
  assert.equal(loadedB.owner, "ownerb");
  assert.deepEqual(loadedB.spots, { USD: 0, EUR: 0 });
});

test("corrupt JSON, quota errors, and clearBalanceSnapshot handle safely", () => {
  const storage = makeMemoryStorage();
  storage.setItem(LS_BALANCE_SNAPSHOT, "{not-valid-json");
  assert.equal(loadBalanceSnapshot(storage, "owner1"), null);

  storage.setItem(LS_BALANCE_SNAPSHOT, JSON.stringify({ v: 99, availSats: 500 }));
  assert.equal(loadBalanceSnapshot(storage), null);

  saveBalanceSnapshot(storage, { owner: "owner1", availSats: -50, vaultSats: 10 });
  assert.equal(loadBalanceSnapshot(storage, "owner1").availSats, 0);

  clearBalanceSnapshot(storage);
  assert.equal(loadBalanceSnapshot(storage, "owner1"), null);

  const fullStorage = {
    getItem() {
      throw new Error("denied");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
    removeItem() {
      throw new Error("denied");
    },
  };
  assert.equal(loadBalanceSnapshot(fullStorage), null);
  assert.equal(saveBalanceSnapshot(fullStorage, { availSats: 100 }), null);
  assert.doesNotThrow(() => clearBalanceSnapshot(fullStorage));
});

test("balance snapshots isolate by Arkade server scope and clearAllBalanceSnapshots wipes all scopes", () => {
  const storage = makeMemoryStorage();
  saveBalanceSnapshot(storage, { owner: "owner1", availSats: 11_000, currency: "USD" });
  saveBalanceSnapshot(storage, { owner: "owner1", availSats: 99_000, currency: "EUR" }, "arkade_computer");

  assert.equal(loadBalanceSnapshot(storage, "owner1").availSats, 11_000);
  assert.equal(loadBalanceSnapshot(storage, "owner1", "arkade_computer").availSats, 99_000);

  clearAllBalanceSnapshots(storage);
  assert.equal(loadBalanceSnapshot(storage, "owner1"), null);
  assert.equal(loadBalanceSnapshot(storage, "owner1", "arkade_computer"), null);
});
