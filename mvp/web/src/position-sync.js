// Pure helpers for recovering finalized LP positions whose `open/finalize` reply
// was missed (e.g. NIP-17 relay timeout) without overwriting local position state.

const HEX_64 = /^[0-9a-f]{64}$/i;

/**
 * Merge open positions returned by an LP's `positions` RPC into the wallet's local map.
 * - Strictly enforces `p.userPubHex === userPubHex` (per-account isolation).
 * - Only adds missing `open` positions with a valid 64-hex `vtxoTxid` and positive collateral.
 * - Never overwrites an already-stored local position (preserving local `exitSuite`, `autoRoll`, etc.).
 */
export function mergeRecoveredLpPositions(localMap, remotePositions, { userPubHex, target = {} } = {}) {
  const myPub = String(userPubHex || "").trim().toLowerCase();
  const merged = { ...(localMap || {}) };
  const recoveredIds = [];
  if (!myPub || !Array.isArray(remotePositions)) {
    return { merged, recoveredCount: 0, recoveredIds };
  }

  const lpUrl = target.url || "";
  const lpPubkey = target.pubkey || null;
  const lpName = target.lpName || "LP";
  const lpTransport = !lpUrl || target.preferNip17 ? "nostr-nip17" : "http";

  for (const p of remotePositions) {
    if (!p || typeof p !== "object") continue;
    if (!p.positionId || typeof p.positionId !== "string") continue;
    if (String(p.status || "").toLowerCase() !== "open") continue;
    if (String(p.userPubHex || "").trim().toLowerCase() !== myPub) continue;
    if (!HEX_64.test(String(p.vtxoTxid || ""))) continue;
    if (!Number.isFinite(Number(p.totalCollateralSats)) || Number(p.totalCollateralSats) <= 0) continue;
    if (merged[p.positionId]) continue;

    merged[p.positionId] = {
      ...p,
      lpUrl,
      lpPubkey: lpPubkey || p.lpPubHex || null,
      lpName: p.lpName || lpName,
      lpTransport,
    };
    recoveredIds.push(p.positionId);
  }

  return { merged, recoveredCount: recoveredIds.length, recoveredIds };
}

/**
 * The terms that decide what a coin pays, as the manifest this wallet signed has them. The wallet
 * checks a close and a roll against these, so they are never taken from the LP's record beside the
 * manifest. Interest carried from earlier is part of `notional_fiat` (see manifestNotional).
 */
export function signedTerms(m) {
  const notional = Number(m.notional_fiat);
  return {
    notional,
    notionalUsd: notional,
    carriedInterestUsd: 0,
    fundingRateBpsPerDay: Number(m.funding_rate_bps_per_day),
    exitReserveSats: Number(m.exit_reserve_sats || 0),
    totalCollateralSats: Number(m.total_collateral_sats),
    ...(m.ends_at ? { termSecs: Number(m.ends_at) - Number(m.opened_at) } : {}),
  };
}

/**
 * Why the LP's record of a position this browser does not know is not this wallet's, or null: the
 * manifest this wallet signed must name this position and this coin.
 */
export function recoveredRecordRefusal(remote, { userPubHex, sigValid }) {
  const me = String(userPubHex || "").toLowerCase();
  const m = remote?.disputeManifest;
  const same = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();
  if (!me || !m || !sigValid(m, m.user_manifest_sig_hex, me)) return "the manifest lacks this wallet's signature";
  if (!same(m.user_pubkey_hex, me)) return "the manifest names another user";
  if (m.contract_id !== remote.positionId) return "the manifest names another position";
  if (!same(m.vtxo_outpoint, `${remote.vtxoTxid}:${Number(remote.vtxoVout || 0)}`)) return "the manifest names another coin";
  if (!same(m.vtxo_pk_script_hex, remote.contractPkScriptHex)) return "the manifest names another contract script";
  if (Number(m.total_collateral_sats) !== Number(remote.totalCollateralSats)) return "the manifest names another amount";
  return null;
}

