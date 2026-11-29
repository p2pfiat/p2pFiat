// The 2x Long BTC payoff chart in its two views. The contract pays M(P) = 2 - E/P times the margin
// in sats (E: entry price, P: BTC price). In fiat the same payout is worth M(P) * P/E = 2P/E - 1
// times the margin: 0x at E/2, 1x at E, 3x at 2E. These are different curves, so the fiat view is
// drawn from its own values and is not the sats curve with other labels.
// Pure and DOM-free so it can be unit-tested in Node.

/** Payout in sats, as a multiple of the margin in sats. */
export function satsMultiple(price, entry) {
  return price > 0 ? Math.min(2, Math.max(0, 2 - entry / price)) : 0;
}

/** Value of the payout in fiat, as a multiple of the margin's fiat value at entry. */
export function fiatMultiple(price, entry) {
  return entry > 0 ? (satsMultiple(price, entry) * price) / entry : 0;
}

/** Vertical scale and curve of one view ("btc" or "fiat") up to `maxPrice`. */
export function payoffScale({ mode, entry, maxPrice, yBottom, yTop }) {
  const at = mode === "fiat" ? fiatMultiple : satsMultiple;
  const max = mode === "fiat" ? Math.max(1, fiatMultiple(maxPrice, entry)) : 2;
  const toY = (m) => yBottom - (Math.min(max, Math.max(0, m)) / max) * (yBottom - yTop);
  return {
    max,
    toY,
    multAt: (price) => at(price, entry),
    points(from, to, toX, steps) {
      const pts = [];
      for (let i = 0; i <= steps; i++) {
        const p = from + ((to - from) * i) / steps;
        pts.push(`${toX(p).toFixed(1)},${toY(at(p, entry)).toFixed(1)}`);
      }
      return pts;
    },
  };
}

/** An amount short enough for the axis: $0, $2.50, $599, $1.2k, $12k, $1.2M. */
export function compactFiat(amount, sym = "$") {
  const n = Math.max(0, Number(amount) || 0);
  if (n === 0) return `${sym}0`;
  if (n < 9.995) return `${sym}${n.toFixed(2)}`;
  if (n < 999.5) return `${sym}${Math.round(n)}`;
  if (n < 9_950) return `${sym}${(n / 1e3).toFixed(1)}k`;
  if (n < 999_500) return `${sym}${Math.round(n / 1e3)}k`;
  return `${sym}${(n / 1e6).toFixed(1)}M`;
}

/**
 * Axis labels { key, text, y } of a view. `marginFiat` is the fiat value of the margin at entry;
 * without it (no position) the fiat view shows multiples. A label that would overlap is left out.
 */
export function axisLabels({ mode, scale, marginFiat = 0, sym = "$" }) {
  const list =
    mode === "fiat"
      ? [["0x", 0], ["1x", 1], ["15x", 3], ["2x", 2]] // green (15x) marks the 2E point, like the dot
      : [["0x", 0], ["1x", 1], ["15x", 1.5], ["2x", 2]];
  const out = [];
  for (const [key, m] of list) {
    const y = scale.toY(m);
    if (m > scale.max + 1e-9 || out.some((l) => Math.abs(l.y - y) < 9)) continue;
    out.push({ key, y, text: mode === "fiat" && marginFiat > 0 ? compactFiat(m * marginFiat, sym) : `${m}×` });
  }
  return out;
}

/**
 * Lay out labels under the chart: each centred on its point, kept within `boxWidth`, and moved to
 * a next row when it would overlap one already placed. `labels`: [{ id, centre, width }] in px.
 * Returns { items: [{ id, left, row }], rows }.
 */
export function layoutLabels(labels, boxWidth, gap = 6) {
  const rows = [];
  const items = [];
  for (const l of [...labels].sort((a, b) => a.centre - b.centre)) {
    const left = Math.max(0, Math.min(boxWidth - l.width, l.centre - l.width / 2));
    const free = (row) => row.every((o) => left >= o.right + gap || left + l.width + gap <= o.left);
    let row = rows.findIndex(free);
    if (row < 0) row = rows.push([]) - 1;
    rows[row].push({ left, right: left + l.width });
    items.push({ id: l.id, left: Math.round(left), row });
  }
  return { items, rows: rows.length };
}
