/**
 * Contact inbox for extension logins: derivation, announcement, sender verification and the
 * gift wrap round trip (`mvp/web/src/contacts.js`, `nostr-account.js`).
 */
import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex } from "@scure/base";
import { computeEventId } from "../web/src/offerbook.js";
import { wrapGift, unwrapGift } from "../web/src/nip17.js";
import {
  parseNostrSecretKey,
  deriveContactInboxKeyFromSeed,
  deriveRpcTransportKeyFromSeed,
} from "../web/src/nostr-account.js";
import {
  buildContactInboxAnnouncement,
  parseContactInboxAnnouncement,
  verifyContactSender,
  resolveContactInbox,
  sendContactMessage,
  contactSenderKey,
  contactReceiveKeys,
  ensureContactInboxAnnounced,
  clearContactInboxCache,
  buildContactPayRequestPayload,
  parseContactMessage,
} from "../web/src/contacts.js";

const key = (b) => parseNostrSecretKey(hex.encode(new Uint8Array(32).fill(b)));
function sign(unsigned, privHex) {
  const id = computeEventId(unsigned);
  return { ...unsigned, id, sig: hex.encode(schnorr.sign(hex.decode(id), hex.decode(privHex))) };
}
const SEED = "11".repeat(32);

function nip07Identity(npubKey) {
  return {
    mode: "nip07",
    pubHex: npubKey.pubHex,
    rpcKey: parseNostrSecretKey(deriveRpcTransportKeyFromSeed(SEED)),
    inboxKey: parseNostrSecretKey(deriveContactInboxKeyFromSeed(SEED)),
  };
}
const fetchFrom = (map, answered = 1) => async (npub) => ({ inbox: map[npub] || "", createdAt: 1, answered });

