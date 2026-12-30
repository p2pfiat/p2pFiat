# p2pFiat Web Wallet PWA (`mvp/web`)

A 100% client-side, self-custody Progressive Web App for holding **USD/EUR backed by BTC**, **Spending BTC** (Arkade + Lightning), and an onchain **Bitcoin Vault (L1)** directly in the browser.

- **Live Mutinynet Demo:** [https://p2pfiat.github.io/](https://p2pfiat.github.io/)
- **Zero backend required:** Talks directly to the Arkade ASP (`https://mutinynet.arkade.sh`), Boltz Lightning VHTLC swaps (`@arkade-os/boltz-swap`), Esplora (`https://mutinynet.com/api`), and Nostr relays.

---

## Architecture & Module Map

```mermaid
flowchart TD
    HTML["index.html + style.css<br/>Mobile-First 3-Tier UI"] --> Main["src/main.js<br/>UI Controller · Auto-Stabilize · Drawers"]
    Main --> Wallet["src/wallet.js<br/>Arkade SDK · Boltz LN · P2TR Vault · P2P Maker"]
    Wallet --> Account["src/nostr-account.js<br/>1-String nsec1... Backup · HKDF-SHA256"]
    Wallet --> OB["src/offerbook.js<br/>Nostr kind:30078 Order Book"]
    Wallet --> NIP17["src/nip17.js<br/>NIP-44 + NIP-17 Encrypted RPC"]
    Wallet --> Nostracle["src/nostracle-client.js<br/>NIP-51 Nostracles · kind:88/89 Verify"]
```

| File | Responsibility |
|---|---|
| [`index.html`](index.html) & [`src/style.css`](src/style.css) | Mobile-first 3-tier vertical layout (**USD/EUR backed by BTC** ↔ **Spending BTC** ↔ **Bitcoin Vault L1**), contextual drawers, collapsible Lock / Positions / Recent Activity sections, and Settings. |
| [`src/main.js`](src/main.js) | UI state, live spot & yield ticker, dummy-proof fiat `Receive` (auto-stabilize incoming sats) & Stable `Send` (auto-liquidate soonest-expiring positions + optional change re-lock), Unified BIP-21 QR codes, and Order Book / P2P Maker UI. |
| [`src/wallet.js`](src/wallet.js) | Self-custody core: `@arkade-os/sdk` VTXO management, `@arkade-os/boltz-swap` Lightning send/receive, pure L1 P2TR Vault signing (`@scure/btc-signer`), DLC contract co-signing, automatic Watchtower registration, and browser-to-browser P2P Maker RPC. |
| [`src/nostr-account.js`](src/nostr-account.js) | Unified `nsec1…` backup key management & domain-separated HKDF-SHA256 derivation (`salt="p2pfiat/v1"`, `info="arkade-spending-key"` and `info="btc-l1-vault"`), plus optional Nostr profile (`kind: 0`) sync. |
| [`src/offerbook.js`](src/offerbook.js) | Multi-relay Nostr `kind: 30078` order book discovery and maker offer publishing (5 default relays). |
| [`src/make-order-form.js`](src/make-order-form.js) | The Make Order form, with [`make-order.js`](src/make-order.js) (what to suggest, which orders compete), [`rate-chart.js`](src/rate-chart.js) (the chart with the draggable rate) and [`market-curve.js`](src/market-curve.js) (market rate per term from Deribit's dated BTC futures, over its public WebSocket). |
| [`src/nip17.js`](src/nip17.js) | Pure ESM NIP-44 v2 + NIP-59/17 Gift-Wrapped encrypted RPC peer for serverless LP & Watchtower communication. |
| [`src/nostracle-client.js`](src/nostracle-client.js) | Reads the curated NIP-51 `kind: 30000` (`d: "p2pfiat-nostracles"`) oracle list, scans live Nostracle reputation (`kind: 88/89/1`), verifies kormir adaptor points, and supports user-added custom Nostracles. |

---

## Key Features

- **Flexible Self-Custody Login (No Ghost Keys — 3-Choice Onboarding):**
  - **⚡ Login with Nostr Extension (NIP-07: Alby, nos2x):** Your `nsec` never leaves the extension; a 32-byte portable `walletSeed` is NIP-44 encrypted to your own `npub` in `kind: 30078` (`d: "p2pfiat-wallet-seed-v1"`), deterministically deriving your Arkade Spending key, Bitcoin L1 Vault, and background NIP-17 RPC transport key (zero popups while trading).
  - **`nsec1…` Restore or New Identity (No Nostr Needed):** Restore an existing `nsec1…` (automatically decrypts any NIP-07 cloud seed too) or create a fresh identity with immediate `nsec1…` copy & offline HKDF-SHA256 recovery.
- **3-Tier Self-Custody:**
  1. **🛡 USD/EUR backed by BTC:** Synthetic fiat locked in 2-party Arkade DLCs, earning daily carry yield.
  2. **⚡ Spending BTC:** Instant Arkade VTXOs + Boltz Lightning VHTLC invoices (mainnet) via Unified BIP-21 QR (`bitcoin:<vault>?ark=<tark1>&lightning=<bolt11>`).
  3. **🏦 Bitcoin Vault (L1):** Pure single-key P2TR onchain address (`0` timelock, never expires).
- **2× Long BTC & Symmetric P2P Maker Orders:** Take leveraged long BTC positions or post your own P2P maker order directly from the browser — browser-to-browser P2P matches build the exact same 3-leaf Tapscript (including Leaf 2 `k-of-n` Nostracle disputes, 2-party signed `disputeManifest`, and Watchtower `exitSuite`) as LP trades.
- **⚡ Force Exit (Leaf 2 On-Demand Dispute):** If an LP or P2P peer disappears mid-term (or BTC crashes ≥ 50%), either party can request live `k-of-n` BIP-340 signatures over NIP-17 RPC (`sign_dispute`) with a 350-sat L1 miner fee — any k online Nostracles suffice, each signing a committed dispute leaf that contains its own key — and broadcast the finalized BIP-342 exit transaction.
- **Keyless Watchtower Sync & NIP-51 Discovery:** Automatically exports and registers lean Leaf 2 + Refund packages (carrying the 2-party signed `disputeManifest`) with primary and curated NIP-51 (`p2pfiat-watchtowers`) backup watchtowers over NIP-17.
- **Encrypted Cloud Position Backup:** Automatically backs up and restores open DLC positions via self-encrypted NIP-44 Nostr events (`kind: 30078`, `d: "p2pfiat-positions-backup-v1"`).
- **Custom Nostracles:** Inspect live oracle uptime/reputation or add your own Nostracle `npub1…` under *Settings → Advanced*.

---

## Development & Build

```bash
npm --prefix mvp/web install
npm --prefix mvp/web run dev    # Dev server at http://localhost:5173
npm --prefix mvp/web run build  # Static production bundle in mvp/web/dist/
```

The production bundle uses relative paths (`base: "./"` in [`vite.config.js`](vite.config.js)), so `mvp/web/dist/` can be hosted on any static host (GitHub Pages, Cloudflare Pages, IPFS, or localhost).
