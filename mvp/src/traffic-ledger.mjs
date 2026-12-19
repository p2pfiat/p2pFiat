// Own network use per UTC day, kept in `traffic.json` next to the data, so it can be followed over
// a month (the net monitor keeps 24 h in memory only). Fed with the container's own interface
// counters (`/proc/self/net/dev`, see net-monitor.mjs). Same file format as the watchtower's and
// the Nostracles' `traffic.json`: { days: { "YYYY-MM-DD": { rx, tx } }, last: { rx, tx } }.
import fs from "node:fs";

export const KEEP_DAYS = 400;

/** `YYYY-MM-DD` (UTC) of a unix time in seconds. */
export function dayOf(tSecs) {
  return new Date(tSecs * 1000).toISOString().slice(0, 10);
}

const add = (a, b) => ({ rx: a.rx + b.rx, tx: a.tx + b.tx });
const ZERO = { rx: 0, tx: 0 };
const toMB = (b) => ({ rx: Math.round((b.rx / 1048576) * 10) / 10, tx: Math.round((b.tx / 1048576) * 10) / 10 });

export function createTrafficLedger({
  file,
  nowSecs = () => Math.floor(Date.now() / 1000),
  readFile = (f) => fs.readFileSync(f, "utf8"),
  writeFile = (f, text) => {
    fs.writeFileSync(`${f}.tmp`, text);
    fs.renameSync(`${f}.tmp`, f);
  },
  keepDays = KEEP_DAYS,
} = {}) {
  let ledger = { days: {}, last: null };
  try {
    const parsed = JSON.parse(readFile(file));
    if (parsed && typeof parsed.days === "object") ledger = { days: parsed.days, last: parsed.last || null };
  } catch {
    // no file yet, or unreadable: start empty
  }
  let lastError = null;

  /**
   * Add what the counters moved since the last reading to the day of `t`. Counters lower than
   * before mean a new container (or a reboot): they count from zero again.
   */
  function record(counters, t = nowSecs()) {
    const c = { rx: Number(counters?.rx) || 0, tx: Number(counters?.tx) || 0 };
    const l = ledger.last;
    const moved = l && c.rx >= l.rx && c.tx >= l.tx ? { rx: c.rx - l.rx, tx: c.tx - l.tx } : c;
    ledger.last = c;
    const day = dayOf(t);
    ledger.days[day] = add(ledger.days[day] || ZERO, moved);
    const days = Object.keys(ledger.days).sort();
    for (const d of days.slice(0, Math.max(0, days.length - keepDays))) delete ledger.days[d];
    try {
      writeFile(file, JSON.stringify(ledger, null, 1));
      lastError = null;
    } catch (err) {
      lastError = err?.message || String(err);
    }
  }

  /** Today, this calendar month and the last 30 days, in MB; plus the last 31 days one by one. */
  function summary(t = nowSecs()) {
    const today = dayOf(t);
    const month = today.slice(0, 8);
    const last30 = new Set(Array.from({ length: 30 }, (_, i) => dayOf(t - i * 86400)));
    let m = ZERO, l30 = ZERO;
    for (const [d, b] of Object.entries(ledger.days)) {
      if (d.startsWith(month)) m = add(m, b);
      if (last30.has(d)) l30 = add(l30, b);
    }
    const recent = Object.keys(ledger.days).sort().slice(-31).map((d) => ({ day: d, ...toMB(ledger.days[d]) }));
    return {
      today: toMB(ledger.days[today] || ZERO),
      month: { name: month.slice(0, 7), ...toMB(m) },
      last30Days: toMB(l30),
      days: recent,
      lastError,
    };
  }

  return { record, summary };
}
