// Renewing, paying out and closing on Bitcoin between two users, without an LP: two real wallets, the
// taker's and the maker's, each with its own storage, against a simulated Arkade operator.
import test from "node:test";
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";

// each wallet runs in its own context and sees only its own storage
const who = new AsyncLocalStorage();
const stores = { taker: new Map(), maker: new Map() };
const mem = () => stores[who.getStore() || "taker"];
globalThis.localStorage = {
  getItem: (k) => mem().get(k) ?? null,
  setItem: (k, v) => mem().set(k, String(v)),
  removeItem: (k) => mem().delete(k),
};

import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { randomEvenKey } from "../src/crypto.mjs";
import { buildDefaultArkScript } from "../src/contract.mjs";
import { manifestSigValid, payoutScriptHex, refundSigValid } from "../web/src/contract-check.js";
import { renewedPapers, watchtowerKeyOf } from "../web/src/contract-papers.js";
import { longExitDelaySecs, longLockOf } from "../web/src/long-lock.js";
import { lateStep } from "../web/src/late-step.js";
import { buildContractScript } from "../web/src/position-scan.js";
import { setServerKeys } from "../web/src/server-key.js";
import * as W from "../web/src/wallet.js";
import { FakeArk, INFO, oldServer, server } from "./fixtures/fake-ark.mjs";

const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const SPOT = 90_000;
const EXIT_DELAY = Number(INFO.unilateralExitDelay);
const QUORUM = { threshold: 2, oracles: [1, 2, 3].map(() => ({ pubkey: randomEvenKey().pubHex })) };
const LS_POSITIONS = "p2pfiat_user_positions";

const ark = new FakeArk();
const taker = randomEvenKey();
const maker = randomEvenKey();
const nostr = { taker: randomEvenKey().pubHex, maker: randomEvenKey().pubHex };
ark.parties = [taker, maker];

// ---- Bitcoin, as the block explorer shows it
const chain = { confirmedAt: 0, spentBy: null, sent: [] };
globalThis.fetch = async (url, opts) => {
  const path = String(url).replace(/^https?:\/\/[^/]+/, "").replace(/^\/(api|signet)/, "");
  const json = (x) => new Response(JSON.stringify(x), { status: 200 });
  if (opts?.method === "POST" && path === "/tx") {
    const tx = btc.Transaction.fromRaw(hex.decode(opts.body), { allowUnknownInputs: true, allowUnknownOutputs: true });
    chain.sent.push(tx);
    chain.spentBy = tx.id;
    return new Response(tx.id, { status: 200 });
  }
  if (!chain.confirmedAt) return new Response("{}", { status: 503 });
  if (path === "/blocks/tip/hash") return new Response("tip", { status: 200 });
  if (path === "/block/tip") return json({ mediantime: NOW });
  if (path.includes("/outspend/")) return json(chain.spentBy ? { spent: true, txid: chain.spentBy, status: {} } : { spent: false });
  if (path.endsWith("/status")) return json({ confirmed: true, block_time: chain.confirmedAt });
  return new Response("{}", { status: 404 });
};

// ---- the two wallets
let tamper = (_method, reply) => reply; // what the asking app receives
let forge = (_method, params) => params; // what the answering app receives
let sent = [];
let sender = null; // someone else's Nostr key
const registered = [];
const closedEvents = [];
const wallets = {};
function makeWallet(name, key) {
  const other = name === "taker" ? "maker" : "taker";
  const w = Object.create(W.BrowserP2pFiatWallet.prototype);
  return Object.assign(w, {
    userKey: W.keyFromHex(key.privHex),
    serverXOnly: server.pubXOnly,
    exitDelaySecs: BigInt(EXIT_DELAY),
    info: INFO,
    userArkScript: buildDefaultArkScript(key.pubXOnly, server.pubXOnly, BigInt(EXIT_DELAY)),
    arkProvider: ark,
    indexerProvider: ark,
    esploraProvider: { getFeeRate: async () => 2 },
    esploraUrl: "https://chain.test",
    _spotGuard: async () => SPOT,
    callLp: async (target, method, params) => {
      assert.equal(target.pubkey, nostr[other], "asked the other side");
      sent.push(`${name}:${method}`);
      const body = forge(method, JSON.parse(JSON.stringify(params)));
      const reply = await who.run(other, () => wallets[other]._handleP2pMakerRpc(method, body, sender || nostr[name]));
      return tamper(method, JSON.parse(JSON.stringify(reply)));
    },
    registerWithWatchtower: async (id) => void registered.push([name, id, rec(name, id).vtxoTxid]),
    onP2pPositionClosed: (p) => void closedEvents.push([name, p.positionId]),
  });
}
wallets.taker = makeWallet("taker", taker);
wallets.maker = makeWallet("maker", maker);
wallets.taker.onRenewWanted = (id) => {
  wallets.taker.renewPosition(id).catch(() => {});
  return { ok: true };
};
const watchtowers = { taker: randomEvenKey().pubHex, maker: randomEvenKey().pubHex };
for (const name of ["taker", "maker"]) stores[name].set("p2pfiat_watchtower_pubkey", watchtowers[name]);
const as = (name, fn) => who.run(name, () => fn(wallets[name]));
const records = (name) => JSON.parse(stores[name].get(LS_POSITIONS) || "{}");
const rec = (name, id) => records(name)[id];
const put = (name, pos) => stores[name].set(LS_POSITIONS, JSON.stringify({ ...records(name), [pos.positionId]: pos }));

test.after(() => {
  setTimeout(() => process.exit(process.exitCode || 0), 200).unref(); // the batch time limits still run
});

