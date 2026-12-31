/**
 * A restarted LP must not answer the old requests relays have stored (`src/nip17.mjs`, and the
 * browser twin): on 2026-11-29 that were 5,508 requests at once, and LP-Home hung on them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as node from "../src/nip17.mjs";
import { isOpenOutcomeUnknown } from "../web/src/open-recovery.js";
import * as web from "../web/src/nip17.js";
import { randomEvenKey } from "../src/crypto.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A gift wrap as it would have been made `agoSecs` ago. */
function wrapAt(mod, from, to, body, agoSecs) {
  const real = Date.now;
  Date.now = () => real() - agoSecs * 1000;
  try {
    return mod.wrapGift(from, to.pubHex, JSON.stringify(body));
  } finally {
    Date.now = real;
  }
}

for (const [name, mod] of [["node", node], ["web", web]]) {
  test(`${name}: old requests are ignored, recent ones and replies are handled`, async () => {
    const [me, peer] = [randomEvenKey(), randomEvenKey()];
    const asked = [];
    const p = new mod.Nip17Peer(me, [], {
      onRequest: async (method) => {
        asked.push(method);
        return {};
      },
    });
    let replies = 0;
    p.sendWrapped = async () => void replies++;
    const send = (body, ago) => p._handleMessage(JSON.stringify(["EVENT", "s", wrapAt(mod, peer, me, body, ago)]));
    const request = (method) => ({ type: "p2pfiat-rpc-req", reqId: "r1", method, params: {} });

    await send(request("now"), 0);
    await send(request("slow"), mod.MAX_REQUEST_AGE_SECS - 10);
    for (const ago of [mod.MAX_REQUEST_AGE_SECS + 10, 3_600, 170_000]) await send(request("old"), ago);
    assert.deepEqual(asked, ["now", "slow"]);
    assert.equal(replies, 2);

    // a clock a little ahead is fine
    await send(request("ahead"), -30);
    assert.deepEqual(asked.at(-1), "ahead");

    // a reply this peer is waiting for is taken whatever its age
    const got = new Promise((resolve, reject) =>
      p.pendingReqs.set("r9", { resolve, reject, timer: setTimeout(() => {}, 0), expectedPeer: peer.pubHex })
    );
    await send({ type: "p2pfiat-rpc-res", reqId: "r9", ok: true, result: "late" }, 1_000);
    assert.equal(await got, "late");
  });

  test(`${name}: a request that is sent again while it runs gets the same answer, and runs once`, async () => {
    // live 2026-12-30: an open between two users took 7 seconds, its repeat was refused as unknown,
    // and the taker read that it had failed while the contract was opened
    const [me, peer, stranger] = [randomEvenKey(), randomEvenKey(), randomEvenKey()];
    const pending = new Set(["p1"]);
    const p = new mod.Nip17Peer(me, [], {
      onRequest: async (_method, { id }) => {
        if (!pending.delete(id)) throw new Error("Unknown pending P2P open");
        await sleep(40);
        return { opened: id };
      },
    });
    const replies = [];
    p.sendWrapped = async (to, text) => void replies.push([to, JSON.parse(text)]);
    p._openCount = () => 1;
    const body = { type: "p2pfiat-rpc-req", reqId: "r1", method: "open/finalize", params: { id: "p1" } };
    const send = (from, b = body) => p._handleMessage(JSON.stringify(["EVENT", "s", mod.wrapGift(from, me.pubHex, JSON.stringify(b))]));
    await Promise.all([send(peer), sleep(10).then(() => send(peer))]);
    await send(peer); // and once more when it is done
    assert.equal(replies.length, 3);
    for (const [to, r] of replies) assert.deepEqual([to, r.ok, r.result], [peer.pubHex, true, { opened: "p1" }]);
    // another request, or the same id from somebody else, runs for itself
    await send(peer, { ...body, reqId: "r2" });
    await send(stranger);
    assert.deepEqual(replies.slice(3).map(([to, r]) => [to, r.ok]), [[peer.pubHex, false], [stranger.pubHex, false]]);
  });

  test(`${name}: relays are asked for few stored messages`, async () => {
    const reqs = [];
    const real = globalThis.WebSocket;
    globalThis.WebSocket = class {
      constructor() {
        this.readyState = 0;
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.();
        }, 1);
      }
      send(raw) {
        reqs.push(JSON.parse(raw));
      }
      close() {
        this.readyState = 3;
      }
    };
    const p = new mod.Nip17Peer(randomEvenKey(), ["wss://one"]);
    try {
      await p.connect(500);
      await sleep(5);
      assert.equal(reqs[0][0], "REQ");
      assert.equal(reqs[0][2].limit, mod.STORED_WRAPS_LIMIT);
      assert.ok(reqs[0][2].limit <= 100);
      assert.ok(Date.now() / 1000 - reqs[0][2].since > 172_000, "live messages may carry a randomized old time");
    } finally {
      p.close();
      globalThis.WebSocket = real;
    }
  });
}

