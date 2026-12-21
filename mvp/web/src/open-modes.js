// How a new position is opened, and what that costs. Pure, so both the app and the LP use it and
// it can be unit-tested in Node.
//
// An open by an Arkade offchain tx (arkoor) is instant, but only as atomic as the operator: if
// the operator colludes with one party, the two can double-spend that party's input and strand
// the other party's collateral, until the contract coin is anchored in a batch. Three modes:
//  - strict:     the user's and the LP's coin go into one batch intent; the contract is born in
//                the batch, so Bitcoin makes the open all-or-nothing. Waits for the next batch.
//  - next-batch: an instant open, anchored in the next batch right after.
//  - fast:       an instant open, anchored as soon as that is free (at most about a day later), or
//                at once when its exit takes too many steps for the watchtower.
// Arkade charges 0.2% for every input coin with more than about 6 days left; outputs are free.

import { batchAtOpenDue, estimateRenewIntentFeeSats, extraCoinInput, leafHasPubkey } from "./renew.js";
import { hex } from "@scure/base";
import { FREE_REFRESH_SECS, secsLeft } from "./vtxo-refresh.js";
import { tooDeepForWatchtower } from "./watchtower-bounty.js";

export const OPEN_MODES = ["strict", "next-batch", "fast"];
export const DEFAULT_OPEN_MODE = "fast";
export const DUST_SATS = 330;
const LS_OPEN_MODE = "p2pfiat_open_mode";

export const OPEN_MODE_TEXT = {
  strict: {
    label: "Strictly atomic (slower)",
    detail:
      "Your coin and the LP's coin go into one Arkade batch, so the contract exists in full or not at all. Waits for the next batch (about a minute). Costs 0.2% of your coin and of the LP's collateral, when their coins are younger than about a day.",
  },
  "next-batch": {
    label: "Next batch",
    detail:
      "Opens at once, then anchors the contract in the next batch. Until then, about a minute, the LP and Arkade could collude against you. Costs 0.2% of the contract while its coin is fresh.",
  },
  fast: {
    label: "Fast",
    detail:
      "Opens at once and anchors the contract as soon as that is free, at most about a day later. Until then the LP and Arkade could collude against you. If the coin is too deep for your watchtower to protect, the app anchors it in the next batch, for 0.2% of the contract.",
  },
};

export function normalizeOpenMode(mode) {
  const m = String(mode || "").toLowerCase();
  return OPEN_MODES.includes(m) ? m : DEFAULT_OPEN_MODE;
}

export function getOpenMode(storage = globalThis.localStorage) {
  try {
    return normalizeOpenMode(storage.getItem(LS_OPEN_MODE));
  } catch {
    return DEFAULT_OPEN_MODE;
  }
}

export function setOpenMode(mode, storage = globalThis.localStorage) {
  storage.setItem(LS_OPEN_MODE, normalizeOpenMode(mode));
}

/**
 * The modes an LP offers, from its health answer. An LP from before this change opens fast only;
 * one that sponsors batch-at-open also anchors in the next batch at its own cost.
 */
export function lpOpenModes(health) {
  if (Array.isArray(health?.openModes)) return OPEN_MODES.filter((m) => health.openModes.includes(m));
  return health?.batchAtOpen ? ["next-batch", "fast"] : ["fast"];
}

/** Why `mode` cannot be used with an LP whose health answer is `health` (null: it can). */
export function openModeRefusal(mode, health, { p2p = false } = {}) {
  const m = normalizeOpenMode(mode);
  if (m === "fast") return null;
  if (p2p) {
    return "This is a P2P maker, which opens fast only. Choose an LP, or set Open mode to Fast in Settings for this open.";
  }
  if (!lpOpenModes(health).includes(m)) {
    return `This LP does not offer the "${OPEN_MODE_TEXT[m].label}" open yet. Choose another LP, or set Open mode to Fast in Settings for this open.`;
  }
  return null;
}

/** A taproot output script (all Arkade outputs are), lowercased; throws for anything else. */
export function taprootScriptHex(scriptHex, what = "script") {
  const s = String(scriptHex || "").toLowerCase();
  if (!/^5120[0-9a-f]{64}$/.test(s)) throw new Error(`the ${what} is not a taproot output script`);
  return s;
}