/** Why Arkade's coin `coin` is not the one of manifest `m`, or null when it is. */
export function recoveredCoinRefusal(m, coin) {
  if (!coin) return "Arkade does not show the coin";
  // unrolled: the contract lives on Bitcoin now, and it is still this wallet's
  if (coin.isSpent && !coin.isUnrolled) return "the coin is spent";
  const script = String(coin.script || "").toLowerCase();
  if (Number(coin.value) !== Number(m.total_collateral_sats) || script !== String(m.vtxo_pk_script_hex).toLowerCase()) {
    return "Arkade does not show the coin as the manifest says";
  }
  return null;
}

/**
 * The position to store for a record that passed both checks: the LP's, without anything that is
 * this app's own state or choice, and with everything that decides a payout from the manifest.
 */
export function recoveredRecord(remote) {
  const m = remote.disputeManifest;
  const side = m.side === "long" ? "long" : "short";
  const currency = String(m.currency || "USD").toUpperCase();
  const rolled = Number(remote.rollCount) > 0 || Number(remote.lastRolledAt) > 0;
  const record = { ...remote };
  for (const k of APP_FIELDS) delete record[k];
  return {
    ...record,
    ...signedTerms(m),
    side,
    currency,
    pair: `BTC-${currency}`,
    leverage: side === "long" ? 2 : 1,
    lpPubHex: m.lp_pubkey_hex,
    openedAt: Number(m.opened_at),
    ...(rolled ? { lastRolledAt: Number(m.opened_at) } : {}),
  };
}

/**
 * Build a local `status: "pending"` position checkpoint BEFORE sending `open/finalize`
 * so the user's browser already holds `vtxoTxid` (`arkTx.id`), contract scripts, and
 * the 2-party signed `disputeManifest` even if the LP reply times out or the tab closes.
 */
export function buildPendingPosition({
  prop,
  quote,
  arkTxId,
  userPubHex,
  target = {},
  lpName = "",
  preSignedManifest = null,
  nowSecs = Math.floor(Date.now() / 1000),
}) {
  const lpUrl = target.url || "";
  const lpPubkey = target.pubkey || quote?.lpPubkey || prop?.lpPubHex || null;
  const lpTransport = !lpUrl || target.preferNip17 ? "nostr-nip17" : "http";
  const manifest = preSignedManifest || prop.disputeManifest || null;
  const isV7 = Boolean(quote?.manifestV7 || Number(manifest?.manifest_version) >= 7);
  return {
    positionId: prop.positionId,
    status: "pending",
    pendingSince: nowSecs,
    side: quote.side || "short",
    leverage: quote.leverage || (quote.side === "long" ? 2 : 1),
    liquidationPrice: quote.liquidationPrice || 0,
    currency: quote.currency || "USD",
    pair: quote.pair || `BTC-${quote.currency || "USD"}`,
    openedAt: prop.openedAt || nowSecs,
    vtxoTxid: arkTxId,
    vtxoVout: 0,
    notional: quote.notional ?? quote.notionalUsd,
    notionalUsd: quote.notional ?? quote.notionalUsd,
    openSpotPrice: quote.spotPrice ?? quote.spotUsd,
    openSpotUsd: quote.spotPrice ?? quote.spotUsd,
    spreadBps: quote.spreadBps,
    termSecs: Number(quote.termSecs || 86_400),
    fundingRateBpsPerDay: quote.fundingRateBpsPerDay,
    oracleQuorum: quote.oracleQuorum || null,
    userCollateralSats: quote.userCollateralSats,
    lpCollateralSats: quote.lpCollateralSats,
    totalCollateralSats: quote.totalCollateralSats,
    ...(isV7
      ? {
          openingFeeBps: Number(quote.openingFeeBps ?? manifest?.opening_fee_bps ?? 0),
          feePayerRole: quote.feePayerRole || manifest?.fee_payer_role || "user",
          exitReserveSats: Number(quote.exitReserveSats ?? manifest?.exit_reserve_sats ?? 0),
          oracleFeeSats: Number(quote.oracleFeeSats ?? manifest?.oracle_fee_sats ?? 0),
          wipeoutThresholdBps: Number(quote.wipeoutThresholdBps ?? manifest?.wipeout_threshold_bps ?? 1000),
        }
      : {}),
    userPubHex,
    lpPubHex: prop.lpPubHex || lpPubkey,
    contractPkScriptHex: prop.contractPkScriptHex,
    contractTapTreeHex: prop.contractTapTreeHex || null,
    settleScriptHex: prop.settleScriptHex || null,
    exitScriptHex: prop.exitScriptHex || null,
    disputeScriptHex: prop.disputeScriptHex || null,
    disputeControlBlockHex: prop.disputeControlBlockHex || null,
    disputeCsvSequence: prop.disputeCsvSequence || null,
    disputeManifest: manifest,
    exitDelaySecs: prop.exitDelaySecs ? Number(prop.exitDelaySecs) : undefined,
    lpUrl,
    lpPubkey,
    lpName: lpName || target.lpName || quote.lpName || "LP",
    lpTransport,
  };
}