let n = 0;
/** An open position from the maker's order: the taker's record, and the maker's mirror of it. */
function openP2p({ side = "short", version = 4, coin = {}, serverKey = server } = {}) {
  const [openedAt, endsAt] = [NOW - 2 * DAY, NOW + 26 * DAY];
  const manifest = {
    manifest_version: version, side, ends_at: endsAt, funding_rate_bps_per_day: side === "long" ? -4 : 4,
    user_pubkey_hex: taker.pubHex, lp_pubkey_hex: maker.pubHex,
    slot_interval_secs: 600, oracle_quorum_threshold: 2, oracle_pubkeys_hex: QUORUM.oracles.map((o) => o.pubkey), early_exit_fee_bps: 0,
    ...(version >= 9 ? { long_exit_delay_secs: longExitDelaySecs({ endsAt, madeAt: openedAt, exitDelaySecs: EXIT_DELAY }) } : {}),
  };
  const c = buildContractScript({
    userPubXOnly: taker.pubXOnly, lpPubXOnly: maker.pubXOnly, serverXOnly: serverKey.pubXOnly, exitDelaySecs: BigInt(EXIT_DELAY), quorum: QUORUM,
    offchainDisputeV5: version >= 5, blindOracleV6: version >= 6, manifestV7: version >= 7, longLock: longLockOf(manifest),
  });
  const vtxoTxid = String(++n).padStart(64, "0");
  const base = {
    positionId: `p2p-${n}`, status: "open", p2p: true, currency: "USD", notional: 10, notionalUsd: 10, openedAt, vtxoTxid, vtxoVout: 0,
    openSpotUsd: SPOT, openSpotPrice: SPOT, oracleQuorum: QUORUM, totalCollateralSats: 22_222, userCollateralSats: 11_111, lpCollateralSats: 11_111,
    userPubHex: taker.pubHex, lpPubHex: maker.pubHex, exitDelaySecs: EXIT_DELAY, lpTransport: "nostr-nip17", lpUrl: "",
    contractPkScriptHex: hex.encode(c.contractScript.pkScript), contractTapTreeHex: hex.encode(c.contractScript.encode()),
    settleScriptHex: hex.encode(c.settleClosure.script), exitScriptHex: hex.encode(c.exitClosure.script),
    disputeScriptHex: c.disputeClosure.scriptHex, disputeCsvSequence: c.disputeClosure.csvSequence, disputeControlBlockHex: "00",
  };
  const papers = renewedPapers(
    { ...base, side, fundingRateBpsPerDay: manifest.funding_rate_bps_per_day, disputeManifest: manifest },
    vtxoTxid, { coinExpiresAt: NOW + 2 * DAY },
    { lpKey: maker, serverXOnly: serverKey.pubXOnly, exitDelaySecs: BigInt(EXIT_DELAY) }
  );
  const makerSide = side === "long" ? "short" : "long";
  put("taker", { ...base, ...papers, side, fundingRateBpsPerDay: side === "long" ? -4 : 4, lpPubkey: nostr.maker });
  put("maker", { ...base, ...papers, side: makerSide, fundingRateBpsPerDay: makerSide === "long" ? -4 : 4, lpPubkey: nostr.taker, lpName: "P2P Match" });
  ark.coins.set(`${vtxoTxid}:0`, { txid: vtxoTxid, vout: 0, value: 22_222, isSpent: false, expiresAt: new Date(Date.now() + 2 * DAY * 1000), ...coin });
  return { id: base.positionId, vtxoTxid };
}

/** Run `fn` as `name`, with faults of the operator or of the other app. */
async function run(name, fn, { fault = {}, change, body, from = null } = {}) {
  ark.fault = fault;
  ark.calls = [];
  sent = [];
  tamper = change || ((_m, r) => r);
  forge = body || ((_m, p) => p);
  sender = from;
  try {
    return await as(name, fn);
  } finally {
    await new Promise((r) => setTimeout(r, 60)); // the answering side finishes too
    ark.fault = {};
    tamper = (_m, r) => r;
    forge = (_m, p) => p;
    sender = null;
  }
}
const renew = (pos, opts) => run("taker", (w) => w.renewPosition(pos.id), opts);
const unchanged = (pos) => {
  for (const name of ["taker", "maker"]) {
    assert.equal(rec(name, pos.id).vtxoTxid, pos.vtxoTxid, name);
    assert.equal(rec(name, pos.id).status, "open", name);
  }
  assert.equal(ark.coins.get(`${pos.vtxoTxid}:0`).isSpent, false);
};
/** Both records hold the same new coin, with papers that either side can use alone. */
function renewedOnBothSides(pos) {
  const [t, m] = [rec("taker", pos.id), rec("maker", pos.id)];
  assert.notEqual(t.vtxoTxid, pos.vtxoTxid);
  for (const k of ["vtxoTxid", "prevVtxoTxid", "renewCount", "contractPkScriptHex", "contractTapTreeHex", "exitScriptHex"]) assert.deepEqual(m[k], t[k], k);
  assert.deepEqual(m.disputeManifest, t.disputeManifest);
  assert.deepEqual(m.exitSuite.refund, t.exitSuite.refund);
  for (const r of [t, m]) {
    assert.equal(r.disputeManifest.vtxo_outpoint, `${r.vtxoTxid}:0`);
    assert.ok(manifestSigValid(r.disputeManifest, r.disputeManifest.user_manifest_sig_hex, taker.pubHex));
    assert.ok(manifestSigValid(r.disputeManifest, r.disputeManifest.lp_manifest_sig_hex, maker.pubHex));
    for (const [pubHex, sigHex] of [[taker.pubHex, r.exitSuite.refund.user_sig], [maker.pubHex, r.exitSuite.refund.lp_sig]]) {
      assert.ok(refundSigValid({ txHex: r.exitSuite.refund.tx_hex, contractPkScriptHex: r.contractPkScriptHex, totalSats: 22_222, exitScriptHex: r.exitScriptHex, pubHex, sigHex }));
    }
    assert.equal(r.pendingRenew, undefined);
  }
  return [t, m];
}

test("the maker's app renews with the taker, on either side and in every contract version", async () => {
  for (const version of [4, 7, 8, 9]) {
    for (const side of ["short", "long"]) {
      const pos = openP2p({ side, version });
      const before = rec("maker", pos.id);
      await renew(pos);
      const [t, m] = renewedOnBothSides(pos);
      assert.equal(t.disputeManifest.manifest_version, version);
      assert.equal(t.disputeManifest.side, side);
      for (const k of ["side", "fundingRateBpsPerDay", "notional", "openedAt", "lpPubkey", "lpName", "totalCollateralSats"]) assert.equal(m[k], before[k], k);
      assert.ok(registered.some(([name, id, txid]) => name === "maker" && id === pos.id && txid === m.vtxoTxid), "the maker's own watchtower gets the new coin");
      if (version === 9) assert.ok(t.disputeManifest.long_exit_delay_secs < before.disputeManifest.long_exit_delay_secs, "the lock shrinks with the term");
      else assert.equal(m.contractPkScriptHex, before.contractPkScriptHex);
    }
  }
  assert.equal(ark.streams.size, 0, "event streams closed");
});