/** A coin the indexer reports as live: not spent, swept, onchain or expired. */
export function liveIndexerCoin(coin, nowSecs = Date.now() / 1000) {
  return Boolean(coin) && !coin.isSpent && !coin.isSwept && !coin.isUnrolled && (secsLeft(coin, nowSecs) ?? 1) > 0;
}

/**
 * The Arkade fee of a strict open, split between the two sides. The user pays the fee on its own
 * coin and on the part of the LP's coin that goes into the contract; the LP pays the rest of the
 * fee on its coin (nothing when it spends a coin that is free to renew, which it prefers).
 * Coins as the indexer reports them ({ value, expiresAt | virtualStatus.batchExpiry, ... }).
 */
export function strictOpenFees(info, userCoin, lpCoin, lpCollateralSats) {
  const totalFee = estimateRenewIntentFeeSats(info, userCoin, [lpCoin], []);
  const userFee =
    estimateRenewIntentFeeSats(info, userCoin, [], []) +
    estimateRenewIntentFeeSats(info, { ...lpCoin, value: Number(lpCollateralSats) }, [], []);
  const lpFee = Math.max(0, totalFee - userFee);
  return { totalFee, userFee, lpFee };
}

/**
 * What an instant open returns to each side, in sats (BigInt). A leftover below dust cannot be an
 * output of its own and stays behind in the anchor output, where Arkade accepts less than dust in
 * total ("invalid anchor output amount"). Two small leftovers that are too much together go to the
 * user as one output: the LP would have lost its part anyway.
 */
export function openChange(userChange, lpChange) {
  const dust = BigInt(DUST_SATS);
  const user = BigInt(userChange);
  const lp = BigInt(lpChange);
  if (user < dust && lp < dust && user + lp >= dust) return { user: user + lp, lp: 0n };
  return { user: user < dust ? 0n : user, lp: lp < dust ? 0n : lp };
}

/**
 * The outputs of a strict open: the contract first, then the user's change, then the LP's change.
 * A change below dust goes to the fee. Throws when the user's coin does not cover its collateral
 * and its fee. Both sides compute this, so the user can check what the LP proposes.
 */
export function planStrictOpen({
  info,
  userCoin,
  lpCoin,
  userCollateralSats,
  lpCollateralSats,
  contractScriptHex,
  userChangeScriptHex,
  lpChangeScriptHex,
}) {
  const { userFee, lpFee } = strictOpenFees(info, userCoin, lpCoin, lpCollateralSats);
  const userIn = Number(userCoin.value);
  const lpIn = Number(lpCoin.value);
  let userChange = userIn - Number(userCollateralSats) - userFee;
  if (userChange < 0) {
    throw new Error(
      `your coin (${userIn} sats) does not cover the collateral (${userCollateralSats} sats) and the Arkade fee (${userFee} sats)`
    );
  }
  let lpChange = lpIn - Number(lpCollateralSats) - lpFee;
  if (lpChange < 0) throw new Error("the LP's coin does not cover its collateral and its part of the fee");
  if (userChange < DUST_SATS) userChange = 0;
  if (lpChange < DUST_SATS) lpChange = 0;
  const outputs = [
    { scriptHex: taprootScriptHex(contractScriptHex, "contract script"), amount: Number(userCollateralSats) + Number(lpCollateralSats) },
    ...(userChange > 0 ? [{ scriptHex: taprootScriptHex(userChangeScriptHex, "change script"), amount: userChange }] : []),
    ...(lpChange > 0 ? [{ scriptHex: taprootScriptHex(lpChangeScriptHex, "LP's change script"), amount: lpChange }] : []),
  ];
  const feeSats = userIn + lpIn - outputs.reduce((sum, o) => sum + o.amount, 0);
  return { outputs, feeSats, userFeeSats: userIn - Number(userCollateralSats) - userChange, userChangeSats: userChange, lpChangeSats: lpChange };
}

/**
 * The user's coin for a strict open: the one that costs the least Arkade fee (a coin free to
 * renew costs none), then the smallest. The LP's share of the fee is counted as if its coin were
 * fresh, so the coin covers it whatever coin the LP picks. Null when no coin covers it.
 */
