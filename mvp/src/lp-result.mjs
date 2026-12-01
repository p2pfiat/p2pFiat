// Profit and loss of the LP per position, in sats. Pure, so it can be unit-tested.

/**
 * What a position brought the LP so far, or null when its record does not say. What rolls paid out
 * to the LP is not stored, but follows from what went in, what is left and what the user got.
 * `lpNowSats` is the LP's share of an open position.
 */
export function positionResult(pos, lpNowSats = null) {
  const lpIn = Number(pos.lpCollateralSats);
  const userIn = Number(pos.userCollateralSats);
  const left = Number(pos.totalCollateralSats);
  if (!(lpIn > 0) || !(userIn > 0) || !(left > 0)) return null;
  const paidToLp = lpIn + userIn - left - Number(pos.totalPaidInterestSats || 0);
  if (paidToLp < 0) return null; // an old record without the user's payouts
  const now = pos.status === "open" ? lpNowSats : pos.lpPayoutSats;
  if (now === null || now === undefined || !Number.isFinite(Number(now))) return null;
  const fees = pos.settledOnchain ? Number(pos.forcedExit?.estimatedCostSats || 0) : 0;
  return { resultSats: Number(now) + paidToLp - lpIn - fees, paidToLpSats: paidToLp, exitFeesSats: fees };
}

/**
 * `open` is [{ positionId, lpSats }] of the open positions at the price of now. Returns the totals,
 * the closed positions (newest first, at most `limit`) and the result per day.
 */
export function results(positions, open = [], { faucetClaims = {}, limit = 100 } = {}) {
  const lpNow = new Map(open.map((p) => [p.positionId, p.lpSats]));
  let realised = 0;
  let unrealised = 0;
  let unknown = 0;
  const closed = [];
  const perDay = {};
  const perOpen = {};
  for (const p of Object.values(positions || {})) {
    if (p.status === "open") {
      const r = positionResult(p, lpNow.get(p.positionId) ?? null);
      perOpen[p.positionId] = r?.resultSats ?? null;
      if (r) unrealised += r.resultSats;
      else unknown++;
    } else if (p.status === "closed") {
      const r = positionResult(p);
      if (r) realised += r.resultSats;
      else unknown++;
      const day = Number(p.closedAt) > 0 ? new Date(Number(p.closedAt) * 1000).toISOString().slice(0, 10) : null;
      if (r && day) {
        perDay[day] ??= { day, closed: 0, resultSats: 0 };
        perDay[day].closed++;
        perDay[day].resultSats += r.resultSats;
      }
      closed.push({
        positionId: p.positionId,
        currency: String(p.currency || "USD").toUpperCase(),
        side: p.side === "long" ? "long" : "short",
        notional: Number(p.notional ?? p.notionalUsd),
        openedAt: p.openedAt || null,
        closedAt: p.closedAt || null,
        onchain: Boolean(p.settledOnchain),
        rolls: Number(p.rollCount || 0),
        resultSats: r?.resultSats ?? null,
        exitFeesSats: r?.exitFeesSats ?? 0,
      });
    }
  }
  closed.sort((a, b) => Number(b.closedAt || 0) - Number(a.closedAt || 0));
  const faucetSats = Object.values(faucetClaims || {}).reduce((sum, f) => sum + (Number(f?.amountSats) || 0), 0);
  return {
    realisedSats: realised,
    unrealisedSats: unrealised,
    unknown,
    faucetSats,
    closed: closed.slice(0, limit),
    perDay: Object.values(perDay).sort((a, b) => (a.day < b.day ? 1 : -1)).slice(0, 30),
    perOpen,
  };
}
