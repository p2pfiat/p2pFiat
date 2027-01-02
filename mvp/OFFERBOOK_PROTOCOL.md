# p2pFiat Nostr Offer Book Protocol (v1)

An open, permissionless, cryptographically verifiable P2P Offer Book over **Nostr** (`kind: 38384`).
Any self-custodial wallet or institutional Liquidity Provider (LP) can publish signed quotes; any wallet can subscribe to Nostr relays, verify every quote locally, build its own orderbook, and route trades to the best LP — with zero central coordinator.

---

## 1. Event Kind & Replaceability

- **Nostr Kind:** `38384` (NIP-33 Parameterized Replaceable Event, ephemeral/short-lived via NIP-40 `expiration`).
- Because `kind: 38384` is parameterized-replaceable on `(pubkey, kind, d-tag)`, a relay only stores the **latest** event per maker + pair + rail, preventing unbounded historical quote spam.
- Relays SHOULD drop events whose NIP-40 `expiration` timestamp has passed; clients MUST reject expired events regardless of relay behavior.

---

## 2. Required Tags

```json
[
  ["d", "p2pfiat:v1:BTC-USD:arkade-mutinynet:orders"],
  ["t", "p2pfiat-offer"],
  ["pair", "BTC-USD"],
  ["expiration", "1764029100"]
]
```

| Tag | Purpose |
| :--- | :--- |
| `d` | NIP-33 replaceable key. A maker with more offers than fit in one event uses a second one, ending in `:orders:2`. |
| `t` | Topic filter (`p2pfiat-offer`). |
| `pair` | `BTC-USD` or `BTC-EUR`. |
| `expiration` | Unix timestamp (seconds) after which the event MUST be ignored: `created_at + 300`. |

---

## 3. Content Schema (JSON)

**Everybody sends the same event**: a user's web app and the LP software. Nothing in it says which of the two made it, and there is no name in it. Both use one function for it, `buildOrdersEvent` in `web/src/offerbook.js`.

```json
{
  "v": 1,
  "lpPubkey": "<64 hex>",
  "arkPubkey": "<64 hex>",
  "arkProof": "<128 hex>",
  "network": "mutinynet",
  "pair": "BTC-USD",
  "currency": "USD",
  "spotPrice": 96500,
  "availableLiquiditySats": 480000,
  "nip17Relays": ["wss://…"],
  "oracleQuorum": { "threshold": 2, "oracles": [{ "pubkey": "<64 hex>" }] },
  "longLock": true,
  "lockedOrders": [
    { "id": "order-1f0c9a2b7d", "takerSide": "short", "termSecs": 7862400, "fundingRateBpsPerDay": 1.01, "lockFeeBps": 40, "minNotional": 5, "maxNotional": 100 }
  ]
}
```

- `lpPubkey` **MUST** match `event.pubkey`. It is the maker's key, whoever the maker is.
- `arkPubkey`: the key of the maker's Arkade address, for the proof of funds (section 5).
- `arkProof`: the BIP-340 signature of `arkPubkey` over `sha256("p2pfiat-ark-key:v1:" + lpPubkey)`. It proves that the address is the maker's own. Without it the app does not look at the coins of another key than `lpPubkey`, and shows them as "not proven".
- `spotPrice`: the maker's reference price. The contract gets the price of the maker's quote, not this one.
- `lockedOrders`: 1 to 24 offers. Each is for one side; a maker who offers both sides lists two. An app refuses the whole event when one of them is wrong.
  - `id`: the taker names it in the quote (`orderId`). It stays the same while the offer stands.
  - `takerSide`: what the taker gets, `short` (stable) or `long` (2× long BTC).
  - `termSecs`: 1 to 3 weeks (7, 14 or 21 days) or 1 to 9 months, each a twelfth of 365 days in whole days: 30, 61, 91, 122, 152, 183, 213, 243 or 274 days. The long side cannot close before the end, the short side always can (contract version 9). For the short that is how long they are protected at least, for the long how long they are locked at most.
  - `fundingRateBpsPerDay`: what the **long pays the short**, in basis points a day, whoever of them is the maker. Below zero the short pays.
  - `lockFeeBps`: a whole number from 0 to 500, the opening fee that the **short gives the long**. It is in the entry price of both: `spot * (1 - lockFeeBps / 10000)`.
  - `minNotional` to `maxNotional`, in the currency of the pair: an offer can be taken in parts. What is left is the new maximum. One coin of the maker fills an open, so the app shows, and takes, no more than the largest one covers (section 5).
- An event with `"cancelled": true` and no `lockedOrders` takes the maker's offers out of the order book.
- A maker publishes again well before the event expires, with the current price.
- The app refuses a quote with another fee, or a worse rate, than the offer.

### Does the maker answer?
The order book shows one thing about a maker: whether they answer now. While it is open, the app asks them `health` over NIP-17, at most once a minute. Everybody's software answers that. An optional `iroh` in the answer, `{ "endpointId": "<64 hex>", "relayUrl": "https://…" }`, is a faster lane for the same gift wraps over an [iroh](https://github.com/n0-computer/iroh) relay. Relay only: neither side learns the other's IP address. Wallets fall back to Nostr with the same request id; see `web/iroh-wasm/README.md`.

### Older forms
Until January 2027 an LP and a user sent different events. Apps still read them, and turn them into the offers above without an `id`:
- an LP's `lockedTerms`, `{ termSecs, fundingRateBpsPerDay, lockFeeBps }`, each for both sides;
- a user's order, `makerType: "p2p"` with `longLock: true`: one offer, its `fundingRateBpsPerDay` and `spreadBps` seen from the maker. One without `longLock` is left out.