export function pickStrictUserCoin(info, coins, userCollateralSats, lpCollateralSats, nowSecs = Date.now() / 1000) {
  const far = { expiresAt: new Date((nowSecs + 30 * 86_400) * 1000) };
  const lpShare = estimateRenewIntentFeeSats(info, { ...far, value: Number(lpCollateralSats) }, [], []);
  const fits = (coins || [])
    .filter((c) => liveIndexerCoin(c, nowSecs))
    .map((c) => ({ coin: c, fee: estimateRenewIntentFeeSats(info, c, [], []) }))
    .filter(({ coin, fee }) => Number(coin.value) >= Number(userCollateralSats) + fee + lpShare);
  fits.sort((a, b) => a.fee - b.fee || Number(a.coin.value) - Number(b.coin.value));
  return fits[0]?.coin || null;
}

/** About how big the user's coin must be for a strict open: the collateral plus a fresh coin's fee. */
export function strictOpenNeed(info, userCollateralSats, lpCollateralSats) {
  const far = { expiresAt: Math.floor(Date.now() / 1000) + 30 * 86_400 };
  const rate = estimateRenewIntentFeeSats(info, { ...far, value: 100_000_000 }, [], []) / 100_000_000;
  const userCol = Number(userCollateralSats);
  const lpFee = Math.ceil(Number(lpCollateralSats) * rate) + 1;
  return Math.ceil((userCol + lpFee) / (1 - rate)) + 1;
}

/**
 * The user's check of a strict-open proposal: the LP's coin must be its own (no leaf with the
 * user's key, so the user signs nothing of it), and the outputs must be exactly what
 * `planStrictOpen` gives for the coins as the indexer reports them. Returns the plan.
 */
export function checkStrictOpenProposal(prop, { info, userCoin, lpCoinSeen, userPubXOnly, userCollateralSats, lpCollateralSats, contractScriptHex, userChangeScriptHex }) {
  const li = prop?.lpInput;
  if (!li || !/^[0-9a-f]{64}$/i.test(String(li.txid || "")) || !Number.isInteger(Number(li.vout)) || Number(li.vout) < 0) {
    throw new Error("LP sent no valid coin for the batch — refusing to sign");
  }
  if (String(li.txid).toLowerCase() === String(userCoin.txid).toLowerCase() && Number(li.vout) === Number(userCoin.vout)) {
    throw new Error("LP named your own coin as its input — refusing to sign");
  }
  let encoded;
  try {
    encoded = extraCoinInput(li);
  } catch {
    throw new Error("LP coin script failed verification — refusing to sign");
  }
  const leaf = encoded.tapLeafScript?.[0]?.[1]?.subarray(0, -1);
  if (leafHasPubkey(leaf, userPubXOnly)) throw new Error("LP coin references your key — refusing to sign");
  if (!liveIndexerCoin(lpCoinSeen) || Number(lpCoinSeen.value) !== Number(li.value)) {
    throw new Error("the LP's coin is not a live coin on Arkade with the value it says — refusing to sign");
  }
  if (lpCoinSeen.script && String(lpCoinSeen.script).toLowerCase() !== hex.encode(encoded.witnessUtxo.script)) {
    throw new Error("the LP's coin has another script on Arkade than it says — refusing to sign");
  }
  const plan = planStrictOpen({
    info,
    userCoin,
    lpCoin: lpCoinSeen,
    userCollateralSats,
    lpCollateralSats,
    contractScriptHex,
    userChangeScriptHex,
    lpChangeScriptHex: prop.lpChangeScriptHex || "",
  });
  const got = (prop.outputs || []).map((o) => `${String(o.scriptHex).toLowerCase()}:${Number(o.amount)}`);
  const want = plan.outputs.map((o) => `${o.scriptHex}:${o.amount}`);
  if (got.length !== want.length || got.some((g, i) => g !== want[i]) || Number(prop.feeSats) !== plan.feeSats) {
    throw new Error("LP proposed other batch outputs or another fee than agreed — refusing to sign");
  }
  return plan;
}

/**
 * The fee a user pays to anchor a fresh contract coin in the next batch, with one of its own
 * coins as fee input: [contract, change]. A change below dust goes to the fee.
 */
