// Sending from the USD/EUR wallet lowers that wallet by exactly what is sent. The payment goes out
// first, from Spending bitcoin, when that covers it; then positions are closed and the rest is
// opened again. Without enough Spending bitcoin the positions are closed first, to fund the payment.
//
// What is left to do is stored before and after the payment, so it can be finished later: a payment
// must not be forgotten because an LP did not answer.
// Pure and DOM-free (the wallet is passed in), so it can be unit-tested in Node.

export const LS_FIAT_SEND = "p2pfiat_fiat_send";
/** The LPs' smallest and largest position. */
export const MIN_NOTIONAL = 1;
export const MAX_NOTIONAL = 100;

const cents = (v) => Math.round(Number(v) * 100);
const notionalOf = (p) => Number(p?.notional ?? p?.notionalUsd ?? 0);
const curOf = (p) => String(p?.currency || "USD").toUpperCase();

/** Positions the fiat wallet can be paid from: open, closeable with an LP. */
export function canFundSend(p) {
  return Boolean(
    p &&
      p.status === "open" &&
      p.side !== "long" &&
      !p.onchain &&
      !p.pendingDispute &&
      !p.disputeBroadcastTxid &&
      !String(p.lpName || "").startsWith("P2P") // a P2P maker cannot close
  );
}

/**
 * Which positions to close to take `debit` off the wallet. `positions` are in order of preference
 * (the ones to give up first). The choice, within `currency` before any other:
 *   1. a position of exactly the amount: nothing has to be opened again;
 *   2. else the most preferred single position that covers it: one close, one lock;
 *   3. else as few positions as possible.
 * `first` is a position the user picked: it is always closed, others are added only if needed.
 * `rate(c)` is the value of one unit of currency `c` in `currency`. Throws when the wallet holds
 * less, or would be left with less than a position can be. The result is the record of the send.
 */
export function planFiatSend({ positions, debit, currency, rate = () => 1, first = null, id = `send-${Date.now().toString(36)}` }) {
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
    throw new Error(`The ${currency} wallet holds ${text(total)}. Send more from Spending, or lock more first`);
  }
  const forced = first ? all.find((x) => x.p.positionId === first) : null;
  if (first && !forced) throw new Error("The chosen position can no longer be used; choose another");

  const covers = (sum) => sum >= want - 0.5;
  // what stays must be nothing, or at least the smallest position in the currency it is opened in
  const fits = (list) => {
    const rest = list.reduce((s, x) => s + x.value, 0) - want;
    return Math.abs(rest) < 0.5 || (rest > 0 && rest >= cents(MIN_NOTIONAL) * list[list.length - 1].rate - 0.5);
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
      `At least ${MIN_NOTIONAL} ${currency} must stay in the wallet: send less, or all of it (${text(total)})`
    );
  }
  const last = chosen[chosen.length - 1];
  const { p } = last;
  return {
    id,
    currency,
    debit: want / 100,
    state: "planned",
    close: chosen.map((x) => ({ positionId: x.p.positionId, value: x.value / 100, notional: notionalOf(x.p) * x.rate / last.rate })),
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
      autoRoll: p.autoRoll === true,
      oracleQuorum: p.oracleQuorum || null,
    },
  };
}

/**
 * The positions to open once `debit` has left the wallet and `closed` (entries of `plan.close`) are
 * closed: amounts in the currency of `plan.from`, none larger than the largest one closed (whose
 * coin pays for it).
 */
export function restToOpen(plan, debit, closed = plan.close) {
  const value = closed.reduce((s, x) => s + cents(x.value), 0);
  const rest = Math.round((value - cents(debit)) / plan.rate);
  if (rest < cents(MIN_NOTIONAL)) return [];
  const largest = Math.max(...closed.map((x) => cents(x.notional)));
  const most = Math.max(cents(MIN_NOTIONAL), Math.min(cents(MAX_NOTIONAL), largest));
  const n = Math.ceil(rest / most);
  const part = Math.floor(rest / n);
  return Array.from({ length: n }, (_, i) => (i === n - 1 ? rest - part * (n - 1) : part) / 100);
}