/**
 * Reconcile a `status: "pending"` position against the Arkade indexer (100% LP-independent):
 * - If `vtxoExistsOnArkade` is true, promote to `status: "open"` (clearing `pendingSince`).
 * - If not found on Arkade and older than `maxPendingAgeSecs`, drop the stale pending entry.
 * - Otherwise keep it pending for a later check.
 */
export function reconcilePendingPosition(
  pendingPos,
  { vtxoExistsOnArkade, nowSecs = Math.floor(Date.now() / 1000), maxPendingAgeSecs = 600 } = {}
) {
  if (!pendingPos || pendingPos.status !== "pending") {
    return { action: "noop", position: pendingPos };
  }
  if (vtxoExistsOnArkade) {
    const promoted = { ...pendingPos, status: "open" };
    delete promoted.pendingSince;
    delete promoted.awaitingFinalize;
    delete promoted.openRefused;
    delete promoted.peerCkB64;
    return { action: "promote", position: promoted };
  }
  const ageSecs = nowSecs - Number(pendingPos.pendingSince || pendingPos.openedAt || nowSecs);
  if (ageSecs > maxPendingAgeSecs) {
    return { action: "drop", position: null };
  }
  return { action: "keep-pending", position: pendingPos };
}

/**
 * True when the indexer reports `coin` as spent by the Ark tx `arkTxid`. A pending lock is
 * only "held by Arkade" when its own tx spent the coin; a coin spent by another tx (e.g. a
 * concurrent lock that won) means this lock was never submitted.
 */
export function spentByTx(coin, arkTxid) {
  const want = String(arkTxid || "").toLowerCase();
  return Boolean(want) && String(coin?.arkTxId || "").toLowerCase() === want;
}

/**
 * What a renewal or a roll changes in a position: the coin and everything bound to it. Settings
 * that only live in this browser (auto-roll, LP address) are not among them.
 */
export const COIN_FIELDS = [
  "vtxoTxid", "vtxoVout", "contractPkScriptHex", "contractTapTreeHex", "settleScriptHex", "exitScriptHex",
  "disputeScriptHex", "disputeControlBlockHex", "disputeCsvSequence", "exitDelaySecs", "disputeManifest",
  "exitSuite", "totalCollateralSats", "userCollateralSats", "lpCollateralSats", "notional", "notionalUsd",
  "openSpotUsd", "openSpotPrice", "liquidationPrice", "termSecs", "fundingRateBpsPerDay", "agreedRateBps",
  "lastRolledAt", "rollCount", "lastRollInterestUsd", "carriedInterestUsd", "lastRollUserSurplusSats",
  "totalPaidInterestSats", "renewedTxid", "renewedAt", "renewCount",
];

/** Work in flight on the local coin: its own recovery finds out how that ended. */
const IN_FLIGHT = ["pendingRenew", "pendingClose", "pendingPayout", "pendingDispute", "pendingBlindExit", "pendingExit"];

/** What only this app writes, or chooses: never taken from an LP's record. */
const APP_FIELDS = [
  "autoRoll", "autoCover", "renewLeftPct", "agreedRateBps", "lastRolledAt", "spentCoins", "onchain", "l1Exit", "autoExit", "checkpointInFlight",
  "pendingClose", "pendingDispute", "lastDisputeTxHex", "disputeBroadcastTxid", "awaitingFinalize", "inputOutpoint",
  "refusedCloseTxid", "latePayout", "peerCkB64", "peerClose",
];

