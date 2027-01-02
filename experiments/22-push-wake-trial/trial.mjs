// The test computer: waits for phones that start the test, sends each its pushes on time, and keeps what
// came back. State is outside the repository, so it goes on after a restart.
//   node trial.mjs key      makes the key if needed and prints its public part
//   node trial.mjs run      waits for phones and sends; leave it running
//   node trial.mjs report   what arrived, and how fast
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { KIND_GIFT_WRAP, randomEvenKey, unwrapGift } from "../../mvp/web/src/nip17.js";
import { DEFAULT_RELAYS } from "../../mvp/web/src/offerbook.js";
import { pushUrl, sendPush } from "./push.mjs";

/** Minutes after the start. A phone goes to sleep more deeply with time. */
export const PLAN_MINUTES = [0.25, 5, 20, 60, 120];
const TTL_SECS = 3_600; // longer than the 10 minutes of the design, to see late ones too
const MAX_PHONES = 10;
const DIR = process.env.PUSH_TRIAL_DIR || path.join(os.homedir(), ".p2pfiat-push-trial");
const KEY_FILE = path.join(DIR, "key.json");
const STATE_FILE = path.join(DIR, "state.json");

const read = (file, other) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : other);
function write(file, value) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(value, null, 1), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}
function loadKey() {
  let key = read(KEY_FILE);
  if (!key) {
    const { privBytes, pubHex } = randomEvenKey();
    write(KEY_FILE, (key = { privHex: Buffer.from(privBytes).toString("hex"), pubHex }));
  }
  return key;
}

/** Applies a message of a phone to `phones`; true when something changed. */
export function takeMessage(phones, msg, now = Date.now()) {
  const id = String(msg?.id || "");
  if (!/^[0-9a-f-]{36}$/.test(id)) return false;
  const phone = phones[id];
  if (msg.type === "push-trial-start") {
    if (phone || Object.keys(phones).length >= MAX_PHONES) return false;
    pushUrl(msg.endpoint);
    const { d, x, y } = msg.vapid || {};
    phones[id] = { name: String(msg.name || "phone").slice(0, 30), agent: String(msg.agent || "").slice(0, 300), endpoint: msg.endpoint, vapid: { d, x, y }, startedAt: now, sent: [], log: [] };
    return true;
  }
  if (!phone) return false;
  if (msg.type !== "push-trial-log" && msg.type !== "push-trial-stop") return false;
  const log = (Array.isArray(msg.log) ? msg.log : []).slice(0, 200).map((l) => ({ kind: l?.kind === "tap" ? "tap" : "push", at: Number(l?.at) || 0 }));
  if (log.length > phone.log.length) phone.log = log; // relays may pass an older one later
  if (msg.type === "push-trial-stop") phone.stopped = true;
  if (msg.subscribed === false) phone.dropped = true;
  return true;
}

/** The index of the push that is due, or -1. After a pause of this computer old ones are not sent in a row. */
export function duePush(phone, now = Date.now()) {
  if (phone.stopped || phone.gone) return -1;
  const due = PLAN_MINUTES.findLastIndex((m) => now >= phone.startedAt + m * 60_000);
  return due >= 0 && !phone.sent.some((s) => s.plan >= due) ? due : -1;
}

/** Couples arrivals to what was sent: the earliest arrival after each, before the next one was sent. */
export function arrivals(phone) {
  const pushes = phone.log.filter((l) => l.kind === "push").map((l) => l.at).sort((a, b) => a - b);
  return phone.sent.map((s, i) => {
    const next = phone.sent[i + 1]?.at ?? Infinity;
    // the clocks of phone and computer differ a little
    const at = pushes.find((t) => t >= s.at - 3_000 && t < next - 3_000);
    return { ...s, secs: at === undefined ? null : Math.max(0, Math.round((at - s.at) / 1000)) };
  });
}

function report(phones) {
  if (!Object.keys(phones).length) return "No phone has started the test yet.";
  return Object.values(phones)
    .map((p) => {
      const lines = arrivals(p).map((a) => {
        const what = a.status !== 201 ? `refused (${a.status} ${a.text || ""})` : a.secs === null ? "no arrival reported" : `arrived after ${a.secs} s`;
        return `  ${new Date(a.at).toLocaleTimeString()}  planned at ${PLAN_MINUTES[a.plan]} min: ${what}`;
      });
      const left = PLAN_MINUTES.length - 1 - (p.sent.at(-1)?.plan ?? -1);
      const notes = [p.dropped && "the phone dropped the subscription", p.gone && "the push service no longer knows this phone", p.stopped && "stopped on the phone", !p.stopped && !p.gone && left > 0 && `${left} still to send`];
      return [`${p.name} (${new URL(p.endpoint).hostname})`, ...lines, `  ${p.log.filter((l) => l.kind === "tap").length} tapped${notes.filter(Boolean).map((n) => `; ${n}`).join("")}`].join("\n");
    })
    .join("\n\n");
}

async function run() {
  const key = loadKey();
  const phones = read(STATE_FILE, {});
  const seen = new Set();
  const save = () => write(STATE_FILE, phones);
  const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);

  const listen = (url) => {
    const again = () => setTimeout(() => listen(url), 15_000);
    let ws;
    try {
      ws = new WebSocket(url);
    } catch {
      return again();
    }
    ws.onopen = () => ws.send(JSON.stringify(["REQ", "trial", { kinds: [KIND_GIFT_WRAP], "#p": [key.pubHex], limit: 200 }]));
    ws.onclose = again; // also after an error
    ws.onerror = () => {};
    ws.onmessage = (e) => {
      try {
        const [type, , event] = JSON.parse(e.data);
        if (type !== "EVENT" || seen.has(event.id)) return;
        seen.add(event.id);
        const msg = JSON.parse(unwrapGift(key, event).content);
        if (!takeMessage(phones, msg)) return;
        save();
        log(`${phones[msg.id].name}: ${msg.type.replace("push-trial-", "")}, ${phones[msg.id].log.length} noted`);
      } catch (err) {
        log("Ignored a message:", err.message);
      }
    };
  };
  DEFAULT_RELAYS.forEach(listen);
  log(`Waiting for phones as ${key.pubHex}`);

  for (;;) {
    for (const phone of Object.values(phones)) {
      const plan = duePush(phone);
      if (plan < 0) continue;
      const at = Date.now();
      const r = await sendPush(phone, { ttlSecs: TTL_SECS }).catch((err) => ({ status: 0, text: err.message }));
      phone.sent.push({ plan, at, ...r });
      if (r.status === 404 || r.status === 410) phone.gone = true;
      save();
      log(`${phone.name}: push of ${PLAN_MINUTES[plan]} min sent, answer ${r.status} ${r.text}`);
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) {
  const what = process.argv[2];
  if (what === "key") console.log(loadKey().pubHex);
  else if (what === "report") console.log(report(read(STATE_FILE, {})));
  else if (what === "run") await run();
  else console.log("Usage: node trial.mjs key | run | report");
}