export function planUserPaidAnchor(info, contractCoin, feeCoin, contractOut, changeScriptHex) {
  const fee = estimateRenewIntentFeeSats(info, contractCoin, [feeCoin], [contractOut]);
  let change = Number(feeCoin.value) - fee;
  if (change < 0) throw new Error(`the coin (${feeCoin.value} sats) does not cover the Arkade fee (${fee} sats)`);
  if (change < DUST_SATS) change = 0;
  const outputs = [contractOut, ...(change > 0 ? [{ scriptHex: taprootScriptHex(changeScriptHex, "change script"), amount: change }] : [])];
  return { outputs, feeSats: Number(feeCoin.value) - change, changeSats: change };
}

/**
 * The coin that pays a user-paid anchoring: one that is free to renew itself first, then the one
 * that loses the least to dust (a change below dust goes to the fee), then the smallest.
 */
export function pickAnchorFeeCoin(info, contractCoin, coins, contractOut, changeScriptHex, nowSecs = Date.now() / 1000) {
  const fits = [];
  for (const c of coins || []) {
    try {
      const plan = planUserPaidAnchor(info, contractCoin, c, contractOut, changeScriptHex);
      const waste = plan.feeSats - estimateRenewIntentFeeSats(info, contractCoin, [c], [contractOut]);
      fits.push({ coin: c, plan, waste });
    } catch {}
  }
  const free = (c) => ((secsLeft(c, nowSecs) ?? Infinity) < FREE_REFRESH_SECS ? 0 : 1);
  fits.sort((a, b) => free(a.coin) - free(b.coin) || a.waste - b.waste || Number(a.coin.value) - Number(b.coin.value));
  return fits[0] ? { coin: fits[0].coin, plan: fits[0].plan } : null;
}

/**
 * True when a fast-opened contract coin should be anchored now: it is not in a batch yet and
 * anchoring it is free (less than about 6 days left), and it has not expired.
 */
export function fastAnchorDue(coin, nowSecs = Date.now() / 1000) {
  if (!coin?.isPreconfirmed) return false;
  const left = secsLeft(coin, nowSecs);
  return left !== null && left > 0 && left < FREE_REFRESH_SECS;
}

/**
 * True when the user may anchor this contract coin in a batch now, paying the Arkade fee itself,
 * with a button: it is still preconfirmed and alive, too deep for its watchtower, renewing it is
 * not free yet (then the usual renew button shows), and its LP takes a user's coin for the fee.
 */
export function manualAnchorOffer(coin, { lpUserPaid = false } = {}, nowSecs = Date.now() / 1000) {
  if (!coin?.isPreconfirmed || !lpUserPaid || !tooDeepForWatchtower(coin)) return false;
  const left = secsLeft(coin, nowSecs);
  return left !== null && left >= FREE_REFRESH_SECS;
}

/**
 * Whether a position's contract coin should be anchored in a batch now, and who pays:
 *  - next-batch: the coin of a fresh open, at once; the LP pays when it sponsors that, else the
 *    user pays with a coin of its own (when the LP takes one: `lpUserPaid`);
 *  - any other still-preconfirmed coin: as soon as anchoring it is free (fast);
 *  - one that the watchtower cannot protect until then, because its exit takes too many steps: at
 *    once, paid by the user (`protect`: there is a watchtower for it and the user can pay);
 *  - an LP that sponsors batch-at-open anchors a fresh open at once, as before.
 * Returns null, or { allowPaid, userPays, reason }.
 */
export function anchorNow(pos, coin, { lpSponsors = false, lpUserPaid = false, protect = false } = {}, nowSecs = Date.now() / 1000) {
  if (!coin?.isPreconfirmed) return null;
  const fresh = batchAtOpenDue(pos, coin, { lpSponsors: true });
  if (fresh && lpSponsors) return { allowPaid: true, userPays: false, reason: "batch-at-open" };
  if (fresh && pos?.openMode === "next-batch" && lpUserPaid) return { allowPaid: true, userPays: true, reason: "batch-at-open" };
  if (fastAnchorDue(coin, nowSecs)) return { allowPaid: false, userPays: false, reason: "batch-at-open" };
  const alive = (secsLeft(coin, nowSecs) ?? 0) > 0;
  if (alive && protect && lpUserPaid && tooDeepForWatchtower(coin)) return { allowPaid: true, userPays: true, reason: "batch-at-open" };
  return null;
}
