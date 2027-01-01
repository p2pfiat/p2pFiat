// Sending from the USD/EUR wallet lowers that wallet by exactly what is sent. The payment goes out
// first, from Spending bitcoin, when that covers it; then positions are closed and the rest is
// opened again. Without enough Spending bitcoin the positions are closed first, to fund the payment.
//
// What is left to do is stored before and after the payment, so it can be finished later: a payment
// must not be forgotten because an LP did not answer.
// Pure and DOM-free (the wallet is passed in), so it can be unit-tested in Node.
import { longLockOf } from "./long-lock.js";
import { contractKeyState } from "./server-key.js";

export const LS_FIAT_SEND = "p2pfiat_fiat_send";
/** The LPs' smallest and largest position. */
export const MIN_NOTIONAL = 1;
export const MAX_NOTIONAL = 100;
/** What must stay, if anything stays: the smallest position and room for slackOf. */
export const MIN_REST = 1.05;
/** Coins unspent this long after an interrupted payment: it was not made. */
export const UNPAID_AFTER_MS = 180_000;
/** A send younger than this may still be running, in this or another tab. */
export const RUNNING_MS = 90_000;

const cents = (v) => Math.round(Number(v) * 100);
const notionalOf = (p) => Number(p?.notional ?? p?.notionalUsd ?? 0);
/**
 * Locking again costs the LP's spread. When Spending holds too few sats for that, a position may
 * be opened this much smaller; the difference stays in Spending.
 */
export const slackOf = (notional) => Math.max(1, Math.ceil(cents(notional) * 0.005)) / 100;
const curOf = (p) => String(p?.currency || "USD").toUpperCase();

/** Positions the fiat wallet can be paid from: open, closeable with an LP or online P2P peer. */
export function canFundSend(p) {
  return Boolean(
    p &&
      p.status === "open" &&
      p.side !== "long" &&
      !p.onchain &&
      contractKeyState(p) !== "closed" &&
      !p.pendingDispute &&
      !p.disputeBroadcastTxid
  );
}

/** { lockSecs }: how much longer the long of `p` is locked, or nothing when it is not. */
function lockLeft(p, nowSecs) {
  const left = Number(longLockOf(p.disputeManifest)?.endsAt) - nowSecs;
  return left > 0 ? { lockSecs: left } : {};
}

/**
 * Which positions to close to take `debit` off the wallet. `positions` are in order of preference
 * (the ones to give up first). The choice, within `currency` before any other:
 *   1. a position of exactly the amount: nothing has to be opened again;
 *   2. else the most preferred single position that covers it: one close, one lock;
 *   3. else as few positions as possible.
 * `first` is a position the user picked: it is always closed, others are added only if needed.
 * `rate(c)` is the value of one unit of currency `c` in `currency`. Throws when the wallet holds
 * less, or would be left with less than a position can be. `margin`: how much more than `debit`
 * may really leave (a swap fee that is not certain yet). `onBitcoin`: value of positions whose
 * contract is on Bitcoin, only to explain a shortage. The result is the record of the send.
 */