test("the maker's app asks the taker's app to renew, and then answers it", async () => {
  const pos = openP2p();
  const said = [];
  const r = await run("maker", (w) => w.renewPosition(pos.id, { onStatus: (s) => said.push(s) }));
  assert.equal(r.vtxoTxid, renewedOnBothSides(pos)[1].vtxoTxid);
  assert.deepEqual(sent, ["maker:renew/wanted", "taker:renew/propose", "taker:renew/start", "taker:renew/ready", "taker:renew/coin", "taker:renew/forfeit"]);
  assert.match(said[0], /Asking the other side/);

  const other = openP2p();
  const allow = wallets.taker.onRenewWanted;
  wallets.taker.onRenewWanted = () => ({ ok: false, why: "the coin does not need it yet" });
  await assert.rejects(run("maker", (w) => w.renewPosition(other.id)), (e) => /does not need it yet/.test(e.message) && e.beforeBatch === true);
  wallets.taker.onRenewWanted = undefined;
  await assert.rejects(run("maker", (w) => w.renewPosition(other.id)), /not ready yet/);
  wallets.taker.onRenewWanted = allow;
  await assert.rejects(run("maker", (w) => w.renewPosition(other.id), { fault: { register: true } }), (e) => /Arkade refused/.test(e.message) && e.beforeBatch === false);
  unchanged(other);
});