/** A peer that asks `method`, and a way to let the other user's app answer it. */
function asker(method, timeoutMs) {
  const [me, peer] = [randomEvenKey(), randomEvenKey()];
  const p = new web.Nip17Peer(me, []);
  let reqId = "";
  p._sendWrappedDetailed = (_to, payload) => {
    reqId = (typeof payload === "string" ? JSON.parse(payload) : payload).reqId;
    return { wrapId: "w", sentAt: Date.now(), sentRelays: [], sentSeqs: new Map() };
  };
  p.ensureConnected = async () => 1;
  p._openCount = () => 1;
  p.otherCopyMs = 400;
  const reply = p.request(peer.pubHex, method, {}, timeoutMs, { retryDelaysMs: [] });
  reply.catch(() => {});
  const answer = async (body) => {
    await sleep(5);
    const res = JSON.stringify({ type: "p2pfiat-rpc-res", reqId, ...body });
    await p._handleMessage(JSON.stringify(["EVENT", "s", web.wrapGift(peer, me.pubHex, res)]));
  };
  return { reply, answer };
}
const refuse = (error) => ({ ok: false, error });

test("an app that is open twice: the copy without the order does not speak for the one that has it", async () => {
  // live 2026-12-30: "No active P2P order" of one copy came first, and the Open button stayed off
  for (const [method, error] of [
    ["health", "No active P2P order"],
    ["open/propose", "Unknown or expired P2P quoteId"],
    ["open/finalize", "Unknown pending P2P open"],
    ["close/propose", "Unknown positionId"],
    ["close/finalize", "Signed close transaction does not match proposed transaction"],
  ]) {
    const a = asker(method, 2_000);
    await a.answer(refuse(error));
    await a.answer(refuse(error));
    await a.answer({ ok: true, result: method });
    assert.equal(await a.reply, method);
  }
});

test("without another copy the refusal stands soon, but at a finalize nobody knows", async () => {
  const soon = asker("health", 60_000);
  const t0 = Date.now();
  await soon.answer(refuse("No active P2P order"));
  await assert.rejects(soon.reply, /No active P2P order/);
  assert.ok(Date.now() - t0 >= 390 && Date.now() - t0 < 5_000);
  assert.ok(web.OTHER_COPY_MS >= 10_000 && web.OTHER_COPY_MS < 25_000, "long enough to look up a coin, shorter than a request");

  const late = asker("open/finalize", 300);
  await late.answer(refuse("Unknown pending P2P open"));
  // live 2026-12-31: Arkade took 40 s, and the refusal of the other copy was shown while the open succeeded
  await assert.rejects(late.reply, (err) => /Unknown pending P2P open/.test(err.message) && isOpenOutcomeUnknown(err));

  // any other refusal is one at once, also after the copy without the order
  const real = asker("quote", 60_000);
  const t1 = Date.now();
  await real.answer(refuse("No active P2P order"));
  await real.answer(refuse("P2P quote expired"));
  await assert.rejects(real.reply, /P2P quote expired/);
  assert.ok(Date.now() - t1 < 1_500);
});
