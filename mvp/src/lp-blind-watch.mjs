// Automated LP Blind Oracles v6 watcher (`kind: 8882`):
// - Prevents cooperative-vs-blind exit races (refuses cooperative `close/propose` once locked)
// - Escalates 1-oracle griefing locks (`1 <= locked < k`) by forwarding the signed request
//   to the remaining unlocked oracles before slot cutoff
// - Settles Phase 2 offchain on Arkade as soon as `now >= targetSlotEpoch` via LP's own leaf

import { Transaction, combineTapscriptSigs } from "@arkade-os/sdk";
import { base64, hex } from "@scure/base";
import { schnorrSign } from "./crypto.mjs";
import {
  attachOffchainDisputeArkSigs,
  attachOffchainDisputeCkSigs,
  collectOffchainDisputeCkSigs,
  collectOffchainDisputeSigs,
} from "../web/src/dispute-exit.js";
import { verifyFinalArkTx, verifyServerSignedCheckpoint } from "../web/src/ark-tx-verify.js";
import {
  computeBlindSlotPrice,
  disputeLeavesFromTapTree,
  manifestBountyFields,
} from "../web/src/dispute-manifest.js";
import { lockedUntil } from "../web/src/long-lock.js";
import { contractServerKey } from "../web/src/server-key.js";
import { fetchSlotAttestationProofs } from "./nostracle-client.mjs";
import { COINS_PER_REQ, fetchBlindExitRequests, fetchBlindExitRequestsByCoin, parseBlindExitRequests } from "./dispute-record.mjs";

function outpointOf(pos) {
  return `${pos.vtxoTxid}:${Number(pos.vtxoVout || 0)}`.toLowerCase();
}

function buildForwardedExitParams(manifest, lockRec) {
  return {
    contract_id: manifest.contract_id,
    vtxo_outpoint: manifest.vtxo_outpoint,
    currency: manifest.currency,
    side: manifest.side,
    total_collateral_sats: Number(manifest.total_collateral_sats),
    notional_fiat: Number(manifest.notional_fiat),
    opened_at: Number(manifest.opened_at),
    funding_rate_bps_per_day: Number(manifest.funding_rate_bps_per_day),
    user_pubkey_hex: manifest.user_pubkey_hex,
    lp_pubkey_hex: manifest.lp_pubkey_hex,
    user_manifest_sig_hex: manifest.user_manifest_sig_hex,
    lp_manifest_sig_hex: manifest.lp_manifest_sig_hex,
    vtxo_pk_script_hex: manifest.vtxo_pk_script_hex,
    dispute_script_hex: manifest.dispute_script_hex || "",
    user_payout_script_hex: manifest.user_payout_script_hex,
    lp_payout_script_hex: manifest.lp_payout_script_hex,
    manifest_version: Number(manifest.manifest_version),
    dispute_leaf_hashes_hex: manifest.dispute_leaf_hashes_hex,
    ends_at: Number(manifest.ends_at),
    user_ark_script_hex: manifest.user_ark_script_hex || "",
    lp_ark_script_hex: manifest.lp_ark_script_hex || "",
    ark_server_pubkey_hex: manifest.ark_server_pubkey_hex || "",
    slot_interval_secs: Number(manifest.slot_interval_secs),
    oracle_quorum_threshold: Number(manifest.oracle_quorum_threshold),
    oracle_pubkeys_hex: manifest.oracle_pubkeys_hex,
    early_exit_fee_bps: Number(manifest.early_exit_fee_bps || 0),
    ...(Number(manifest.manifest_version) >= 7
      ? {
          opening_fee_bps: Number(manifest.opening_fee_bps || 0),
          fee_payer_role: String(manifest.fee_payer_role || "user").trim().toLowerCase(),
          exit_reserve_sats: Number(manifest.exit_reserve_sats || 0),
          oracle_fee_sats: Number(manifest.oracle_fee_sats || 0),
          oracle_payout_scripts: manifest.oracle_payout_scripts || [],
          wipeout_threshold_bps: Number(manifest.wipeout_threshold_bps ?? 1000),
        }
      : {}),
    ...manifestBountyFields(manifest),
    requester_pubkey_hex: lockRec.requester_pubkey_hex,
    target_slot_epoch: Number(lockRec.target_slot_epoch),
    exit_request_sig_hex: lockRec.exit_request_sig_hex,
    dispute_mode: lockRec.dispute_mode || "ark",
  };
}

/**
 * Create an automated LP Blind Oracles (`kind: 8882`) watcher & Phase-2 settler.
 */
/** First and longest pause after a round of oracle requests that did not settle a position. */
export const BLIND_RETRY_MIN_SECS = 30;
export const BLIND_RETRY_MAX_SECS = 30 * 60;

