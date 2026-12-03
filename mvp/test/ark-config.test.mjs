/**
 * Unit tests for Arkade server selector & per-server storage scoping
 * (`mvp/web/src/ark-config.js`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as btc from "@scure/btc-signer";
import {
  ARK_SERVER_PRESETS,
  DEFAULT_ARK_URL,
  DEFAULT_ESPLORA_URL,
  LS_ARK_SERVER_CONFIG,
  normalizeServerUrl,
  arkServerScopeKey,
  scopedStorageKey,
  btcNetworkFor,
  arkAddressPrefixFor,
  networkBadgeLabel,
  loadArkServerConfig,
  saveArkServerConfig,
  summarizeArkSwitchWarning,
  probeArkServer,
} from "../web/src/ark-config.js";

function makeMemoryStorage() {
  const map = new Map();
  return {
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

test("normalizeServerUrl normalizes trailing slashes and enforces https (or http localhost)", () => {
  assert.equal(normalizeServerUrl("  https://mutinynet.arkade.sh/// "), DEFAULT_ARK_URL);
  assert.equal(normalizeServerUrl("http://localhost:7070/"), "http://localhost:7070");
  assert.equal(normalizeServerUrl("http://127.0.0.1:7070/ark/"), "http://127.0.0.1:7070/ark");

  assert.throws(() => normalizeServerUrl(""), /empty/i);
  assert.throws(() => normalizeServerUrl("not a url"), /Invalid URL/i);
  assert.throws(() => normalizeServerUrl("http://evil.example.com"), /https/i);
  assert.throws(() => normalizeServerUrl("ftp://arkade.computer"), /https/i);
});

test("arkServerScopeKey keeps Mutinynet default unscoped and isolates other Arkade servers", () => {
  assert.equal(arkServerScopeKey(DEFAULT_ARK_URL), "");
  assert.equal(arkServerScopeKey("https://mutinynet.arkade.sh/"), "");
  assert.equal(scopedStorageKey("p2pfiat_user_positions", DEFAULT_ARK_URL), "p2pfiat_user_positions");

  assert.deepEqual(Object.keys(ARK_SERVER_PRESETS), ["mutinynet"]);
  assert.equal(ARK_SERVER_PRESETS.mainnet, undefined);

  const mainnetScope = arkServerScopeKey("https://arkade.computer");
  assert.equal(mainnetScope, "arkade_computer");
  assert.equal(
    scopedStorageKey("p2pfiat_user_positions", "https://arkade.computer"),
    "p2pfiat_user_positions__arkade_computer"
  );

  const localScope = arkServerScopeKey("http://localhost:7070");
  assert.equal(localScope, "localhost_7070");
  assert.notEqual(mainnetScope, localScope);
});

test("btcNetworkFor, arkAddressPrefixFor, and networkBadgeLabel map networks cleanly", () => {
  assert.equal(btcNetworkFor("mutinynet", btc), btc.TEST_NETWORK);
  assert.equal(btcNetworkFor("bitcoin", btc), btc.NETWORK);
  assert.equal(btcNetworkFor("mainnet", btc), btc.NETWORK);

  assert.equal(arkAddressPrefixFor("mutinynet"), "tark");
  assert.equal(arkAddressPrefixFor("bitcoin"), "ark");
  assert.equal(arkAddressPrefixFor("MAINNET"), "ark");

  assert.equal(networkBadgeLabel("mutinynet", DEFAULT_ARK_URL), "Mutinynet");
  assert.equal(networkBadgeLabel("bitcoin", "https://arkade.computer"), "Mainnet");
  assert.equal(networkBadgeLabel("regtest", "http://localhost:7070"), "Regtest");
  assert.equal(networkBadgeLabel("", "https://ark.example.org"), "ark.example.org");
});

test("loadArkServerConfig & saveArkServerConfig handle presets, custom URLs, and corrupt storage", () => {
  const storage = makeMemoryStorage();
  assert.deepEqual(loadArkServerConfig(storage), {
    presetId: "mutinynet",
    arkUrl: DEFAULT_ARK_URL,
    esploraUrl: DEFAULT_ESPLORA_URL,
    network: "mutinynet",
  });

  const savedMain = saveArkServerConfig(storage, {
    presetId: "custom",
    arkUrl: "https://arkade.computer",
    esploraUrl: "https://mempool.space/api",
  });
  assert.equal(savedMain.presetId, "custom");
  assert.equal(savedMain.network, "bitcoin");
  assert.deepEqual(loadArkServerConfig(storage), savedMain);

  // Legacy saved config referencing the removed `mainnet` preset ID resolves safely to `custom`.
  storage.setItem(
    LS_ARK_SERVER_CONFIG,
    JSON.stringify({
      presetId: "mainnet",
      arkUrl: "https://arkade.computer",
      esploraUrl: "https://mempool.space/api",
    })
  );
  assert.deepEqual(loadArkServerConfig(storage), savedMain);

  const savedCustom = saveArkServerConfig(storage, {
    presetId: "custom",
    arkUrl: "http://localhost:7070/",
    esploraUrl: "http://localhost:3000/api/",
    network: "regtest",
  });
  assert.deepEqual(savedCustom, {
    presetId: "custom",
    arkUrl: "http://localhost:7070",
    esploraUrl: "http://localhost:3000/api",
    network: "regtest",
  });

  storage.setItem(LS_ARK_SERVER_CONFIG, "{broken");
  assert.equal(loadArkServerConfig(storage).arkUrl, DEFAULT_ARK_URL);
});

test("summarizeArkSwitchWarning warns only when switching servers with open DLCs or Spending sats", () => {
  assert.equal(
    summarizeArkSwitchWarning({
      currentArkUrl: DEFAULT_ARK_URL,
      nextArkUrl: DEFAULT_ARK_URL + "/",
      openPositionsCount: 2,
      spendingSats: 5_000,
    }),
    null
  );
  assert.equal(
    summarizeArkSwitchWarning({
      currentArkUrl: DEFAULT_ARK_URL,
      nextArkUrl: "https://arkade.computer",
      openPositionsCount: 0,
      spendingSats: 0,
    }),
    null
  );

  const msg = summarizeArkSwitchWarning({
    currentArkUrl: DEFAULT_ARK_URL,
    nextArkUrl: "https://arkade.computer",
    openPositionsCount: 2,
    spendingSats: 12_500,
  });
  assert.match(msg, /2 open DLC positions/);
  assert.match(msg, /12,500 Spending sats/);
  assert.match(msg, /reappear if you switch back/i);
});

test("probeArkServer inspects /v1/info and reports errors cleanly", async () => {
  const ok = await probeArkServer("https://arkade.computer/", async (url) => {
    assert.equal(url, "https://arkade.computer/v1/info");
    return {
      ok: true,
      async json() {
        return { signerPubkey: "aa".repeat(33), network: "bitcoin", unilateralExitDelay: 512 };
      },
    };
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.network, "bitcoin");
  assert.equal(ok.signerPubkey, "aa".repeat(33));

  const bad = await probeArkServer("https://arkade.computer", async () => ({ ok: false, status: 503 }));
  assert.equal(bad.ok, false);
  assert.match(bad.error, /503/);

  const invalid = await probeArkServer("http://remote-insecure.example");
  assert.equal(invalid.ok, false);
  assert.match(invalid.error, /https/i);
});
