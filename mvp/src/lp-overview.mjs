// What the operator can see of a running LP: plain data for a console, nothing secret.
import { isLiveCoin, secsLeft } from "../web/src/vtxo-refresh.js";

const DAY = 86_400;

/** `list` is the exit list (plans of all open positions), `store` the LP's records. */
export function buildOverview({ lp, balance, coins, bitcoin = null, list, positions, relays, tiers, offers = null, pending, netTraffic = null, bugReports = null, oracles = null, paused = false, renewFeeSats = null, result = null, nowSecs = Math.floor(Date.now() / 1000) }) {
  const open = (list.positions || []).map((plan) => {
    const p = positions[plan.positionId] || {};
    return {
      ...plan,
      user: String(p.userPubHex || "").slice(0, 8),
      openedAt: p.openedAt || null,
      lastRolledAt: p.lastRolledAt || null,
      rollCount: Number(p.rollCount || 0),
      renewCount: Number(p.renewCount || 0),
      fundingBps: p.fundingRateBpsPerDay ?? null,
      openSpot: p.openSpotPrice ?? p.openSpotUsd ?? null,
      termEnded: nowSecs >= Number(plan.termEnd),
      resultSats: result?.perOpen?.[plan.positionId] ?? null,
    };
  });
  const sum = (items, f) => items.reduce((n, x) => n + (Number(f(x)) || 0), 0);
  const owed = {}; // fiat the LP owes to holders of fiat, and is owed by longs, per currency
  for (const p of open) {
    owed[p.currency] ??= { toUsers: 0, fromLongs: 0 };
    owed[p.currency][p.side === "long" ? "fromLongs" : "toUsers"] += Number(p.notional) || 0;
  }
  const all = Object.values(positions);
  return {
    at: nowSecs,
    ...lp,
    paused,
    renewFeeSats,
    result: result ? (({ perOpen, ...rest }) => rest)(result) : null,
    balance,
    coins: (coins || [])
      .filter((c) => isLiveCoin(c, nowSecs))
      .map((c) => {
        const left = secsLeft(c, nowSecs);
        return { txid: c.txid, vout: c.vout, value: Number(c.value), daysLeft: left === null ? null : left / DAY, steps: c.steps ?? null };
      })
      .sort((a, b) => b.value - a.value),
    bitcoin, // the LP's money on Bitcoin (lp-bitcoin.mjs)
    tiers,
    offers, // everything on offer, each with an id to cancel it by
    relays,
    pending,
    netTraffic,
    bugReports,
    oracles,
    feeAddress: list.feeAddress,
    feeSats: list.feeSats,
    positions: open,
    totals: {
      open: open.length,
      collateralSats: sum(open, (p) => p.collateralSats),
      lpSats: sum(open, (p) => p.lpSats),
      owed,
      // a swept coin has expired already, but nothing is left to lose by that: it is counted apart
      swept: open.filter((p) => p.coinState === "swept").length,
      expiringSoon: open.filter((p) => p.coinState !== "swept" && p.expiresAt && p.expiresAt - nowSecs < 2 * DAY).length,
      termEnded: open.filter((p) => p.termEnded).length,
      withoutSignature: open.filter((p) => !p.hasUserSignature).length,
      closed: all.filter((p) => p.status === "closed").length,
      other: all.filter((p) => !["open", "closed"].includes(p.status)).length,
    },
  };
}
