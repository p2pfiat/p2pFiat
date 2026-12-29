# Experiment 21: contract v9, spent live before it is switched on

**Question:** does the real v9 contract do on live Arkade Mutinynet what [experiment 20](https://github.com/p2pfiat/p2pFiat/pull/240) showed for a hand-made one: the long cannot leave before the end of the term, the short can at any time?

One leaf the Arkade server does not accept locks a whole coin offchain (experiment 20, point 2). So a new contract version must be spent live before users get it. **`MANIFEST_V9` stays off until all 16 tests below pass.**

**Answer: yes, 16 of 16 passed** (2026-12-29, 08:30 to 09:52 UTC). The long was refused before the end by the Nostracles, by the Arkade server and by Bitcoin, also with valid signatures of two oracles. The short left before the end, offchain and onchain. The long left after the end, both ways.

## What is real here

- Contract, manifest and signatures: `mvp/src/contract.mjs`, checked with the app's `checkManifest`.
- Offchain exits: the LP's own watcher (`mvp/src/lp-blind-watch.mjs`), for both parties.
- Onchain exits: the shared `dispute-exit.js`. The renewal: the app's `renew.js`.
- Contracts B, C, V and W use the three public Nostracles. R and U use three test oracles that sign anything: they show that the server and Bitcoin hold the long even when its oracles do not.

Not covered: the click path in the app (there is no button for a term yet), the LP's own exit loop (`lp-exit.mjs`, unit-tested), the refund, the watchtower, and a real term of weeks (the locks here last 75 minutes at most).

## Results

| | Coin | Test | Result |
|---|---|---|---|
| B1 | offchain, user long | the long asks the Nostracles a slot before the end | refused by 3 of 3 |
| B2 | | the short leaves before the end | accepted, `33ad6c76...6993` |
| C1 | offchain, LP long | the long asks a slot before the end | refused by 3 of 3 |
| C2 | | the long leaves after the end | accepted, `cfaedba6...4bf3` |
| R1 | offchain, test oracles | the long, signed by two oracles, before the end | refused by the server, `FORFEIT_CLOSURE_LOCKED` |
| R2 | | a batch renews the coin into the script with the shorter delay | accepted, 4608 -> 4096 s, fee 12 sats |
| R3 | | the long on the renewed coin, before the end | refused by the server, `FORFEIT_CLOSURE_LOCKED` |
| R4 | | the long on the renewed coin, after the end | accepted, `635e7421...53b4` |
| U1 | U, V, W | unroll, without a signature of long or short | onchain, `3764d63f...b23e` |
| U2 | onchain, test oracles | the long right after the unroll | refused by Bitcoin, `non-BIP68-final` |
| U3 | | the long after the short's delay, before its own | refused by Bitcoin, `non-BIP68-final` |
| U4 | | the same, with the short's delay in the transaction | refused by Bitcoin, `Locktime requirement not satisfied` |
| U5 | | the long after its own delay (not shown in experiment 20) | accepted, `519a631b...13b3` |
| V1 | onchain, Nostracles | the short, before the long can | accepted, `f3be7246...d6b6` |
| W1 | onchain, Nostracles | the long asks a slot before the end | refused by 3 of 3 |
| W2 | | the long after its own delay | accepted, `b6c24ded...ee04` |

A refusal counts only with the expected reason. The three onchain payouts are confirmed.

Onchain, the long's leaf opened 11 minutes after the end of the term (chain time 09:40:52, end 09:30:11): the delay is rounded up to steps of 512 s and counts from the block that put the coin onchain. That is the late exit that was accepted for v9.

The run was stopped once, one minute after the coins were made, to fix the script: V and W had the same terms and so the same script, and both were read as one coin. It went on with the same coins; B1, C1 and R1 are from before the stop.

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
