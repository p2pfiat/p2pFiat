// The other half of a renewal between two users. renew.js says how a contract coin is renewed; an LP's
// server answers its users there. For a P2P order nobody runs a server: the app of the user who posted
// the order (the maker) has the LP's place in the contract, so that app answers here.
//
// It answers only the counterparty of an open P2P position (`openPosition` sees to that), builds and
// checks everything from its own record, and signs the old coin away only once both signatures on the
// papers of the new coin are there. It never pays: a renewal must be free.
//
// A payout (`recover/propose`: a swept contract that Arkade cannot handle any more) needs no papers, so
// either side may ask the other for it.
import { hex } from "@scure/base";
import { CONTRACT_FIELDS, renewedContract, renewedPapers, watchtowerKeyOf, withUserRefundSig, withUserSig } from "./contract-papers.js";
import { longLockOf } from "./long-lock.js";
import { p2pBackupWatchtowers } from "./p2p-open.js";
import {
  RENEW_INTENT_SECS,
  attachSigs,
  buildRenewIntent,
  estimateRenewIntentFeeSats,
  followRenewBatch,
  newTreeKey,
  psbtB64,
  renewBlocked,
  signScriptInputs,
  withdrawIntent,
} from "./renew.js";
import { KEY_CLOSED_TEXT, contractKeyState } from "./server-key.js";

/** A proposal that is not started within this time is dropped. */
const PROPOSAL_MS = 90_000;
/** How long an answer waits for the batch, and a recovery for the other side's signature. */
const BATCH_WAIT_MS = 15_000;
const SIGNATURE_WAIT_MS = 25_000;
const DAY_SECS = 86_400;
const LEAVING_TEXT = "This contract's coin is being moved to Bitcoin; it cannot be renewed now";

const low = (v) => String(v ?? "").trim().toLowerCase();
const nowSecs = () => Math.floor(Date.now() / 1000);

function deferred() {
  const d = {};
  d.promise = new Promise((resolve, reject) => Object.assign(d, { resolve, reject }));
  d.promise.catch(() => {}); // may reject before anyone waits for it
  return d;
}

