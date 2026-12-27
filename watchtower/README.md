# ark-watchtower

Keyless Ark watchtower with tiered onchain exit bounties, implementing
[Experiment 13](../experiments/13-watchtower-bounty/README.md).

Designed to run **independently** from any DLC price oracle (such as
[nostracle](https://github.com/p2pfiat/nostracle) or a 4-of-7 threshold oracle):
it holds **zero user or LP private keys**, reads kind-88/89 DLC attestations
from Nostr relays for any oracle pubkey, and funds TRUC (v3) CPFP exits from
its own onchain P2TR wallet.

## Tiered bounty output design

Each pre-signed exit transaction (DLC payout or timelocked refund) pays a
bounty to a P2TR script with an unspendable BIP-341 NUMS internal key:

| Leaf | Script | Purpose |
|---|---|---|
| Primary (`W1`) | `<W1> OP_CHECKSIG` | Assigned primary watchtower claims immediately (0-block delay) |
| Backup (`W2`, `W3`) | `<4> OP_CSV OP_DROP <Wi> OP_CHECKSIG` | Backup watchtowers can step in if `W1` is offline, but cannot snipe `W1` in the mempool |

## What it does on each tick

1. **NIP-17 package intake:** unwraps incoming `WatchtowerRequest::RegisterPackage` DMs, validates the bounty script, transactions, and optional 2-party BIP-340 signed Leaf 2 `DisputeManifest` (`p2pfiat/dispute-manifest/v2`, committing to every k-of-n subset leaf; `v1` still accepted for contracts opened before the upgrade), persists to `watchtower.json` (one entry per coin: a rolled or renewed position is added as `<id>@<txid>`, next to its settled predecessor), and replies with `WatchtowerReply::Registered` or `Rejected`.
2. **External oracle attestation sync:** fetches and verifies kind-88/89 DLC oracle events from Nostr relays for watched contracts (supports both single `nostracle` and threshold oracles). Attestations sent privately to its NIP-17 mailbox are read only for a coin that is coming onchain.
3. **Autonomous Leaf 2 (`sign_dispute`) resolution:** for confirmed VTXOs carrying a signed `DisputePackageSpec` (even when **both** User and LP are offline), fetches median live spot (`BTC/USD` or `BTC/EUR`), builds a deterministic v2 dispute transaction with `output[0]` (User), `output[1]` (LP), `output[2]` (compiled tiered NUMS P2TR bounty), and a 350-sat L1 miner fee, collects `>= k` BIP-340 Schnorr signatures from the contract's `k-of-n` Nostracle quorum over NIP-17 RPC (`sign_dispute`) — asking each Nostracle for a committed leaf that contains its own key — and assembles the BIP-342 witness of the leaf that reached k signatures (v2 manifests commit to every k-subset leaf; legacy `v1` contracts use a single `OP_CHECKSIGADD` leaf).
   Contracts with a v4 manifest are different: every dispute leaf holds the key of the user or the LP next to the oracles', so unlocking takes two of three parties and the watchtower is none of them. It puts such a contract onchain and, if nobody settles it, broadcasts the pre-signed refund.
4. **Stale-exit guard:** queries the Ark indexer (if reachable) and skips contracts already settled offchain, but only with a proof next to the operator's word. A colluding operator could otherwise call a coin spent once and so end the watch. One of these must also hold:
   - the user signed a release of the coin (`release_coin` over NIP-17; the app sends one after a close and for the old coin of a roll or renewal);
   - the same contract, with the same user and LP, is registered on a newer coin with a signed v8 manifest (a roll);
   - enough of the contract's oracles published a finished offchain exit of the coin (kind 8881 with the checkpoint signature).

   Without a proof the coin stays watched as if it were unspent, and goes onchain when it is due.
   A coin that is still unspent is put onchain `expiry_lead_secs` (36 h) before its batch expires, **also when the operator answers**: after the expiry the operator can sweep it. While more than 22 h are left, the watchtower waits until 2 h after the contract's term (`ends_at`), so the parties can settle or roll offchain first; a coin that was already old at registration keeps half of its remaining time. The app sends the expiry as `batch_expires_at`; for older packages the watchtower asks the indexer.
   A contract with a v8 manifest and a bounty follows only the time both parties signed (`watchtower_start_at`), because an earlier exit earns nothing. **This also holds while the operator is down**: `operator_outage_secs` does not apply, so a one-day contract in a seven-day batch goes onchain about 5.5 days after the batch started instead of an hour into the outage. The parties can still exit themselves at any time. At registration the watchtower refuses a v8 manifest of another coin, or one whose bounty this watchtower would not receive.
5. **Profitability guard:** counts remaining unconfirmed unroll hops and refuses to unroll at a loss when estimated CPFP + sweep fees exceed the bounty minus `min_profit_sats`. With `max_loss_sats` above 0 an exit may instead cost that much more than its bounty. Use this only to protect your own positions: every accepted package can cost you that amount. The count stops at the hop that passes the budget. An exit that costs too much is looked at again every round, until the chain shows that another transaction (the operator's sweep of an expired batch) spent an input of the next hop, at least 6 blocks deep: the coin can then never come onchain, and the contract is finished.
6. **TRUC (v3) CPFP unrolling:** spends each virtual tx's 0-sat P2A anchor (`OP_1 <0x4e73>`) using a **confirmed** P2TR wallet UTXO via 1p1c package relay (`/txs/package`).
7. **Exit finalization:** once the VTXO confirms and satisfies `exit_csv`, broadcasts in priority order: (a) matching kind-89 BIP-340 adaptor payout, (b) autonomous Leaf 2 `k-of-n` Nostracle dispute tx, or (c) pre-signed timelocked refund at `refund_height`, once its own onchain delay has passed (60 days longer than the contract's for new contracts) and too few of the contract's oracles signed a price for a day on end. The refund pays the price of the last roll, so it is only for when the oracles are gone; a coin that is onchain does not expire, so the watchtower waits as long as they work.
8. **Bounty of a party's settlement:** when another transaction spends the coin, checks that its output really is the bounty (the refund, or a manifest v8 dispute of a coin this watchtower put onchain) before it waits to sweep it.
9. **Bounty sweep:** sweeps the bounty output immediately (`Primary`) or after `backup_csv` confirmations (`Backup`) and tracks net profit in `watchtower.json`.
10. **Archive:** a day after a contract is finished it moves to `watchtower.archive.jsonl` (one JSON line per contract). Every save rewrites `watchtower.json`, so that file holds only what is still watched, plus the coin and final state of each archived contract, so a package that is sent again is recognised. `list` shows the live contracts; `info` counts both.

## Usage

```sh
cp config.example.toml config.toml
cargo run -- init                                # generate watchtower.key + print P2TR funding address
cargo run -- info                                # show pubkey, P2TR address, and profit summary
cargo run -- register path/to/package.json       # register an exit package locally
cargo run -- list                                # list watched contracts and states
cargo run -- run                                 # run watchtower loop (Nostr + Esplora + Ark indexer)
cargo run -- run --once                          # single tick and exit
cargo run -- bounty-script --primary <hex> --backup <hex> --backup-csv 4 --amount 5000
```

Fund the P2TR address printed by `init` with **confirmed** UTXOs before running
(Bitcoin Core v30 TRUC rules reject v3 CPFP children that spend unconfirmed v2
UTXOs).

## Configuration & Oracle Incentives

- Ensure `min_bounty_sats` exceeds `sweep_fee_sats + dust` (e.g. `sweep_fee_sats = 350`, `min_bounty_sats = 1000` on Mutinynet).
- For paid oracle attestations (NIP-57 zaps) and dispute-triggered exits, see [`ORACLE_INCENTIVES.md`](ORACLE_INCENTIVES.md) and the integration test in [`tests/paid_oracle_dispute.rs`](tests/paid_oracle_dispute.rs).