export function loadFiatSend(storage = globalThis.localStorage) {
  try {
    const r = JSON.parse(storage.getItem(LS_FIAT_SEND) || "null");
    return r && Array.isArray(r.close) ? r : null;
  } catch {
    return null;
  }
}

export function saveFiatSend(record, storage = globalThis.localStorage) {
  if (record) storage.setItem(LS_FIAT_SEND, JSON.stringify(record));
  else storage.removeItem(LS_FIAT_SEND);
}

/**
 * Close what is still open and open what is still missing; safe to repeat. `wallet`:
 * { positions(), close(id), open({ notional, currency, from, tag }), save(record or null) }.
 */
export async function settleFiatSend(record, wallet) {
  for (const { positionId } of record.close) {
    if (wallet.positions()[positionId]?.status === "open") await wallet.close(positionId);
  }
  const parts = record.parts || [];
  for (let i = record.opened || 0; i < parts.length; i++) {
    const tag = `${record.id}:${i}`;
    const made = Object.values(wallet.positions()).find((p) => p.fiatSendTag === tag);
    if (made?.status === "pending") throw new Error("the new position still waits for Arkade; trying again later");
    if (!made) await wallet.open({ notional: parts[i], currency: record.from.currency, from: record.from, tag });
    record.opened = i + 1;
    wallet.save(record);
  }
  wallet.save(null);
}

/**
 * Make the payment and lower the wallet by it. `spendingCovers`: pay before closing anything.
 * `send()` pays; `debitOf(result)` says what left the wallet in `plan.currency` (the planned amount
 * when absent). Throws when nothing was paid. Otherwise resolves with { sent, settled, error }:
 * `settled` false means the payment went out and the rest is still to be done.
 */
export async function sendFromFiat({ plan, spendingCovers, send, debitOf, wallet }) {
  const record = { ...plan };
  const closed = [];
  // nothing was paid: put back what was closed for it
  const putBack = async () => {
    if (closed.length === 0) return wallet.save(null);
    Object.assign(record, { state: "sent", debit: 0, close: closed, parts: restToOpen(record, 0, closed), opened: 0 });
    wallet.save(record);
    await settleFiatSend(record, wallet).catch(() => {}); // else it stays to be finished
  };
  if (!spendingCovers) {
    record.state = "funding";
    record.parts = [];
    try {
      for (const x of record.close) {
        wallet.save({ ...record, closing: x.positionId });
        await wallet.close(x.positionId);
        closed.push(x);
      }
    } catch (err) {
      await putBack();
      throw err;
    }
  }
  record.state = "sending";
  record.parts = restToOpen(record, record.debit);
  wallet.save(record);
  let sent;
  try {
    sent = await send();
  } catch (err) {
    await putBack();
    throw err;
  }
  const actual = Number(debitOf?.(sent));
  if (actual > 0) record.debit = cents(actual) / 100;
  Object.assign(record, { state: "sent", parts: restToOpen(record, record.debit), opened: 0 });
  wallet.save(record);
  try {
    await settleFiatSend(record, wallet);
    return { sent, settled: true, debit: record.debit };
  } catch (error) {
    return { sent, settled: false, debit: record.debit, error };
  }
}

/**
 * What to do with a stored record found later: "settle" it by itself, or "ask" the user, because
 * the app stopped while paying and cannot know whether the money left.
 */
export function pendingKind(record) {
  if (!record) return null;
  return record.state === "sent" ? "settle" : "ask";
}

/** The user's answer for an interrupted send: it was `paid`, or it was not. */
export function resolveInterrupted(record, paid, positions) {
  const closed = record.close.filter((x) => positions[x.positionId]?.status !== "open");
  // not paid: only what is already closed is opened again
  const close = paid ? record.close : closed;
  if (close.length === 0) return null;
  const next = { ...record, state: "sent", close, debit: paid ? record.debit : 0, opened: 0 };
  next.parts = restToOpen(next, next.debit, close);
  return next;
}
