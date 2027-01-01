// The market rate of the past year with offers as markers. In the order form also the user's own rate, as
// a line that he drags (or moves with the arrow keys). Without that line, pointing at the chart reads a week.

import { RATE_LIMITS } from "./make-order.js";

const TOP = 22; // room for the label of the market line
const BOTTOM = 20;
const LEFT = 34;
const HANDLE = 54;
const MARKS = 58; // room between today and the handle, for the markers of the other orders
const YEAR_MS = 365 * 86_400_000;

const pct = (v) => `${v.toFixed(1)}%`;

/**
 * `onChange(rate, { snap })` is called while the user moves the line (`snap`: by dragging).
 * `onRelease()` after dragging: during a drag the scale stands still, so only then it can grow.
 * Without `onChange` there is no line; then `onPoint({ at, apr })` says which week the user points at, and
 * `onPoint(null)` that he stopped.
 */
export function createRateChart(host, { onChange = null, onRelease, onPoint = null, height: HEIGHT = 196 }) {
  const handle = onChange ? HANDLE : 0;
  const markRoom = onChange ? MARKS : 26;
  host.innerHTML =
    `<svg height="${HEIGHT}"><g data-back></g>` +
    (!onChange ? "<g data-point></g></svg>" : `<g data-line role="slider" tabindex="0" class="rate-line"><rect data-hit y="-22" height="44" x="${LEFT}" fill="transparent"/>` +
    `<line x1="${LEFT}" y1="0" y2="0"/><rect data-knob y="-13" width="${HANDLE}" height="26" rx="6"/><text y="4" text-anchor="middle"></text></g></svg>`);
  const svg = host.querySelector("svg");
  const back = host.querySelector("[data-back]");
  const line = host.querySelector("[data-line]");
  let shown = null;

  const y = (v) => TOP + ((shown.range.max - v) / (shown.range.max - shown.range.min)) * (HEIGHT - TOP - BOTTOM);
  const clamp = (v) => Math.max(shown.range.min, Math.min(shown.range.max, v));

  function draw() {
    if (!shown || !host.clientWidth) return;
    const { range, weeks, today, label, takeable, competing, rate, name, nowMs } = shown;
    const width = host.clientWidth;
    const plotEnd = width - handle - 4;
    const now = plotEnd - markRoom; // the markers stand to the right of today
    const x = (at) => LEFT + (1 - (nowMs - at) / YEAR_MS) * (now - LEFT);
    svg.setAttribute("width", width);

    const span = range.max - range.min;
    const step = [1, 2, 5, 10, 20].find((s) => span / s <= Math.min(6, HEIGHT / 30)) || 20;
    let out = "";
    for (let v = Math.ceil(range.min / step) * step; v <= range.max; v += step) {
      out += `<line class="grid" x1="${LEFT}" x2="${plotEnd}" y1="${y(v)}" y2="${y(v)}"/><text x="${LEFT - 6}" y="${y(v) + 4}" text-anchor="end">${v}%</text>`;
    }
    for (let k = 9; k >= 3; k -= 3) {
      const d = new Date(nowMs);
      const at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - k, 1);
      out += `<text x="${x(at)}" y="${HEIGHT - 4}" text-anchor="middle">${new Date(at).toLocaleString("en-US", { month: "short", timeZone: "UTC" })}</text>`;
    }
    out += `<text x="${now}" y="${HEIGHT - 4}" text-anchor="middle">Today</text>`;
    const points = [...weeks.map((w) => [x(w.at), y(clamp(w.apr))]), ...(today === null ? [] : [[now, y(clamp(today))]])];
    if (points.length > 1) out += `<path class="market" d="M${points.map((p) => p.map((c) => c.toFixed(1)).join(" ")).join("L")}"/>`;
    if (today !== null) out += `<circle class="market-now" cx="${now}" cy="${y(clamp(today))}" r="4"/>`;
    out += `<text data-label x="${LEFT}" y="10"></text>`;
    // those of about the same rate stand next to each other
    const marks = (list, shape) => {
      const ys = list.map((o) => y(clamp(o.apr)));
      return ys.map((cy, i) => shape(cy, ys.slice(0, i).filter((other) => Math.abs(other - cy) < 9).length) + "<title></title></g>").join("");
    };
    out += marks(takeable, (cy) => `<g class="take"><rect x="-5" y="-5" width="10" height="10" transform="translate(${now + 14} ${cy}) rotate(45)"/>`);
    out += marks(competing, (cy, beside) => `<g class="compete"><circle cx="${now + 29 + beside * 11}" cy="${cy}" r="5.5"/>`);
    back.innerHTML = out;
    back.querySelector("[data-label]").textContent = label;
    // names come from strangers' orders: as text, never as markup
    back.querySelectorAll("title").forEach((t, i) => (t.textContent = [...takeable, ...competing][i].title));

    if (!onChange) return;
    const at = rate ?? clamp(0);
    line.setAttribute("transform", `translate(0 ${y(clamp(at))})`);
    line.querySelector("[data-hit]").setAttribute("width", width - LEFT);
    line.querySelector("line").setAttribute("x2", width - HANDLE);
    line.querySelector("[data-knob]").setAttribute("x", width - HANDLE);
    const text = line.querySelector("text");
    text.setAttribute("x", width - HANDLE / 2);
    text.textContent = rate === null ? "Set" : pct(rate);
    for (const [k, v] of Object.entries({ label: name, valuemin: RATE_LIMITS.min, valuemax: RATE_LIMITS.max, valuenow: at.toFixed(1), valuetext: rate === null ? "Not set" : `${pct(rate)} a year` })) {
      line.setAttribute(`aria-${k}`, v);
    }
  }

  if (!onChange) {
    const point = host.querySelector("[data-point]");
    let pointedX = null;
    const showPoint = () => {
      if (pointedX === null || !shown?.weeks.length || !host.clientWidth) {
        point.innerHTML = "";
        return onPoint?.(null);
      }
      const now = host.clientWidth - 4 - markRoom;
      const x = (at) => LEFT + (1 - (shown.nowMs - at) / YEAR_MS) * (now - LEFT);
      const seen = [...shown.weeks, ...(shown.today === null ? [] : [{ at: shown.nowMs, apr: shown.today }])];
      const w = seen.reduce((a, b) => (Math.abs(x(b.at) - pointedX) < Math.abs(x(a.at) - pointedX) ? b : a));
      point.innerHTML = `<line class="cross" x1="${x(w.at)}" x2="${x(w.at)}" y1="${TOP}" y2="${HEIGHT - BOTTOM}"/><circle class="market-now" cx="${x(w.at)}" cy="${y(clamp(w.apr))}" r="4"/>`;
      onPoint?.(w);
    };
    const pointAt = (e) => {
      pointedX = e ? e.clientX - svg.getBoundingClientRect().left : null;
      showPoint();
    };
    svg.addEventListener("pointerdown", pointAt);
    svg.addEventListener("pointermove", pointAt);
    // a finger leaves as soon as it is lifted: what it pointed at stays until the user taps elsewhere
    svg.addEventListener("pointerleave", (e) => e.pointerType === "mouse" && pointAt(null));
    svg.addEventListener("pointercancel", () => pointAt(null)); // it became a scroll
    document.addEventListener("pointerdown", (e) => pointedX !== null && !svg.contains(e.target) && pointAt(null));
    const redraw = () => {
      draw();
      showPoint();
    };
    new ResizeObserver(redraw).observe(host);
    return {
      render(state) {
        shown = state;
        redraw();
      },
    };
  }
  new ResizeObserver(draw).observe(host);

  let dragging = false;
  let grip = 0; // where the line was taken, so it does not jump
  const pointerY = (e) => e.clientY - svg.getBoundingClientRect().top;
  line.addEventListener("pointerdown", (e) => {
    dragging = true;
    grip = pointerY(e) - y(clamp(shown.rate ?? 0));
    line.setPointerCapture(e.pointerId);
  });
  line.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const { min, max } = shown.range;
    onChange(clamp(max - ((pointerY(e) - grip - TOP) / (HEIGHT - TOP - BOTTOM)) * (max - min)), { snap: true });
  });
  for (const end of ["pointerup", "pointercancel"]) {
    line.addEventListener(end, () => {
      if (!dragging) return;
      dragging = false;
      onRelease();
    });
  }
  line.addEventListener("touchstart", (e) => e.preventDefault(), { passive: false }); // drag, do not scroll the page
  line.addEventListener("keydown", (e) => {
    const step = { ArrowUp: 0.1, ArrowRight: 0.1, ArrowDown: -0.1, ArrowLeft: -0.1, PageUp: 1, PageDown: -1 }[e.key];
    if (!step) return;
    e.preventDefault();
    onChange(Math.max(RATE_LIMITS.min, Math.min(RATE_LIMITS.max, (shown.rate ?? 0) + step)), { snap: false });
  });

  return {
    render(state) {
      shown = dragging ? { ...state, range: shown.range } : state;
      draw();
    },
  };
}
