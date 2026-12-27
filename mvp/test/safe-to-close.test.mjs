/**
 * "You can close the app now": an LP reports, before its reply, that it finishes the transaction on
 * its own. Only a sender that asked hears it, and only the peer that was asked can say it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomEvenKey } from "../src/crypto.mjs";
import { Nip17Peer as LpPeer } from "../src/nip17.mjs";
import { Nip17Peer as WebPeer, wrapGift } from "../web/src/nip17.js";
import { SAFE_BUT_WAITING_TEXT, SAFE_TO_CLOSE_TEXT, stepShown } from "../web/src/confirming.js";

const frame = (wrap) => JSON.stringify(["EVENT", "s", wrap]);

/** A wallet peer and an LP peer that hand their gift wraps to each other (no relays). */
function pair(onRequest) {
  const lpKey = randomEvenKey();
  const userKey = randomEvenKey();
  const lp = new LpPeer(lpKey, [], { onRequest });
  const user = new WebPeer(userKey, []);
  const toUser = [];
  const asked = [];
  lp.sendWrapped = async (_to, content) => {
    toUser.push(JSON.parse(content));
    await user._handleMessage(frame(wrapGift(lpKey, userKey.pubHex, content)));
    return "id";
  };
  user._openCount = () => 1;
  user._sendWrappedDetailed = (_to, content) => {
    asked.push(JSON.parse(content));
    lp._handleMessage(frame(wrapGift(userKey, lpKey.pubHex, content)));
    return { wrapId: `w${asked.length}`, sentRelays: [], sentSeqs: new Map(), sentAt: Date.now() };
  };
  return { lpKey, userKey, user, toUser, asked };
}

test("progress reaches the sender that asked for it, before the reply", async () => {
  const { user, lpKey, asked } = pair(async (_method, _params, _sender, { progress }) => {
    progress("committed");
    await new Promise((r) => setTimeout(r, 10));
    return { done: true };
  });
  const events = [];
  const reply = await user.request(lpKey.pubHex, "close/finalize", {}, 5_000, { onProgress: (stage) => events.push(stage) });
  events.push("reply");
  assert.deepEqual(events, ["committed", "reply"]);
  assert.deepEqual(reply, { done: true });
  assert.equal(asked[0].progress, true);
  assert.equal(user.progressListeners.size, 0);
});

test("a sender that did not ask gets the reply only", async () => {
  let given = "unset";
  const { user, lpKey, toUser, asked } = pair(async (_method, _params, _sender, { progress }) => {
    given = progress;
    return {};
  });
  await user.request(lpKey.pubHex, "health", {}, 5_000);
  assert.equal(given, null);
  assert.equal("progress" in asked[0], false);
  assert.deepEqual(toUser.map((m) => m.type), ["p2pfiat-rpc-res"]);
});

test("progress from another key is ignored", async () => {
  const intruder = randomEvenKey();
  let release;
  const { user, lpKey, userKey, asked } = pair(() => new Promise((r) => (release = r)));
  const events = [];
  const reply = user.request(lpKey.pubHex, "close/finalize", {}, 5_000, { onProgress: (stage) => events.push(stage) });
  await new Promise((r) => setTimeout(r, 10));
  const fake = JSON.stringify({ type: "p2pfiat-rpc-progress", reqId: asked[0].reqId, stage: "committed" });
  await user._handleMessage(frame(wrapGift(intruder, userKey.pubHex, fake)));
  assert.deepEqual(events, []);
  release({});
  await reply;
});

test("with another transaction waiting the app is not said to be free to close", () => {
  const step = `${SAFE_TO_CLOSE_TEXT} More.`;
  assert.equal(stepShown(step, 0), step);
  assert.equal(stepShown(step, 1), `${SAFE_BUT_WAITING_TEXT} More.`);
  assert.equal(stepShown("Signing the roll…", 1), "Signing the roll…");
});