test("only the counterparty is answered, and only for its own renewal", async () => {
  const pos = openP2p();
  const stranger = randomEvenKey().pubHex;
  await assert.rejects(renew(pos, { from: stranger }), /Unauthorized/);
  await assert.rejects(run("maker", (w) => w.renewPosition(pos.id), { from: stranger }), /Unauthorized/);
  // the maker's app has no renewal to answer on the taker's side
  await assert.rejects(as("taker", (w) => w._handleP2pMakerRpc("renew/propose", { positionId: pos.id, vtxoTxid: pos.vtxoTxid }, nostr.maker)), /starts the renewals/);
  await assert.rejects(as("maker", (w) => w._handleP2pMakerRpc("renew/wanted", { positionId: pos.id }, nostr.taker)), /cannot start/);
  // someone who learned the id of a renewal
  const prop = await as("maker", (w) => w._handleP2pMakerRpc("renew/propose", { positionId: pos.id, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${taker.pubHex}` }, nostr.taker));
  for (const m of ["renew/start", "renew/coin", "renew/forfeit"]) {
    await assert.rejects(as("maker", (w) => w._handleP2pMakerRpc(m, { renewId: prop.renewId }, stranger)), /Unknown or expired/);
    if (m !== "renew/start") await assert.rejects(as("maker", (w) => w._handleP2pMakerRpc(m, { renewId: prop.renewId }, nostr.taker)), /Unknown or expired/);
  }
  unchanged(pos);
});

test("a taker that cheats gets no signature on the old coin", async () => {
  const swap = (method, fields) => (m, p) => (m === method ? { ...p, ...fields(p) } : p);
  const flip = (sigs) => sigs.map(([i, s]) => [i, (s[0] === "0" ? "1" : "0") + s.slice(1)]);
  for (const [body, why] of [
    [swap("renew/propose", () => ({ vtxoTxid: "ab".repeat(32) })), /another one here/],
    [swap("renew/propose", () => ({ userTreeKeyHex: "02ab" })), /compressed key/],
    [swap("renew/propose", () => ({ serverKeyHex: oldServer.pubHex })), /new key/],
    [swap("renew/start", (p) => ({ userProofSigs: flip(p.userProofSigs) })), /signature of the other side/],
    [swap("renew/start", (p) => ({ userDeleteSigs: [] })), /signature of the other side/],
    [swap("renew/coin", () => ({ outpoint: `${"ab".repeat(32)}:0` })), /another new coin/],
    [swap("renew/forfeit", () => ({ userManifestSigHex: undefined })), /manifest signature is missing/],
    [swap("renew/forfeit", () => ({ userManifestSigHex: "11".repeat(64) })), /manifest signature is invalid/],
    [swap("renew/forfeit", () => ({ userRefundSigHex: undefined })), /refund signature is missing/],
    [swap("renew/forfeit", () => ({ userRefundSigHex: "11".repeat(64) })), /refund signature is invalid/],
    [swap("renew/forfeit", (p) => ({ userForfeitSigs: flip(p.userForfeitSigs) })), /signature of the other side/],
  ]) {
    const pos = openP2p();
    // the taker's own app keeps looking for the coin after it handed over its forfeit
    const looking = wallets.taker._settleRenewal;
    wallets.taker._settleRenewal = async () => ({ settled: false });
    const realWait = globalThis.setTimeout;
    globalThis.setTimeout = (f, ms, ...a) => realWait(f, ms === 3_000 || ms === 8_000 ? 1 : ms, ...a);
    try {
      await assert.rejects(renew(pos, { body }), why);
    } finally {
      globalThis.setTimeout = realWait;
      wallets.taker._settleRenewal = looking;
    }
    assert.ok(!ark.calls.includes("forfeit"), String(why));
    assert.equal(rec("maker", pos.id).pendingRenew, undefined, String(why));
    unchanged(pos);
  }
});

test("a batch that steals gets no forfeit from either, and the old coin stays", async () => {
  for (const fault of [{ stolenOutput: true }, { badTreeSignature: true }, { otherCommitment: true }, { droppedCosigner: true }]) {
    const pos = openP2p();
    await assert.rejects(renew(pos, { fault }));
    assert.ok(!ark.calls.includes("forfeit"), Object.keys(fault)[0]);
    unchanged(pos);
    assert.equal(as("maker", (w) => w._renewAnswerer().busy(pos.id)), false);
    await renew(pos); // and it can be renewed later
    renewedOnBothSides(pos);
  }
});

test("a connection lost after the forfeit: the maker's app finds the new coin too", async () => {
  const pos = openP2p();
  await renew(pos, { fault: { streamLost: true } });
  renewedOnBothSides(pos);

  // a tab that was closed at that moment: the record saved before the signature finds it
  const pos2 = openP2p();
  const after = wallets.maker._afterAnswer;
  wallets.maker._afterAnswer = async () => {};
  await renew(pos2);
  wallets.maker._afterAnswer = after;
  assert.equal(rec("maker", pos2.id).vtxoTxid, pos2.vtxoTxid);
  assert.equal(rec("maker", pos2.id).pendingRenew.coin.vtxoTxid, rec("taker", pos2.id).vtxoTxid);
  // nothing else is signed for this coin meanwhile
  await assert.rejects(as("maker", (w) => w._handleP2pMakerRpc("close/propose", { positionId: pos2.id }, nostr.taker)), /being renewed/);
  assert.equal(await as("maker", (w) => w.settleRenewals()), 1);
  renewedOnBothSides(pos2);
});

test("an indexer that fails for a moment after the forfeit does not stop either app from looking", async () => {
  const getVtxos = ark.getVtxos;
  const realWait = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms, ...a) => realWait(f, ms === 3_000 || ms === 8_000 ? 20 : ms, ...a);
  const failed = new Set();
  ark.getVtxos = async (q) => {
    // the first look of each app at how the batch ended
    if (ark.calls.includes("forfeit") && !failed.has(who.getStore())) {
      failed.add(who.getStore());
      throw new Error("indexer unavailable");
    }
    return getVtxos.call(ark, q);
  };
  try {
    const pos = openP2p();
    await renew(pos, { fault: { streamLost: true } });
    assert.deepEqual([...failed].sort(), ["maker", "taker"]);
    renewedOnBothSides(pos);
  } finally {
    globalThis.setTimeout = realWait;
    ark.getVtxos = getVtxos;
  }
});

test("a watchtower key that cannot be paid is refused before Arkade sees the renewal", async () => {
  const notOnCurve = "00".repeat(31) + "05";
  for (const key of ["zzzz", "ab", "ab".repeat(33), notOnCurve, 5]) {
    const pos = openP2p({ version: 9 });
    await assert.rejects(renew(pos, { body: (m, p) => (m === "renew/propose" ? { ...p, watchtowerPubHex: key } : p) }), /watchtowerPubHex is not a valid key/);
    assert.ok(!ark.calls.includes("register"));
    unchanged(pos);
  }
  // the builder an LP uses too: the manifest and the refund agree that there is no watchtower
  const pos = openP2p({ version: 9 });
  const build = (watchtowerPubHex) => renewedPapers(rec("taker", pos.id), "cd".repeat(32), { watchtowerPubHex, coinExpiresAt: NOW + 7 * DAY }, { lpKey: maker, serverXOnly: server.pubXOnly, exitDelaySecs: BigInt(EXIT_DELAY) });
  for (const key of ["zzzz", "ab", notOnCurve, null, ""]) {
    assert.equal(watchtowerKeyOf(key), null);
    const papers = build(key);
    assert.equal(papers.disputeManifest.watchtower_bounty_sats, 0);
    assert.equal(papers.exitSuite.bounty.primary_pubkey, maker.pubHex);
  }
  const good = build(watchtowers.taker.toUpperCase());
  assert.ok(good.disputeManifest.watchtower_bounty_sats > 0);
  assert.equal(good.exitSuite.bounty.primary_pubkey, watchtowers.taker);
});

test("a maker that asks hears at once why its own app does not answer", async () => {
  const pos = openP2p();
  ark.info = { ...INFO, fees: { ...INFO.fees, intentFee: { offchainInput: "100.0", offchainOutput: "0.0" } } };
  const at = Date.now();
  try {
    // the taker's app does not see the fee and proposes all the same
    await assert.rejects(run("maker", (w) => w.renewPosition(pos.id)), (e) => /asks a fee/.test(e.message) && e.beforeBatch === true);
  } finally {
    ark.info = INFO;
  }
  assert.ok(Date.now() - at < 5_000);
  put("maker", { ...rec("maker", pos.id), onchain: true });
  await assert.rejects(run("maker", (w) => w.renewPosition(pos.id)), /on Bitcoin/);
  assert.deepEqual(sent, [], "the other side is not even asked");
  unchanged(pos);
});

test("a position that is gone from the app is not written back, and its old coin not signed away", async () => {
  const pos = openP2p();
  const looking = wallets.taker._settleRenewal;
  wallets.taker._settleRenewal = async () => ({ settled: false });
  const realWait = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms, ...a) => realWait(f, ms === 3_000 || ms === 8_000 ? 1 : ms, ...a);
  try {
    await assert.rejects(
      renew(pos, {
        body: (m, p) => {
          if (m === "renew/forfeit") {
            const { [pos.id]: _gone, ...rest } = records("maker");
            stores.maker.set(LS_POSITIONS, JSON.stringify(rest));
          }
          return p;
        },
      }),
      /not in this app any more/
    );
  } finally {
    globalThis.setTimeout = realWait;
    wallets.taker._settleRenewal = looking;
  }
  assert.ok(!ark.calls.includes("forfeit"));
  assert.equal(rec("maker", pos.id), undefined);
});

test("a swept contract between two users is recovered, or not signed at all", async () => {
  const pos = openP2p({ coin: { isSwept: true } });
  await renew(pos);
  renewedOnBothSides(pos);
  assert.ok(!ark.calls.includes("forfeit"));

  const pos2 = openP2p({ coin: { isSwept: true } });
  await assert.rejects(renew(pos2, { body: (m, p) => (m === "renew/forfeit" ? { ...p, userRefundSigHex: "11".repeat(64) } : p), fault: {} }));
  assert.ok(!ark.calls.includes("tree"), "neither signed the tree");
  unchanged(pos2);
});

test("a swept contract that cannot move to Arkade's new key is paid out, asked by either side", async () => {
  try {
    for (const name of ["taker", "maker"]) {
      const pos = openP2p({ version: 5, coin: { isSwept: true }, serverKey: oldServer });
      setServerKeys(INFO);
      assert.equal(as(name, (w) => w.needsPayout(rec(name, pos.id))), true);
      const mine = await run(name, (w) => w.recoverPayout(pos.id));
      const other = name === "taker" ? "maker" : "taker";
      const theirs = rec(other, pos.id);
      assert.equal(mine.status, "closed");
      assert.equal(theirs.status, "closed");
      assert.equal(theirs.recovered, true);
      assert.equal(mine.userPayoutSats + theirs.userPayoutSats, 22_222);
      assert.equal(mine.userPayoutSats, theirs.lpPayoutSats);
      assert.equal(Number(ark.out(0).amount), mine.userPayoutSats);
      assert.equal(hex.encode(ark.out(0).script), hex.encode(wallets[name].userArkScript.pkScript));
      assert.equal(hex.encode(ark.out(1).script), hex.encode(wallets[other].userArkScript.pkScript));
      // short 10 USD at 90,000 plus two days of interest
      const short = name === "taker" ? mine : theirs;
      assert.ok(Math.abs(short.userPayoutSats - 11_120) < 5, String(short.userPayoutSats));
      assert.ok(closedEvents.some(([w, id]) => w === other && id === pos.id));
    }
    // an app closed after signing finds its own coin, at the second output
    const pos = openP2p({ version: 5, coin: { isSwept: true }, serverKey: oldServer });
    const after = wallets.maker._afterAnswer;
    wallets.maker._afterAnswer = async () => {};
    await run("taker", (w) => w.recoverPayout(pos.id));
    wallets.maker._afterAnswer = after;
    assert.equal(rec("maker", pos.id).status, "open");
    await as("maker", (w) => w.settleRenewals());
    assert.equal(rec("maker", pos.id).status, "closed");
    // a payout of a coin that still works is refused: it is closed instead
    const live = openP2p();
    await assert.rejects(as("maker", (w) => w._handleP2pMakerRpc("recover/propose", { positionId: live.id, vtxoTxid: live.vtxoTxid, userTreeKeyHex: `02${taker.pubHex}` }, nostr.taker)), /not swept/);
  } finally {
    setServerKeys(null);
  }
});

test("the maker pays nothing for a renewal, and answers no coin that is leaving or spent", async () => {
  const pos = openP2p({ coin: { expiresAt: new Date(Date.now() + 6.9 * DAY * 1000) } });
  const ask = (p) => as("maker", (w) => w._handleP2pMakerRpc("renew/propose", { positionId: p.id, vtxoTxid: p.vtxoTxid, userTreeKeyHex: `02${taker.pubHex}`, allowPaid: true }, nostr.taker));
  await assert.rejects(ask(pos), /free only with less than/);
  const paid = openP2p();
  ark.info = { ...INFO, fees: { ...INFO.fees, intentFee: { offchainInput: "100.0", offchainOutput: "0.0" } } };
  await assert.rejects(ask(paid), /asks a fee/);
  ark.info = INFO;
  for (const [patch, why] of [
    [{ onchain: true }, /forced exit/],
    [{ disputeBroadcastTxid: "ab".repeat(32) }, /forced exit/],
    [{ pendingClose: { closeTxid: "ab".repeat(32) } }, /not finished/],
    [{ status: "closed" }, /Position is closed/],
    [{ p2p: false }, /not a P2P contract/],
  ]) {
    const p = openP2p();
    put("maker", { ...rec("maker", p.id), ...patch });
    await assert.rejects(ask(p), why);
  }
  const spent = openP2p({ coin: { isSpent: true } });
  await assert.rejects(ask(spent), /already spent/);
});

test("nothing else happens to a position while its coin is in a batch", async () => {
  const pos = openP2p();
  const tries = [];
  await renew(pos, {
    change: (m, r) => {
      if (m === "renew/start") {
        const maker = (fn) => as("maker", fn).then((x) => x?.state || "done", (e) => e.message);
        tries.push(
          maker((w) => w._handleP2pMakerRpc("close/propose", { positionId: pos.id }, nostr.taker)),
          maker((w) => w._handleP2pMakerRpc("renew/propose", { positionId: pos.id, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${taker.pubHex}` }, nostr.taker)),
          maker((w) => w.closePosition(pos.id)),
          maker((w) => w.autoUnrollStep(pos.id)),
          as("taker", (w) => w._handleP2pMakerRpc("close/propose", { positionId: pos.id }, nostr.maker)).catch((e) => e.message)
        );
      }
      return r;
    },
  });
  const got = await Promise.all(tries);
  for (const i of [0, 1, 4]) assert.match(got[i], /being renewed/);
  assert.match(got[2], /is renewing this contract/);
  assert.equal(got[3], "renewing");
  renewedOnBothSides(pos);
});

