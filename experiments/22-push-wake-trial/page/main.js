// The phone's side of the trial: subscribes with a push key of its own, hands the subscription to the test
// computer over Nostr (encrypted), and reports when each push came.
import { KIND_GIFT_WRAP, randomEvenKey, wrapGift } from "../../../mvp/web/src/nip17.js";
import { DEFAULT_RELAYS } from "../../../mvp/web/src/offerbook.js";

const TEST_COMPUTER = __TRIAL_PUBKEY__;
const LS = "push-trial";
const $ = (id) => document.getElementById(id);
const status = (text) => ($("status").textContent = text);
const saved = () => JSON.parse(localStorage.getItem(LS) || "null");

/** Resolves with the number of relays that took the message. */
async function tell(message) {
  const wrap = wrapGift(randomEvenKey(), TEST_COMPUTER, JSON.stringify(message));
  if (wrap.kind !== KIND_GIFT_WRAP) throw new Error("Unexpected event");
  const taken = await Promise.all(
    DEFAULT_RELAYS.map(
      (url) =>
        new Promise((resolve) => {
          let ws;
          const done = (ok) => (clearTimeout(timer), ws?.close(), resolve(ok));
          const timer = setTimeout(() => done(false), 8_000);
          try {
            ws = new WebSocket(url);
          } catch {
            return done(false);
          }
          ws.onopen = () => ws.send(JSON.stringify(["EVENT", wrap]));
          ws.onerror = () => done(false);
          ws.onmessage = (e) => {
            const m = JSON.parse(e.data);
            if (m[0] === "OK" && m[1] === wrap.id) done(m[2] === true);
          };
        })
    )
  );
  const count = taken.filter(Boolean).length;
  if (!count) throw new Error("No relay could be reached. Check your connection and try again.");
  return count;
}

function readLog() {
  return new Promise((resolve) => {
    const open = indexedDB.open("push-trial", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("log", { autoIncrement: true });
    open.onerror = () => resolve([]);
    open.onsuccess = () => {
      const all = open.result.transaction("log").objectStore("log").getAll();
      all.onsuccess = () => (open.result.close(), resolve(all.result));
      all.onerror = () => resolve([]);
    };
  });
}

let reported = "";
async function show() {
  const me = saved();
  $("setup").hidden = Boolean(me);
  $("stop").hidden = !me;
  const log = await readLog();
  if (log.length) {
    $("log").replaceChildren(
      ...log.map((l) => Object.assign(document.createElement("li"), { textContent: `${new Date(l.at).toLocaleTimeString()} ${l.kind === "tap" ? "tapped" : "notification"}` }))
    );
  }
  if (!me) return;
  // also tells the test computer when the phone has dropped the subscription by itself
  const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
  const state = `${log.length}:${Boolean(sub)}`;
  if (state === reported) return;
  try {
    await tell({ type: "push-trial-log", id: me.id, log, subscribed: Boolean(sub) });
    reported = state;
    status(sub ? "Test running. Lock the phone and put it away. Open this page again at the end." : "This phone has dropped the subscription. That is a result too: please pass it on.");
  } catch (err) {
    status(err.message);
  }
}

async function start() {
  const name = $("name").value.trim() || "phone";
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    const ios = /iPhone|iPad/.test(navigator.userAgent);
    throw new Error(ios ? "First add this page to your home screen: Share, then Add to Home Screen. Open it from there." : "This browser cannot receive notifications. On Android, use Chrome or Firefox.");
  }
  if ((await Notification.requestPermission()) !== "granted") throw new Error("Notifications are not allowed. Turn them on for this page in the phone's settings.");
  await registered; // says why when it failed
  const reg = await navigator.serviceWorker.ready;
  await (await reg.pushManager.getSubscription())?.unsubscribe(); // one of an earlier test has another key
  const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]);
  const applicationServerKey = new Uint8Array(await crypto.subtle.exportKey("raw", key.publicKey));
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey });
  const { d, x, y } = await crypto.subtle.exportKey("jwk", key.privateKey);
  const id = crypto.randomUUID();
  status("Passing the address to the test computer…");
  await tell({ type: "push-trial-start", id, name, endpoint: sub.endpoint, vapid: { d, x, y }, agent: navigator.userAgent });
  localStorage.setItem(LS, JSON.stringify({ id, name }));
  await show();
}

$("start").onclick = async () => {
  $("start").disabled = true;
  status("");
  try {
    await start();
  } catch (err) {
    status(err.message);
  } finally {
    $("start").disabled = false;
  }
};
$("stop").onclick = async () => {
  const me = saved();
  const sub = await (await navigator.serviceWorker.ready).pushManager.getSubscription();
  await sub?.unsubscribe();
  await tell({ type: "push-trial-stop", id: me.id, log: await readLog() }).catch(() => {});
  localStorage.removeItem(LS);
  indexedDB.deleteDatabase("push-trial");
  status("Stopped. This phone gets no more test notifications.");
  $("setup").hidden = false;
  $("stop").hidden = true;
};

const registered = "serviceWorker" in navigator ? navigator.serviceWorker.register("./sw.js") : Promise.resolve();
registered.then(show, (err) => status(err.message));
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && show());
setInterval(() => document.visibilityState === "visible" && show(), 5_000);
