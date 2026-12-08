// Automatic bug reports: errors the app hits are scrubbed of secrets, de-duplicated, rate limited
// and sent NIP-17 gift-wrapped to the maintainer's bug-report npub. A fresh throwaway key signs
// each report, so it is not linked to the user's wallet or Nostr identity.
import { sha256 } from "@noble/hashes/sha2.js";
import { hex } from "@scure/base";

export const BUG_REPORT_TAG = "p2pfiat-bug-report";
export const BUG_REPORT_VERSION = 1;
export const LOG_RING_SIZE = 50;
export const MAX_REPORTS_PER_HOUR = 10;
export const MAX_FIELD_CHARS = 2_000;
export const MAX_NOTE_CHARS = 1_000;
export const MAX_REPORT_BYTES = 16_000;

const enc = new TextEncoder();

/**
 * Remove secrets and shorten identifiers in free text. Drops anything that looks like an nsec, an
 * extended private key or a seed phrase; shortens long hex, Bitcoin/Ark addresses and npubs.
 */
export function scrubText(input, maxChars = MAX_FIELD_CHARS) {
  let s = String(input ?? "");
  s = s.replace(/\bnsec1[02-9ac-hj-np-z]{20,}\b/gi, "[nsec]");
  s = s.replace(/\b[xtyzuv]prv[1-9A-HJ-NP-Za-km-z]{50,}\b/g, "[xprv]");
  // 12+ short lowercase words in a row: treat as a possible seed phrase.
  s = s.replace(/\b(?:[a-z]{3,8}[ \t]+){11,}[a-z]{3,8}\b/g, "[words]");
  s = s.replace(/\b(npub1|bc1|tb1|bcrt1|ark1|tark1)([02-9ac-hj-np-z]{6})[02-9ac-hj-np-z]{14,}\b/gi, "$1$2…");
  s = s.replace(/\b([0-9a-f]{8})[0-9a-f]{24,}\b/gi, "$1…");
  if (s.length > maxChars) s = `${s.slice(0, maxChars)}…`;
  return s;
}

/** Stable id for "the same bug": message with numbers and ids masked, plus the first stack frame. */
export function bugFingerprint(kind, message, stack = "") {
  const norm = String(message || "")
    .replace(/[0-9a-f]{8,}…?/gi, "#")
    .replace(/\d+(\.\d+)?/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
  const frame =
    String(stack || "")
      .split("\n")
      .map((l) => l.trim())
      .find((l) => /^at |@/.test(l)) || "";
  const frameNorm = frame.replace(/\?[^:)]*/, "").replace(/:\d+:\d+\)?$/, "");
  return hex.encode(sha256(enc.encode(`${kind}|${norm}|${frameNorm}`))).slice(0, 16);
}

function errorParts(err) {
  if (err instanceof Error) return { message: err.message || String(err), stack: err.stack || "" };
  if (err && typeof err === "object" && "message" in err) {
    return { message: String(err.message), stack: String(err.stack || "") };
  }
  return { message: String(err ?? "unknown error"), stack: "" };
}

/**
 * Collects log lines and errors and decides which become reports. Sending is injected so this
 * runs the same in Node tests and in the browser.
 *
 * @param {{
 *   send: (report: object) => Promise<unknown>,
 *   isEnabled?: () => boolean,
 *   context?: () => object,
 *   now?: () => number,
 *   maxPerHour?: number,
 * }} opts
 */
export function createBugReporter({ send, isEnabled = () => true, context = () => ({}), now = () => Date.now(), maxPerHour = MAX_REPORTS_PER_HOUR }) {
  const ring = [];
  const sentFingerprints = new Set();
  const sentTimes = [];

  function log(level, ...parts) {
    const text = parts
      .map((p) => (p instanceof Error ? p.message : typeof p === "string" ? p : safeJson(p)))
      .join(" ");
    ring.push(`${new Date(now()).toISOString().slice(11, 19)} ${level} ${scrubText(text, 300)}`);
    if (ring.length > LOG_RING_SIZE) ring.splice(0, ring.length - LOG_RING_SIZE);
  }

  function underRateLimit() {
    const cutoff = now() - 3_600_000;
    while (sentTimes.length && sentTimes[0] < cutoff) sentTimes.shift();
    return sentTimes.length < maxPerHour;
  }

  function buildReport(kind, err, where, note) {
    const { message, stack } = errorParts(err);
    const report = {
      t: BUG_REPORT_TAG,
      v: BUG_REPORT_VERSION,
      kind,
      where: scrubText(where || "", 120),
      message: scrubText(message, 500),
      stack: scrubText(stack, MAX_FIELD_CHARS),
      fp: bugFingerprint(kind, message, stack),
      at: Math.floor(now() / 1000),
      ...sanitizeContext(context()),
      logs: ring.slice(),
    };
    if (note) report.note = scrubText(note, MAX_NOTE_CHARS);
    return fitReport(report);
  }

  /** Report an error automatically. Returns the report if it was sent, else null. */
  async function capture(kind, err, where = "") {
    log("error", `[${kind}${where ? ` ${where}` : ""}]`, errorParts(err).message);
    if (!isEnabled()) return null;
    const report = buildReport(kind, err, where);
    if (sentFingerprints.has(report.fp) || !underRateLimit()) return null;
    sentFingerprints.add(report.fp);
    sentTimes.push(now());
    try {
      await send(report);
      return report;
    } catch {
      sentFingerprints.delete(report.fp);
      return null;
    }
  }

  /** A report the user writes with the "Report a bug" button: always sent, no de-duplication. */
  async function reportManual(note) {
    const report = buildReport("manual", new Error("User report"), "report-button", note);
    await send(report);
    return report;
  }

  return { log, capture, reportManual, logs: () => ring.slice() };
}

function safeJson(v) {
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

function sanitizeContext(ctx) {
  const out = {};
  for (const key of ["build", "network", "view", "ua"]) {
    if (ctx?.[key] !== undefined && ctx[key] !== null) out[key] = scrubText(ctx[key], 200);
  }
  return out;
}

/** Drop the oldest log lines, then shorten the stack, until the JSON fits in MAX_REPORT_BYTES. */
export function fitReport(report) {
  const r = { ...report, logs: [...(report.logs || [])] };
  const size = () => enc.encode(JSON.stringify(r)).length;
  while (size() > MAX_REPORT_BYTES && r.logs.length > 0) r.logs.shift();
  if (size() > MAX_REPORT_BYTES) r.stack = String(r.stack || "").slice(0, 500);
  return r;
}

/** Send one report gift-wrapped to `recipientPubHex`, signed by a fresh throwaway key. */
export async function sendBugReportNostr(report, recipientPubHex, relays, { wrapGift, randomEvenKey, publish }) {
  if (!/^[0-9a-f]{64}$/.test(String(recipientPubHex || ""))) throw new Error("No bug-report npub configured");
  const wrap = wrapGift(randomEvenKey(), recipientPubHex, JSON.stringify(report));
  const res = await publish(wrap, relays);
  if (!res || res.accepted === 0) throw new Error("No relay accepted the bug report");
  return res;
}