test("failing renewals of the other side cannot hold up an exit to Bitcoin", async () => {
  const pos = openP2p();
  const step = () => as("maker", (w) => w.autoUnrollStep(pos.id));
  let during;
  // the taker starts a renewal and lets it fail, just when the maker's coin must go to Bitcoin
  await assert.rejects(renew(pos, { fault: { badTreeSignature: true }, change: (m, r) => (m === "renew/start" && (during = step()), r) }));
  assert.equal((await during).state, "renewing");
  assert.equal(rec("maker", pos.id).autoExit, undefined, "no transaction while the coin is in a batch");
  await assert.rejects(renew(pos), /being moved to Bitcoin/);
  // the exit has its turn now: it gets past the renewal, to the plan of its transactions
  wallets.maker.planUnroll = async () => ({ estimatedFeeSats: 9_000 });
  assert.equal((await as("maker", (w) => w.autoUnrollStep(pos.id, { maxCostSats: 1_000 }))).state, "too_costly");
  delete wallets.maker.planUnroll;
  // a proposal from before the exit is not started any more either
  const late = openP2p();
  await assert.rejects(renew(late, { change: (m, r) => (m === "renew/propose" && as("maker", (w) => w._mayLeave(late.id)), r) }), /being moved to Bitcoin/);
  // an exit that did not get anywhere does not stop renewals for good; one with a transaction does
  wallets.maker._leaving.clear();
  await renew(late);
  renewedOnBothSides(late);
  for (const patch of [{ autoExit: { coin: pos.vtxoTxid, steps: 1 } }, { l1Exit: { stage: "unrolling", stepsDone: 1 } }]) {
    wallets.maker._leaving.clear();
    put("maker", { ...rec("maker", pos.id), autoExit: undefined, l1Exit: undefined, ...patch });
    await assert.rejects(renew(pos), /being moved to Bitcoin/);
  }
  // the operator swept it halfway: recovering signs nothing away
  ark.coins.get(`${pos.vtxoTxid}:0`).isSwept = true;
  await renew(pos);
  renewedOnBothSides(pos);
  // by hand: not while the coin is in a batch
  const manual = openP2p();
  let refused;
  await renew(manual, {
    change: (m, r) => {
      if (m === "renew/start") refused = as("maker", (w) => w.executeUnrollStep({ outpoint: `${manual.vtxoTxid}:0`, positionId: manual.id })).catch((e) => e.message);
      return r;
    },
  });
  assert.match(await refused, /being renewed right now/);
  // the taker's own exit does not start in the middle of its own renewal either
  const own = openP2p();
  await renew(own, {
    change: (m, r) => {
      if (m === "renew/start") refused = as("taker", (w) => w.executeUnrollStep({ outpoint: `${own.vtxoTxid}:0`, positionId: own.id })).catch((e) => e.message);
      return r;
    },
  });
  assert.match(await refused, /being renewed right now/);
  renewedOnBothSides(own);
});