function within(promise, ms, what) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} took too long`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * The position as the contract has it. The maker's own record is a mirror: its side and funding rate
 * are the maker's, while the manifest names the taker's.
 */
export function contractView(pos) {
  const m = pos.disputeManifest;
  return { ...pos, side: m?.side, fundingRateBpsPerDay: Number(m?.funding_rate_bps_per_day) };
}

/**
 * `deps`, all from the wallet:
 *  - `key()`: this user's contract key; `watchtower()`: its watchtower, or null;
 *  - `ark()`, `indexer()`: the Arkade providers;
 *  - `useServerInfo(info)`: take over what Arkade says; returns { serverXOnly, exitDelaySecs };
 *  - `openPosition(id, sender, { payout })`: this wallet's record of an open position that may be
 *    renewed or paid out now at the request of `sender`; throws otherwise;
 *  - `leaving(id)`: true while this user's own exit of the coin to Bitcoin is going on;
 *  - `split(pos)`: how a payout divides the contract now: { closeSpotUsd, accruedInterestUsd,
 *    requesterPayout, responderPayout };
 *  - `arkScriptHex(pubHex)`: the Arkade script of a party;
 *  - `save(id, patch)`: keep what is about to be signed away; may not fail silently;
 *  - `done(id, error)`: the batch ended, or failed with `error`; the wallet looks how it stands.
 */
export function createRenewAnswerer(deps) {
  const renewals = new Map(); // renewId -> what was agreed
  const last = new Map(); // positionId -> how the last one stands: { stage, why }

  const startedFor = (positionId) => [...renewals.values()].some((s) => s.started && s.pos.positionId === positionId);
  const papersOf = (s, txid, expiresAt) =>
    renewedPapers(
      s.next,
      txid,
      { watchtowerPubHex: s.watchtowerPubHex, watchtowerBackupPubs: s.watchtowerBackupPubs, coinExpiresAt: expiresAt },
      { lpKey: deps.key(), ...s.arkade }
    );

  /** The renewal of this request, only for the one who proposed it. */
  function agreed(body, sender, { started = true } = {}) {
    const s = renewals.get(body?.renewId);
    if (!s || s.sender !== low(sender) || s.started !== started) throw new Error("Unknown or expired renewal");
    return s;
  }

  async function propose(body, sender, payout) {
    const pos = deps.openPosition(body.positionId, sender, { payout });
    try {
      return await proposeFor(pos, body, sender, payout);
    } catch (err) {
      // this user may be waiting for the renewal: say why it does not come
      if (!startedFor(pos.positionId)) last.set(pos.positionId, { stage: "refused", why: err.message });
      throw err;
    }
  }

  async function proposeFor(pos, body, sender, payout) {
    // this app was not heard for a moment, so the other side did not confirm the batch: it starts over
    const before = renewals.get(body.replaces);
    if (before?.started && before.sender === low(sender) && before.pos.positionId === pos.positionId && !before.committed) await before.giveUp();
    if (startedFor(pos.positionId)) throw new Error("This position is being renewed; try again in a few minutes");
    if (low(body.vtxoTxid) !== low(pos.vtxoTxid)) throw new Error("The position's coin is another one here");
    const theirTreeKey = low(body.userTreeKeyHex);
    if (!/^0[23][0-9a-f]{64}$/.test(theirTreeKey)) throw new Error("userTreeKeyHex must be a compressed key");
    if (body.watchtowerPubHex && !watchtowerKeyOf(body.watchtowerPubHex)) throw new Error("watchtowerPubHex is not a valid key");
    // a v9 contract also names this user's own watchtower, which guards no coin that does not
    const makerWatchtower = Number(pos.disputeManifest?.manifest_version) >= 9 ? deps.watchtower() : null;
    const { watchtowerPubHex } = body;
    const watchtowerBackupPubs = p2pBackupWatchtowers(watchtowerPubHex, body.watchtowerBackupPubs, makerWatchtower);

    const [info, r] = await Promise.all([
      deps.ark().getInfo(),
      deps.indexer().getVtxos({ outpoints: [{ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }] }),
    ]);
    const arkade = await deps.useServerInfo(info);
    const keyState = contractKeyState(pos);
    if (!payout && keyState !== "current" && !body.serverKeyHex) throw new Error("Arkade has a new key: refresh the app to move this contract to it");
    if (body.serverKeyHex && low(body.serverKeyHex) !== hex.encode(arkade.serverXOnly)) {
      throw new Error("Arkade has a new key and one of the two sides does not use it yet; try again in a few minutes");
    }
    const view = payout ? pos : contractView(pos);
    const next = payout ? pos : renewedContract(view, arkade);
    // refuse here what could not be signed later
    if (!payout) {
      const coinExpiresAt = nowSecs() + 7 * DAY_SECS;
      renewedPapers(next, "00".repeat(32), { watchtowerPubHex, watchtowerBackupPubs, coinExpiresAt }, { lpKey: deps.key(), ...arkade });
    }

    const coin = (r?.vtxos || [])[0];
    const contractOut = { scriptHex: low(next.contractPkScriptHex), amount: Number(pos.totalCollateralSats) };
    const feeSats = payout ? 0 : estimateRenewIntentFeeSats(info, coin, [], [contractOut]);
    const blocked = renewBlocked(coin, pos.totalCollateralSats, undefined, { feeSats, moving: keyState === "old" });
    if (blocked) throw new Error(blocked);
    const recover = Boolean(coin.isSwept);
    if (keyState === "closed" && !recover) throw new Error(KEY_CLOSED_TEXT);
    if (!recover && deps.leaving(pos.positionId)) throw new Error(LEAVING_TEXT);
    if (payout && !recover) throw new Error("The contract coin is not swept: close the position instead");
    if (!recover && feeSats > 0) throw new Error("Arkade asks a fee for this renewal; it is free in the last days of the coin");

    for (const [id, s] of renewals) {
      // one proposal per position: a newer one replaces it
      if (!s.started && (Date.now() - s.at > PROPOSAL_MS || s.pos.positionId === pos.positionId)) renewals.delete(id);
    }
    if (startedFor(pos.positionId)) throw new Error("This position is being renewed; try again in a few minutes");

    let outputs = next === view ? null : [contractOut];
    let terms = null;
    if (payout) {
      const split = await deps.split(pos);
      const theirs = low(pos.userPubHex) === deps.key().pubHex ? pos.lpPubHex : pos.userPubHex;
      outputs = [
        { scriptHex: deps.arkScriptHex(theirs), amount: Number(split.requesterPayout) },
        { scriptHex: deps.arkScriptHex(deps.key().pubHex), amount: Number(split.responderPayout) },
      ];
      terms = { closeSpotUsd: split.closeSpotUsd, accruedInterestUsd: split.accruedInterestUsd };
    }

    const treeKey = await newTreeKey();
    const renewId = hex.encode(crypto.getRandomValues(new Uint8Array(16)));
    const expireAt = nowSecs() + RENEW_INTENT_SECS;
    renewals.set(renewId, {
      sender: low(sender),
      pos,
      next,
      arkade,
      treeKey,
      cosigners: [theirTreeKey, treeKey.pubHex],
      expireAt,
      watchtowerPubHex,
      watchtowerBackupPubs,
      at: Date.now(),
      started: false,
      recover,
      payout,
      outputs,
      terms,
      coin: deferred(),
      forfeit: deferred(),
      signed: deferred(), // recover: the other side's signatures are there
    });
    last.set(pos.positionId, { stage: "proposed" });
    return {
      renewId,
      lpTreeKeyHex: treeKey.pubHex,
      expireAt,
      recover,
      asksReady: true, // this app answers `renew/ready`, and `replaces` in a next proposal
      // v9: the other app checks it against its own clock and builds the same contract
      ...(!payout && longLockOf(next.disputeManifest) ? { longExitDelaySecs: next.disputeManifest.long_exit_delay_secs } : {}),
      ...(!payout && makerWatchtower ? { makerWatchtowerPubHex: makerWatchtower } : {}),
      ...(payout ? { ...terms, userPayoutSats: outputs[0].amount, lpPayoutSats: outputs[1].amount, lpScriptHex: outputs[1].scriptHex } : {}),
    };
  }

  async function start(body, sender) {
    const s = agreed(body, sender, { started: false });
    if (Date.now() - s.at > PROPOSAL_MS) throw new Error("Unknown or expired renewal");
    const { pos, treeKey, cosigners } = s;
    if (!s.recover && deps.leaving(pos.positionId)) throw new Error(LEAVING_TEXT);
    const id = pos.positionId;
    const now = deps.openPosition(id, sender, { payout: s.payout });
    if (now.vtxoTxid !== pos.vtxoTxid) throw new Error("The position changed since the proposal");
    if (startedFor(id)) throw new Error("This position is being renewed; try again in a few minutes");
    const key = deps.key();
    const theirPub = hex.decode(low(pos.userPubHex) === key.pubHex ? pos.lpPubHex : pos.userPubHex);
    const intent = buildRenewIntent(pos, { cosigners, expireAt: s.expireAt, outputs: s.outputs });
    attachSigs(intent.proof, theirPub, body.userProofSigs, "other side");
    attachSigs(intent.deleteProof, theirPub, body.userDeleteSigs, "other side");
    s.started = true; // from here on this position is taken
    s.theirPub = theirPub;
    last.set(id, { stage: "running" });
    const myDeleteSigs = signScriptInputs(intent.deleteProof, key);
    attachSigs(intent.proof, key.pubXOnly, signScriptInputs(intent.proof, key), "own key");
    attachSigs(intent.deleteProof, key.pubXOnly, myDeleteSigs, "own key");

    const ark = deps.ark();
    const intentId = deferred();
    const abort = new AbortController();
    let registered = false;
    const registering = deferred(); // settles once Arkade has answered
    s.giveUp = async () => {
      if (!renewals.delete(body.renewId)) return;
      const error = new Error("The other side starts this renewal again");
      for (const d of [s.coin, s.forfeit, s.signed]) d.reject(error);
      last.set(id, { stage: "again" });
      await registering.promise.catch(() => {});
      const withdraw = registered;
      registered = false; // withdrawn here, not again when the batch stops
      abort.abort();
      if (withdraw) await withdrawIntent(ark, intent); // or Arkade would refuse the next one
    };
    const finish = (error = null) => {
      if (!renewals.delete(body.renewId)) return;
      if (error) for (const d of [s.coin, s.forfeit, s.signed]) d.reject(error);
      last.set(id, error ? { stage: "failed", why: error.message } : { stage: "done" });
      deps.done(id, error);
    };
    try {
      followRenewBatch({
        arkProvider: ark,
        info: await ark.getInfo(),
        pos,
        treeKey,
        cosigners,
        intentId: intentId.promise,
        abort,
        recover: s.recover,
        ...(s.outputs ? { outputs: s.outputs } : {}),
        onCoin: async (outpoint, outpoints, expiresAt) => {
          if (!renewals.has(body.renewId)) throw new Error("This renewal was given up");
          s.committed = true; // in a batch that the other side confirmed: no new try takes its place
          if (s.payout) {
            // kept before this app signs the batch tree; its own coin tells later whether it happened
            const [txid, vout] = outpoints[1].split(":");
            const at = nowSecs();
            deps.save(id, {
              pendingPayout: {
                at,
                txid,
                vout: Number(vout),
                closed: {
                  status: "closed",
                  closedAt: at,
                  ...s.terms,
                  closeTxid: outpoint.split(":")[0],
                  userPayoutSats: s.outputs[1].amount, // each app's record calls its own share the user's
                  lpPayoutSats: s.outputs[0].amount,
                  recovered: true,
                },
              },
            });
            return;
          }
          s.outpoint = outpoint;
          s.papers = papersOf(s, outpoint.split(":")[0], expiresAt);
          s.coin.resolve(s.papers);
          // nothing is signed away afterwards, so the tree is signed only with both signatures
          if (s.recover) await within(s.signed.promise, SIGNATURE_WAIT_MS, "the other side's signature");
        },
        onForfeit: (tx) => s.forfeit.resolve(tx),
      }).then(
        () => finish(),
        async (err) => {
          // after the forfeit was sent the batch may still finish: the saved record finds out
          finish(err instanceof Error ? err : new Error(String(err)));
          if (registered) await withdrawIntent(ark, intent);
        }
      );
      intentId.resolve(await ark.registerIntent({ message: intent.message, proof: psbtB64(intent.proof) }));
      registered = true;
      registering.resolve();
    } catch (err) {
      registering.resolve();
      const refused = new Error(`Arkade refused the renewal: ${err?.message || err}`);
      intentId.reject(refused);
      abort.abort();
      finish(refused);
      throw refused;
    }
    return { intentId: await intentId.promise, lpDeleteSigs: myDeleteSigs };
  }

  async function coin(body, sender) {
    const s = agreed(body, sender);
    if (s.payout) throw new Error("A payout has no new contract coin");
    s.committed = true; // asked from within the batch
    const papers = await within(s.coin.promise, BATCH_WAIT_MS, "the batch");
    if (body.outpoint !== s.outpoint) throw new Error("This app sees another new coin");
    return papers;
  }

  async function forfeit(body, sender) {
    const s = agreed(body, sender);
    if (s.payout || s.forfeited) throw new Error("Unknown or expired renewal");
    const tx = s.recover ? null : await within(s.forfeit.promise, BATCH_WAIT_MS, "the batch");
    if (!s.papers) throw new Error("The new coin is not known yet");
    // without them this side could not force an exit of the new coin
    if (!body.userManifestSigHex) throw new Error("The manifest signature is missing");
    if (s.papers.exitSuite.refund && !body.userRefundSigHex) throw new Error("The refund signature is missing");
    const disputeManifest = withUserSig(s.papers.disputeManifest, body.userManifestSigHex);
    const exitSuite = withUserRefundSig(s.papers.exitSuite, body.userRefundSigHex, {
      contractPkScriptHex: s.next.contractPkScriptHex,
      totalCollateralSats: s.pos.totalCollateralSats,
      exitScriptHex: s.next.exitScriptHex,
      userPubHex: s.pos.userPubHex,
    });
    if (s.forfeited) throw new Error("Unknown or expired renewal"); // asked twice at once
    if (tx) attachSigs(tx, s.theirPub, body.userForfeitSigs, "other side");
    s.forfeited = true;
    const key = deps.key();
    if (tx) attachSigs(tx, key.pubXOnly, signScriptInputs(tx, key), "own key");
    const txid = s.outpoint.split(":")[0];
    const at = nowSecs();
    // kept before the old coin is signed away, so a closed tab cannot lose the new one
    deps.save(s.pos.positionId, {
      pendingRenew: {
        at,
        coin: {
          prevVtxoTxid: s.pos.vtxoTxid,
          vtxoTxid: txid,
          vtxoVout: 0,
          ...(s.outputs ? Object.fromEntries(CONTRACT_FIELDS.map((k) => [k, s.next[k]])) : {}),
          disputeManifest,
          exitSuite,
          renewedTxid: txid,
          renewedAt: at,
          renewCount: Number(s.pos.renewCount || 0) + 1,
        },
      },
    });
    if (tx) await deps.ark().submitSignedForfeitTxs([psbtB64(tx)]);
    else s.signed.resolve();
    return { submitted: true };
  }

  /** Asked just before the other app confirms the batch: this app follows it and can sign. */
  async function ready(body, sender) {
    agreed(body, sender); // an exit that was asked for meanwhile waits for this batch
    return { ready: true };
  }

  const methods = {
    "renew/propose": (body, sender) => propose(body, sender, false),
    "recover/propose": (body, sender) => propose(body, sender, true),
    "renew/start": start,
    "renew/ready": ready,
    "renew/coin": coin,
    "renew/forfeit": forfeit,
  };

  return {
    handles: (method) => Object.hasOwn(methods, method),
    answer: (method, body, sender) => methods[method](body || {}, sender),
    /** True from the moment both sides signed the intent until the batch ended. */
    busy: startedFor,
    /** How the last renewal of a position stands here: { stage: "proposed" | "refused" | "running" | "again" | "done" | "failed", why }. */
    stage: (positionId) => last.get(positionId) || null,
    forget: (positionId) => void last.delete(positionId),
  };
}