/**
 * The LP holds this position with another coin: renewed or rolled on another device, or after a
 * reply this browser missed. Returns `{ patch }` to take that coin over, or `{ why }` when it may
 * not be taken over. The LP's word alone is not enough: the new coin's dispute manifest must carry
 * this wallet's own signature and the LP's, and name the coin, its script and amount the record
 * claims. The caller still checks on Arkade that the coin exists with that script and amount, and
 * that the local coin is spent.
 */
export function lpCoinPatch(local, remote, { userPubHex, sigValid }) {
  const no = (why) => ({ why });
  const me = String(userPubHex || "").toLowerCase();
  if (!local || local.status !== "open") return no("not open here");
  if (!remote || String(remote.status || "").toLowerCase() !== "open") return no("not open at the LP");
  if (remote.positionId !== local.positionId) return no("another position");
  if (!me || String(remote.userPubHex || "").toLowerCase() !== me || String(local.userPubHex || me).toLowerCase() !== me) {
    return no("another user");
  }
  if (!HEX_64.test(String(remote.vtxoTxid || ""))) return no("no coin at the LP");
  if (String(remote.vtxoTxid).toLowerCase() === String(local.vtxoTxid || "").toLowerCase()) return no("the same coin");
  if (local.onchain || IN_FLIGHT.some((k) => local[k])) return no("work on the local coin is in flight");
  const m = remote.disputeManifest;
  const vout = Number(remote.vtxoVout || 0);
  if (!m || String(m.vtxo_outpoint || "").toLowerCase() !== `${String(remote.vtxoTxid).toLowerCase()}:${vout}`) {
    return no("the manifest names another coin");
  }
  const lpPub = String(local.lpPubHex || local.disputeManifest?.lp_pubkey_hex || "").toLowerCase();
  if (String(m.user_pubkey_hex || "").toLowerCase() !== me || !lpPub || String(m.lp_pubkey_hex || "").toLowerCase() !== lpPub) {
    return no("the manifest names other parties");
  }
  if (local.side && String(m.side || "").toLowerCase() !== String(local.side).toLowerCase()) {
    return no("the manifest has another side");
  }
  if (local.currency && String(m.currency || "").toUpperCase() !== String(local.currency).toUpperCase()) {
    return no("the manifest has another currency");
  }
  const localOpened = Number(local.disputeManifest?.opened_at || local.openedAt || 0);
  if (localOpened > 0 && Number(m.opened_at || 0) < localOpened) {
    return no("the manifest is older than the local coin");
  }
  if (!sigValid(m, m.user_manifest_sig_hex, me)) return no("the manifest lacks this wallet's signature");
  if (!sigValid(m, m.lp_manifest_sig_hex, lpPub)) return no("the manifest lacks the LP's signature");
  if (String(m.vtxo_pk_script_hex || "").toLowerCase() !== String(remote.contractPkScriptHex || "").toLowerCase()) {
    return no("the manifest names another contract script");
  }
  if (Number(m.total_collateral_sats) !== Number(remote.totalCollateralSats)) return no("the manifest names another amount");
  if (m.dispute_script_hex && remote.disputeScriptHex && String(m.dispute_script_hex).toLowerCase() !== String(remote.disputeScriptHex).toLowerCase()) {
    return no("the manifest names another dispute leaf");
  }
  const patch = { prevVtxoTxid: local.vtxoTxid };
  for (const k of COIN_FIELDS) if (remote[k] !== undefined) patch[k] = remote[k];
  Object.assign(patch, signedTerms(m));
  // the amount of a position never changes: what the manifest has on top of it is carried interest
  const kept = Number(local.notional ?? local.notionalUsd);
  if (kept > 0) {
    const extra = Number(m.notional_fiat) - kept;
    patch.notional = patch.notionalUsd = kept;
    patch.carriedInterestUsd = Math.round((m.side === "long" ? -extra : extra) * 1e6) / 1e6;
  }
  // when the terms of this coin started: a roll elsewhere moved it, a renewal may not have
  delete patch.lastRolledAt;
  if (Number(m.opened_at) > Number(local.openedAt || 0)) patch.lastRolledAt = Number(m.opened_at);
  return { patch };
}