test("an app from before this answers with an error, and nothing changes", async () => {
  const pos = openP2p();
  const answer = wallets.maker._handleP2pMakerRpc;
  wallets.maker._handleP2pMakerRpc = async () => {
    throw new Error("No active P2P order");
  };
  await assert.rejects(renew(pos), (e) => /No active P2P order/.test(e.message) && e.beforeBatch === true);
  delete wallets.maker._handleP2pMakerRpc;
  assert.equal(wallets.maker._handleP2pMakerRpc, answer);
  unchanged(pos);
});

// ---------------------------------------------------------------- the other app is there only for a moment
const silent = () => Object.assign(new Error("NIP-17 RPC timeout for x"), {});
const reload = (name) => Object.assign(wallets[name], { _answerer: undefined, _p2pPendingCloses: undefined, _peerCloseRuns: undefined });
const close = (name, pos, opts) => run(name, (w) => w.closePosition(pos.id), { fault: { holdUntilFinalize: true }, ...opts });
for (const w of Object.values(wallets)) Object.assign(w, { checkpointStepRetryMs: [1, 1], _openRetryMs: 1, closeConfirmIntervalMs: 1 });
function closedOnBothSides(pos) {
  const [t, m] = [rec("taker", pos.id), rec("maker", pos.id)];
  for (const p of [t, m]) {
    assert.equal(p.status, "closed");
    assert.equal(p.peerClose, undefined);
    assert.equal(p.checkpointInFlight, undefined);
  }
  assert.equal(t.closeTxid, m.closeTxid);
  assert.equal(t.userPayoutSats, m.lpPayoutSats);
  assert.equal(t.userPayoutSats + m.userPayoutSats, 22_222);
  assert.deepEqual(ark.finalized.filter((id) => id === t.closeTxid).length, 1);
}

test("a close needs the other app for two answers, whoever asks", async () => {
  for (const name of ["taker", "maker"]) {
    const pos = openP2p({ version: 7 });
    let steps = 0;
    await close(name, pos, { body: (m, p) => {
      if (m === "close/finalize" && ++steps > 1) throw silent(); // gone right after its answer to step 1
      return p;
    } });
    assert.deepEqual(sent.slice(0, 2), [`${name}:close/propose`, `${name}:close/finalize`]);
    assert.equal(rec(name, pos.id).status, "closed");
    const other = name === "taker" ? "maker" : "taker";
    assert.equal(rec(other, pos.id).status, "open");
    reload(other); // it finds the close itself when it is back
    assert.equal(await as(other, (w) => w.settlePeerCloses()), 1);
    closedOnBothSides(pos);
    // and when it stays, it hears it at once
    const both = openP2p();
    await close(name, both);
    closedOnBothSides(both);
  }
});

test("the other app loses Arkade's answer to a close, and asks for it", async () => {
  const pos = openP2p();
  const before = ark.submits;
  await close("taker", pos, { fault: { holdUntilFinalize: true, submitReply: true, onceRefusesSpent: true } });
  closedOnBothSides(pos);
  assert.equal(ark.submits - before, 1);
});

test("an answer to step 1 that gets lost is given again, also by an app that was loaded again", async () => {
  const pos = openP2p();
  let lost = 0;
  const before = ark.submits;
  await close("taker", pos, { change: (m, r) => {
    if (m === "close/finalize" && !lost++) {
      reload("maker");
      throw silent();
    }
    return r;
  } });
  closedOnBothSides(pos);
  assert.equal(ark.submits - before, 1);

  // away for longer: the close stays recorded, and is finished later
  const later = openP2p();
  const all = { change: (m, r) => { if (m === "close/finalize") throw silent(); return r; } };
  await assert.rejects(close("taker", later, all), (e) => e.code === "CHECKPOINT_IN_FLIGHT");
  reload("maker");
  assert.equal(await run("taker", (w) => w.resumeCheckpointInFlight(later.id)), "finished");
  closedOnBothSides(later);
});

test("a close is not given again to a stranger, nor late at a price that has moved against this user", async () => {
  const pos = openP2p(); // the taker is short, the maker long
  await assert.rejects(close("taker", pos, { change: (m, r) => { if (m === "close/finalize") throw silent(); return r; } }), (e) => e.code === "CHECKPOINT_IN_FLIGHT");
  const again = (from = nostr.taker) =>
    as("maker", (w) => w._handleP2pMakerRpc("close/finalize", { positionId: pos.id, signedArkTxB64: rec("taker", pos.id).checkpointInFlight.signedArkTxB64, twoStep: true }, from));
  await assert.rejects(again(randomEvenKey().pubHex), /Unauthorized/);
  await assert.rejects(as("maker", (w) => w._handleP2pMakerRpc("close/finalize", { positionId: pos.id, arkTxid: rec("maker", pos.id).peerClose.arkTxid, finished: true }, randomEvenKey().pubHex)), /No P2P position with you/);
  // saying that it is finished does not make it so
  const wait = globalThis.setTimeout;
  globalThis.setTimeout = (f, ms, ...a) => wait(f, ms >= 1_000 && ms <= 3_000 ? 1 : ms, ...a);
  try {
    await assert.rejects(as("maker", (w) => w._handleP2pMakerRpc("close/finalize", { positionId: pos.id, arkTxid: rec("maker", pos.id).peerClose.arkTxid, finished: true }, nostr.taker)), /does not show this close/);
  } finally {
    globalThis.setTimeout = wait;
  }
  assert.equal(rec("maker", pos.id).status, "open");
  assert.ok((await again()).peerCkSigHex);
  put("maker", { ...rec("maker", pos.id), peerClose: { ...rec("maker", pos.id).peerClose, at: Date.now() - 11 * 60_000 } });
  const guard = wallets.maker._spotGuard;
  try {
    wallets.maker._spotGuard = async () => SPOT * 1.05; // at the old price the short gets too many sats
    await assert.rejects(again(), /does not finish this close any more/);
    wallets.maker._spotGuard = async () => SPOT * 0.95;
    assert.ok((await again()).peerCkSigHex);
  } finally {
    wallets.maker._spotGuard = guard;
  }
});