/**
 * The retry state after one pass over a position: cleared once settled, unchanged when no oracle
 * was asked (nothing to wait for yet), else the wait doubles from BLIND_RETRY_MIN_SECS up to
 * BLIND_RETRY_MAX_SECS.
 */
export function nextBlindRetry(prev, now, { settled, failed, askedOracles }) {
  if (settled) return null;
  if (!failed && !askedOracles) return prev || null;
  const failures = (prev?.failures || 0) + 1;
  const wait = Math.min(BLIND_RETRY_MAX_SECS, BLIND_RETRY_MIN_SECS * 2 ** (failures - 1));
  return { failures, wait, nextAt: now + wait };
}

export function createBlindExitWatcher({
  store,
  arkProvider,
  relays = [],
  lpKey,
  serverXOnly,
  deprecatedServerPubkeys = [],
  checkpointTapscript,
  fetchExitRequests = fetchBlindExitRequests,
  /** The same for all open positions at once. Without it, each round asks per position. */
  fetchExitRequestsByCoin = fetchExitRequests === fetchBlindExitRequests ? fetchBlindExitRequestsByCoin : null,
  requestExit = null,
  requestDisputeSig,
  fetchSlotProofs = fetchSlotAttestationProofs,
  /** Whether the contract coin is onchain: lp-exit.mjs settles it there, not this watcher. */
  isOnchain = async () => false,
  nowSecs = () => Math.floor(Date.now() / 1000),
  log = console,
}) {
  // Each round asks every oracle again, with large messages (tap tree, slot proofs) that relays
  // keep and replay to the oracles. A round that did not settle waits longer before the next one,
  // so a stuck exit cannot flood the oracles every 30 seconds.
  const retry = new Map(); // positionId -> { failures, nextAt }
  let oracleCalls = 0;
  const counted = (fn) => (typeof fn === "function" ? (...args) => (oracleCalls++, fn(...args)) : fn);
  requestExit = counted(requestExit);
  requestDisputeSig = counted(requestDisputeSig);
  const patch = (id, fields) =>
    store.update((d) => {
      const p = d.positions[id];
      if (p) Object.assign(p, typeof fields === "function" ? fields(p) : fields);
      return p;
    });

  /** `known`: the exit requests of this coin, when they were fetched already. */
  async function refreshLocks(pos, timeoutMs = 4_000, known = null) {
    const manifest = pos.disputeManifest;
    const oracles = pos.oracleQuorum?.oracles || [];
    if (!manifest || Number(manifest.manifest_version) < 6 || oracles.length === 0) return null;
    const outpoint = outpointOf(pos);
    const authors = oracles.map((o) => String(o.pubkey).toLowerCase());
    const events = known || (await fetchExitRequests(outpoint, relays, authors, timeoutMs).catch(() => []));
    const parsed = parseBlindExitRequests(events, outpoint, oracles, manifest);
    if (parsed.length === 0) return pos.blindExitLock || null;

    // An oracle has one lock per coin: a later record replaces its earlier one
    const latest = new Map();
    for (const r of parsed) {
      const prev = latest.get(r.oracle_pubkey_hex);
      if (!prev || Number(r.locked_at || 0) >= Number(prev.locked_at || 0)) latest.set(r.oracle_pubkey_hex, r);
    }

    // Pick the slot with the most locks (or highest slot if tied)
    const bySlot = new Map();
    for (const r of latest.values()) {
      const key = `${r.target_slot_epoch}:${r.requester_pubkey_hex}`;
      if (!bySlot.has(key)) bySlot.set(key, []);
      bySlot.get(key).push(r);
    }
    const groups = [...bySlot.values()].sort(
      (a, b) => b.length - a.length || b[0].target_slot_epoch - a[0].target_slot_epoch
    );
    const best = groups[0];
    const prev = pos.blindExitLock;
    const prevSame =
      prev &&
      Number(prev.targetSlotEpoch) === best[0].target_slot_epoch &&
      String(prev.requesterPubHex || "").toLowerCase() === best[0].requester_pubkey_hex
        ? prev.lockedOracles || []
        : [];
    const lockState = {
      targetSlotEpoch: best[0].target_slot_epoch,
      requesterPubHex: best[0].requester_pubkey_hex,
      exitRequestSigHex: best[0].exit_request_sig_hex,
      disputeMode: best[0].dispute_mode || "ark",
      lockedOracles: [...new Set([...prevSame, ...best.map((r) => r.oracle_pubkey_hex)])],
      sampleRecord: best[0],
    };
    patch(pos.positionId, { blindExitLock: lockState });
    return lockState;
  }

  /** Returns true when a verified `kind: 8882` lock exists for this position (guards `close/propose`). */
  async function hasActiveBlindExit(pos, timeoutMs = 2_000) {
    if (!pos?.disputeManifest || Number(pos.disputeManifest.manifest_version) < 6) return false;
    if (pos.blindExitLock?.lockedOracles?.length > 0) return true;
    const lock = await refreshLocks(pos, timeoutMs);
    return Boolean(lock?.lockedOracles?.length > 0);
  }

  async function checkPosition(pos, known = null) {
    const manifest = pos.disputeManifest;
    if (!manifest || Number(manifest.manifest_version) < 6 || pos.status !== "open") return null;
    const threshold = Number(pos.oracleQuorum?.threshold || manifest.oracle_quorum_threshold || 2);
    const oracles = pos.oracleQuorum?.oracles || [];
    const lock = await refreshLocks(pos, undefined, known);
    if (!lock) return null;

    const now = nowSecs();
    // 1. Mitigate 1-oracle griefing: escalate a partial Phase-1 lock to remaining unlocked oracles
    if (
      lock.lockedOracles.length >= 1 &&
      lock.lockedOracles.length < threshold &&
      now <= lock.targetSlotEpoch - 35 &&
      typeof requestExit === "function" &&
      lock.sampleRecord
    ) {
      const lockedSet = new Set(lock.lockedOracles);
      const forwardParams = buildForwardedExitParams(manifest, lock.sampleRecord);
      const added = [];
      for (const o of oracles) {
        const opk = String(o.pubkey).toLowerCase();
        if (lockedSet.has(opk)) continue;
        try {
          const res = await requestExit(opk, forwardParams);
          if (res && Number(res.target_slot_epoch) === lock.targetSlotEpoch) {
            lockedSet.add(opk);
            added.push(opk);
          }
        } catch {}
      }
      if (added.length > 0) {
        lock.lockedOracles = [...lockedSet];
        patch(pos.positionId, { blindExitLock: lock });
        log.log?.(
          `  Blind watch    : ${pos.positionId} escalated partial lock to ${added.length} peer oracle(s) (slot ${lock.targetSlotEpoch})`
        );
      }
    }

    // 2. Auto-settle Phase 2 offchain on Ark once slot matures
    if (now >= lock.targetSlotEpoch && lock.lockedOracles.length >= threshold && arkProvider && checkpointTapscript) {
      // An oracle signs one payout per coin. An offchain one for a coin that is onchain is useless,
      // and would keep the real payout from being signed.
      if (lock.disputeMode === "l1" || (await isOnchain(pos))) return { status: "onchain", lock };
      // v9: while the LP is long, only the user's own leaves can settle before the end of the term
      if (lockedUntil(manifest, lpKey.pubHex, now)) return { status: "locked", lock };
      const oraclePubsHex = manifest.oracle_pubkeys_hex?.length
        ? manifest.oracle_pubkeys_hex
        : oracles.map((o) => o.pubkey);
      const fetched = await fetchSlotProofs({
        oraclePubsHex,
        currency: manifest.currency,
        slotEpoch: lock.targetSlotEpoch,
        relays,
      });
      if (fetched.pricesByOracle.size < threshold) return { status: "waiting_proofs", lock };
      const spotPrice = computeBlindSlotPrice([...fetched.pricesByOracle.values()]);
      const leaves = disputeLeavesFromTapTree({
        tapTreeHex: pos.contractTapTreeHex,
        pkScriptHex: pos.contractPkScriptHex,
        oracleQuorum: pos.oracleQuorum,
        serverPubHex: contractServerKey(pos) || hex.encode(serverXOnly), // the key its contract was made with
      });
      const collected = await collectOffchainDisputeSigs({
        manifest,
        disputeTimestamp: lock.targetSlotEpoch,
        spot: spotPrice,
        tapTreeHex: pos.contractTapTreeHex,
        checkpointTapscript,
        leaves,
        oracles,
        request: requestDisputeSig,
        partyPubHex: lpKey.pubHex,
        signParty: (h) => schnorrSign(lpKey, h),
        targetSlotEpoch: lock.targetSlotEpoch,
        slotAttestations: fetched.proofs,
        // the oracles split the fees by who requested the slot
        forcingParty: lock.requesterPubHex,
      });
      if (collected.oracleSigsByPub.size < threshold) {
        return { status: "waiting_sigs", lock, errors: collected.errors };
      }
      const { signedArkTx, ckUnsignedB64 } = attachOffchainDisputeArkSigs({
        built: collected.built,
        leaf: collected.leaf,
        partyPubHex: lpKey.pubHex,
        partyArkSig: collected.partyArkSig,
        oracleSigsByPub: collected.oracleSigsByPub,
      });
      const sub = await arkProvider.submitTx(base64.encode(signedArkTx.toPSBT()), [ckUnsignedB64]);
      verifyFinalArkTx({
        finalArkTxB64: sub.finalArkTx,
        reportedArkTxid: sub.arkTxid,
        localArkTx: collected.built.arkTx,
        localCheckpoints: [collected.built.ck],
        requiredSignersByInput: [[lpKey.pubHex, ...collected.leaf.pubkeysHex]],
        serverXOnly,
        deprecatedServerPubkeys,
      });
      const { serverCk } = verifyServerSignedCheckpoint({
        serverCkB64: sub.signedCheckpointTxs?.[0],
        localCk: collected.built.ck,
        serverXOnly,
        deprecatedServerPubkeys,
      });
      let oracleSigsByPub = collected.oracleSigsByPub;
      if (collected.needsCkPhase) {
        ({ oracleSigsByPub } = await collectOffchainDisputeCkSigs({
          built: collected.built,
          leaf: collected.leaf,
          finalArkTxB64: sub.finalArkTx,
          partyArkSig: collected.partyArkSig,
          partyCkSig: collected.partyCkSig,
          oracleSigsByPub,
          oracles,
          request: requestDisputeSig,
        }));
      }
      const { signedCk } = attachOffchainDisputeCkSigs({
        built: collected.built,
        leaf: collected.leaf,
        partyPubHex: lpKey.pubHex,
        partyCkSig: collected.partyCkSig,
        oracleSigsByPub,
      });
      const finalCk = combineTapscriptSigs(signedCk, serverCk);
      await arkProvider.finalizeTx(sub.arkTxid, [base64.encode(finalCk.toPSBT())]);

      patch(pos.positionId, {
        status: "closed",
        settledOffchainDispute: true,
        settledBlindExit: true,
        closedAt: now,
        closeSpotUsd: spotPrice,
        closeTxid: sub.arkTxid,
        finalArkTxB64: sub.finalArkTx,
        userPayoutSats: Number(collected.built.userSats),
        lpPayoutSats: Number(collected.built.lpSats),
      });
      log.log?.(
        `  Blind watch    : ${pos.positionId} settled slot ${lock.targetSlotEpoch} @ ${spotPrice} -> ${sub.arkTxid.slice(0, 14)}...`
      );
      return { status: "settled", closeTxid: sub.arkTxid, spotPrice };
    }

    return { status: "locked", lock };
  }

  let busy = false;
  let round = 0;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      const open = Object.values(store.read().positions || {}).filter(
        (p) => p.status === "open" && Number(p.disputeManifest?.manifest_version) >= 6
      );
      const waits = (pos) => nowSecs() < (retry.get(pos.positionId)?.nextAt ?? 0);
      const due = open.filter((pos) => !waits(pos));
      // Each round starts further in the list, so a slow relay does not always miss the same coins
      const coins = due.map(outpointOf);
      const start = coins.length ? (round++ * COINS_PER_REQ) % coins.length : 0;
      const byCoin = fetchExitRequestsByCoin
        ? await fetchExitRequestsByCoin(
            [...coins.slice(start), ...coins.slice(0, start)],
            relays,
            due.flatMap((pos) => (pos.oracleQuorum?.oracles || []).map((o) => String(o.pubkey).toLowerCase()))
          ).catch(() => new Map())
        : null;
      for (const pos of due) {
        const now = nowSecs();
        const r = retry.get(pos.positionId);
        const callsBefore = oracleCalls;
        let settled = false;
        let failed = false;
        try {
          settled = (await checkPosition(pos, byCoin && (byCoin.get(outpointOf(pos)) || [])))?.status === "settled";
        } catch (err) {
          failed = true;
          log.warn?.(`  Blind watch    : ${pos.positionId} ${err?.message || err}`);
        }
        const next = nextBlindRetry(r, now, { settled, failed, askedOracles: oracleCalls > callsBefore });
        if (!next) retry.delete(pos.positionId);
        else if (next !== r) {
          retry.set(pos.positionId, next);
          if (next.failures === 1 || (next.wait === BLIND_RETRY_MAX_SECS && r?.wait !== BLIND_RETRY_MAX_SECS)) {
            log.log?.(`  Blind watch    : ${pos.positionId} not settled; next try in ${next.wait}s`);
          }
        }
      }
    } finally {
      busy = false;
    }
  }

  return { checkPosition, hasActiveBlindExit, tick, retryState: (id) => retry.get(id) || null };
}