export function planFiatSend({ positions, debit, currency, rate = () => 1, first = null, margin = 0, onBitcoin = 0, id = `send-${Date.now().toString(36)}`, nowSecs = Math.floor(Date.now() / 1000) }) {
  const want = cents(debit);
  if (!(want > 0)) throw new Error("Enter an amount to send");
  const all = (positions || []).map((p) => {
    const r = curOf(p) === currency ? 1 : Number(rate(curOf(p)));
    if (!(r > 0)) throw new Error(`No exchange rate for ${curOf(p)} yet; try again in a moment`);
    return { p, rate: r, value: cents(notionalOf(p)) * r, own: curOf(p) === currency };
  });
  const total = all.reduce((s, x) => s + x.value, 0);
  const text = (c) => `${(c / 100).toFixed(2)} ${currency}`;
  if (want > total + 0.5) {
    throw new Error(
      onBitcoin > 0
        ? `The ${currency} wallet can send ${text(total)} now. Another ${text(cents(onBitcoin))} is on Bitcoin: close that position to use it`
        : `The ${currency} wallet holds ${text(total)}. Send more from Spending, or lock more first`
    );
  }
  const forced = first ? all.find((x) => x.p.positionId === first) : null;
  if (first && !forced) throw new Error("The chosen position can no longer be used; choose another");

  const covers = (sum) => sum >= want - 0.5;
  // what stays must be nothing, or at least the smallest position in the currency it is opened in
  const fits = (list) => {
    const rest = list.reduce((s, x) => s + x.value, 0) - want;
    return Math.abs(rest) < 0.5 || rest >= cents(MIN_REST) * list[list.length - 1].rate + cents(margin) - 0.5;
  };
  // add from `pool` until it fits, then leave out what turned out not to be needed
  const gather = (pool) => {
    const list = forced ? [forced] : [];
    for (const x of pool) {
      if (list.length && fits(list)) break;
      if (x !== forced) list.push(x);
    }
    if (!list.length || !fits(list)) return null;
    for (let i = 0; i < list.length - 1; ) {
      const without = list.filter((_, j) => j !== i);
      if (list[i] !== forced && covers(without.reduce((s, x) => s + x.value, 0)) && fits(without)) list.splice(i, 1);
      else i++;
    }
    return list;
  };
  const choose = (pool) => {
    if (!forced) {
      const single =
        pool.find((x) => Math.abs(x.value - want) < 0.5) || pool.find((x) => covers(x.value) && fits([x]));
      if (single) return [single];
    }
    const preferred = gather(pool);
    const largest = gather([...pool].sort((a, b) => b.value - a.value));
    if (!preferred || !largest) return preferred || largest;
    return largest.length < preferred.length ? largest : preferred;
  };
  const own = all.filter((x) => x.own);
  const chosen = choose(own) || choose([...own, ...all.filter((x) => !x.own)]);
  if (!chosen) {
    throw new Error(
      `At least ${MIN_REST} ${currency} must stay in the wallet: send less, or all of it (${text(total)})`
    );
  }
  const last = chosen[chosen.length - 1];
  const { p } = last;
  return {
    id,
    currency,
    debit: want / 100,
    state: "planned",
    close: chosen.map((x) => ({ positionId: x.p.positionId, value: x.value / 100 })),
    rate: last.rate,
    // how the rest is opened again: like the last position closed
    from: {
      positionId: p.positionId,
      currency: curOf(p),
      lpPubkey: p.lpPubkey || p.lpPubHex || null,
      lpUrl: p.lpUrl || "",
      lpName: p.lpName || "",
      lpTransport: p.lpTransport || "",
      termSecs: Number(p.termSecs || 86_400),
      // the rest gets a lock for about the time that was left: a longer one costs more opening fee
      ...lockLeft(p, nowSecs),
      autoRoll: p.autoRoll === true,
      autoCover: p.autoCover === true,
      renewLeftPct: p.renewLeftPct ?? null,
      oracleQuorum: p.oracleQuorum || null,
    },
  };
}

/** What is left of the closed positions once `debit` has left, in the currency of `plan.from`. */
function restOf(plan, debit, closed) {
  const value = closed.reduce((s, x) => s + cents(x.value), 0);
  return Math.max(0, Math.round((value - cents(debit)) / plan.rate));
}

/**
 * The positions to open once `debit` has left the wallet and `closed` (entries of `plan.close`) are
 * closed: amounts in the currency of `plan.from`.
 */
export function restToOpen(plan, debit, closed = plan.close) {
  const rest = restOf(plan, debit, closed);
  if (rest < cents(MIN_NOTIONAL)) return [];
  const n = Math.ceil(rest / cents(MAX_NOTIONAL));
  const part = Math.floor(rest / n);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? rest - part * (n - 1) : part) / 100);
}

/** The parts to open, and what is too little for a position and stays in Spending. */
function withParts(record, debit, closed) {
  const parts = restToOpen(record, debit, closed);
  const inSpending = parts.length ? 0 : restOf(record, debit, closed) / 100;
  return { ...record, state: "sent", debit, close: closed, parts, opened: 0, inSpending };
}

/**
 * One tab at a time may send or finish a send: `fn` runs under a lock shared by all tabs, or this
 * throws. A closed tab gives its lock back by itself.
 */
export async function withFiatSendLock(fn, locks = globalThis.navigator?.locks) {
  if (!locks?.request) return fn();
  return locks.request("p2pfiat-fiat-send", { ifAvailable: true }, (lock) => {
    if (!lock) throw new Error("Another tab of this wallet is busy with a send");
    return fn();
  });
}

// The record belongs to one wallet (`owner`: its public key): another account signed in on this
// device must not finish it with its own money.
const keyOf = (owner) => `${LS_FIAT_SEND}:${owner}`;

export function loadFiatSend(owner, storage = globalThis.localStorage) {
  if (!owner) return null;
  try {
    const r = JSON.parse(storage.getItem(keyOf(owner)) || "null");
    return r && Array.isArray(r.close) ? r : null;
  } catch {
    return null;
  }
}

export function saveFiatSend(owner, record, storage = globalThis.localStorage) {
  if (!owner) throw new Error("no wallet to save the send of");
  if (record) storage.setItem(keyOf(owner), JSON.stringify(record));
  else storage.removeItem(keyOf(owner));
}

/**
 * Close what is still open and open what is still missing; safe to repeat. `wallet`:
 * { positions(), close(id), open({ notional, minNotional, currency, from, tag }) -> the position,
 * save(record or null) }. Returns how much less than planned could be opened (see slackOf).
 */