describe("contact inbox", () => {
  beforeEach(() => clearContactInboxCache());

  it("derives a deterministic inbox key, apart from the RPC key and the seed", () => {
    const a = deriveContactInboxKeyFromSeed(SEED);
    assert.equal(a, deriveContactInboxKeyFromSeed(SEED));
    assert.notEqual(a, deriveRpcTransportKeyFromSeed(SEED));
    assert.notEqual(a, SEED);
    assert.notEqual(a, deriveContactInboxKeyFromSeed("22".repeat(32)));
  });

  it("accepts only a signed announcement by the expected author", () => {
    const npub = key(3);
    const inbox = key(4).pubHex;
    const ev = sign(buildContactInboxAnnouncement(npub.pubHex, inbox, 100), npub.privHex);
    assert.equal(parseContactInboxAnnouncement(ev, npub.pubHex), inbox);
    assert.equal(parseContactInboxAnnouncement(ev, key(5).pubHex), "");
    assert.equal(parseContactInboxAnnouncement({ ...ev, content: JSON.stringify({ v: 1, inbox: key(6).pubHex }) }), "");
    const forged = sign({ ...buildContactInboxAnnouncement(npub.pubHex, inbox, 100), pubkey: key(7).pubHex }, key(7).privHex);
    assert.equal(parseContactInboxAnnouncement(forged, npub.pubHex), "");
    const wrongD = sign({ ...buildContactInboxAnnouncement(npub.pubHex, inbox, 100), tags: [["d", "other"]] }, npub.privHex);
    assert.equal(parseContactInboxAnnouncement(wrongD, npub.pubHex), "");
  });

  it("maps a sender inbox to its npub only when the npub announced that inbox", async () => {
    const alice = key(8);
    const aliceInbox = key(9).pubHex;
    const fetchFn = fetchFrom({ [alice.pubHex]: aliceInbox });
    assert.equal(await verifyContactSender(aliceInbox, alice.pubHex, [], { fetchFn }), alice.pubHex);
    clearContactInboxCache();
    // Mallory's inbox claims to be Alice: dropped.
    assert.equal(await verifyContactSender(key(10).pubHex, alice.pubHex, [], { fetchFn }), "");
    // No claim: the sender key is the npub (nsec login).
    assert.equal(await verifyContactSender(alice.pubHex, "", [], { fetchFn }), alice.pubHex);
  });

  it("wraps to the announced inbox, else to the npub", async () => {
    const bob = key(11);
    const bobInbox = key(12).pubHex;
    assert.equal(await resolveContactInbox(bob.pubHex, [], { fetchFn: fetchFrom({ [bob.pubHex]: bobInbox }) }), bobInbox);
    clearContactInboxCache();
    assert.equal(await resolveContactInbox(bob.pubHex, [], { fetchFn: fetchFrom({}) }), bob.pubHex);
  });

  it("sends from the inbox with `from` for an extension login, and from the npub for an nsec login", async () => {
    const alice = key(13);
    const ext = nip07Identity(alice);
    assert.equal(contactSenderKey(ext).pubHex, ext.inboxKey.pubHex);
    assert.deepEqual(contactReceiveKeys(ext).map((k) => k.pubHex), [ext.inboxKey.pubHex]);
    const local = { mode: "local", pubHex: alice.pubHex, rpcKey: alice, inboxKey: ext.inboxKey };
    assert.equal(contactSenderKey(local).pubHex, alice.pubHex);
    assert.deepEqual(contactReceiveKeys(local).map((k) => k.pubHex), [alice.pubHex, ext.inboxKey.pubHex]);

    const sent = [];
    const sendFn = async (k, to, payload) => sent.push({ from: k.pubHex, to, payload });
    const resolveFn = async (pub) => pub;
    await sendContactMessage(ext, key(14).pubHex, { v: 1, type: "x" }, [], { resolveFn, sendFn });
    await sendContactMessage(local, key(14).pubHex, { v: 1, type: "x" }, [], { resolveFn, sendFn });
    assert.equal(sent[0].from, ext.inboxKey.pubHex);
    assert.equal(sent[0].payload.from, alice.pubHex);
    assert.equal(sent[1].from, alice.pubHex);
    assert.equal(sent[1].payload.from, undefined);
  });

  it("round-trips a pay request from one extension inbox to another", async () => {
    const alice = nip07Identity(key(15));
    const bobInbox = key(16);
    const payload = {
      ...buildContactPayRequestPayload({ uri: "bitcoin:tb1qxyz", amountSats: 500, network: "mutinynet" }),
      from: alice.pubHex,
    };
    const wrap = wrapGift(alice.inboxKey, bobInbox.pubHex, JSON.stringify(payload));
    const un = unwrapGift(bobInbox, wrap);
    const msg = parseContactMessage(un.content, un.senderPubkey, { expectedNetwork: "mutinynet" });
    assert.equal(msg.senderPubHex, alice.inboxKey.pubHex);
    assert.equal(msg.claimedFrom, alice.pubHex);
    const fetchFn = fetchFrom({ [alice.pubHex]: alice.inboxKey.pubHex });
    assert.equal(await verifyContactSender(msg.senderPubHex, msg.claimedFrom, [], { fetchFn }), alice.pubHex);
  });

  it("announces once, and not when relays did not answer or for an nsec login", async () => {
    const npub = key(17);
    const id = nip07Identity(npub);
    const store = new Map();
    const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) };
    const published = [];
    const opts = {
      storage,
      signFn: async (ev) => sign(ev, npub.privHex),
      publishFn: async (ev) => published.push(ev),
    };
    assert.equal(await ensureContactInboxAnnounced(id, [], { ...opts, fetchFn: fetchFrom({}, 0) }), "unavailable");
    assert.equal(await ensureContactInboxAnnounced(id, [], { ...opts, fetchFn: fetchFrom({}) }), "published");
    assert.equal(parseContactInboxAnnouncement(published[0], npub.pubHex), id.inboxKey.pubHex);
    // A relay that dropped it does not cause a second prompt the same day.
    assert.equal(await ensureContactInboxAnnounced(id, [], { ...opts, fetchFn: fetchFrom({}) }), "skipped");
    assert.equal(
      await ensureContactInboxAnnounced(id, [], { ...opts, fetchFn: fetchFrom({ [npub.pubHex]: id.inboxKey.pubHex }) }),
      "ok"
    );
    assert.equal(published.length, 1);
    assert.equal(await ensureContactInboxAnnounced({ ...id, mode: "local" }, [], opts), "skipped");
    // A signer that signs something else is refused.
    store.clear();
    await assert.rejects(
      ensureContactInboxAnnounced(id, [], { ...opts, fetchFn: fetchFrom({}), signFn: async (ev) => sign({ ...ev, content: "{}" }, npub.privHex) }),
      /invalid announcement/
    );
  });
});