test("a wrong last signature is not used, and an app from before this still closes", async () => {
  for (const sig of ["11".repeat(64), undefined]) {
    const pos = openP2p();
    await close("taker", pos, { change: (m, r) => (r?.step === "checkpoint" ? { ...r, peerCkSigHex: sig } : r) });
    assert.deepEqual(sent, ["taker:close/propose", "taker:close/finalize", "taker:close/finalize"]);
    closedOnBothSides(pos);
  }
  // one that gives no signature for the question to Arkade
  const old = openP2p();
  await close("taker", old, { body: (_m, { lookupSigs, ...p }) => p });
  closedOnBothSides(old);
});

test("a close that Arkade refuses leaves nothing behind", async () => {
  const pos = openP2p();
  await assert.rejects(close("taker", pos, { fault: { submit: true } }), /refused/);
  unchanged(pos);
  assert.equal(rec("maker", pos.id).peerClose, undefined);
  assert.equal(rec("taker", pos.id).checkpointInFlight, undefined);
  await close("taker", pos);
  closedOnBothSides(pos);
});

test("another close does not take the place of one that Arkade has or may have", async () => {
  const pos = openP2p();
  const lose = { change: (m, r) => { if (m === "close/finalize") throw silent(); return r; } };
  await assert.rejects(close("taker", pos, lose), (e) => e.code === "CHECKPOINT_IN_FLIGHT");
  const kept = rec("maker", pos.id).peerClose;
  const old = (ms) => put("maker", { ...rec("maker", pos.id), peerClose: { ...rec("maker", pos.id).peerClose, at: Date.now() - ms } });
  const proposeAgain = () => as("maker", (w) => w._handleP2pMakerRpc("close/propose", { positionId: pos.id }, nostr.taker));
  for (const ms of [0, 2 * 60_000]) {
    old(ms);
    await assert.rejects(proposeAgain(), /earlier close/);
    assert.equal(rec("maker", pos.id).peerClose.arkTxid, kept.arkTxid);
  }
  // still on its way, when Arkade shows the coin as free: a proposal from before does not get past it either
  const other = openP2p();
  const submitTx = ark.submitTx;
  let arrived, go;
  const there = new Promise((r) => (arrived = r));
  const wait = new Promise((r) => (go = r));
  ark.submitTx = async (...a) => { arrived(); await wait; return submitTx(...a); };
  const closing = close("taker", other);
  await there;
  const first = rec("maker", other.id).peerClose.arkTxid;
  put("maker", { ...rec("maker", other.id), peerClose: { ...rec("maker", other.id).peerClose, at: Date.now() - 80_000 } });
  await assert.rejects(as("maker", (w) => w._handleP2pMakerRpc("close/propose", { positionId: other.id }, nostr.taker)), /earlier close/);
  assert.equal(rec("maker", other.id).peerClose.arkTxid, first);
  ark.submitTx = submitTx;
  go();
  await closing;
  closedOnBothSides(other);
});

test("a try in a confirmed batch is not replaced", async () => {
  const pos = openP2p();
  let refused;
  let renewId;
  await renew(pos, { body: (m, p) => ((renewId = p.renewId || renewId), p), change: (m, r) => {
    if (m === "renew/coin") {
      const ask = { positionId: pos.id, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${taker.pubHex}`, replaces: renewId };
      refused = as("maker", (w) => w._handleP2pMakerRpc("renew/propose", ask, nostr.taker)).then(() => "taken", (e) => e.message);
    }
    return r;
  } });
  assert.match(await refused, /being renewed/);
  renewedOnBothSides(pos);
});

test("a close that never reached Arkade is not sent later at its old price", async () => {
  const pos = openP2p();
  const submitTx = ark.submitTx;
  let step1;
  ark.submitTx = async () => { throw new TypeError("Failed to fetch"); };
  try {
    await assert.rejects(close("taker", pos, { body: (m, p) => (m === "close/finalize" && (step1 = p), p) }), /Failed to fetch/);
  } finally {
    ark.submitTx = submitTx;
  }
  unchanged(pos);
  put("maker", { ...rec("maker", pos.id), peerClose: { ...rec("maker", pos.id).peerClose, at: Date.now() - 2 * 60_000 } });
  const before = ark.submits;
  const again = () => as("maker", (w) => w._handleP2pMakerRpc("close/finalize", step1, nostr.taker));
  await assert.rejects(again(), /expired/);
  assert.equal(ark.submits, before);
  assert.equal(rec("maker", pos.id).peerClose, undefined, "and it is forgotten");
  await assert.rejects(again(), /Unknown or already finalized/);
  await close("taker", pos); // at the price of now it can
  closedOnBothSides(pos);
});

test("a close that the other side finishes on Bitcoin pays this app's own output", async () => {
  const pos = openP2p();
  await close("taker", pos, { body: (m, p) => { if (p.finished) throw silent(); return p; } });
  const mine = rec("maker", pos.id);
  const ckTxid = btc.Transaction.fromPSBT(Buffer.from(mine.peerClose.ckUnsignedB64, "base64"), { allowUnknown: true, allowUnknownInputs: true, allowUnknownOutputs: true }).id;
  const late = lateStep(mine, ckTxid);
  assert.equal(late.vout, 1);
  assert.equal(late.payoutSats, mine.peerClose.responderPayoutSats);
  assert.equal(late.payoutScriptHex, hex.encode(wallets.maker.userArkScript.pkScript));
  assert.ok(late.psbtsByTxid[late.arkTxid], "with all signatures");
  assert.equal(lateStep(mine, "ab".repeat(32)), null);
});

test("a renewal waits for a batch in which the other app answers", async () => {
  for (const lost of ["renew/ready", "renew/start"]) {
    const pos = openP2p({ version: 9 });
    let times = 0;
    const said = [];
    await run("taker", (w) => w.renewPosition(pos.id, { onStatus: (s) => said.push(s) }), {
      change: (m, r) => {
        if (m === lost && !times++) throw silent();
        return r;
      },
    });
    renewedOnBothSides(pos);
    assert.equal(ark.calls.filter((c) => c === "register").length, 2, lost);
    assert.ok(ark.calls.indexOf("delete") < ark.calls.lastIndexOf("register"), "the first try is withdrawn before the next");
    assert.ok(said.some((s) => /away for a moment/.test(s)));
  }
  // the other app was loaded again and knows nothing of the first try
  const pos = openP2p();
  let once = 0;
  await run("taker", (w) => w.renewPosition(pos.id), { body: (m, p) => (m === "renew/ready" && !once++ && reload("maker"), p) });
  renewedOnBothSides(pos);
});

test("without the other app no batch is confirmed, and that counts as no failed batch", async () => {
  const pos = openP2p();
  await assert.rejects(renew(pos, { body: (m, p) => { if (m === "renew/ready") throw silent(); return p; } }), (e) => e.beforeBatch === true);
  assert.equal(ark.calls.filter((c) => c === "register").length, 3);
  assert.ok(!ark.calls.includes("tree"));
  unchanged(pos);
  await renew(openP2p());
});

test("only an unfinished try of the same user can be replaced", async () => {
  const pos = openP2p();
  let refused;
  await renew(pos, { body: (m, p) => {
    if (m === "renew/forfeit") {
      const ask = { positionId: pos.id, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${taker.pubHex}`, replaces: p.renewId };
      // just after the forfeit arrives the old coin is signed away
      refused = new Promise((res) => setTimeout(() => res(as("maker", (w) => w._handleP2pMakerRpc("renew/propose", ask, nostr.taker)).then(() => "taken", (e) => e.message)), 0));
    }
    return p;
  } });
  assert.match(await refused, /being renewed|another one here|still being checked/);
  renewedOnBothSides(pos);
});

