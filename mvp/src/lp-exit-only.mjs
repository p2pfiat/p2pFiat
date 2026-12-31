// The LP while Arkade cannot be reached at its start. Without Arkade it can trade nothing, but it
// can still bring its contracts onchain and settle them, so it does only that until Arkade is back.
import fs from "node:fs";
import path from "node:path";
import { CSVMultisigTapscript, OnchainWallet, SingleKey } from "@arkade-os/sdk";
import { hex } from "@scure/base";
import { JsonStore } from "./store.mjs";
import { keyFromHex, schnorrSign } from "./crypto.mjs";
import { createForcedExits } from "./lp-exit.mjs";
import { takeOverRenewal } from "./linked-renewals.mjs";
import { serveAdmin } from "./lp-admin-channel.mjs";
import { fetchDisputeRecords } from "./dispute-record.mjs";
import { Nip17Peer } from "./nip17.mjs";
import { DISPUTE_RPC_TIMEOUT_MS } from "../web/src/dispute-exit.js";

const fileIn = (dataDir) => path.join(dataDir, "ark-info.json");

/** How long the Arkade operator must wait before it can take a checkpoint on Bitcoin, in seconds. */
export function checkpointDelayOf(info) {
  if (!info.checkpointTapscript) return undefined;
  const { type, value } = CSVMultisigTapscript.decode(hex.decode(info.checkpointTapscript)).params.timelock;
  return Number(value) * (type === "blocks" ? 600 : 1);
}

/** Keep what an exit needs to know of the Arkade server. */
export function saveArkInfo(dataDir, arkUrl, info) {
  try {
    new JsonStore(fileIn(dataDir)).write({ arkUrl, signerPubkey: info.signerPubkey, network: info.network || "mutinynet", checkpointDelaySecs: checkpointDelayOf(info), savedAt: Date.now() });
  } catch (err) {
    console.warn(`  Arkade info    : not saved (${err?.message || err})`);
  }
}

export function loadArkInfo(dataDir, arkUrl) {
  try {
    const saved = JSON.parse(fs.readFileSync(fileIn(dataDir), "utf8"));
    return saved.arkUrl === arkUrl && saved.signerPubkey ? saved : null;
  } catch {
    return null;
  }
}

const within = (promise, ms) => {
  let timer;
  const late = new Promise((_, reject) => void (timer = setTimeout(() => reject(new Error("no answer")), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};

/**
 * Returns once Arkade answers. Until then the operator can ask for exits as usual (lp-admin), and
 * the running ones go on. Throws when Arkade is away and was never reached before, or when this LP
 * has no contracts: there is then nothing to do.
 */
export async function exitOnlyUntilArkade({
  dataDir,
  arkUrl,
  arkProvider,
  indexerProvider,
  onchainProvider,
  esplora,
  getSpot,
  relays = [],
  retryMs = 60_000,
  tickMs = 3 * 60_000,
  timeoutMs = 20_000,
  log = console,
  createBumper = (key, network) => OnchainWallet.create(SingleKey.fromHex(key.privHex), network, onchainProvider),
  createPeer = (key) => new Nip17Peer(key, relays, {
    onRequest: () => {
      throw Object.assign(new Error("The Arkade server cannot be reached; this LP only settles onchain now"), { status: 503 });
    },
  }),
}) {
  const reach = () => within(arkProvider.getInfo(), timeoutMs);
  let away;
  try {
    return await reach();
  } catch (err) {
    away = err;
  }
  const saved = loadArkInfo(dataDir, arkUrl);
  const store = new JsonStore(path.join(dataDir, "lp.json"), { positions: {} });
  const data = store.read();
  const toDo = Object.values(data.positions || {}).some((p) => p.status === "open") || Object.values(data.pendingCheckpoints || {}).some((cp) => cp.link);
  if (!saved || !data.lpKeyHex || !toDo) throw away;

  log.log(`[LP exit only] Arkade does not answer (${away?.message || away}). No trading; open contracts can be settled onchain (lp-admin exit).`);
  const key = keyFromHex(data.lpKeyHex);
  const peer = relays.length ? createPeer(key) : null;
  await peer?.connect().catch(() => {});
  const ask = (method) => (pub, params) => {
    if (!peer) throw new Error("no Nostr relays");
    return peer.request(pub, method, params, DISPUTE_RPC_TIMEOUT_MS);
  };
  const exits = createForcedExits({
    store,
    indexerProvider,
    onchainProvider,
    bumper: await createBumper(key, saved.network),
    esplora,
    requestSig: ask("sign_dispute"),
    requestExit: ask("request_exit"),
    relays: [...relays],
    getSpot,
    records: (outpoint, oraclePubs) => fetchDisputeRecords(outpoint, [...relays], oraclePubs),
    lpPubHex: key.pubHex,
    signAsLp: (sighash) => schnorrSign(key, sighash),
    finishRenewal: (cpKey, cp, onBitcoin) => store.update((d) => takeOverRenewal(d, cpKey, cp, onBitcoin)),
    checkpointDelaySecs: saved.checkpointDelaySecs,
    log,
  });
  const admin = serveAdmin(path.join(dataDir, "admin"), exits.commands);
  const tick = () => exits.tick().catch((err) => log.warn(`  LP exit        : ${err?.message || err}`));
  tick();
  const timer = setInterval(tick, tickMs);
  try {
    for (;;) {
      await new Promise((r) => setTimeout(r, retryMs));
      const info = await reach().catch(() => null);
      if (!info) continue;
      log.log("[LP exit only] Arkade is back; starting normally");
      return info;
    }
  } finally {
    clearInterval(timer);
    exits.stop();
    admin.close();
    await exits.whenIdle(); // the next one must not run next to this one
    peer?.close();
  }
}
