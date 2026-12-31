// The market rate for a term: the yearly premium of Deribit's dated BTC futures over the index price.
// Terms between two contracts are interpolated. One source, which the user can look up himself.
// DOM-free, with WebSocket and storage passed in, so it can be unit-tested in Node.

/** Deribit's own table of the same numbers (column APR). */
export const MARKET_SOURCE_URL = "https://www.deribit.com/statistics/BTC/metrics/futures";

// Deribit does not let web pages read the price history over HTTP, but its public WebSocket gives it
const API = "wss://www.deribit.com/ws/api/v2";
const DAY_MS = 86_400_000;
const MONTH_DAYS = 365 / 12;
const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
// close to its end a tiny price difference is a huge yearly rate
const MIN_DAYS = 10;
const MIN_OPEN_INTEREST_USD = 1_000_000;
const MAX_APR = 100;
const WEEKS = 52;
// the history is kept for these terms only; the ones between are interpolated
const HISTORY_DAYS = [1, 2, 3, 6, 9, 12].map((m) => m * MONTH_DAYS);
const TODAY_MAX_AGE_MS = 5 * 60_000;
const HISTORY_MAX_AGE_MS = 12 * 3_600_000;
const CACHE_KEY = "p2pfiat_market_curve_v1";

const round2 = (v) => Math.round(v * 100) / 100;

/** When a contract like BTC-26MAR27 ends (08:00 UTC), in ms, or null. */
export function contractEndMs(name) {
  const m = /^BTC-(\d{1,2})([A-Z]{3})(\d{2})$/.exec(String(name));
  const month = m ? MONTHS.indexOf(m[2]) : -1;
  return month < 0 ? null : Date.UTC(2000 + Number(m[3]), month, Number(m[1]), 8);
}

/** The month-end contracts from a year back to a year ahead. Not all of them exist. */
export function contractNames(nowMs) {
  const now = new Date(nowMs);
  const names = [];
  for (let k = -12; k <= 12; k++) {
    const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + k + 1, 0));
    last.setUTCDate(last.getUTCDate() - ((last.getUTCDay() + 2) % 7)); // back to the last Friday
    names.push(`BTC-${last.getUTCDate()}${MONTHS[last.getUTCMonth()]}${String(last.getUTCFullYear()).slice(2)}`);
  }
  return names;
}

/** [days, apr] of a price against a reference, or null when it says nothing. */
function pointOf(endMs, atMs, price, reference) {
  const days = (endMs - atMs) / DAY_MS;
  if (!(days >= MIN_DAYS) || !(price > 0) || !(reference > 0)) return null;
  const apr = ((price / reference - 1) * 36_500) / days;
  return Math.abs(apr) <= MAX_APR ? [round2(days), round2(apr)] : null;
}

const byDays = (points) => points.filter(Boolean).sort((a, b) => a[0] - b[0]);

/** Today's curve, [[days, apr], …], from Deribit's summary of all BTC futures. */
export function curveOf(summary, nowMs) {
  return byDays(
    (Array.isArray(summary) ? summary : []).map((s) => {
      const end = contractEndMs(s?.instrument_name);
      if (!end || !(Number(s.open_interest) >= MIN_OPEN_INTEREST_USD)) return null;
      return pointOf(end, nowMs, Number(s.mark_price), Number(s.estimated_delivery_price));
    })
  );
}

/**
 * The rate for `days` on a curve: { apr, from }. `from` holds the terms (in days) that it comes
 * from: one for a contract close by, or when the term lies outside the curve, else two.
 */
export function rateAt(curve, days) {
  if (!curve?.length) return null;
  const near = curve.reduce((a, b) => (Math.abs(b[0] - days) < Math.abs(a[0] - days) ? b : a));
  const hi = curve.findIndex((p) => p[0] >= days);
  if (hi <= 0) return { apr: near[1], from: [near[0]] };
  const [a, b] = [curve[hi - 1], curve[hi]];
  const apr = a[1] + ((b[1] - a[1]) * (days - a[0])) / (b[0] - a[0]);
  return { apr, from: Math.abs(near[0] - days) <= days / 10 ? [near[0]] : [a[0], b[0]] };
}

/** The term of a contract in words: in days until it rounds to 2 months, so that no two read "1 month". */
const quoteTerm = (days) => {
  const n = Math.round(days / MONTH_DAYS);
  return n >= 2 ? `${n} months` : `${Math.round(days)} days`;
};

/** What to tell the user about where a rate comes from; "" when a contract of that term exists. */
export function rateNote(rate, days) {
  if (!rate) return "";
  if (rate.from.length === 2) {
    const [a, b] = rate.from.map(quoteTerm);
    return `interpolated from ${a.split(" ")[1] === b.split(" ")[1] ? a.split(" ")[0] : a} and ${b}`;
  }
  if (Math.abs(rate.from[0] - days) <= days / 10) return "";
  return `${rate.from[0] > days ? "shortest" : "longest"} quote: ${quoteTerm(rate.from[0])}`;
}

/**
 * Weekly averages of the past year, oldest first: [{ at, curve }]. `perp` and each entry of
 * `futures` ({ endMs, ticks, close }) are daily closes; the perpetual, which closes at the same
 * moments, stands in for the index price.
 */
