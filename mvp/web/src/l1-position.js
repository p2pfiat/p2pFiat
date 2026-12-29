// An open position whose contract coin is on Bitcoin (unrolled by this app, the other side, or a
// watchtower): who can close it, and from when. Pure and DOM-free so it can be unit-tested in Node.
import { accrualEnd } from "./dispute-manifest.js";
import { csvMaturityStatus } from "./l1-exit.js";
import { lockedUntil } from "./long-lock.js";

/** Send a closing transaction that waits for a block again after this long. */
export const RESEND_CLOSE_MS = 5 * 60_000;

/**
 * When this user can close `pos`, from `csv`: the app's csvMaturityStatus() for the wait before the
 * user settles alone. Together with the other side only the contract's own exit delay counts, also
 * for a long whose own wait is longer (v9).
 *  - `stage`: "closing" (sent, no block yet), "checking", "unconfirmed", "locked", "waiting", "open"
 *  - `togetherAt`, `aloneAt`: unix seconds, null while unknown. Bitcoin counts the delay on the median
 *    time of its last blocks, about an hour behind on mainnet: these are when a clock on the wall says so
 *  - `together`, `alone`: whether that is possible now
 */
export function l1CloseTimes(pos, csv, nowSecs = Math.floor(Date.now() / 1000)) {
  const none = { togetherAt: null, aloneAt: null, together: false, alone: false };
  if (pos?.disputeBroadcastTxid) return { stage: "closing", ...none };
  if (!csv) return { stage: "checking", ...none };
  if (csv.stage === "unconfirmed") return { stage: "unconfirmed", ...none };
  const shared = csvMaturityStatus({
    confirmed: true,
    blockTime: csv.blockTime,
    tipMedianTime: csv.tipMedianTime,
    exitDelaySecs: Number(pos?.exitDelaySecs || 512),
  });
  const lock = lockedUntil(pos?.disputeManifest, pos?.userPubHex, nowSecs);
  const together = !lock && shared.ready;
  return {
    stage: lock ? "locked" : together ? "open" : "waiting",
    togetherAt: Math.max(lock, nowSecs + shared.remainingSecs),
    aloneAt: Math.max(lock, nowSecs + csv.remainingSecs),
    together,
    alone: !lock && csv.ready,
  };
}

/** The same in words, for the card of the position. `fmt` writes a time given in ms. */
export function l1PositionText(pos, times, { nowSecs = Math.floor(Date.now() / 1000), fmt } = {}) {
  if (times.stage === "closing") return "The closing transaction is sent and waits for a Bitcoin block.";
  if (times.stage === "unconfirmed") return "This contract is on its way to Bitcoin and waits for a block. It stays open.";
  const long = pos?.side === "long";
  const parts = ["This contract is on Bitcoin now. It stays open, but cannot be rolled or renewed."];
  // an hour or less apart is one time to a reader
  const later = times.aloneAt - times.togetherAt > 3_600 ? fmt(times.aloneAt * 1000) : "";
  if (times.stage === "locked" || times.stage === "waiting") {
    parts.push(
      `${times.stage === "locked" ? "This long is locked: you" : "You"} can close it from ${fmt(times.togetherAt * 1000)}` +
        (later ? `, or from ${later} if the other side does not cooperate.` : ".")
    );
  } else if (times.stage === "open") {
    parts.push(
      times.alone || !later
        ? "You can close it now."
        : `You can close it now if the other side cooperates, else from ${later}.`
    );
  }
  if (nowSecs >= accrualEnd(pos?.disputeManifest)) {
    parts.push(`The term is over: ${long ? "you pay" : "it earns"} no more interest.`);
  }
  return parts.join(" ");
}

/** The text on the close button of an onchain position. */
export function l1CloseLabel(times, fmt) {
  switch (times.stage) {
    case "closing":
      return "⏳ Closing…";
    case "open":
      return "Close at Spot";
    case "locked":
      return `Locked until ${fmt(times.togetherAt * 1000)}`;
    case "waiting":
      return `Close at Spot from ${fmt(times.togetherAt * 1000)}`;
    default:
      return "⏳ Waiting for a Bitcoin block…";
  }
}