export async function settleFiatSend(record, wallet) {
  for (const { positionId } of record.close) {
    const p = wallet.positions()[positionId];
    // not here is not closed: opening the rest would use other money
    if (!p) throw new Error(`position ${positionId} is not in this wallet`);
    if (p.status === "closed") continue;
    if (p.onchain || p.pendingDispute || p.disputeBroadcastTxid) {
      throw new Error(`position ${positionId} is in a forced exit; waiting until that is done`);
    }
    if (p.status !== "open") throw new Error(`position ${positionId} is ${p.status}; trying again later`);
    await wallet.close(positionId);
  }
  const parts = record.parts || [];
  for (let i = record.opened || 0; i < parts.length; i++) {
    const tag = `${record.id}:${i}`;
    let made = Object.values(wallet.positions()).find((p) => p.fiatSendTag === tag);
    if (made?.status === "pending") throw new Error("the new position still waits for Arkade; trying again later");
    if (!made) {
      made = await wallet.open({
        notional: parts[i],
        // a renewal opens what is left, however much the price moved (see renew-cover.js)
        minNotional: record.cover ? MIN_NOTIONAL : Math.max(MIN_NOTIONAL, (cents(parts[i]) - cents(slackOf(parts[i]))) / 100),
        currency: record.from.currency,
        from: record.from,
        tag,
      });
    }
    record.short = (Number(record.short || 0) * 100 + cents(parts[i]) - cents(notionalOf(made) || parts[i])) / 100;
    record.opened = i + 1;
    wallet.save(record);
  }
  wallet.save(null);
  return Number(record.short || 0);
}

/**
 * Make the payment and lower the wallet by it. `spendingCovers`: pay before closing anything.
 * `wallet` is as for settleFiatSend, and `coins()` lists the coins that can be spent (null when not
 * certain). `send(coins)` pays; an error with `notSent` says that certainly nothing left. `debitOf`
 * says what left the wallet in `plan.currency` (the planned amount when absent).
 * Throws when nothing was paid, or with `unsure` when nobody knows: the record then stays, to be
 * checked later or answered by the user. Otherwise resolves with { sent, settled, debit, short,
 * inSpending, error }; `settled` false means the payment went out and the rest is still to be done.
 */
export async function sendFromFiat({ plan, spendingCovers, send, debitOf, wallet, now = Date.now }) {
  let record = { ...plan, at: now() };
  const closed = [];
  // nothing was paid: put back what was closed for it
  const putBack = async () => {
    if (closed.length === 0) return wallet.save(null);
    record = withParts(record, 0, closed);
    wallet.save(record);
    await settleFiatSend(record, wallet).catch(() => {}); // else it stays to be finished
  };
  try {
    if (!spendingCovers) {
      record.state = "funding";
      for (const x of plan.close) {
        wallet.save(record);
        await wallet.close(x.positionId);
        closed.push(x);
      }
    }
    record = { ...record, state: "sending", at: now(), coins: await wallet.coins() };
    wallet.save(record);
  } catch (err) {
    await putBack();
    throw err;
  }
  let sent;
  try {
    sent = await send(record.coins);
  } catch (err) {
    if (err?.notSent) {
      await putBack();
      throw err;
    }
    record = { ...record, state: "unsure", at: now() };
    wallet.save(record);
    throw Object.assign(new Error(`${err?.message || err}. It is not certain whether the money left`), { unsure: true });
  }
  const actual = Number(debitOf?.(sent));
  record = withParts(record, actual > 0 ? cents(actual) / 100 : record.debit, plan.close);
  wallet.save(record);
  const result = { sent, debit: record.debit, inSpending: record.inSpending };
  try {
    return { ...result, short: await settleFiatSend(record, wallet), settled: true };
  } catch (error) {
    return { ...result, settled: false, error };
  }
}

/**
 * What to do with a stored record: "running" for one just made, "settle" it, "putback" (stopped
 * before the payment), "check" the coins it would have spent, or "ask" the user.
 */
export function pendingKind(record, nowMs = Date.now()) {
  if (!record) return null;
  if (record.state === "sent") return "settle";
  const age = nowMs - Number(record.at || 0);
  if (record.state !== "unsure" && age < RUNNING_MS) return "running";
  if (record.state === "planned" || record.state === "funding") return "putback";
  return Array.isArray(record.coins) && record.coins.length > 0 && age >= UNPAID_AFTER_MS ? "check" : "ask";
}

/** The record once it is known whether an interrupted send was `paid`; null: nothing to do. */
export function resolveInterrupted(record, paid, positions) {
  // not paid: only what is already closed is opened again
  const close = paid ? record.close : record.close.filter((x) => positions[x.positionId]?.status === "closed");
  return close.length ? withParts(record, paid ? record.debit : 0, close) : null;
}
