# Experiment 20: can the long be locked for a term, on live Arkade Mutinynet?

**Question:** can a contract keep the long in until `endsAt`, without relying on the counterparty's software, while the short can leave at any time? Tested on the public Arkade Mutinynet server, 2026-12-28.

**Offchain: yes, with an exact end date. Onchain (after an unroll): yes, but the long may get out later than `endsAt`**, because the server forbids an end date in an onchain leaf.

## The contract

The leaves of a v8 contract (2 of 3 oracles), with one change on the long's side ([contract.mjs](contract.mjs)):

| Leaf | Long | Short |
|---|---|---|
| offchain | `CLTVMultisig(endsAt; long, o_i, o_j, server)` | `Multisig(short, o_i, o_j, server)` (unchanged) |
| onchain | `CSVMultisig(endsAt - creation; long, o_i, o_j)` | `CSVMultisig(exitDelay; short, o_i, o_j)` (unchanged) |

## Results: offchain

| Attempt | Result |
|---|---|
| Long before `endsAt` | refused: `FORFEIT_CLOSURE_LOCKED` |
| Long before `endsAt`, nLockTime forged to a past time, or to 0 | refused: `FORFEIT_CLOSURE_LOCKED` |
| Long alone on the settle leaf | refused: `INVALID_SIGNATURE` |
| Short with 2 oracles before `endsAt` | accepted |
| Batch renewal (long + short), same script | accepted, fee 1 sat |
| Long on the renewed coin before `endsAt` | refused |
| Long after `endsAt` | accepted, 215 s after the end date |

The server compares the leaf's locktime with the chain's **median time**, whatever the transaction says. So the lock opens late by the median-time lag: some minutes on Mutinynet, about an hour on mainnet.

## Results: onchain

| Attempt | Result |
|---|---|
| Unroll of the contract coin, without a signature of long or short | done, `a7ffb351...0d62` |
| Long right after the unroll | refused: `non-BIP68-final` |
| Long after `endsAt`, but within its own delay | refused: `non-BIP68-final` |
| Long with a forged shorter sequence | refused: `Locktime requirement not satisfied` |
| Release transaction before `endsAt` | refused: `non-final` |
| Release transaction after `endsAt` and the exit delay | accepted, `af7a4b5c...1db5` |
| Short with 2 oracles after the exit delay | accepted, `8015fa6d...bb21` |

Not shown: the long leaving with its own leaf after its full delay, because the release transaction spent that coin. The short's leaf is the same kind of script with a shorter delay and was accepted. The short's onchain spend was done on a coin of the first attempt (below), whose short leaves are identical.

## What we learned

1. **The server forbids `CHECKLOCKTIMEVERIFY` (and `CHECKSEQUENCEVERIFY`, `CHECKSIG*`) inside a condition** (`forbiddenOpcodes` in arkd `pkg/ark-lib/script/script.go`). A CLTV leaf without the server key is no alternative: arkd counts it as a forfeit leaf, which must name the server.
2. **One bad leaf locks the whole coin offchain.** A send to the contract succeeds, but every later offchain spend fails with `invalid vtxo scripts`, also long and short together on the settle leaf. Only an unroll gets the coin out. A new contract version must be spend-tested against the server before real money goes in, and the app should not open a contract it has not checked this way.
3. **A plain delay locks onchain, but counts from the unroll**, not from the open. With the delay set to `endsAt - now` at every new coin, the long gets out late by at most the time between that coin's creation and its unroll: at most one coin lifetime. The short is not affected. Accepted by the maintainer for the first version.
4. **A release transaction can give the date back (later).** Long and short sign, at the open and for every new coin, a spend of the exit leaf with `nLockTime = endsAt`, like the pre-signed refund. It can only be sent once the coin has been onchain for the exit delay. Here it only paid the long; in a real contract it would pay the same contract without the lock.
5. **Unroll cost grows with the arkoor chain.** The test coins were 15 transactions deep and more. The SDK's bumper pays Mutinynet's fee estimate (about 5 to 9 sat/vB here), so 8,000 sats paid for only 10 steps; the script now builds its own fee child at about 1 sat/vB.

A first attempt used `<endsAt> CHECKLOCKTIMEVERIFY DROP 1` as a condition. Its four refusals looked like passes but were all caused by the invalid tree (point 2); only the failing short spend showed it.

## Run it

Needs `npm ci` in `../../mvp/web` (the renewal uses the app's batch code).

```sh
cd experiments/20-mutinynet-long-lock
npm install
node run.mjs fund      # prints two addresses; send them Mutinynet signet sats
node run.mjs badleaf
node run.mjs offchain  # within 6 minutes of fund
node run.mjs renew after
node run.mjs unroll onchain   # about 2 hours; may run beside the offchain stages
```

Keys are generated in `data/` (gitignored). Results go to `data/results.jsonl`.

The numbers above come from one run that was adjusted as it went, so `run.mjs` as it stands has not been run from start to end. In particular, the waiting step at the start of `fund` has not been run (the test wallet was funded already), and the first transactions of the unroll were paid with the SDK's bumper.