// ---------------------------------------------------------------- on Bitcoin
function onBitcoin(opts, confirmedAgo = EXIT_DELAY + 600) {
  const pos = openP2p(opts);
  for (const name of ["taker", "maker"]) put(name, { ...rec(name, pos.id), onchain: true });
  Object.assign(chain, { confirmedAt: NOW - confirmedAgo, spentBy: null, sent: [] });
  return pos;
}

test("a contract on Bitcoin is closed together, asked by either side", async () => {
  for (const name of ["taker", "maker"]) {
    for (const side of ["short", "long"]) {
      const pos = onBitcoin({ side });
      const mine = await run(name, (w) => w.closePositionOnL1(pos.id));
      const other = name === "taker" ? "maker" : "taker";
      const theirs = rec(other, pos.id);
      const tx = chain.sent.at(-1);
      assert.equal(tx.id, mine.closeTxid);
      assert.equal(theirs.closeTxid, mine.closeTxid);
      for (const r of [mine, theirs]) assert.deepEqual([r.status, r.settledOnchain], ["closed", true]);
      assert.equal(mine.userPayoutSats, theirs.lpPayoutSats);
      assert.equal(mine.userPayoutSats + theirs.userPayoutSats + mine.minerFeeSats, 22_222);
      const keyOf = { taker, maker };
      assert.equal(hex.encode(tx.getOutput(0).script), payoutScriptHex(keyOf[name].pubHex));
      assert.equal(hex.encode(tx.getOutput(1).script), payoutScriptHex(keyOf[other].pubHex));
      assert.equal(Number(tx.getOutput(0).amount), mine.userPayoutSats);
      const short = mine.side === "short" ? mine : theirs;
      assert.ok(Math.abs(short.userPayoutSats - 11_120) < 5, String(short.userPayoutSats));
    }
  }
});

test("a close on Bitcoin is signed only for the counterparty, in time, and with its valid signature", async () => {
  const close = (pos, opts) => run("taker", (w) => w.closePositionOnL1(pos.id), opts);
  const pos = onBitcoin();
  await assert.rejects(close(pos, { from: randomEvenKey().pubHex }), /Unauthorized/);
  await assert.rejects(close(pos, { body: (m, p) => (m === "close_l1/finalize" ? { ...p, userSigHex: "11".repeat(64) } : p) }), /Invalid user/);
  await assert.rejects(close(pos, { body: (m, p) => (m === "close_l1/finalize" ? { ...p, txid: "ab".repeat(32) } : p) }), /does not match/);
  // a maker that offers another price or pays itself more
  await assert.rejects(close(pos, { change: (m, r) => (m === "close_l1/propose" ? { ...r, closeSpotUsd: SPOT * 1.02 } : r) }), /deviates/);
  assert.equal(chain.sent.length, 0);
  for (const name of ["taker", "maker"]) assert.equal(rec(name, pos.id).status, "open");
  await assert.rejects(close(onBitcoin({}, 600)), /exit delay is not over/);
  const gone = onBitcoin();
  chain.spentBy = "ab".repeat(32);
  await assert.rejects(close(gone), /already spent/);
  // the maker's app began something else with the coin after it proposed
  for (const [patch, why] of [
    [{ disputeBroadcastTxid: "ab".repeat(32) }, /forced exit/],
    [{ pendingRenew: { at: NOW, coin: { vtxoTxid: "ab".repeat(32) } } }, /being renewed/],
  ]) {
    const p = onBitcoin();
    const begin = () => put("maker", { ...rec("maker", p.id), ...patch });
    await assert.rejects(close(p, { change: (m, r) => (m === "close_l1/propose" && begin(), r) }), why);
    assert.equal(chain.sent.length, 0);
    await assert.rejects(close(p), why); // nor is it proposed
  }
  // an old record without its exit delay, while Arkade is offline
  const old = onBitcoin();
  put("maker", { ...rec("maker", old.id), exitDelaySecs: undefined });
  const known = wallets.maker.exitDelaySecs;
  wallets.maker.exitDelaySecs = undefined;
  await assert.rejects(close(old), /exit delay of this position is not known/);
  wallets.maker.exitDelaySecs = known;
  // used once
  const done = onBitcoin();
  await close(done);
  await assert.rejects(as("maker", (w) => w._handleP2pMakerRpc("close_l1/finalize", { positionId: done.id }, nostr.taker)), /already finalized/);
});

test("a short does not let a locked long out early, offchain or on Bitcoin; the short itself may leave", async () => {
  const locked = openP2p({ side: "long", version: 9 });
  const ask = (name, method, pos) => as(name, (w) => w._handleP2pMakerRpc(method, { positionId: pos.id, vtxoTxid: pos.vtxoTxid, userTreeKeyHex: `02${taker.pubHex}` }, nostr[name === "maker" ? "taker" : "maker"]));
  await assert.rejects(ask("maker", "close/propose", locked), /locked until/);
  await assert.rejects(ask("maker", "recover/propose", locked), /locked until/);
  const chained = onBitcoin({ side: "long", version: 9 });
  await assert.rejects(ask("maker", "close_l1/propose", chained), /locked until/);
  const short = onBitcoin({ side: "long", version: 9 });
  const closed = await run("maker", (w) => w.closePositionOnL1(short.id));
  assert.equal(closed.status, "closed");
});
