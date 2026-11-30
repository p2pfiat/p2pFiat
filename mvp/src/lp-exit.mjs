// The LP's forced exit. The safety net for a user who is gone: their contract coin would expire on
// Arkade, and renewing it needs both. The LP puts the coin onchain, has the oracles sign the payout
// at the live price, and broadcasts it. Never before the term ends; for v3 contracts the oracles
// enforce that.
//
// Only positions the operator names are exited (`LP_EXIT_POSITIONS`). Nothing starts by itself: for
// the others the log says when an exit would make sense.
//
// One position at a time, and in small steps: every stage is stored, so a restart continues.
//   unrolling -> waiting (for the contract's delay) -> signed -> closed
import { Unroll, VtxoScript } from "@arkade-os/sdk";
import * as btc from "@scure/btc-signer";
import { hex } from "@scure/base";
import { secsLeft } from "../web/src/vtxo-refresh.js";
import { manifestSigValid } from "../web/src/contract-check.js";
import { userEquitySats } from "../web/src/settle-check.js";
import { accrualEnd, disputeLeavesFromTapTree } from "../web/src/dispute-manifest.js";
import { buildDisputeTx, collectDisputeSigs, finalizeDisputeTx } from "../web/src/dispute-exit.js";

const HOUR = 3_600;
/** Exit when the coin has less than this left: a long chain takes hours to put onchain. */
export const EXIT_BEFORE_EXPIRY_SECS = 36 * HOUR;
/** The user's time to come back after the term, before the LP exits a position for its own sake. */
export const EXIT_GRACE_SECS = 24 * HOUR;
/** ...which it does with a fiat position when its own share has grown to this. */
export const EXIT_SHARE = 0.55;
/** The exit may cost at most this part of the LP's share. */
export const EXIT_MAX_COST = 0.5;
/** Rough size of one step: a tree or checkpoint transaction and the child that pays its fee. */
export const EXIT_STEP_VBYTES = 350;
/** Extra wait on top of the contract's delay, which counts in median block time. */
const CSV_MARGIN_SECS = 600;

