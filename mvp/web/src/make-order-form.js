// The Make Order form: side, amount, term, rate (dragged in the chart) and open fee. With terms that
// lock the long side (`lockedTerms`) the term is a slider of 1 week to 9 months, and the fee goes from the
// short to the long: a slider from nothing to the whole yield. Rate and fee start at those of the best of
// the (at most three) competing orders that the form shows. While no locked order competes, the LPs'
// short offers without a lock are the guide for the rate.
// main.js gives it the data and does the publishing and taking. The console of an LP uses it too, for an
// order that the LP answers for (`LP_OPEN_FOR`, `lpRules`).

import {
  aprToBpsPerDay,
  chartRange,
  fairFeeBps,
  feeAtTerm,
  isFunded,
  lockedFeeBps,
  orderResult,
  paybackDays,
  rivalsOrGuides,
  roundRate,
  splitOffers,
  standing,
  suggestFee,
  suggestLocked,
  suggestRate,
  takerApr,
  wholeFeeBps,
  yieldBps,
} from "./make-order.js";
import { lockedRules } from "./locked-rules.js";
import { MARKET_SOURCE_URL, rateAt, rateNote } from "./market-curve.js";
import { lowestPart, orderRange, orderTakes, rangeText } from "./order-parts.js";
import { isOrder, sanitizeP2pSpreadBps } from "./p2p-close.js";
import { LOCKED_TERM_DAYS, lockedTermText, monthsText } from "./p2p-open.js";
import { createRateChart } from "./rate-chart.js";

const DAY = 86_400;
const SNAP = 0.11; // the line sticks to the market rate
const TAKE_ROWS = 3;
/** How long an order can stay open: the slider's steps, [seconds, text]. */
const OPEN_FOR = [[900, "15 minutes"], [3_600, "1 hour"], [4 * 3_600, "4 hours"], [8 * 3_600, "8 hours"], [DAY, "1 day"], [2 * DAY, "2 days"], [7 * DAY, "7 days"]];
/** The same for an order of an LP, which is there day and night. null: no end. */
export const LP_OPEN_FOR = [[DAY, "1 day"], [7 * DAY, "7 days"], [30 * DAY, "30 days"], [null, "until I cancel it"]];
/** The smallest part that someone can take, as a part of the whole: the slider's steps. 0: as small as possible. */
const PARTS = [0, 0.1, 0.25, 0.5, 1];
const RUN_LP_URL = "https://github.com/p2pfiat/p2pFiat/tree/main/mvp#quick-start";
const COSTLY = 2; // so many points worse than the market rate is worth a warning
const FAR = 5; // an order this many points from the market rate does not stretch the chart: it is shown at the edge

const $ = (id) => document.getElementById(id);
const pct = (v, digits = 1) => `${(digits === 1 ? roundRate(v) : v + 0).toFixed(digits)}%`;
const count = (n, unit) => `${n} ${unit}${n === 1 ? "" : "s"}`;
const daysText = (days) => (days < 1 ? count(Math.max(1, Math.round(days * 24)), "hour") : count(Math.round(days), "day"));
const termText = (days, locked) => (locked && lockedTermText(days * DAY)) || daysText(days);
const aboutText = (days) => (days < 60 ? daysText(days) : monthsText(Math.round((days * 12) / 365)));

/**
 * - `lockedTerms`: whether the terms lock the long side
 * - `market()`: { currency, symbol, spot, offers, ownPubkey, renews, maxPart } as of now (`renews`: see
 *   lockedRules; `maxPart`: the most that one other can take, when there is such a limit)
 * - `loadRates({ onToday })`: see loadMarketRates
 * - `onTake(offer, side, amount)`: the user takes an offer of the book instead; without it there is nothing to take
 * - `openForSteps`: how long it can stay open, see OPEN_FOR; `rules`: see lockedRules
 */
