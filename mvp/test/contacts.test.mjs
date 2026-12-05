/**
 * Unit tests for Nostr Contacts (NIP-02 `kind: 3`), NIP-19 `npub`/`nprofile` parsing,
 * Connect beacons (Sound & Reckless Location), and NIP-17 encrypted contact messaging
 * (`mvp/web/src/contacts.js`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { schnorr } from "@noble/curves/secp256k1.js";
import { hex, bech32 } from "@scure/base";
import { computeEventId, pubkeyHexToNpub } from "../web/src/offerbook.js";
import { wrapGift, unwrapGift } from "../web/src/nip17.js";
import { parseNostrSecretKey } from "../web/src/nostr-account.js";
import { generateNearbyToken } from "../web/src/nearby-pay.js";
import {
  FOLLOW_LIST_KIND,
  CONNECT_BEACON_KIND,
  CONTACT_MSG_PAY_REQUEST,
  CONTACT_MSG_ADDR_RESPONSE,
  parseNostrPubkeyInput,
  parseFollowListEvent,
  mergeFollowTag,
  removeFollowTag,
  buildFollowListUnsignedEvent,
  mergeContactLists,
  filterContacts,
  buildConnectBeacon,
  parseConnectBeacon,
  buildGeoConnectBeacon,
  parseGeoConnectBeacon,
  buildContactPayRequestPayload,
  buildContactAddrResponsePayload,
  parseContactMessage,
  publishFollowUpdate,
} from "../web/src/contacts.js";

function makeKeypair(byteSeed) {
  const privBytes = new Uint8Array(32).fill(byteSeed);
  const parsed = parseNostrSecretKey(hex.encode(privBytes));
  return { ...parsed, privBytes };
}

function signEvent(unsigned, privHex) {
  const id = computeEventId(unsigned);
  const sig = hex.encode(schnorr.sign(hex.decode(id), hex.decode(privHex)));
  return { ...unsigned, id, sig };
}

function encodeNprofile(pubHex, relays = []) {
  const enc = new TextEncoder();
  const parts = [0, 32, ...hex.decode(pubHex)];
  for (const r of relays) {
    const rb = enc.encode(r);
    parts.push(1, rb.length, ...rb);
  }
  return bech32.encode("nprofile", bech32.toWords(new Uint8Array(parts)), 2000);
}

describe("contacts: NIP-19 parsing & NIP-02 follow list safety", () => {
  it("parses hex, npub1, nostr:npub1, and nprofile1 TLV relays, and rejects invalid inputs", () => {
    const u = makeKeypair(0x11);
    assert.deepEqual(parseNostrPubkeyInput(u.pubHex.toUpperCase()), {
      pubHex: u.pubHex,
      npub: u.npub,
      relays: [],
    });
    assert.deepEqual(parseNostrPubkeyInput(`  nostr:${u.npub}  `), {
      pubHex: u.pubHex,
      npub: u.npub,
      relays: [],
    });
    const nprof = encodeNprofile(u.pubHex, ["wss://relay.damus.io"]);
    assert.deepEqual(parseNostrPubkeyInput(nprof), {
      pubHex: u.pubHex,
      npub: u.npub,
      relays: ["wss://relay.damus.io"],
    });
    assert.equal(parseNostrPubkeyInput(""), null);
    assert.equal(parseNostrPubkeyInput("npub1invalid"), null);
    assert.equal(parseNostrPubkeyInput("abcd"), null);
  });

  it("preserves all existing kind:3 follows, custom tags, and relay JSON content", () => {
    const me = makeKeypair(0x12);
    const alice = makeKeypair(0x21);
    const bob = makeKeypair(0x22);
    const existing = signEvent(
      {
        pubkey: me.pubHex,
        created_at: 1_700_000_000,
        kind: FOLLOW_LIST_KIND,
        tags: [
          ["p", alice.pubHex, "wss://relay.primal.net", "Alice"],
          ["t", "bitcoin"],
        ],
        content: JSON.stringify({ "wss://relay.primal.net": { read: true, write: true } }),
      },
      me.privHex
    );

    const parsed = parseFollowListEvent(existing);
    assert.deepEqual(parsed.following, [alice.pubHex]);

    // Duplicate follow is a no-op
    const dup = mergeFollowTag(existing, alice.pubHex);
    assert.equal(dup.changed, false);

    // Adding Bob keeps Alice, non-p tags, and relay JSON intact
    const { unsigned, changed } = buildFollowListUnsignedEvent({
      pubHex: me.pubHex,
      existingEvent: existing,
      targetPubHex: bob.pubHex,
      relayHint: "wss://nos.lol",
      petname: "Bob",
      createdAt: 1_700_000_010,
    });
    assert.equal(changed, true);
    assert.equal(unsigned.content, existing.content);
    assert.deepEqual(unsigned.tags, [
      ["p", alice.pubHex, "wss://relay.primal.net", "Alice"],
      ["t", "bitcoin"],
      ["p", bob.pubHex, "wss://nos.lol", "Bob"],
    ]);

    // Unfollow removes only the target p-tag
    const signedWithBob = signEvent(unsigned, me.privHex);
    const rem = removeFollowTag(signedWithBob, alice.pubHex);
    assert.equal(rem.changed, true);
    assert.deepEqual(rem.tags, [
      ["t", "bitcoin"],
      ["p", bob.pubHex, "wss://nos.lol", "Bob"],
    ]);

    // Self-follow is rejected
    assert.throws(
      () => buildFollowListUnsignedEvent({ pubHex: me.pubHex, existingEvent: existing, targetPubHex: me.pubHex }),
      /Cannot follow yourself/i
    );

    // Tampered kind:3 signature is rejected
    assert.equal(parseFollowListEvent({ ...existing, sig: "00".repeat(64) }), null);
  });

  it("merges Following/Followers, sorts payment requests & mutuals first, and filters safely", () => {
    const me = makeKeypair(0x10);
    const alice = makeKeypair(0x21);
    const bob = makeKeypair(0x22);
    const carol = makeKeypair(0x23);

    const contacts = mergeContactLists({
      myPubHex: me.pubHex,
      followingPubs: [me.pubHex, alice.pubHex, bob.pubHex],
      followerPubs: [alice.pubHex, carol.pubHex],
      profilesByPub: new Map([
        [alice.pubHex, { name: "Alice", picture: "https://evil.example/a.png" }],
        [bob.pubHex, { name: "Bob", nip05: "bob@primal.net", picture: "https://blossom.primal.net/b.jpg" }],
        [carol.pubHex, { name: "Carol" }],
      ]),
      payRequestsByPub: new Map([[carol.pubHex, { amountSats: 2500, uri: "tark1test" }]]),
    });

    assert.deepEqual(
      contacts.map((c) => c.pubHex),
      [carol.pubHex, alice.pubHex, bob.pubHex],
      "pending payment request sorts first, then mutual (Alice), then following (Bob)"
    );
    assert.equal(contacts[1].picture, "", "untrusted image host must be stripped");
    assert.equal(contacts[2].picture, "https://blossom.primal.net/b.jpg");

    assert.equal(filterContacts(contacts, { tab: "mutual" }).length, 1);
    assert.equal(filterContacts(contacts, { tab: "followers" }).length, 2);
    assert.equal(filterContacts(contacts, { query: "bob@primal" }).length, 1);
  });
});

describe("contacts: encrypted Connect beacons & NIP-17 payment messages", () => {
  it("encrypts Sound Connect beacons behind ephemeral keys and verifies receiver proofSig", () => {
    const receiver = makeKeypair(0x31);
    const tok = generateNearbyToken();
    const otherTok = generateNearbyToken();

    const built = buildConnectBeacon(tok, {
      pubHex: receiver.pubHex,
      privHex: receiver.privHex,
      name: "Alice",
      picture: "https://cdn.satellite.earth/alice.jpg",
      nowSecs: 1_700_000_000,
    });
    assert.equal(built.event.kind, CONNECT_BEACON_KIND);
    assert.notEqual(built.event.pubkey, receiver.pubHex, "outer key must be ephemeral");
    assert.equal(built.event.content.includes(receiver.pubHex), false, "pubHex must stay encrypted");

    const parsed = parseConnectBeacon(built.event, tok, { nowSecs: 1_700_000_010 });
    assert.equal(parsed.pubHex, receiver.pubHex);
    assert.equal(parsed.verified, true);
    assert.equal(parsed.via, "sound");

    assert.equal(parseConnectBeacon(built.event, otherTok, { nowSecs: 1_700_000_010 }), null);
    assert.equal(parseConnectBeacon(built.event, tok, { nowSecs: 1_700_005_000 }), null, "expired beacon rejected");
  });

  it("encrypts Geo Connect beacons and rejects wrong geohash/slot", () => {
    const receiver = makeKeypair(0x32);
    const built = buildGeoConnectBeacon({
      lat: 50.85,
      lon: 4.35,
      pubHex: receiver.pubHex,
      privHex: receiver.privHex,
      name: "Brussels Peer",
      nowSecs: 1_700_000_000,
    });
    const parsed = parseGeoConnectBeacon(built.event, {
      geohash: built.geohash,
      slot: built.slot,
      nowSecs: 1_700_000_050,
    });
    assert.equal(parsed.pubHex, receiver.pubHex);
    assert.equal(parsed.via, "geo");
    assert.equal(parsed.verified, true);

    assert.equal(
      parseGeoConnectBeacon(built.event, { geohash: "9q8yyk", slot: built.slot, nowSecs: 1_700_000_050 }),
      null
    );
  });

  it("roundtrips NIP-17 payment requests & address responses and rejects unsafe/wrong-network payloads", () => {
    const alice = makeKeypair(0x41);
    const bob = makeKeypair(0x42);
    const uri = "bitcoin:tb1qw508d6qejxtdg4y5r3zarvary0c5xw7kxpjzsx?ark=tark1test";

    const reqPayload = buildContactPayRequestPayload({
      uri,
      amountSats: 5000,
      currency: "USD",
      network: "mutinynet",
      name: "Alice",
    });
    const wrap = wrapGift(alice, bob.pubHex, JSON.stringify(reqPayload));
    const unwrapped = unwrapGift(bob, wrap);
    assert.equal(unwrapped.senderPubkey, alice.pubHex);

    const parsed = parseContactMessage(unwrapped.content, unwrapped.senderPubkey, {
      expectedNetwork: "mutinynet",
    });
    assert.equal(parsed.type, CONTACT_MSG_PAY_REQUEST);
    assert.equal(parsed.uri, uri);
    assert.equal(parsed.amountSats, 5000);

    // Wrong network rejected
    assert.equal(
      parseContactMessage(unwrapped.content, unwrapped.senderPubkey, { expectedNetwork: "bitcoin" }),
      null
    );

    // Unsafe URI blocked both at builder and parser
    assert.throws(() => buildContactAddrResponsePayload({ uri: "javascript:alert(1)" }), /Invalid payment URI/);
    assert.equal(
      parseContactMessage(
        JSON.stringify({ v: 1, type: CONTACT_MSG_ADDR_RESPONSE, uri: "https://evil.example" }),
        alice.pubHex
      ),
      null
    );
  });
});

describe("contacts: publishFollowUpdate never replaces an unread follow list", () => {
  const me = makeKeypair(0x21);
  const friend = makeKeypair(0x22);
  const other = makeKeypair(0x23);
  const account = { pubHex: me.pubHex, privHex: me.privHex, mode: "local" };

  it("asks before creating a new list when relays answered but none had one, and publishes nothing on no", async () => {
    const published = [];
    const asked = [];
    const res = await publishFollowUpdate(account, friend.pubHex, {
      fetchFn: async () => ({ event: null, following: [], answered: 2 }),
      publishFn: async (ev) => { published.push(ev); return { accepted: 1 }; },
      confirmNewList: async (info) => { asked.push(info); return false; },
    });
    assert.equal(res.cancelled, true);
    assert.equal(res.changed, false);
    assert.deepEqual(asked, [{ answered: 2 }]);
    assert.equal(published.length, 0);

    // without a confirm callback it never creates a list either
    const res2 = await publishFollowUpdate(account, friend.pubHex, {
      fetchFn: async () => ({ event: null, following: [], answered: 3 }),
      publishFn: async (ev) => { published.push(ev); return { accepted: 1 }; },
    });
    assert.equal(res2.cancelled, true);
    assert.equal(published.length, 0);
  });

  it("creates the list on yes, and merges into an existing list without asking", async () => {
    const published = [];
    const publishFn = async (ev) => { published.push(ev); return { accepted: 1 }; };
    const created = await publishFollowUpdate(account, friend.pubHex, {
      fetchFn: async () => ({ event: null, following: [], answered: 1 }),
      publishFn,
      confirmNewList: async () => true,
    });
    assert.equal(created.changed, true);
    assert.deepEqual(created.following, [friend.pubHex]);

    const existing = signEvent(
      { pubkey: me.pubHex, created_at: 1_700_000_000, kind: FOLLOW_LIST_KIND, tags: [["p", other.pubHex, "", "bob"]], content: "{\"relay\":true}" },
      me.privHex
    );
    let askedAgain = false;
    const merged = await publishFollowUpdate(account, friend.pubHex, {
      fetchFn: async () => ({ event: existing, following: [other.pubHex], answered: 2 }),
      publishFn,
      confirmNewList: async () => { askedAgain = true; return true; },
    });
    assert.equal(askedAgain, false);
    assert.equal(merged.changed, true);
    assert.deepEqual(merged.following, [other.pubHex, friend.pubHex]);
    const last = published[published.length - 1];
    assert.deepEqual(last.tags[0], ["p", other.pubHex, "", "bob"], "existing tags are kept as they were");
    assert.equal(last.content, existing.content);
  });

  it("refuses when no relay answered at all", async () => {
    await assert.rejects(
      publishFollowUpdate(account, friend.pubHex, {
        fetchFn: async () => ({ event: null, following: [], answered: 0 }),
        publishFn: async () => ({ accepted: 1 }),
        confirmNewList: async () => true,
      }),
      /Could not read your current Nostr follow list/
    );
  });
});
