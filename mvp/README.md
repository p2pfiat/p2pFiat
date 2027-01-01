# p2pFiat MVP — LP Service, DLC Engine, Order Book & CLI (`mvp/`)

Core protocol implementation for trustless, BTC-collateralized synthetic USD/EUR and 2× Long BTC positions on the live Arkade Mutinynet server (`https://mutinynet.arkade.sh`).

## Modules

| File | Purpose |
|---|---|
| [`src/lp.mjs`](src/lp.mjs) | Liquidity Provider daemon supporting USD, EUR, 1× Short (BTC-backed Fiat), and 2× Long BTC. Runs over HTTP + NIP-17 or pure serverless NIP-17 (`LP_NO_HTTP=1`). Includes honest rollover yield accounting (`carriedInterestUsd` for sub-dust `< 330 sats` payouts). |
| [`src/contract.mjs`](src/contract.mjs) | Arkade DLC Tapscript builder (Leaf 0: 3-of-3 collab, Leaf 1: CSV + 2-of-2 adaptor CET / refund + tiered Watchtower bounty, Leaf 2: BIP-342 `k-of-n` Nostracle On-Demand Dispute Leaf), VTXO unroll chain extractor, and keyless `ark-watchtower` package exporter. |
| [`src/nip17.mjs`](src/nip17.mjs) | Zero-dependency NIP-44 v2 + NIP-59/17 Gift-Wrapped encrypted RPC peer with 5s auto-reconnect and 30s WebSocket health checks. |
| [`src/offerbook.mjs`](src/offerbook.mjs) | Serverless Nostr `kind: 30078` order book publisher & scanner across 5 default relays (`relay.primal.net`, `relay.snort.social`, `relay.ditto.pub`, `relay.satlantis.io`, `relay.nostr.net`). See [`OFFERBOOK_PROTOCOL.md`](OFFERBOOK_PROTOCOL.md). |
| [`src/nostracle-client.mjs`](src/nostracle-client.mjs) | Kormir `kind: 88` announcement parser and `DLC/oracle/attestation/v0` adaptor point math. |
| [`src/cli.mjs`](src/cli.mjs) | Reference User CLI (`init`, `balance`, `quote`, `open`, `positions`, `export-watchtower`, `close`). |
| [`web/`](web/) | Browser-native Self-Custody Web Wallet PWA. See [`web/README.md`](web/README.md). |
| [`scripts/`](scripts/) | Utility scripts (`discover-nostracles.mjs`, `publish-nostracle-list.mjs` for NIP-51 `kind: 30000` oracle curation). |

## Quick Start

```bash
cd mvp
npm install

# LP-Alpha (HTTP + NIP-17, 10 bps spread, +2 bps/day yield)
LP_PORT=3456 LP_NAME=LP-Alpha LP_SPREAD_BPS=10 LP_FUNDING_BPS=2 LP_DATA_DIR=data/lp-alpha node src/lp.mjs

# LP-Beta (Serverless NIP-17 only, 5 bps spread, +3.5 bps/day yield)
LP_NO_HTTP=1 LP_NAME=LP-Beta LP_SPREAD_BPS=5 LP_FUNDING_BPS=3.5 LP_DATA_DIR=data/lp-beta node src/lp.mjs

# User CLI
node src/cli.mjs init
node src/cli.mjs balance
node src/cli.mjs quote --usd 3
node src/cli.mjs open --usd 3
node src/cli.mjs positions
node src/cli.mjs export-watchtower <positionId>
node src/cli.mjs close <positionId>
```

**Paying watchtowers (manifest v8).** With `MANIFEST_V7=1` and `MANIFEST_V8=1`, a new contract pays the
user's watchtower when it put the coin onchain and a party settles with the Nostracles afterwards; user
and LP each bear half. Nobody has to trust the watchtower: both sign from when it may act, 36 hours before
the coin's batch expires on Arkade (later when the term ends later, up to 22 hours before), and the
Nostracles refuse the bounty for a coin that went onchain earlier. The pre-signed refund, which always pays
the watchtower, is not valid before that time either. Set `MANIFEST_V8` only when all
Nostracles of the quorum know manifest v8.

**Locking the long side for a term (manifest v9).** With `MANIFEST_V7=1` and `MANIFEST_V9=1`, the LP also
quotes contracts whose long side cannot leave before the end of the term, whoever helps it: only long and
short together can end it earlier. The short side can leave at any time. The lock is in the script: offchain
the long's leaves open at the end of the term, onchain they wait for the rest of the term, counted from
when the coin goes onchain. So a long whose coin goes onchain can wait up to one coin lifetime longer.
Only an app that asks for the lock (`longLock: true` in the quote) gets such a contract.

The LP then offers the same locked terms as users can choose for their own orders, 1 week to 9 months, next
to its other offers: at the market rate of each term (Deribit's futures, looked up every 15 minutes), with
half of the yield as an opening fee from the short to the long, whichever side the LP is on. The contract,
price, fees and reserve are the same as between two users. Without a market rate for a day it stops
offering them. The smallest amount is one whose contract can pay a watchtower. A locked position is not
rolled: a new lock is a new contract with a new opening fee. Set `MANIFEST_V9` only when all Nostracles of
the quorum and the watchtower know manifest v9.

**Your own orders, and cancelling offers.** With locks switched on, the operator can also make orders as users
do with Make Order: one side, an amount that others can take in parts, a term, a rate and an opening fee. An
order stays open until it is filled, until its end, or until it is cancelled, also after a restart. Every offer
that the LP makes by itself can be cancelled too, and offered again: each locked term, and each offer without a
lock. Positions stay as they are. This goes through the LP's admin folder (`makeOrder`, `cancelOffer`,
`offerAgain`, `orderMarket`), which a console can use; on the command line there are `offers`,
`cancel-offer <id>` and `offer-again <id>`:

```bash
docker compose -f docker-compose.lp.yml exec p2pfiat-lp node src/lp-admin.mjs offers
```

## Tests

```bash
# Unit & compatibility tests (no Mutinynet funds required)
node --test test/nip17.test.mjs test/offerbook.test.mjs test/nostracle-kind88.test.mjs test/ondemand-dispute.test.mjs test/watchtower-compat.test.mjs

# Live Mutinynet E2E test (boards real Mutinynet sats)
node test/e2e.mjs
```
