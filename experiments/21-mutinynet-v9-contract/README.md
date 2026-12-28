# Experiment 21: contract v9, spent live before it is switched on

**Question:** does the real v9 contract do on live Arkade Mutinynet what [experiment 20](https://github.com/p2pfiat/p2pFiat/pull/240) showed for a hand-made one: the long cannot leave before the end of the term, the short can at any time?

One leaf the Arkade server does not accept locks a whole coin offchain (experiment 20, point 2). So a new contract version must be spent live before users get it. **`MANIFEST_V9` stays off until all 16 tests below pass.**

**Status: not run yet.** Only `dry` ran (2026-12-29): the four contracts pass the app's own manifest check, all three public Nostracles read a v9 request and answer that they do not know the coin, and the Arkade server and Bitcoin refuse the signed payouts only because the coins do not exist.

## What is real here

- Contract, manifest and signatures: `mvp/src/contract.mjs`, checked with the app's `checkManifest`.
- Offchain exits: the LP's own watcher (`mvp/src/lp-blind-watch.mjs`), for both parties.
- Onchain exits: the shared `dispute-exit.js`. The renewal: the app's `renew.js`.
- Contracts B, C, V and W use the three public Nostracles. R and U use three test oracles that sign anything: they show that the server and Bitcoin hold the long even when its oracles do not.

Not covered: the click path in the app (there is no button for a term yet), the LP's own exit loop (`lp-exit.mjs`, unit-tested), the refund, the watchtower, and a real term of weeks (the locks here last 75 minutes at most).

## The tests

| | Coin | Test | Must be |
|---|---|---|---|
| B1 | offchain, user long | the long asks the Nostracles a slot before the end | refused by all 3 |
| B2 | | the short leaves before the end | accepted |
| C1 | offchain, LP long | the long asks a slot before the end | refused by all 3 |
| C2 | | the long leaves after the end | accepted |
| R1 | offchain, test oracles | the long, signed by two oracles, before the end | refused by the server |
| R2 | | a batch renews the coin into the script with the shorter delay | accepted |
| R3 | | the long on the renewed coin, before the end | refused by the server |
| R4 | | the long on the renewed coin, after the end | accepted |
| U1 | U, V, W | unroll, without a signature of long or short | onchain |
| U2 | onchain, test oracles | the long right after the unroll | refused, `non-BIP68-final` |
| U3 | | the long after the short's delay, before its own | refused, `non-BIP68-final` |
| U4 | | the same, with the short's delay in the transaction | refused, `Locktime requirement not satisfied` |
| U5 | | the long after its own delay (not shown in experiment 20) | accepted |
| V1 | onchain, Nostracles | the short, before the long can | accepted |
| W1 | onchain, Nostracles | the long asks a slot before the end | refused by all 3 |
| W2 | | the long after its own delay | accepted |

A refusal counts only with the expected reason.

## Run it

Needs `npm ci` in `../../mvp` and `../../mvp/web`, and 50,000 Mutinynet sats.

```sh
cd experiments/21-mutinynet-v9-contract
npm install
node run.mjs dry      # no coins needed, 15 seconds
node run.mjs fund     # prints an address, waits for the sats
node run.mjs run      # about 100 minutes
node run.mjs summary
```

`run` can be started again after a stop: it keeps its coins and skips the tests that passed. A stop that lasts past the end of a lock loses the tests from before that end. Keys are generated in `data/` (gitignored); results go to `data/results.jsonl`.
