# Competitive Landscape: Trustless, Permissionless Digital Fiat

*Status: December 2026. p2pFiat runs on Mutinynet (testnet) only.*

p2pFiat is not the first attempt at a trustless, permissionless digital dollar, not even on Bitcoin. This page compares it with the projects that came before or run alongside it, and states what it does differently. Corrections are welcome as issues or pull requests.

## Positioning

> As far as we know, p2pFiat is the first self-custodial, peer-to-peer USD/EUR position on Ark: no issuer, no token, no governance, and oracles that can never pay out on their own.

The narrower claim is deliberate:
- **Across all chains:** Liquity (2021) delivers trustless, permissionless dollars earlier and more strongly, on Ethereum.
- **On Bitcoin:** 10101 and Stable Channels offered self-custodial, peer-to-peer dollar balances on Lightning before p2pFiat.

## Criteria

A project meets the bar when all three hold:

1. **Trustless:** no custodian or issuer, and no single party that can take or freeze a user's funds.
2. **Permissionless:** anyone can take part, as a user, as a liquidity provider and ideally as an oracle, without KYC or an allowlist.
3. **Digital fiat:** the user's balance tracks USD or EUR.

## Comparison

The projects fall into three groups, by whom a user must trust. Within each group they are sorted by year.

### 1. Trust-minimized: self-custody, no issuer

Users keep their own keys. What remains is trust in a price oracle and in the liveness of an operator or counterparty.

| Project | Since | Layer | Model | Remaining trust | Permissionless? |
|---|---|---|---|---|---|
| Liquity LUSD | 2021 | Ethereum | Immutable contracts, no governance, ETH collateral | The price oracle (Chainlink) | Yes |
| 10101 | 2023 | Lightning + DLCs | Self-custodial "Synthetic USD" via DLCs; the closest predecessor in design | The oracle and a coordinator | Largely |
| Stable Channels | 2023 | Lightning | Peer-to-peer: a stability seeker is paired with a BTC-risk taker, settled frequently; open source, OpenSats-funded | The price feed; the app must be online often | Yes |
| DLC Markets | 2024 | Bitcoin L1 DLCs | Non-custodial derivatives; no stable balance as a product | The oracle | Yes |
| **p2pFiat** | 2026 (testnet) | Ark (Arkade) + DLCs + Nostr | Peer-to-peer contract between a fiat-stable side and a leveraged BTC side; oracles over Nostr; offchain dispute and L1 exit paths | Ark server liveness and coin expiry; an oracle majority plus one party within the 1% band (see below) | Users and LPs yes; the oracle set is fixed in the app today |

### 2. Partly trusted: governance, elected parties, validators or co-signers

No single custodian, but a group that users do not choose per contract can change the rules, set prices or block funds.

| Project | Since | Layer | Model | Remaining trust | Permissionless? |
|---|---|---|---|---|---|
| BitShares bitUSD | 2014 | Own chain | Collateralised in BTS | Price feeds from elected witnesses | Yes |
| MakerDAO DAI | 2017 | Ethereum | Collateralised debt positions | Governance; later largely USDC collateral | Yes |
| Mezo MUSD, Money on Chain DOC | 2019–2025 | Sidechains (Mezo, RSK) | Liquity-style collateralised debt positions | The sidechain's validators or federation | Yes |
| Ducat UNIT | 2026 | Bitcoin L1 | Borrowing against BTC in Taproot vaults | Co-signing guardians (FROST), elected through a governance token | Partly |

### 3. Custodial or issuer-backed

A company, federation or issuer holds the funds or can freeze them.

| Project | Since | Layer | Model | Remaining trust | Permissionless? |
|---|---|---|---|---|---|
| USDT on Liquid, Taproot Assets, RGB; Arkade Assets | 2019–2026 | Various | Issuer token (Tether) | The issuer, which can freeze | No |
| Galoy Stablesats | 2022 | Lightning (custodial wallet) | USD balance hedged by the operator on a derivatives exchange | The operator and the exchange | No |
| Fedimint stability pools | 2024 | Federated mint | Stable balance inside a federation | The federation, which holds the funds | No |
| Hermetica | 2024 | Stacks | Marketed as BTC-backed; its August 2026 attestation showed mostly tokenised preferred stock on Ethereum | The issuer and its off-chain backing | — |

Notes:
- The status of 10101 has not been verified for this page.
- Tether invested in Ark Labs in March 2026. Once USDT runs on Arkade, an issuer dollar will sit on the same layer as p2pFiat. The difference then is p2pFiat's "no issuer".

## Where p2pFiat still asks for trust

- **The Arkade server (Ark Labs)** cannot take a live coin: every coin has a unilateral exit to L1. It can refuse to co-sign or go offline, and then users take that exit. Coin expiry is a hard deadline: after expiry the server can sweep a coin that was neither renewed nor exited.
- **Nostracles** can never pay out on their own: every payout needs 2 of the 3 parties (app user, LP, oracle majority). Oracles together with one counterparty can still sign a false price within the 1% band. The early-exit proposal of 3 December 2026 reduces this.
- **The oracle set** is fixed in the app (`NOSTRACLE_POOL`). Anyone can be an LP over Nostr; anyone cannot yet be an oracle.
- **Mainnet:** p2pFiat runs on Mutinynet only. There are no LPs or Nostracles on mainnet yet.

## What p2pFiat does differently

- **Built on Ark.** No channel management, and no need to stay online as with Stable Channels.
- **Oracles over Nostr** that can never pay out alone and see as little as possible.
- **Exit paths.** An offchain dispute path (manifest v5) and a unilateral exit to L1, with a keyless watchtower as backup.
- **EUR as well as USD.**
- **No token, no governance, no issuer.**

## Sources

- [Spark: Bitcoin DLC use cases](https://www.spark.money/tools/bitcoin-dlc-use-cases), [Discreet Log Contracts](https://www.spark.money/research/discreet-log-contracts-bitcoin)
- [21btc.cc: stablecoins on Bitcoin](https://21btc.cc/stablecoins)
- [Delving Bitcoin: Stable Channels](https://delvingbitcoin.org/t/stable-channels-peer-to-peer-dollar-balances-on-lightning/875), [OpenSats: Stable Channels](https://opensats.org/projects/stable-channels), [Stephan Livera SLP591](https://stephanlivera.com/episode/591/)
- [10101: synthetic stablecoins on Lightning](https://10101.substack.com/p/exploring-synthetic-stablecoins-on), [No BS Bitcoin: 10101 v1.2.5](https://www.nobsbitcoin.com/10101-v1-2-5-ios-beta/)
- [The Block: Tether backs Ark Labs](https://www.theblock.co/news/deals/2026-03-12-tether-backs-ark-labs-5-2-million-seed-raise-to-expand-stablecoin-and-programmable-finance-infrastructure-on-bitcoin-393198), [Ark Labs: seed round](https://arklabs.xyz/insights/ark-labs-raises-5-2m-backed-by-tether-to-build-programmable-finance-on-bitcoin)
- [Ducat: what is a Bitcoin-native stablecoin](https://www.ducatprotocol.com/blog/what-is-bitcoin-native-stablecoin), [Circle: Ducat Protocol](https://partners.circle.com/partner/ducat-protocol), [Crypto Briefing: Turbo UNIT](https://cryptobriefing.com/ducat-unit-stablecoin-cashu-turbo-unit/)
- [Liquity](https://www.liquity.org/), [Galoy Stablesats](https://stablesats.com/)