An LP that still offers terms without a lock sends each as before, with its own `spreadBps`, `fundingRateBpsPerDay` and `termSecs`. The web app does not take those.

### NIP-17 Encrypted P2P Negotiation (`transport: "nostr-nip17"`)
All trade RPC calls (`health`, `quote`, `open/propose`, `open/finalize`, `roll/propose`, `roll/finalize`, `close/propose`, `close/finalize`) are sent as JSON inside a **NIP-17 / NIP-59 Gift Wrap** (`kind: 14` rumor → `kind: 13` seal → `kind: 1059` ephemeral gift wrap, NIP-44 v2 ChaCha20 + HMAC-SHA256):
- Request: `{ "type": "p2pfiat-rpc-req", "reqId": "r-...", "method": "quote", "params": { "notionalUsd": 5 } }`
- Response: `{ "type": "p2pfiat-rpc-res", "reqId": "r-...", "ok": true, "result": { ... } }`

### Atomic Rollover Primitive (`roll/propose` + `roll/finalize`)
Extends an active DLC position in a **single atomic Arkade transaction** (zero gap in price hedge, zero L1 fees):
1. `roll/propose { positionId, termSecs?, watchtowerPubHex?, overrideSpotUsd? }` settles accrued interest + mark-to-market at live spot, spends the old DLC VTXO (`settleLeaf`) directly into a fresh DLC VTXO re-centered at `rollSpotUsd` (returning any surplus above dust to User/LP Arkade addresses), and attaches a freshly adaptor-signed `exitSuite`.
2. User verifies output 0 + surplus outputs, co-signs the Arkade rollover tx + checkpoint + fresh `exitSuite`, and calls `roll/finalize { positionId, signedArkTxB64, signedCkB64 }`.

---

## 4. Client Verification & Local Ranking

Before admitting an event into its `LocalOrderBook`, every client **MUST** verify:
1. `event.kind === 38384` and `typeof event.content === "string"`.
2. Canonical NIP-01 `id === sha256(utf8(JSON.stringify([0, pubkey, created_at, kind, tags, content])))`.
3. Valid BIP-340 Schnorr signature (`schnorr.verify(sig, id, pubkey)`).
4. Valid NIP-40 `["expiration", "<ts>"]` tag with `Number(ts) > nowSecs`.
5. `content.lpPubkey === event.pubkey`, a finite positive `spotPrice`, and valid `lockedOrders`.
6. Monotonicity: if an offer for `event.pubkey` already exists, ignore events with `created_at <= existing.createdAt`.

### Best-Offer Selection
For a requested `notionalUsd`:
1. Filter active verified offers where `minNotional <= notional <= maxNotional` and `availableLiquiditySats >= requiredLpSats`.
2. Rank ascending by what the offer costs the taker, in bps per day: the rate (a long pays it, a short gets it) and the opening fee divided by the days of the term (a short pays it, a long gets it). Tie-breaker: higher `availableLiquiditySats`, then newer `createdAt`.

---

## 5. Arkade VTXO Proof-of-Funds (v1.1)

`event.sig` proves control of `lpPubkey`, and `arkProof` that `arkPubkey` belongs to the same maker (not needed when both keys are the same).

Under `proofMode: "arkade-default-vtxo"` (default for Arkade rails), any client can cryptographically verify the LP's real spendable liquidity with **zero trust in the LP's self-reported number**:

1. Deterministically derive the LP's standard Arkade VTXO script:
   `DefaultVtxo.Script(arkPubkey, arkServerXOnlyPubkey, unilateralExitDelay)`
2. Query the Arkade Indexer:
   `getVtxos({ scripts: [hex(pkScript)], spendableOnly: true })`
3. Compute:
   - `verifiedLiquiditySats = sum(v.value)` (total spendable VTXOs)
   - `maxVtxoSats = max(v.value)` (largest single spendable VTXO available for atomic 2-input funding)
4. An offer can be taken for at most what `maxVtxoSats` covers, the exit reserve included. All offers of a maker share the same coins, so the order book shows that amount and not a number of sats.

### PoF-Aware Ranking
When selecting the best LP for a requested `notionalUsd` (`requiredSats`):
1. Verified LPs with `maxVtxoSats >= requiredSats` always rank above unfunded or unverified LPs.
2. Within the same fundability tier, rank ascending by the cost to the taker (section 4), tie-breaking by higher `verifiedLiquiditySats`.

---

## 6. Orderbook as a Sybil-Resistant Price Oracle Input

Every verified offer in `LocalOrderBook` is cryptographically bound to real spendable Arkade VTXO collateral (`verifiedLiquiditySats`).
Computing the **liquidity-weighted median** mid-price across all PoF-verified funded LPs:

```text
midUsd_i = (bidUsd_i + askUsd_i) / 2   (or spotUsd_i)
weight_i = verifiedLiquiditySats_i     (0 for unfunded / Sybil LPs)
orderbookMedianUsd = weightedMedian({ midUsd_i, weight_i })
```

Unfunded Sybil LPs posting fake `0 bps` spreads or manipulated prices receive **`weight = 0`** — they can neither hijack rank #1 nor distort `orderbookMedianUsd`. This makes the live orderbook a credible, Sybil-resistant price feed input for threshold DLC oracles (`nostracle`).
