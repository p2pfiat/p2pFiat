// node --test trial.test.mjs     (LIVE=1 also sends real pushes through Mozilla's push service)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { webcrypto as crypto, randomUUID } from "node:crypto";
import { pushRequest, pushUrl, sendPush } from "./push.mjs";
import { PLAN_MINUTES, arrivals, duePush, takeMessage } from "./trial.mjs";

async function vapidKey() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const { d, x, y } = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return { pair, vapid: { d, x, y }, raw: Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("base64url") };
}
const endpoint = "https://fcm.googleapis.com/fcm/send/abc";

test("only known push services are called", () => {
  for (const ok of [endpoint, "https://web.push.apple.com/Qx", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-db5p.notify.windows.com/w/?token=x"]) assert.ok(pushUrl(ok));
  for (const bad of ["http://fcm.googleapis.com/x", "https://fcm.googleapis.com.evil.com/x", "https://evil.com/fcm.googleapis.com", "https://fcm.googleapis.com:8443/x", "https://a@fcm.googleapis.com/x", "https://127.0.0.1/x", "https://a.b.notify.windows.com/x", "file:///etc/passwd", ""]) {
    assert.throws(() => pushUrl(bad), undefined, bad);
  }
});

test("an empty push is signed with the phone's own key", async () => {
  const { pair, vapid, raw } = await vapidKey();
  const { url, init } = await pushRequest({ endpoint, vapid }, { ttlSecs: 600, nowSecs: 1_000 });
  assert.equal(url, endpoint);
  assert.equal(init.body, undefined);
  assert.equal(init.redirect, "error");
  assert.deepEqual([init.headers.TTL, init.headers.Urgency], ["600", "high"]);
  const [, t, k] = init.headers.Authorization.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.equal(k, raw);
  const [head, body, sig] = t.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(body, "base64url")), { aud: "https://fcm.googleapis.com", exp: 4_600, sub: "https://p2pfiat.github.io" });
  assert.ok(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, pair.publicKey, Buffer.from(sig, "base64url"), Buffer.from(`${head}.${body}`)));
});

test("a phone starts once, and gets each push once", () => {
  const phones = {};
  const id = randomUUID();
  const start = { type: "push-trial-start", id, name: "iPhone", endpoint, vapid: {} };
  assert.equal(takeMessage(phones, { ...start, id: "../x" }), false);
  assert.throws(() => takeMessage(phones, { ...start, endpoint: "https://evil.com/" }));
  assert.equal(takeMessage(phones, start, 0), true);
  assert.equal(takeMessage(phones, start, 9), false, "relays pass the same message more than once");
  const phone = phones[id];
  assert.equal(duePush(phone, 0), -1);
  assert.equal(duePush(phone, 20_000), 0);
  phone.sent.push({ plan: 0, at: 20_000, status: 201 });
  assert.equal(duePush(phone, 30_000), -1);
  assert.equal(duePush(phone, 21 * 60_000), 2, "one that was missed is not sent later");
  phone.sent.push({ plan: 2, at: 21 * 60_000, status: 201 });
  assert.equal(duePush(phone, 22 * 60_000), -1);
  takeMessage(phones, { type: "push-trial-log", id, log: [{ kind: "push", at: 22_000 }, { kind: "tap", at: 25_000 }] });
  takeMessage(phones, { type: "push-trial-log", id, log: [] });
  assert.deepEqual(arrivals(phone).map((a) => a.secs), [2, null]);
  takeMessage(phones, { type: "push-trial-stop", id, log: [] });
  assert.equal(duePush(phone, 1e12), -1);
  assert.equal(PLAN_MINUTES.length, 5);
});

test("the service worker always shows a notification, also when it cannot note the time", async () => {
  for (const broken of [false, true]) {
    const on = {};
    const shown = [];
    const notes = [];
    const indexedDB = {
      open() {
        const req = {};
        setTimeout(() => {
          if (broken) return req.onerror();
          const tx = { objectStore: () => ({ add: (v) => (notes.push(v), setTimeout(() => tx.oncomplete())) }) };
          req.result = { transaction: () => tx, close() {} };
          req.onsuccess();
        });
        return req;
      },
    };
    const opened = [];
    const self = {
      addEventListener: (name, f) => (on[name] = f),
      registration: { showNotification: async (...a) => void shown.push(a) },
      clients: { matchAll: async () => [], openWindow: async (u) => void opened.push(u) },
    };
    vm.runInNewContext(fs.readFileSync(new URL("./page/public/sw.js", import.meta.url), "utf8"), { self, indexedDB, setTimeout });
    let wait;
    on.push({ data: null, waitUntil: (p) => (wait = p) });
    await wait;
    assert.equal(shown.length, 1);
    assert.equal(notes.length, broken ? 0 : 1);
    on.notificationclick({ notification: { close() {} }, waitUntil: (p) => (wait = p) });
    await wait;
    assert.deepEqual(opened, ["./"]);
    assert.equal(on.fetch, undefined, "it never serves a page");
  }
});

test("a real push service accepts it and delivers it empty", { skip: !process.env.LIVE, timeout: 45_000 }, async () => {
  const { vapid, raw } = await vapidKey();
  const other = await vapidKey();
  const ws = new WebSocket("wss://push.services.mozilla.com/");
  const inbox = [];
  const waiting = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    const i = waiting.findIndex((w) => w.type === m.messageType);
    if (i >= 0) waiting.splice(i, 1)[0].resolve(m);
    else inbox.push(m);
  };
  const next = (type) => {
    const i = inbox.findIndex((m) => m.messageType === type);
    return i >= 0 ? Promise.resolve(inbox.splice(i, 1)[0]) : new Promise((resolve) => waiting.push({ type, resolve }));
  };
  await new Promise((resolve, reject) => ((ws.onopen = resolve), (ws.onerror = () => reject(new Error("no connection")))));
  try {
    ws.send(JSON.stringify({ messageType: "hello", use_webpush: true, uaid: "", broadcasts: {} }));
    await next("hello");
    ws.send(JSON.stringify({ messageType: "register", channelID: randomUUID(), key: raw }));
    const { pushEndpoint } = await next("register");
    const sent = Date.now();
    assert.equal((await sendPush({ endpoint: pushEndpoint, vapid }, { ttlSecs: 60 })).status, 201);
    const got = await next("notification");
    assert.ok(!got.data);
    console.log(`delivered in ${Date.now() - sent} ms`);
    assert.ok((await sendPush({ endpoint: pushEndpoint, vapid: other.vapid }, { ttlSecs: 60 })).status >= 400, "another key cannot wake this device");
  } finally {
    ws.close();
  }
});