export function weeklyCurves(perp, futures, nowMs) {
  const ref = new Map((perp?.ticks || []).map((t, i) => [t, Number(perp.close[i])]));
  const daily = new Map();
  for (const f of futures) {
    (f?.ticks || []).forEach((t, i) => {
      const p = pointOf(f.endMs, Math.min(t + DAY_MS, nowMs), Number(f.close[i]), ref.get(t));
      if (p) daily.set(t, [...(daily.get(t) || []), p]);
    });
  }
  const weeks = [];
  for (let w = WEEKS; w >= 1; w--) {
    const at = nowMs - (w - 0.5) * 7 * DAY_MS;
    const curves = [...daily].filter(([t]) => Math.abs(t + DAY_MS / 2 - at) <= 3.5 * DAY_MS).map(([, points]) => byDays(points));
    if (!curves.length) continue;
    const mean = (d) => curves.reduce((s, c) => s + rateAt(c, d).apr, 0) / curves.length;
    weeks.push({ at, curve: HISTORY_DAYS.map((d) => [round2(d), round2(mean(d))]) });
  }
  return weeks;
}

/** One connection for a few public requests; `ask` resolves to null when there is no answer. */
function connect({ WebSocketImpl, timeoutMs }) {
  const waiting = new Map();
  let lastId = 0;
  let ws = null;
  let ready;
  const opened = new Promise((resolve) => (ready = resolve)); // open, or given up
  const giveUp = () => {
    clearTimeout(timer);
    ws = null;
    for (const done of waiting.values()) done(null);
    waiting.clear();
    ready();
  };
  const timer = setTimeout(() => close(), timeoutMs);
  function close() {
    const open = ws;
    giveUp();
    try {
      open?.close();
    } catch {
      // it is gone already
    }
  }
  try {
    ws = new WebSocketImpl(API);
    ws.onopen = ready;
    ws.onerror = ws.onclose = giveUp;
    ws.onmessage = (msg) => {
      try {
        const { id, result } = JSON.parse(String(msg.data));
        waiting.get(id)?.(result ?? null); // an error, such as for a contract that never existed: no result
        waiting.delete(id);
      } catch {
        // not an answer to us
      }
    };
  } catch {
    giveUp();
  }
  return {
    close,
    async ask(method, params) {
      await opened;
      if (!ws) return null;
      const id = ++lastId;
      return new Promise((resolve) => {
        waiting.set(id, resolve);
        try {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id, method: `public/${method}`, params }));
        } catch {
          giveUp(); // closed in the meantime
        }
      });
    },
  };
}

/** Today's curve, or null when Deribit cannot be read. */
async function fetchToday(deribit, nowMs) {
  const curve = curveOf(await deribit.ask("get_book_summary_by_currency", { currency: "BTC", kind: "future" }), nowMs);
  return curve.length ? curve : null;
}

/** Only today's curve, for an LP. */
export async function loadTodayCurve({ WebSocketImpl = globalThis.WebSocket, nowMs = Date.now(), timeoutMs = 8_000 } = {}) {
  const deribit = connect({ WebSocketImpl, timeoutMs });
  try {
    return await fetchToday(deribit, nowMs);
  } finally {
    deribit.close();
  }
}

async function fetchHistory(deribit, nowMs) {
  const candles = (name) =>
    deribit.ask("get_tradingview_chart_data", { instrument_name: name, start_timestamp: nowMs - (WEEKS * 7 + 1) * DAY_MS, end_timestamp: nowMs, resolution: "1D" });
  const names = contractNames(nowMs);
  const [perp, ...futures] = await Promise.all(["BTC-PERPETUAL", ...names].map(candles));
  return weeklyCurves(perp, futures.map((c, i) => ({ ...c, endMs: contractEndMs(names[i]) })), nowMs);
}

const validCurve = (c) => Array.isArray(c) && c.length > 0 && c.every((p) => p?.length === 2 && p.every(Number.isFinite));

function readCache(storage) {
  try {
    const c = JSON.parse(storage?.getItem(CACHE_KEY) || "{}");
    return {
      today: validCurve(c?.today) ? c.today : null,
      todayAt: Number(c?.todayAt) || 0,
      weeks: Array.isArray(c?.weeks) ? c.weeks.filter((w) => Number.isFinite(w?.at) && validCurve(w.curve)) : [],
      weeksAt: Number(c?.weeksAt) || 0,
    };
  } catch {
    return { today: null, todayAt: 0, weeks: [], weeksAt: 0 };
  }
}

/**
 * Loads the market rates: { today, weeks }, `today` null when Deribit cannot be read (then there is
 * no market rate; it is never made up). `onToday` gets them as soon as today's curve is there,
 * because the history takes longer.
 */
export async function loadMarketRates({ WebSocketImpl = globalThis.WebSocket, storage = null, nowMs = Date.now(), timeoutMs = 8_000, onToday = null } = {}) {
  const cache = readCache(storage);
  const stale = (at, maxAge) => nowMs < at || nowMs - at >= maxAge;
  const save = () => {
    try {
      storage?.setItem(CACHE_KEY, JSON.stringify(cache));
    } catch {
      // no room: fetch again next time
    }
  };
  const needToday = !cache.today || stale(cache.todayAt, TODAY_MAX_AGE_MS);
  const needWeeks = !cache.weeks.length || stale(cache.weeksAt, HISTORY_MAX_AGE_MS);
  const deribit = needToday || needWeeks ? connect({ WebSocketImpl, timeoutMs }) : null;
  try {
    if (needToday) {
      cache.today = await fetchToday(deribit, nowMs);
      cache.todayAt = cache.today ? nowMs : 0;
      save();
    }
    onToday?.({ today: cache.today, weeks: cache.weeks });
    if (needWeeks) {
      const weeks = await fetchHistory(deribit, nowMs);
      if (weeks.length) {
        cache.weeks = weeks;
        cache.weeksAt = nowMs;
        save();
      }
    }
  } finally {
    deribit?.close();
  }
  return { today: cache.today, weeks: cache.weeks };
}
