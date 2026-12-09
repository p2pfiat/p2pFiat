# iroh for p2pFiat (WebAssembly)

A small Rust wrapper around [iroh](https://github.com/n0-computer/iroh) 1.x, built to WebAssembly.
The web app and the LP (Node) load the same build from `web/src/iroh/`, which is committed, so
`npm run build` and the LP's Docker image need no Rust.

**What it carries.** One request per QUIC stream: a NIP-17 gift wrap in, a gift wrap out. These are
the same signed, encrypted messages as over Nostr; iroh only replaces the Nostr relays as the way
to deliver them. The app falls back to Nostr on any failure, with the same request id, and the LP
runs a request id once (`Nip17Peer._runRequest`).

**Relay only.** In WebAssembly iroh has no IP transports, and the wrapper adds no address lookup.
So an endpoint never learns, sends or publishes an IP address: the LP and the user see only each
other's endpoint id and relay URL. The iroh relay sees both IPs (for now n0's public relays, meant
for development and testing). `sharedIpAddrs()` is always empty, and the LP refuses to start iroh
if it is not.

**Who gets a route.** Only an LP, through the `iroh` field of its signed offer. Oracles and peer
orders never go over iroh.

Rebuild with `./build.sh` (see the requirements in it).