export function createMakeOrderForm({ lockedTerms = true, market, loadRates, onTake = null, openForSteps = OPEN_FOR, rules = lockedRules }) {
  let side = "short";
  let rate = null; // the user's APR; null: nothing to go by, he must set it
  let own = false; // set by the user himself, so a change of the term leaves it alone
  let share = 0.5; // the opening fee of a locked term, as a part of the yield
  let ownFee = false; // like `own`
  let rates = { today: null, weeks: [] };
  let loading = false;
  let opened = 0; // counts how often it was opened: only the last loads

  const isOpen = () => !$("p2p-order-form").classList.contains("hidden");
  const amount = () => Number(Number($("p2p-amt-input").value || 0).toFixed(2));
  const days = () => (lockedTerms ? LOCKED_TERM_DAYS[Number($("p2p-lock-input").value)] : Math.max(1, Number($("p2p-term-select").value || 1)));
  const openFor = () => openForSteps[Number($("p2p-expiry-input").value)];
  const lockedFee = () => Math.round(share * wholeFeeBps(rate ?? 0, days())); // from short to long
  const feeBps = () => (lockedTerms ? lockedFeeBps(side, lockedFee()) : Math.max(0, sanitizeP2pSpreadBps($("p2p-spread-input").value || 0)));
  /** The smallest part that someone can take of the order. */
  const smallest = (spot, maxPart = Infinity) => {
    const share = PARTS[Number($("p2p-part-input").value)];
    const [all, terms] = [amount(), { takerSide: side === "short" ? "long" : "short", longLock: lockedTerms, spreadBps: feeBps() }];
    if (share === 1 || !(all > 0) || !(spot > 0)) return Math.min(all, maxPart);
    return Math.min(maxPart, Math.max(lowestPart(terms, spot, all), Math.round(all * share * 100) / 100));
  };
  const chart = createRateChart($("p2p-rate-chart"), {
    onChange(value, { snap }) {
      const mkt = rateAt(rates.today, days())?.apr;
      rate = roundRate(snap && mkt !== undefined && Math.abs(value - mkt) < SNAP ? mkt : value);
      own = true;
      render();
    },
    onRelease: () => render(),
  });

  function money(v, symbol) {
    const abs = Math.abs(v);
    return symbol + abs.toLocaleString("en-US", abs > 0 && abs < 1 ? { minimumFractionDigits: 4, maximumFractionDigits: 4 } : { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  /** Whether it can be taken for this amount. */
  const fits = ({ offer }, amt) => !isOrder(offer) || orderTakes(offer, amt);
  const lockText = (offer) => (offer.longLock ? "🔒 " : "");

  function look() {
    const m = market();
    const amt = amount();
    // an LP's offer only counts when it takes this amount; an order of a user is shown with the amounts it takes
    const offers = m.offers.filter(
      (o) => isFunded(o, { amount: amt, spot: m.spot }) && (isOrder(o) || !(amt > 0) || !(amt < o.minNotionalUsd || amt > o.maxNotionalUsd)),
    );
    const terms = { side, days: days(), market: rates.today };
    const split = splitOffers(offers, { ...terms, longLock: lockedTerms, ownPubkey: m.ownPubkey });
    const takeable = onTake ? split.takeable : [];
    takeable.sort((a, b) => fits(b, amt) - fits(a, amt)); // first those for this amount
    const { rivals, guided } = rivalsOrGuides(split, terms);
    return { ...m, takeable, rivals, guided, terms, amt, suggestion: (lockedTerms ? suggestLocked : suggestRate)(rivals, terms) };
  }

  const setFee = (bps) => {
    const whole = wholeFeeBps(rate ?? 0, days());
    share = whole > 0 ? bps / whole : 0.5;
  };

  function suggest() {
    const { suggestion } = look();
    rate = suggestion?.apr ?? null;
    own = false;
    if (lockedTerms && !ownFee) setFee(suggestion?.feeBps ?? 0);
  }

  /** The fee that goes with the rate that is set now. */
  const feeFor = (v) => (lockedTerms && rate !== null ? suggestFee(v.rivals, { ...v.terms, apr: rate }) : null);

  function suggestOnlyFee() {
    setFee(feeFor(look())?.feeBps ?? 0);
    ownFee = false;
  }

  /** A change of the term or the market: new suggestions for what the user did not set himself. */
  function suggestAgain() {
    if (!own) suggest();
    else if (lockedTerms && !ownFee) suggestOnlyFee();
  }

  /** The open fee of an offer, as the taker sees it; "" without one. */
  const feeText = (bps) => (bps > 0 ? `open fee ${pct(bps / 100, 2)}` : bps < 0 ? `you get an opening fee of ${pct(-bps / 100, 2)}` : "");

  function takeRow({ offer, days: d, apr, feeBps: fee }, v) {
    const row = document.createElement("div");
    row.className = "take-row";
    const text = document.createElement("span");
    const takes = isOrder(offer) ? rangeText(orderRange(offer), (x) => money(x, v.symbol)) : "any amount";
    text.textContent = `${offer.lpName || "LP"} · ${lockText(offer)}${termText(d, offer.longLock)} · ${takes}`;
    const sub = document.createElement("small");
    sub.textContent = `${pct(apr)} APR, ${fee ? `${feeText(fee)} → ${pct(takerApr({ apr, days: d, feeBps: fee }, side))} APR after the fee` : "no open fee"}`;
    text.append(sub);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn small secondary";
    btn.textContent = "Take";
    btn.onclick = () => onTake(offer, side, v.amt);
    row.append(text, btn);
    return row;
  }

  function message(v) {
    if (!(v.amt > 0)) return ["warn", "Enter an amount."];
    if (rate === null) return ["warn", loading ? "Loading the market rate…" : "There is no market rate right now: set your own rate."];
    const mine = { apr: rate, days: v.terms.days, feeBps: feeBps() };
    const net = takerApr(mine, side === "short" ? "long" : "short");
    const asGood = v.takeable.some((o) => {
      const theirs = takerApr(o, side);
      return fits(o, v.amt) && (side === "short" ? theirs >= net : theirs <= net);
    });
    if (asGood) return ["good", "An offer below is at least as good for you: take it, no need to wait."];
    if (v.guided) return ["", "No order with a locked term competes with you right now. LP offers without a lock are your guide."];
    return {
      alone: ["", `No competing orders right now${rateAt(rates.today, v.terms.days) ? ": the market rate is your guide" : ""}.`],
      first: ["good", "First in line: better for the other side than the competing orders."],
      equal: ["good", "As good for the other side as the best competing order."],
      behind: ["", "Another order is better for the other side: yours may wait longer."],
    }[standing(v.rivals, { ...v.terms, ...mine })];
  }

  /** The slider for the opening fee of a locked term, with the other orders above it. */
  function renderFee(v, title) {
    $("p2p-fee-box").hidden = !lockedTerms;
    $("p2p-spread-field").hidden = lockedTerms;
    $("p2p-res-fee-label").textContent = lockedTerms ? "Opening fee" : "Open fee";
    if (!lockedTerms) return;
    const short = side === "short";
    const whole = wholeFeeBps(rate ?? 0, v.terms.days);
    const capped = yieldBps(rate ?? 0, v.terms.days) > whole;
    const fee = lockedFee();
    const text = pct(fee / 100, 2);
    $("p2p-fee-label").textContent = short ? "Opening fee I am willing to give" : "Opening fee I want to get";
    $("p2p-fee-value").textContent = rate === null ? "—" : text;
    $("p2p-fee-input").disabled = !(whole > 0);
    $("p2p-fee-input").value = String(Math.round(share * 100));
    $("p2p-fee-input").setAttribute("aria-valuetext", text);
    $("p2p-fee-all").textContent = `${capped ? "at most" : short ? "all my yield" : "all the interest"} ${pct(whole / 100, 2)}`;
    $("p2p-fee-fair").hidden = capped; // it is not in the middle then
    const s = feeFor(v);
    $("p2p-fee-best-btn").hidden = !s;
    if (s) $("p2p-fee-best-btn").textContent = `Most competitive: ${pct(s.feeBps / 100, 2)}`;
    const days = paybackDays(rate ?? 0, fee);
    $("p2p-fee-note").textContent = !days ? "" : short ? `The yield has paid it back after about ${aboutText(days)}.` : "Paid to you at the start.";
    const other = short ? "long" : "short";
    const mark = (o, cls, maker) => {
      const el = document.createElement("i");
      el.className = `mark ${cls}`;
      const bps = feeAtTerm(o, { makerSide: maker, days: v.terms.days });
      el.style.left = `${whole > 0 ? Math.min(1, bps / whole) * 100 : 0}%`;
      el.title = title(o);
      return el;
    };
    $("p2p-fee-marks").replaceChildren(...v.takeable.map((o) => mark(o, "take", other)), ...(v.guided ? [] : v.rivals).map((o) => mark(o, "compete", side)));
  }

  function render() {
    if (!isOpen()) return;
    const v = look();
    const short = side === "short";
    const T = termText(v.terms.days, lockedTerms);
    const mkt = rateAt(rates.today, v.terms.days);
    const title = (o) => `${o.offer.lpName || "LP"}, ${lockText(o.offer)}${termText(o.days, o.offer.longLock)}: ${pct(o.apr)} APR${o.feeBps ? `, ${o.offer.longLock ? "opening" : "open"} fee ${pct(Math.abs(o.feeBps) / 100, 2)}` : ""}`;

    $("p2p-side-short").textContent = `I want ${v.currency} yield`;
    for (const s of ["short", "long"]) {
      $(`p2p-side-${s}`).classList.toggle("active", s === side);
      $(`p2p-side-${s}`).setAttribute("aria-pressed", String(s === side));
    }
    $("p2p-side-explain").textContent = short
      ? `Your ${v.currency} value stays fixed, whatever BTC does. The other side goes 2× long BTC.`
      : `Your BTC is the margin for 2× long (used up about 50% below entry). The other side gets ${v.currency} yield.`;
    $("p2p-term-field").hidden = lockedTerms;
    $("p2p-lock-box").hidden = $("p2p-rules").hidden = !lockedTerms;
    if (lockedTerms) {
      $("p2p-lock-label").textContent = short ? "I want to be protected for" : "I stay long for at most";
      $("p2p-lock-value").textContent = T;
      $("p2p-lock-input").setAttribute("aria-valuetext", T);
      $("p2p-rules").replaceChildren(...rules({ side, term: T, termSecs: v.terms.days * 86_400, currency: v.currency, renews: v.renews, renewLeftPct: v.renewLeftPct }).map((text) => Object.assign(document.createElement("li"), { textContent: text })));
    }
    $("p2p-amt-label").textContent = `Amount (${v.currency})${v.amt > 0 && v.spot > 0 ? ` ≈ ${Math.round((v.amt / v.spot) * 1e8).toLocaleString("en-US")} sats` : ""}`;

    $("p2p-rate-label").textContent = short ? "Yield I get, annualised" : "Interest I pay, annualised";
    $("p2p-rate-value").textContent = rate === null ? "—" : `${pct(rate)} APR`;
    const s = v.suggestion;
    $("p2p-best-btn").hidden = !s;
    if (s) $("p2p-best-btn").textContent = `Most competitive: ${pct(s.apr)}`;
    const history = rates.weeks.map((w) => ({ at: w.at, apr: rateAt(w.curve, v.terms.days).apr }));
    const seen = [...v.takeable, ...v.rivals].map((o) => o.apr).filter((apr) => !mkt || Math.abs(apr - mkt.apr) <= FAR);
    chart.render({
      nowMs: Date.now(),
      range: chartRange([...history.map((w) => w.apr), mkt?.apr, ...seen], rate),
      weeks: history,
      today: mkt?.apr ?? null,
      label: mkt ? `Market rate${v.currency === "USD" ? "" : " (USD)"}, ${T}: ${pct(mkt.apr)}` : loading ? "Loading the market rate…" : "Market rate not available",
      takeable: v.takeable.map((o) => ({ apr: o.apr, title: title(o) })),
      competing: v.rivals.map((o) => ({ apr: o.apr, title: title(o) })),
      rate,
      name: $("p2p-rate-label").textContent,
    });
    renderFee(v, title);
    // the most competitive first; the term where it is another one than the user's
    const other = (o) => (Math.abs(o.days - v.terms.days) < 0.01 ? "" : ` (${termText(o.days, o.offer.longLock)})`);
    const rivals = [...v.rivals].sort((a, b) => (short ? a.apr - b.apr : b.apr - a.apr)).map((o) => pct(o.apr) + other(o));
    $("p2p-rivals").textContent = rivals.length ? `${v.guided ? "Your guide, LP offers without a lock" : "Competes with you"}: ${rivals.join(", ")}` : "No competing orders right now";
    const note = rateNote(mkt, v.terms.days);
    $("p2p-rate-note").textContent = note ? ` · ${note}` : "";

    const part = smallest(v.spot, v.maxPart);
    const whole = !(part < v.amt);
    const partText = whole ? "all at once" : money(part, v.symbol);
    $("p2p-part-value").textContent = partText;
    $("p2p-part-input").setAttribute("aria-valuetext", partText);
    $("p2p-part-note").textContent = whole ? "One other user takes the whole amount." : `Several users can each take a part of ${money(part, v.symbol)}${v.maxPart < v.amt ? ` to ${money(v.maxPart, v.symbol)}` : " or more"}, until all is taken. Each part is a position of its own.`;

    $("p2p-expiry-value").textContent = openFor()[1];
    $("p2p-expiry-input").setAttribute("aria-valuetext", openFor()[1]);

    const res = orderResult({ side, apr: rate ?? 0, days: v.terms.days, feeBps: feeBps(), notional: Math.max(0, v.amt) });
    const signed = (x) => (x < 0 ? "−" : "+") + money(x, v.symbol);
    $("p2p-res-interest-label").textContent = `${short ? "Yield" : "Interest"} over ${T}`;
    $("p2p-res-interest").textContent = signed(res.interest);
    $("p2p-res-fee").textContent = signed(res.fee);
    $("p2p-res-total-label").textContent = res.total < 0 ? "You pay in total" : "You get in total";
    $("p2p-res-total").textContent = `${money(res.total, v.symbol)} · ${pct(Math.abs(res.apr))} APR`;

    const [tone, text] = message(v);
    const costs = mkt && rate !== null ? (short ? mkt.apr - rate : rate - mkt.apr) : 0;
    const costly = costs >= COSTLY ? ` ${short ? "You ask" : "You pay"} ${pct(costs)} a year ${short ? "less" : "more"} than the market rate.` : "";
    $("p2p-guidance").className = `roll-hint ${costly ? "warn" : tone}`;
    $("p2p-guidance").textContent = text + costly;
    $("p2p-take-box").hidden = !v.takeable.length;
    $("p2p-take-list").replaceChildren(...v.takeable.slice(0, TAKE_ROWS).map((o) => takeRow(o, v)));
  }

  const change = (again) => () => {
    if (again) suggestAgain();
    render();
  };
  if (!onTake) $("p2p-legend-take").hidden = true;
  if (openForSteps !== OPEN_FOR) {
    // an LP's order: no end, unless it is set
    $("p2p-expiry-input").max = $("p2p-expiry-input").value = String(openForSteps.length - 1);
    $("p2p-expiry-from").textContent = openForSteps[0][1];
    $("p2p-expiry-to").textContent = openForSteps.at(-1)[1];
  }
  $("p2p-rate-source").href = MARKET_SOURCE_URL;
  $("p2p-amt-input").oninput = change(false);
  $("p2p-spread-input").oninput = change(false);
  $("p2p-expiry-input").oninput = change(false);
  $("p2p-part-input").oninput = change(false);
  if ($("p2p-lp-link")) $("p2p-lp-link").href = RUN_LP_URL;
  $("p2p-term-select").onchange = $("p2p-lock-input").oninput = change(true);
  $("p2p-best-btn").onclick = () => {
    suggest();
    render();
  };
  $("p2p-fee-best-btn").onclick = () => {
    suggestOnlyFee();
    render();
  };
  const chooseFee = (part) => {
    share = part;
    ownFee = true;
    render();
  };
  $("p2p-fee-input").oninput = () => chooseFee(Number($("p2p-fee-input").value) / 100);
  $("p2p-fee-fair").onclick = () => {
    setFee(fairFeeBps(rate ?? 0, days()));
    chooseFee(share);
  };
  for (const btn of document.querySelectorAll("[data-p2p-side]")) {
    btn.onclick = () => {
      side = btn.getAttribute("data-p2p-side") === "long" ? "long" : "short";
      ownFee = false;
      suggest();
      render();
    };
  }

  return {
    /** Shows the form with this amount and side, and loads the market rates. */
    async open({ amount: amt, side: startSide }) {
      side = startSide === "long" ? "long" : "short";
      $("p2p-amt-input").value = amt;
      $("p2p-order-form").classList.remove("hidden");
      const id = ++opened;
      loading = true;
      ownFee = false;
      suggest();
      render();
      const use = (r) => {
        if (id !== opened) return;
        const first = !rates.today && r.today;
        rates = r;
        if (first) suggestAgain(); // only now there is a market rate; later it must not move by itself
        render();
      };
      try {
        use(await loadRates({ onToday: use }));
      } finally {
        if (id === opened) {
          loading = false;
          render();
        }
      }
    },
    close: () => $("p2p-order-form").classList.add("hidden"),
    isOpen,
    /** New offers, price or currency: show them, but never change the user's rate by itself. */
    refresh() {
      if (!isOpen()) return;
      if (rate === null && !own) suggest();
      render();
    },
    /** What to publish, or { error }. The order states the rate from the maker's side. */
    order() {
      const { currency, spot, maxPart } = market();
      if (!(amount() > 0)) return { error: "Enter a valid amount" };
      if (rate === null) return { error: "Set your rate first" };
      return {
        side,
        currency,
        notional: amount(),
        minNotional: smallest(spot, maxPart),
        spotPrice: spot,
        spreadBps: feeBps(),
        fundingRateBpsPerDay: aprToBpsPerDay(side === "short" ? rate : -rate) + 0,
        termSecs: days() * DAY,
        longLock: lockedTerms,
        expirySecs: openFor()[0],
      };
    },
  };
}