/** The operator's list: position ids, or the first 8 or more characters of a contract coin's txid. */
export function parseExitList(text) {
  return String(text || "")
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

/** True when the operator named this position. */
export function isListed(pos, list) {
  return (list || []).some(
    (x) => x === pos.positionId || (/^[0-9a-f]{8,64}$/i.test(x) && String(pos.vtxoTxid).startsWith(x.toLowerCase()))
  );
}

/**
 * The manifest of `pos` with the user's signature, from manifests kept elsewhere (a watchtower's
 * list), or null. Contracts from before the LP kept that signature need it. Only a manifest the LP
 * signed itself, for exactly this coin, with a valid signature of the user.
 */
export function findSignedManifest(pos, manifests, lpPubHex) {
  const low = (v) => String(v || "").toLowerCase();
  for (const m of Array.isArray(manifests) ? manifests : []) {
    if (!m || m.vtxo_outpoint !== `${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`) continue;
    if (m.contract_id !== pos.positionId || Number(m.total_collateral_sats) !== Number(pos.totalCollateralSats)) continue;
    if (low(m.lp_pubkey_hex) !== low(lpPubHex) || low(m.user_pubkey_hex) !== low(pos.userPubHex)) continue;
    if (low(m.vtxo_pk_script_hex) !== low(pos.contractPkScriptHex)) continue;
    if (manifestSigValid(m, m.lp_manifest_sig_hex, lpPubHex) && manifestSigValid(m, m.user_manifest_sig_hex, pos.userPubHex)) return m;
  }
  return null;
}

/** When the term of a position ends. */
export function termEnd(pos) {
  const end = accrualEnd(pos.disputeManifest);
  return Number.isFinite(end) ? end : Number(pos.lastRolledAt || pos.openedAt) + Number(pos.termSecs || 86_400);
}

/** What the LP would get of the collateral now. */
export function lpShareSats(pos, spot, nowSecs) {
  return Number(pos.totalCollateralSats) - userEquitySats(pos, spot, nowSecs);
}

/**
 * Whether the LP should exit this position now: { exit, why }. `coin` is the contract coin as the
 * indexer reports it, `spot` the live price, `cost` the estimated fees, `listed` that the operator
 * asked for it: then no other reason is needed.
 */
export function exitDecision(pos, { coin, spot, cost, listed = false, nowSecs = Math.floor(Date.now() / 1000) }) {
  const no = (why) => ({ exit: false, why });
  const m = pos.disputeManifest;
  if (pos.status !== "open") return no("not open");
  if (nowSecs < termEnd(pos)) return no("the term has not ended");
  if (!coin || coin.isSpent) return no("the contract coin is not there");
  const left = secsLeft(coin, nowSecs);
  if (!coin.isUnrolled && (coin.isSwept || (left !== null && left <= 0))) return no("the coin has expired");
  if (!m || m.vtxo_outpoint !== `${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`) return no("no manifest for this coin");
  if (!manifestSigValid(m, m.user_manifest_sig_hex, m.user_pubkey_hex) || !manifestSigValid(m, m.lp_manifest_sig_hex, m.lp_pubkey_hex)) {
    return no("the manifest lacks a signature");
  }
  if (!(Number(spot) > 0)) return no("no price");
  const share = lpShareSats(pos, spot, nowSecs);
  const expiring = left !== null && left < EXIT_BEFORE_EXPIRY_SECS;
  const overdue = nowSecs >= termEnd(pos) + EXIT_GRACE_SECS;
  const wantsOut = pos.side === "long" || share >= Number(pos.totalCollateralSats) * EXIT_SHARE;
  if (!listed && !coin.isUnrolled && !expiring && !(overdue && wantsOut)) return no("no reason");
  if (!(cost <= share * EXIT_MAX_COST)) return no(`an exit costs about ${cost} sats of a ${share} sat share`);
  if (coin.isUnrolled) return { exit: true, why: "the coin is already onchain" };
  if (listed) return { exit: true, why: "asked for by the operator" };
  return {
    exit: true,
    why: expiring ? `the coin expires in ${Math.max(0, left / HOUR).toFixed(0)} h` : "the term ended over a day ago",
  };
}

/** The amounts a settling transaction pays to the manifest's addresses. */
export function settledAmounts(tx, manifest) {
  const paid = (script) =>
    (tx.vout || [])
      .filter((o) => String(o.scriptpubkey).toLowerCase() === String(script).toLowerCase())
      .reduce((sum, o) => sum + Number(o.value), 0);
  return {
    userPayoutSats: paid(manifest.user_payout_script_hex),
    lpPayoutSats: paid(manifest.lp_payout_script_hex),
  };
}

/**
 * `esplora(path, body?)` reads the chain (throws on errors; { status } on it), `bumper` pays the
 * fees of the unroll steps, `requestSig(oraclePubHex, params)` asks an oracle,
 * `getSpot(currency)` is the live price, `list` the positions the operator named, `manifests()` the
 * signed manifests from elsewhere (see `findSignedManifest`).
 */
export function createForcedExits({
  store,
  indexerProvider,
  onchainProvider,
  bumper,
  esplora,
  requestSig,
  getSpot,
  list = [],
  manifests = () => [],
  lpPubHex = "",
  log = console,
  nowSecs = () => Math.floor(Date.now() / 1000),
  openUnroll = (outpoint) => Unroll.Session.create(outpoint, bumper, onchainProvider, indexerProvider),
}) {
  const said = new Map(); // positionId -> last message, so the log is not repeated every few minutes
  const say = (id, text) => {
    if (said.get(id) === text) return;
    said.set(id, text);
    log.log(`  LP exit        : ${id} ${text}`);
  };
  const patch = (id, fields) =>
    store.update((d) => {
      const p = d.positions[id];
      if (p) Object.assign(p, typeof fields === "function" ? fields(p) : fields);
      return p;
    });
  const setExit = (id, fields) => patch(id, (p) => ({ forcedExit: { ...p.forcedExit, ...fields } }));
  const coinOf = async (pos) =>
    (await indexerProvider.getVtxos({ outpoints: [{ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) }] }))?.vtxos?.[0];

  async function stepsToExit(pos) {
    const r = await indexerProvider.getVtxoChain({ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) });
    return (r?.txs?.length ? r.txs : r?.chain || []).filter((t) => !String(t.type).toLowerCase().includes("commitment")).length;
  }

  const estimateCost = async (pos, coin) => {
    if (coin?.isUnrolled) return 0;
    const rate = Math.max(1, Number(await onchainProvider.getFeeRate().catch(() => 1)) || 1);
    return Math.ceil((await stepsToExit(pos)) * EXIT_STEP_VBYTES * rate);
  };

  /** The contract coin was spent onchain: by this exit, the user's, or a watchtower's. */
  async function closeIfSpent(pos) {
    const spend = await esplora(`/tx/${pos.vtxoTxid}/outspend/${Number(pos.vtxoVout || 0)}`);
    if (!spend?.spent) return false;
    if (!spend.status?.confirmed) return true; // wait for it
    const tx = await esplora(`/tx/${spend.txid}`);
    const amounts = settledAmounts(tx, pos.disputeManifest);
    patch(pos.positionId, (p) => ({
      status: "closed",
      closedAt: Number(spend.status.block_time) || nowSecs(),
      closeTxid: spend.txid,
      settledOnchain: true,
      ...(p.forcedExit?.spot ? { closeSpotUsd: p.forcedExit.spot } : {}),
      ...amounts,
      forcedExit: { ...p.forcedExit, stage: "closed" },
    }));
    say(pos.positionId, `settled onchain by ${spend.txid.slice(0, 14)}...: user ${amounts.userPayoutSats}, LP ${amounts.lpPayoutSats} sats`);
    return true;
  }

  async function unroll(pos) {
    const id = pos.positionId;
    const coin = await coinOf(pos);
    if (coin?.isSpent && !coin.isUnrolled) {
      // closed offchain after all: the cheap way out
      patch(id, (p) => ({ forcedExit: { ...p.forcedExit, stage: "dropped" } }));
      return say(id, "was settled offchain meanwhile; exit dropped");
    }
    const session = await openUnroll({ txid: pos.vtxoTxid, vout: Number(pos.vtxoVout || 0) });
    const step = await session.next();
    if (step.type === Unroll.StepType.DONE) {
      setExit(id, { stage: "waiting", onchainAt: nowSecs() });
      return say(id, "is onchain; waiting for the contract's delay");
    }
    if (step.type === Unroll.StepType.UNROLL) {
      // the bumper broadcasts with the fee child; a step already in the mempool is a WAIT next time
      setExit(id, { steps: Number(pos.forcedExit.steps || 0) + 1, lastStepAt: nowSecs() });
      say(id, `exit step ${Number(pos.forcedExit.steps || 0) + 1} broadcast`);
    }
  }

  async function sign(pos) {
    const id = pos.positionId;
    if (await closeIfSpent(pos)) return;
    const st = await esplora(`/tx/${pos.vtxoTxid}/status`);
    if (!st?.confirmed) return;
    const tip = await esplora(`/block/${await esplora("/blocks/tip/hash")}`);
    if (Number(tip.mediantime) < Number(st.block_time) + Number(pos.exitDelaySecs) + CSV_MARGIN_SECS) return;

    // the first attempt's time and price are kept: an oracle that signed is bound to that tx
    let { disputeTimestamp, spot } = pos.forcedExit;
    if (!disputeTimestamp) {
      spot = await getSpot(String(pos.disputeManifest.currency).toUpperCase());
      disputeTimestamp = nowSecs();
      setExit(id, { disputeTimestamp, spot });
    }
    const built = buildDisputeTx(pos.disputeManifest, { disputeTimestamp, spot, csvSequence: Number(pos.disputeCsvSequence) });
    const quorum = pos.oracleQuorum;
    const res = await collectDisputeSigs({
      manifest: pos.disputeManifest,
      built,
      leaves: disputeLeavesFromTapTree({
        tapTreeHex: pos.contractTapTreeHex,
        pkScriptHex: pos.contractPkScriptHex,
        oracleQuorum: quorum,
      }),
      controlBlockHex:
        pos.disputeControlBlockHex ||
        hex.encode(
          btc.TaprootControlBlock.encode(
            VtxoScript.decode(hex.decode(pos.contractTapTreeHex)).findLeaf(pos.disputeManifest.dispute_script_hex)[0]
          )
        ),
      oracles: quorum.oracles,
      request: requestSig,
      oneByOne: true,
    });
    if (!res.signedAny) {
      setExit(id, { disputeTimestamp: null, spot: null });
      return say(
        id,
        res.lockedElsewhere
          ? "is being settled by someone else; waiting for that"
          : `no oracle signed (${res.errors.join("; ")})`
      );
    }
    let txHex;
    try {
      if (res.sigsByOracle.size < Number(quorum.threshold)) throw new Error(`only ${res.sigsByOracle.size}/${quorum.threshold} signed`);
      txHex = finalizeDisputeTx(built, res.leaf, res.sigsByOracle);
    } catch (err) {
      return say(id, `waiting for more oracles: ${err.message} (${res.errors.join("; ")})`);
    }
    setExit(id, { stage: "signed", txHex });
    say(id, `payout signed at ${spot}: user ${built.userSats}, LP ${built.lpSats} sats`);
    await broadcast({ ...pos, forcedExit: { ...pos.forcedExit, txHex } });
  }

  async function broadcast(pos) {
    if (await closeIfSpent(pos)) return;
    try {
      await esplora("/tx", pos.forcedExit.txHex);
      say(pos.positionId, "payout broadcast");
    } catch (err) {
      say(pos.positionId, `payout not accepted yet: ${err.message}`);
    }
  }

  const active = (p) => p.status === "open" && ["unrolling", "waiting", "signed"].includes(p.forcedExit?.stage);
  let busy = false;

  /** One round; never throws. */
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const open = Object.values(store.read().positions || {}).filter((p) => p.status === "open");
      let running = false;
      for (const pos of open.filter(active)) {
        running = true;
        try {
          if (pos.forcedExit.stage === "unrolling") await unroll(pos);
          else if (pos.forcedExit.stage === "waiting") await sign(pos);
          else await broadcast(pos);
        } catch (err) {
          say(pos.positionId, `${pos.forcedExit.stage}: ${err?.message || err}`);
        }
      }
      if (running) return; // one at a time: they share the coins that pay the fees
      const spots = new Map();
      for (let pos of open) {
        if (nowSecs() < termEnd(pos)) {
          if (isListed(pos, list)) say(pos.positionId, `waits for the end of its term (${new Date(termEnd(pos) * 1000).toISOString()})`);
          continue;
        }
        const listed = isListed(pos, list);
        try {
          if (listed && !pos.disputeManifest?.user_manifest_sig_hex) {
            const found = findSignedManifest(pos, await manifests(), lpPubHex);
            if (found) {
              pos = patch(pos.positionId, { disputeManifest: found });
              say(pos.positionId, "user's signature added");
            }
          }
          const coin = await coinOf(pos);
          const cur = String(pos.currency || "USD").toUpperCase();
          if (!spots.has(cur)) spots.set(cur, await getSpot(cur).catch(() => 0));
          const pre = exitDecision(pos, { coin, spot: spots.get(cur), cost: 0, listed, nowSecs: nowSecs() });
          if (!pre.exit) {
            if (listed) say(pos.positionId, `not exited: ${pre.why}`);
            continue;
          }
          const cost = await estimateCost(pos, coin);
          const { exit, why } = exitDecision(pos, { coin, spot: spots.get(cur), cost, listed, nowSecs: nowSecs() });
          if (!exit) {
            say(pos.positionId, `not exited: ${why}`);
            continue;
          }
          if (!listed) {
            say(pos.positionId, `could be exited (${why}, about ${cost} sats in fees): add it to LP_EXIT_POSITIONS`);
            continue;
          }
          const funds = coin.isUnrolled ? cost : await bumper.getBalance();
          if (funds < cost) {
            say(pos.positionId, `needs about ${cost} sats onchain for fees, has ${funds}: fund ${bumper.address}`);
            continue;
          }
          patch(pos.positionId, { forcedExit: { stage: "unrolling", why, at: nowSecs(), estimatedCostSats: cost } });
          say(pos.positionId, `exit started: ${why}, about ${cost} sats in fees`);
          return;
        } catch (err) {
          say(pos.positionId, `check failed: ${err?.message || err}`);
        }
      }
    } finally {
      busy = false;
    }
  }

  return { tick, isExiting: (pos) => active(pos) };
}
