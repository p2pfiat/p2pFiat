//! Nostr transport for the standalone watchtower:
//! 1. Receive `WatchtowerRequest::RegisterPackage` over NIP-17 private messages
//!    and reply with `WatchtowerReply::Registered` / `Rejected`.
//! 2. Fetch and cryptographically verify DLC oracle announcements (kind 88) and
//!    attestations (kind 89) published by *any* external oracle (single nostracle
//!    or 4-of-7 threshold oracle) on Nostr relays.

use crate::bounty::WatchtowerRole;
use crate::dispute::{
    assemble_dispute_tx_witness, build_watchtower_dispute_tx, dispute_leaves, leaf_request,
    plan_round1, plan_round2, verified_signers, DEFAULT_DISPUTE_MINER_FEE_SATS,
};
use crate::service::{WatchtowerReply, WatchtowerRequest, WatchtowerService};
use crate::storage::{PendingDispute, WatchState};
use anyhow::{anyhow, ensure, Context, Result};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use kormir::bitcoin::secp256k1::Secp256k1;
use kormir::bitcoin::Transaction;
use kormir::{OracleAnnouncement, OracleAttestation, Readable};
use nostr_sdk::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

pub const KIND_ANNOUNCEMENT: u16 = 88;
pub const KIND_ATTESTATION: u16 = 89;

/// Private NIP-17 delivery schema emitted by paid `nostracle` instances
/// (wire-compatible with `nostracle::zaps::BuyerMessage`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OracleBuyerMessage {
    Paid {
        event_id: String,
        announcement_id: String,
        maturity: u32,
    },
    Attestation {
        event_id: String,
        announcement_id: String,
        attestation: String,
    },
    Error {
        payment_hash: String,
        message: String,
    },
}

/// Economic viability check for a watchtower deciding whether to pay `nostracle`
/// zap fees on a unilateral exit dispute.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DisputeEconomics {
    pub bounty_sats: u64,
    pub onchain_fee_sats: u64,
    pub total_oracle_zap_sats: u64,
    pub net_profit_sats: i64,
    pub profitable: bool,
}

pub fn estimate_dispute_economics(
    bounty_sats: u64,
    onchain_fee_sats: u64,
    oracle_zap_sats: u64,
    quorum_threshold: u64,
    min_profit_sats: u64,
) -> DisputeEconomics {
    let total_oracle_zap_sats = oracle_zap_sats.saturating_mul(quorum_threshold);
    let total_cost = onchain_fee_sats.saturating_add(total_oracle_zap_sats);
    let net_profit_sats = bounty_sats as i64 - total_cost as i64;
    let profitable = bounty_sats >= total_cost.saturating_add(min_profit_sats);
    DisputeEconomics {
        bounty_sats,
        onchain_fee_sats,
        total_oracle_zap_sats,
        net_profit_sats,
        profitable,
    }
}

/// Placeholder for the future Nostracle Reputation & Trust Scoring mechanism.
///
/// Security invariant: quorum membership MUST be decided by reputation, track record,
/// historical price accuracy, and operator independence — NEVER by lowest `fee_sats`
/// (which would enable lowball / bait-and-switch Sybil attacks). `select_cheapest_quorum`
/// below is only meant to order zaps *within* an already-trusted quorum.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct OracleReputation {
    pub active_days: u64,
    pub fulfillment_rate: Option<f64>,
    pub avg_median_deviation_bps: Option<f64>,
    pub fee_commitment_violations: u32,
}

/// Advertised price quote from a competing `nostracle` on its `kind: 88` announcement.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OracleQuote {
    pub oracle_pk: PublicKey,
    pub announcement_id: EventId,
    pub event_id: String,
    pub fee_sats: u64,
}

/// Extract the advertised `["fee_sats", "<sats>"]` tag from a `kind: 88` announcement.
pub fn announcement_fee_sats(ev: &Event) -> u64 {
    ev.tags
        .iter()
        .map(|t| t.as_slice())
        .find(|s| s.first().map(String::as_str) == Some("fee_sats"))
        .and_then(|s| s.get(1))
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0)
}

/// Select the cheapest `threshold` distinct Nostracles from a pool of competing
/// `kind: 88` announcements within `max_total_zap_sats`.
///
/// Security invariants:
/// - Enforces `threshold >= 2` unless `allow_single_oracle` is explicitly true (prevents
///   single-oracle bribery where one cheap corrupt oracle could hijack settlement).
/// - Deduplicates by `oracle_pk` (keeps lowest fee per distinct oracle identity).
/// - Enforces `sum(fee_sats) <= max_total_zap_sats`.
pub fn select_cheapest_quorum(
    quotes: &[OracleQuote],
    threshold: usize,
    max_total_zap_sats: u64,
    allow_single_oracle: bool,
) -> Result<Vec<OracleQuote>> {
    ensure!(threshold >= 1, "quorum threshold must be >= 1");
    ensure!(
        threshold >= 2 || allow_single_oracle,
        "quorum threshold must be >= 2 to prevent single-oracle bribery"
    );

    let mut by_pk: HashMap<PublicKey, OracleQuote> = HashMap::new();
    for q in quotes {
        by_pk
            .entry(q.oracle_pk)
            .and_modify(|cur| {
                if q.fee_sats < cur.fee_sats {
                    *cur = q.clone();
                }
            })
            .or_insert_with(|| q.clone());
    }

    let mut distinct: Vec<OracleQuote> = by_pk.into_values().collect();
    ensure!(
        distinct.len() >= threshold,
        "only {} distinct oracles available, need {threshold}",
        distinct.len()
    );
    distinct.sort_by(|a, b| a.fee_sats.cmp(&b.fee_sats).then_with(|| a.oracle_pk.cmp(&b.oracle_pk)));

    let chosen: Vec<OracleQuote> = distinct.into_iter().take(threshold).collect();
    let total_cost: u64 = chosen.iter().map(|q| q.fee_sats).sum();
    ensure!(
        total_cost <= max_total_zap_sats,
        "cheapest {threshold} oracles cost {total_cost} sats, exceeding budget {max_total_zap_sats} sats"
    );
    Ok(chosen)
}

/// Build a NIP-57 `Kind::ZapRequest` to purchase a private `kind: 89` attestation
/// from a paid `nostracle` for `announcement_id`.
pub fn build_attestation_zap_request(
    buyer_keys: &Keys,
    oracle_pk: PublicKey,
    announcement_id: EventId,
    sats: u64,
    relays: &[String],
) -> Result<Event> {
    ensure!(sats > 0, "zap amount must be > 0 sats");
    let msat = sats.checked_mul(1000).ok_or_else(|| anyhow!("zap amount overflow"))?;
    let tags = vec![
        Tag::public_key(oracle_pk),
        Tag::event(announcement_id),
        Tag::custom(TagKind::custom("amount"), [msat.to_string()]),
        Tag::custom(TagKind::custom("relays"), relays.iter().cloned()),
    ];
    Ok(EventBuilder::new(Kind::ZapRequest, "").tags(tags).sign_with_keys(buyer_keys)?)
}

/// The relays the app sends on by default. A watchtower listens there whatever else it is set to.
pub const APP_RELAYS: [&str; 5] = [
    "wss://relay.primal.net",
    "wss://relay.snort.social",
    "wss://relay.ditto.pub",
    "wss://relay.satlantis.io",
    "wss://relay.nostr.net",
];

/// The configured relays and the app's.
pub fn with_app_relays(configured: &[String]) -> Vec<String> {
    let mut all = configured.to_vec();
    for r in APP_RELAYS {
        if !all.iter().any(|x| x.trim_end_matches('/') == r) {
            all.push(r.to_string());
        }
    }
    all
}

/// How often the watchtower looks whether oracles still work.
const ORACLE_LOOK_EVERY_SECS: u64 = 1_200;

/// Only a message this fresh gets an answer, and each one once.
const ANSWER_WITHIN_SECS: u64 = 1_800;

/// Connect a Nostr client using the watchtower's identity and configured relays.
pub async fn connect_client(keys: Keys, relays: &[String]) -> Result<Client> {
    let client = Client::new(keys);
    for r in relays {
        client.add_relay(r.as_str()).await?;
    }
    client.connect().await;
    client.wait_for_connection(Duration::from_secs(10)).await;
    Ok(client)
}

pub type ChunkBuf = HashMap<(PublicKey, String), (usize, BTreeMap<usize, String>)>;

/// Gift wraps a relay may return for one query, or replay when a subscription opens. NIP-59
/// randomizes their timestamps up to two days back, so these filters cannot be incremental:
/// without a limit a relay returns every stored wrap of the last days each time (the oracles'
/// version of this replayed hundreds of MB per reconnect).
pub const STORED_GIFT_WRAPS: usize = 200;

fn incoming_gift_wrap_filter(own_pk: PublicKey, now: u64) -> Filter {
    // NIP-59 randomizes gift-wrap timestamps up to 2 days into the past.
    let since = Timestamp::from(now.saturating_sub(3 * 86400));
    Filter::new()
        .kind(Kind::GiftWrap)
        .pubkey(own_pk)
        .since(since)
        .limit(STORED_GIFT_WRAPS)
}

/// Subscribe persistently to incoming NIP-17 GiftWraps addressed to this watchtower.
pub async fn subscribe_incoming_packages(
    client: &Client,
    own_pk: PublicKey,
    now: u64,
) -> Result<SubscriptionId> {
    let filter = incoming_gift_wrap_filter(own_pk, now);
    let output = client.subscribe(filter, None).await?;
    Ok(output.val)
}

/// Process a single incoming NIP-17 GiftWrap addressed to this watchtower,
/// returning `true` when a new exit package was registered.
pub async fn handle_incoming_gift_wrap(
    client: &Client,
    wt: &WatchtowerService,
    wrap: &Event,
    chunk_buf: &mut ChunkBuf,
    now: u64,
) -> Result<bool> {
    let Ok(gift) = client.unwrap_gift_wrap(wrap).await else {
        return Ok(false);
    };
    let Ok(req) = serde_json::from_str::<WatchtowerRequest>(&gift.rumor.content) else {
        return Ok(false);
    };
    let maybe_pkg: Option<Box<crate::storage::WatchtowerPackage>> = match req {
        WatchtowerRequest::RequestFaucet { address } => {
            let sender_hex = gift.sender.to_hex();
            if wt.storage.get_faucet_claim(&sender_hex).is_some() {
                return Ok(false);
            }
            let reply = match wt.send_mutinynet_faucet(&sender_hex, &address).await {
                Ok((txid, amount_sats)) => WatchtowerReply::FaucetSent {
                    txid,
                    amount_sats,
                    address,
                },
                Err(e) => {
                    log::warn!("faucet request from {} rejected: {e:#}", &sender_hex[..12]);
                    WatchtowerReply::Rejected {
                        package_id: "faucet".to_string(),
                        reason: format!("{e:#}"),
                        vtxo_outpoint: String::new(),
                    }
                }
            };
            let _ = client
                .send_private_msg(gift.sender, serde_json::to_string(&reply)?, [])
                .await;
            return Ok(false);
        }
        WatchtowerRequest::ReleaseCoin { vtxo_outpoint, released_at, sig } => {
            match wt.release_coin(&vtxo_outpoint, released_at, &sig, now) {
                Ok(n) if n > 0 => log::info!("the user released {vtxo_outpoint}: spent offchain"),
                Ok(_) => {}
                Err(e) => log::warn!("release of {vtxo_outpoint} refused: {e:#}"),
            }
            return Ok(false);
        }
        WatchtowerRequest::RegisterPackage { package } => Some(package),
        WatchtowerRequest::RegisterPackageChunk {
            package_id,
            chunk_index,
            total_chunks,
            data,
        } => {
            if total_chunks == 0 || total_chunks > 32 || chunk_index >= total_chunks {
                return Ok(false);
            }
            let entry = chunk_buf
                .entry((gift.sender, package_id.clone()))
                .or_insert_with(|| (total_chunks, BTreeMap::new()));
            if entry.0 != total_chunks {
                return Ok(false);
            }
            entry.1.insert(chunk_index, data);
            if entry.1.len() < total_chunks {
                None
            } else {
                let assembled: String = (0..total_chunks)
                    .filter_map(|i| entry.1.get(&i).map(String::as_str))
                    .collect();
                chunk_buf.remove(&(gift.sender, package_id.clone()));
                match serde_json::from_str::<crate::storage::WatchtowerPackage>(&assembled) {
                    Ok(pkg) => Some(Box::new(pkg)),
                    Err(e) => {
                        log::debug!("invalid chunked package {package_id}: {e:#}");
                        None
                    }
                }
            }
        }
    };

    let Some(package) = maybe_pkg else {
        return Ok(false);
    };
    let pkg_id = package.id.clone();
    let vtxo_outpoint = package.vtxo_outpoint.clone();
    let bounty_sats = package.bounty.amount_sats;
    // relays hand out old messages at every look: answer each once, and only while it is fresh
    let sent_at = gift.rumor.created_at.as_secs();
    let answer = now.saturating_sub(sent_at) <= ANSWER_WITHIN_SECS
        && wt.answered.lock().unwrap().insert(wrap.id.to_hex());
    let mut is_new = false;
    let reply = match wt.register_new_package(*package, now) {
        Ok((role, new)) => {
            is_new = new;
            let role_str = match role {
                WatchtowerRole::Primary => "primary".to_string(),
                WatchtowerRole::Backup { csv_blocks } => {
                    format!("backup(csv={csv_blocks})")
                }
            };
            if new {
                log::info!(
                    "registered package {pkg_id} ({vtxo_outpoint}) via NIP-17 ({role_str}, bounty {bounty_sats} sats)"
                );
            }
            WatchtowerReply::Registered {
                package_id: pkg_id,
                role: role_str,
                bounty_sats,
                vtxo_outpoint,
            }
        }
        Err(e) => {
            if answer {
                log::warn!("rejected package {pkg_id} ({vtxo_outpoint}): {e:#}");
            }
            WatchtowerReply::Rejected {
                package_id: pkg_id,
                reason: format!("{e:#}"),
                vtxo_outpoint,
            }
        }
    };
    if answer {
        let _ = client
            .send_private_msg(gift.sender, serde_json::to_string(&reply)?, [])
            .await;
    }
    Ok(is_new)
}

/// Scan incoming NIP-17 GiftWraps addressed to this watchtower, register valid
/// exit packages, and send NIP-17 replies back to the sender.
pub async fn process_incoming_packages(
    client: &Client,
    wt: &WatchtowerService,
    now: u64,
) -> Result<usize> {
    let own_pk = wt.wallet.nostr_keys().public_key();
    let filter = incoming_gift_wrap_filter(own_pk, now);
    let wraps = client.fetch_events(filter, Duration::from_secs(10)).await?;
    let mut registered = 0;
    let mut chunk_buf: ChunkBuf = HashMap::new();

    for wrap in wraps.iter() {
        if handle_incoming_gift_wrap(client, wt, wrap, &mut chunk_buf, now).await? {
            registered += 1;
        }
    }
    Ok(registered)
}

/// Overlap when fetching an oracle's kind-88/89 events incrementally, so an event that reached
/// a relay late (or with a slightly older `created_at`) is still seen.
pub const ORACLE_FETCH_OVERLAP_SECS: u64 = 600;
/// How often the watchtower rescans its own NIP-17 inbox for paid attestations. GiftWrap
/// timestamps are randomized up to two days back, so this scan cannot be incremental and is the
/// most expensive fetch: it runs at most this often, not on every tick.
pub const GIFT_WRAP_RESCAN_SECS: u64 = 15 * 60;
const MAX_SEEN_WRAPS: usize = 10_000;
/// Most events one oracle fetch may return.
pub const ORACLE_FETCH_LIMIT: usize = 500;
/// How long after its maturity an attestation is still looked for. Nostracle attests within an
/// hour; two days leave room for an oracle that was down.
pub const ATTESTATION_LATE_SECS: u64 = 2 * 86400;

/// The maturity (unix seconds) in a Nostracle DLC event id such as `BTCUSD-1765000000`.
pub fn event_maturity(event_id: &str) -> Option<u64> {
    let (_, m) = event_id.rsplit_once('-')?;
    m.parse().ok()
}

/// Which of an oracle's attestations to fetch for the wanted DLC events.
#[derive(Debug, PartialEq, Eq)]
pub enum AttestationWindow {
    /// No wanted event has matured: nothing can be attested yet.
    NotYet,
    /// Attestations created in this window (`until` None: up to now).
    Window { since: u64, until: Option<u64> },
    /// An event id without a maturity: fall back to the oracle's announcements and attestations.
    Unknown,
}

/// An attestation is signed at or after its event's maturity, so the window starts at the
/// earliest wanted maturity (or the last fetch, if later) and ends a while after the latest one.
pub fn attestation_window<'a>(
    wanted: impl IntoIterator<Item = &'a String>,
    last_since: Option<u64>,
    now: u64,
) -> AttestationWindow {
    let mut maturities = Vec::new();
    for ev in wanted {
        match event_maturity(ev) {
            Some(m) => maturities.push(m),
            None => return AttestationWindow::Unknown,
        }
    }
    let (Some(&first), Some(&last)) = (maturities.iter().min(), maturities.iter().max()) else {
        return AttestationWindow::NotYet;
    };
    if now < first {
        return AttestationWindow::NotYet;
    }
    let floor = first.saturating_sub(ORACLE_FETCH_OVERLAP_SECS);
    let since = last_since.map_or(floor, |s| s.max(floor));
    let end = last.saturating_add(ATTESTATION_LATE_SECS);
    let until = (now > end).then_some(end);
    if until.is_some_and(|u| u < since) {
        return AttestationWindow::NotYet; // already covered by an earlier fetch
    }
    AttestationWindow::Window { since, until }
}

/// The DLC event id an attestation event claims, read without verifying it.
fn claimed_event_id(ev: &Event) -> Option<String> {
    let bytes = B64.decode(ev.content.trim()).ok()?;
    let att = OracleAttestation::read(&mut std::io::Cursor::new(bytes)).ok()?;
    Some(att.event_id)
}

/// Fetch announcements by nostr id and keep the verified ones of wanted DLC events.
async fn fetch_announcements(
    client: &Client,
    cache: &mut OracleFeedCache,
    oracle: PublicKey,
    ids: BTreeSet<EventId>,
    wanted_ids: &HashSet<String>,
) {
    if ids.is_empty() {
        return;
    }
    let filter = Filter::new()
        .author(oracle)
        .kind(Kind::Custom(KIND_ANNOUNCEMENT))
        .ids(ids);
    let Ok(events) = client.fetch_events(filter, Duration::from_secs(10)).await else {
        return;
    };
    for ev in events.into_iter() {
        if let Ok(ann) = verify_announcement(&ev, &oracle) {
            if wanted_ids.contains(&ann.oracle_event.event_id) {
                cache.anns.insert((oracle, ev.id), ann);
            }
        }
    }
}

/// What the watchtower already knows from the oracles, kept across ticks so a tick does not
/// download every oracle's whole history again (that was hundreds of KB/s on a home connection).
#[derive(Default)]
pub struct OracleFeedCache {
    /// Verified attestations, by DLC event id. An attestation never changes once signed.
    found: HashMap<String, OracleAttestation>,
    /// Verified announcements of wanted events, by (oracle, nostr event id).
    anns: HashMap<(PublicKey, EventId), OracleAnnouncement>,
    /// Start time of the last successful fetch per oracle.
    last_fetch: HashMap<PublicKey, u64>,
    /// Wanted (oracle, DLC event id) pairs already covered by a full fetch.
    known_wanted: HashSet<(PublicKey, String)>,
    last_wrap_scan: Option<u64>,
    seen_wraps: HashSet<EventId>,
}

impl OracleFeedCache {
    /// `since` for the next fetch of `oracle`: `None` (full history) until a fetch succeeded.
    pub fn since_for(&self, oracle: &PublicKey) -> Option<u64> {
        self.last_fetch
            .get(oracle)
            .map(|t| t.saturating_sub(ORACLE_FETCH_OVERLAP_SECS))
    }

    /// Note the wanted pairs; an oracle with a pair not seen before gets one full fetch again,
    /// since its announcement may be older than the last incremental window.
    pub fn note_wanted(&mut self, wanted: &BTreeSet<(PublicKey, String)>) {
        for w in wanted {
            if self.known_wanted.insert(w.clone()) {
                self.last_fetch.remove(&w.0);
            }
        }
    }

    pub fn record_fetch(&mut self, oracle: PublicKey, started_at: u64) {
        self.last_fetch.insert(oracle, started_at);
    }

    pub fn wrap_scan_due(&self, now: u64) -> bool {
        self.last_wrap_scan
            .map_or(true, |t| now >= t.saturating_add(GIFT_WRAP_RESCAN_SECS))
    }

    fn mark_wrap_seen(&mut self, id: EventId) {
        if self.seen_wraps.len() >= MAX_SEEN_WRAPS {
            self.seen_wraps.clear();
        }
        self.seen_wraps.insert(id);
    }
}

/// Fetch and verify kind-88/89 DLC attestations from Nostr relays for all
/// external `(oracle_pubkey, oracle_event_id)` pairs referenced by active
/// watched contracts.
///
/// Only oracles with a wanted attestation still missing are asked, and only for events since
/// their last fetch (see [`OracleFeedCache`]).
///
/// Returns a map keyed by `oracle_event_id`.
pub async fn fetch_external_attestations(
    client: &Client,
    wt: &WatchtowerService,
    cache: &mut OracleFeedCache,
    now: u64,
) -> Result<HashMap<String, OracleAttestation>> {
    let mut wanted_events: BTreeSet<(PublicKey, String)> = BTreeSet::new();
    for c in wt.storage.list() {
        if let (Some(pk_str), Some(ev_id)) = (&c.package.oracle_pubkey, &c.package.oracle_event_id) {
            if let Ok(pk) = PublicKey::parse(pk_str) {
                wanted_events.insert((pk, ev_id.clone()));
            }
        }
    }
    cache.note_wanted(&wanted_events);

    let collect = |cache: &OracleFeedCache| -> HashMap<String, OracleAttestation> {
        wanted_events
            .iter()
            .filter_map(|(_, ev_id)| cache.found.get(ev_id).map(|a| (ev_id.clone(), a.clone())))
            .collect()
    };
    let missing: BTreeSet<PublicKey> = wanted_events
        .iter()
        .filter(|(_, ev_id)| !cache.found.contains_key(ev_id))
        .map(|(pk, _)| *pk)
        .collect();
    if missing.is_empty() {
        return Ok(collect(cache));
    }
    let wanted_ids_of = |pk: &PublicKey| -> HashSet<String> {
        wanted_events
            .iter()
            .filter(|(p, _)| p == pk)
            .map(|(_, e)| e.clone())
            .collect()
    };

    for oracle_pk in &missing {
        let wanted_ids = wanted_ids_of(oracle_pk);
        // Only attestations from the wanted events' maturity on, and their announcements by id:
        // an oracle's whole history (hundreds of announcements a day) is not needed.
        let filter = match attestation_window(&wanted_ids, cache.since_for(oracle_pk), now) {
            AttestationWindow::NotYet => continue,
            AttestationWindow::Window { since, until } => {
                let f = Filter::new()
                    .author(*oracle_pk)
                    .kind(Kind::Custom(KIND_ATTESTATION))
                    .since(Timestamp::from(since))
                    .limit(ORACLE_FETCH_LIMIT);
                match until {
                    Some(u) => f.until(Timestamp::from(u)),
                    None => f,
                }
            }
            AttestationWindow::Unknown => {
                let f = Filter::new()
                    .author(*oracle_pk)
                    .kinds([Kind::Custom(KIND_ANNOUNCEMENT), Kind::Custom(KIND_ATTESTATION)])
                    .limit(ORACLE_FETCH_LIMIT);
                match cache.since_for(oracle_pk) {
                    Some(since) => f.since(Timestamp::from(since)),
                    None => f,
                }
            }
        };
        let Ok(events) = client.fetch_events(filter, Duration::from_secs(10)).await else {
            continue;
        };
        cache.record_fetch(*oracle_pk, now);
        let mut atts: Vec<Event> = Vec::new();
        for ev in events.into_iter() {
            if ev.kind == Kind::Custom(KIND_ANNOUNCEMENT) {
                if cache.anns.contains_key(&(*oracle_pk, ev.id)) {
                    continue;
                }
                if let Ok(ann) = verify_announcement(&ev, oracle_pk) {
                    if wanted_ids.contains(&ann.oracle_event.event_id) {
                        cache.anns.insert((*oracle_pk, ev.id), ann);
                    }
                }
            } else if ev.kind == Kind::Custom(KIND_ATTESTATION)
                && claimed_event_id(&ev).is_some_and(|id| wanted_ids.contains(&id))
            {
                atts.push(ev);
            }
        }
        let need: BTreeSet<EventId> = atts
            .iter()
            .filter_map(|a| a.tags.event_ids().next().copied())
            .filter(|id| !cache.anns.contains_key(&(*oracle_pk, *id)))
            .collect();
        fetch_announcements(client, cache, *oracle_pk, need, &wanted_ids).await;
        for att_ev in atts {
            let Some(ann_id) = att_ev.tags.event_ids().next().copied() else { continue };
            let Some(ann) = cache.anns.get(&(*oracle_pk, ann_id)) else { continue };
            let Ok(att) = verify_attestation(&att_ev, ann) else { continue };
            if wanted_ids.contains(&att.event_id) {
                cache.found.insert(att.event_id.clone(), att);
            }
        }
    }

    // Pay-on-Dispute path: also scan private NIP-17 GiftWraps addressed to this watchtower
    // for paid `nostracle` attestations (`OracleBuyerMessage::Attestation`). One is only of use for a
    // coin that comes onchain, and each scan downloads the mailbox of three days from every relay.
    let missing_onchain = wt.storage.list().iter().any(|c| {
        matches!(c.state, WatchState::Unrolling { .. } | WatchState::VtxoConfirmed { .. })
            && wanted_events.iter().any(|(pk, ev_id)| {
                c.package.oracle_event_id.as_ref() == Some(ev_id)
                    && c.package.oracle_pubkey.as_deref().and_then(|p| PublicKey::parse(p).ok()) == Some(*pk)
                    && !cache.found.contains_key(ev_id)
            })
    });
    if missing_onchain && cache.wrap_scan_due(now) {
        let own_pk = wt.wallet.nostr_keys().public_key();
        let since = Timestamp::from(now.saturating_sub(3 * 86400));
        let wrap_filter = Filter::new()
            .kind(Kind::GiftWrap)
            .pubkey(own_pk)
            .since(since)
            .limit(STORED_GIFT_WRAPS);
        if let Ok(wraps) = client.fetch_events(wrap_filter, Duration::from_secs(10)).await {
            cache.last_wrap_scan = Some(now);
            let oracles: HashSet<PublicKey> = wanted_events.iter().map(|(pk, _)| *pk).collect();
            for wrap in wraps.iter() {
                if cache.seen_wraps.contains(&wrap.id) {
                    continue;
                }
                let Ok(gift) = client.unwrap_gift_wrap(wrap).await else {
                    cache.mark_wrap_seen(wrap.id);
                    continue;
                };
                if !oracles.contains(&gift.sender) {
                    cache.mark_wrap_seen(wrap.id);
                    continue;
                }
                let Ok(OracleBuyerMessage::Attestation {
                    event_id,
                    announcement_id,
                    attestation,
                }) = serde_json::from_str::<OracleBuyerMessage>(&gift.rumor.content)
                else {
                    cache.mark_wrap_seen(wrap.id);
                    continue;
                };
                if !wanted_events.contains(&(gift.sender, event_id.clone())) {
                    continue;
                }
                // Not marked seen until it verified: its announcement may arrive in a later fetch
                let Ok(ann_id) = EventId::from_hex(&announcement_id) else { continue };
                if !cache.anns.contains_key(&(gift.sender, ann_id)) {
                    let ids = BTreeSet::from([ann_id]);
                    fetch_announcements(client, cache, gift.sender, ids, &wanted_ids_of(&gift.sender)).await;
                }
                let Some(ann) = cache.anns.get(&(gift.sender, ann_id)) else { continue };
                let Ok(att_ev) = Event::from_json(&attestation) else { continue };
                if att_ev.pubkey != gift.sender {
                    continue;
                }
                if let Ok(att) = verify_attestation(&att_ev, ann) {
                    cache.found.insert(att.event_id.clone(), att);
                    cache.mark_wrap_seen(wrap.id);
                }
            }
        }
    }
    Ok(collect(cache))
}

/// Verify a kind-88 DLC oracle announcement against `expected_oracle`.
pub fn verify_announcement(ev: &Event, expected_oracle: &PublicKey) -> Result<OracleAnnouncement> {
    ensure!(ev.kind == Kind::Custom(KIND_ANNOUNCEMENT), "not kind 88");
    ev.verify().context("nostr announcement signature")?;
    let bytes = B64.decode(ev.content.trim()).context("announcement not base64")?;
    let ann = OracleAnnouncement::read(&mut std::io::Cursor::new(bytes))
        .map_err(|e| anyhow!("decode announcement: {e:?}"))?;
    ensure!(
        ann.oracle_public_key.serialize() == expected_oracle.to_bytes(),
        "announcement oracle_public_key mismatch"
    );
    ann.validate(&Secp256k1::verification_only())
        .map_err(|e| anyhow!("announcement signature invalid: {e:?}"))?;
    Ok(ann)
}

/// Verify a kind-89 DLC oracle attestation against its verified announcement.
pub fn verify_attestation(ev: &Event, ann: &OracleAnnouncement) -> Result<OracleAttestation> {
    ensure!(ev.kind == Kind::Custom(KIND_ATTESTATION), "not kind 89");
    ev.verify().context("nostr attestation signature")?;
    let bytes = B64.decode(ev.content.trim()).context("attestation not base64")?;
    let att = OracleAttestation::read(&mut std::io::Cursor::new(bytes))
        .map_err(|e| anyhow!("decode attestation: {e:?}"))?;
    ensure!(att.event_id == ann.oracle_event.event_id, "event_id mismatch");
    att.validate(&Secp256k1::verification_only(), ann)
        .map_err(|e| anyhow!("attestation signatures invalid: {e:?}"))?;
    Ok(att)
}

/// Fetch live BTC/<currency> median spot price from Coinbase, Kraken, Bitstamp and DIA.
pub async fn fetch_live_spot_price(http: &reqwest::Client, currency: &str) -> Result<f64> {
    let cur = currency.trim().to_uppercase();
    let mut prices: Vec<f64> = Vec::new();

    // 1. Coinbase
    if let Ok(resp) = http
        .get(format!("https://api.coinbase.com/v2/prices/BTC-{cur}/spot"))
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        if let Ok(val) = resp.json::<serde_json::Value>().await {
            if let Some(p) = val
                .pointer("/data/amount")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<f64>().ok())
            {
                if p.is_finite() && p > 0.0 {
                    prices.push(p);
                }
            }
        }
    }

    // 2. Kraken
    let kraken_pair = match cur.as_str() {
        "EUR" => "XXBTZEUR",
        _ => "XXBTZUSD",
    };
    if let Ok(resp) = http
        .get(format!("https://api.kraken.com/0/public/Ticker?pair={kraken_pair}"))
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        if let Ok(val) = resp.json::<serde_json::Value>().await {
            if let Some(p) = val
                .pointer(&format!("/result/{kraken_pair}/c/0"))
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<f64>().ok())
            {
                if p.is_finite() && p > 0.0 {
                    prices.push(p);
                }
            }
        }
    }

    // 3. Bitstamp
    let bs_pair = format!("btc{}", cur.to_lowercase());
    if let Ok(resp) = http
        .get(format!("https://www.bitstamp.net/api/v2/ticker/{bs_pair}/"))
        .timeout(Duration::from_secs(5))
        .send()
        .await
    {
        if let Ok(val) = resp.json::<serde_json::Value>().await {
            if let Some(p) = val
                .pointer("/last")
                .and_then(|v| v.as_str())
                .and_then(|s| s.parse::<f64>().ok())
            {
                if p.is_finite() && p > 0.0 {
                    prices.push(p);
                }
            }
        }
    }

    // 4. DIA quotes BTC in USD only (no public BTC/EUR feed): used directly for USD, and for EUR
    //    converted with the exchanges' EUR/USD pairs (see `usd_per_eur_rate`).
    const DIA: &str =
        "https://api.diadata.org/v1/assetQuotation/Bitcoin/0x0000000000000000000000000000000000000000";
    let dia_price = |v: serde_json::Value| v.pointer("/Price").and_then(|p| p.as_f64());
    match cur.as_str() {
        "USD" => prices.extend(fetch_number(http, DIA, dia_price).await),
        "EUR" => {
            let text = |v: Option<&serde_json::Value>| v.and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok());
            let (dia, kraken, coinbase, bitstamp) = tokio::join!(
                fetch_number(http, DIA, dia_price),
                fetch_number(http, "https://api.kraken.com/0/public/Ticker?pair=ZEURZUSD", |v| {
                    text(v.pointer("/result/ZEURZUSD/c/0"))
                }),
                fetch_number(http, "https://api.coinbase.com/v2/prices/EUR-USD/spot", |v| {
                    text(v.pointer("/data/amount"))
                }),
                fetch_number(http, "https://www.bitstamp.net/api/v2/ticker/eurusd/", |v| {
                    text(v.pointer("/last"))
                }),
            );
            let rates: Vec<f64> = [kraken, coinbase, bitstamp].into_iter().flatten().collect();
            if let (Some(dia), Some(rate)) = (dia, usd_per_eur_rate(&rates)) {
                prices.push(dia / rate);
            }
        }
        _ => {}
    }

    ensure!(
        !prices.is_empty(),
        "failed to fetch live BTC/{cur} spot price from any exchange"
    );
    Ok(median(&mut prices))
}

/// GET `url` and read one positive number from its JSON; `None` when that fails.
async fn fetch_number(
    http: &reqwest::Client,
    url: &str,
    read: impl Fn(serde_json::Value) -> Option<f64>,
) -> Option<f64> {
    let resp = http.get(url).timeout(Duration::from_secs(5)).send().await.ok()?;
    let v = resp.json::<serde_json::Value>().await.ok()?;
    read(v).filter(|p| p.is_finite() && *p > 0.0)
}

/// Median; the average of the middle two for an even count, like the LP's `fetchBtcSpot`.
fn median(xs: &mut [f64]) -> f64 {
    xs.sort_by(|a, b| a.total_cmp(b));
    let mid = xs.len() / 2;
    if xs.len() % 2 == 1 {
        xs[mid]
    } else {
        (xs[mid - 1] + xs[mid]) / 2.0
    }
}

/// Median of the exchanges' EUR/USD quotes, which are **USD per EUR** (~1.09): a USD price
/// becomes EUR by dividing. `None` unless at least 3 feeds agree within 1%.
fn usd_per_eur_rate(rates: &[f64]) -> Option<f64> {
    let mut rates: Vec<f64> = rates.iter().copied().filter(|r| *r > 0.5 && *r < 5.0).collect();
    if rates.len() < 3 {
        return None;
    }
    let m = median(&mut rates);
    let mut kept: Vec<f64> = rates.into_iter().filter(|r| ((r - m) / m).abs() <= 0.01).collect();
    (kept.len() >= 3).then(|| median(&mut kept))
}

#[cfg(test)]
mod spot_tests {
    use super::*;

    #[test]
    fn median_averages_the_middle_two() {
        assert_eq!(median(&mut [3.0, 1.0, 2.0]), 2.0);
        assert_eq!(median(&mut [4.0, 1.0, 3.0, 2.0]), 2.5);
        assert_eq!(median(&mut [7.0]), 7.0);
    }

    #[test]
    fn usd_per_eur_needs_three_agreeing_feeds_and_divides() {
        assert_eq!(usd_per_eur_rate(&[1.09, 1.094]), None, "two feeds");
        assert_eq!(usd_per_eur_rate(&[1.09, 1.094, 2.0]), None, "two agreeing feeds");
        assert_eq!(usd_per_eur_rate(&[1.09, 1.094, 109.0]), None, "out of range");
        let rate = usd_per_eur_rate(&[1.094, 1.09305, 1.09309]).unwrap();
        assert_eq!(rate, 1.09309);
        // rates and prices of 2026-11-29: BTC/USD 59,947 next to BTC/EUR 54,849
        assert!((59_947.0 / rate - 54_849.0).abs() < 54_849.0 * 0.001);
    }
}

/// Nostracles look for requests about every half minute (22 to 82 s measured on 2026-11-30).
const DISPUTE_RPC_TIMEOUT: Duration = Duration::from_secs(180);

/// Request BIP-340 Schnorr signatures over NIP-17 RPC (`sign_dispute`) from `oracle_pubkeys`
/// and wait up to `timeout` for `>= need` replies. `round` keeps request ids of a second round
/// apart from the first.
pub async fn request_dispute_signatures(
    client: &Client,
    own_pk: PublicKey,
    oracle_pubkeys: &[String],
    need: usize,
    rpc_params: &serde_json::Value,
    timeout: Duration,
    round: &str,
) -> Result<HashMap<String, String>> {
    let threshold = need;
    let mut req_ids: HashMap<String, String> = HashMap::new();
    let now_secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);

    for (idx, oracle_pk) in oracle_pubkeys.iter().enumerate() {
        let Ok(pk) = PublicKey::parse(oracle_pk) else { continue };
        let req_id = format!("wt-dispute-{round}-{now_secs}-{idx}");
        let envelope = serde_json::json!({
            "type": "p2pfiat-rpc-req",
            "reqId": req_id,
            "method": "sign_dispute",
            "params": rpc_params,
        });
        if client
            .send_private_msg(pk, envelope.to_string(), [])
            .await
            .is_ok()
        {
            req_ids.insert(req_id, oracle_pk.trim().to_lowercase());
        }
    }

    ensure!(
        req_ids.len() >= threshold,
        "only sent sign_dispute to {}/{} oracles",
        req_ids.len(),
        threshold
    );

    let deadline = tokio::time::Instant::now() + timeout;
    let mut sigs_by_pubkey: HashMap<String, String> = HashMap::new();
    // NIP-59 randomizes gift-wrap timestamps up to 48 hours into the past.
    let since = Timestamp::from(now_secs.saturating_sub(3 * 86400));

    while tokio::time::Instant::now() < deadline && sigs_by_pubkey.len() < threshold {
        tokio::time::sleep(Duration::from_secs(2)).await;
        let filter = Filter::new()
            .kind(Kind::GiftWrap)
            .pubkey(own_pk)
            .since(since)
            .limit(STORED_GIFT_WRAPS);
        let Ok(wraps) = client.fetch_events(filter, Duration::from_secs(5)).await else {
            continue;
        };
        for wrap in wraps.iter() {
            let Ok(gift) = client.unwrap_gift_wrap(wrap).await else { continue };
            let Ok(val) = serde_json::from_str::<serde_json::Value>(&gift.rumor.content) else {
                continue;
            };
            if val.get("type").and_then(|v| v.as_str()) != Some("p2pfiat-rpc-res") {
                continue;
            }
            let Some(req_id) = val.get("reqId").and_then(|v| v.as_str()) else { continue };
            let Some(expected_pk) = req_ids.get(req_id) else { continue };
            if gift.sender.to_hex().to_lowercase() != *expected_pk {
                continue;
            }
            if val.get("ok").and_then(|v| v.as_bool()) != Some(true) {
                continue;
            }
            if let Some(sig_hex) = val
                .pointer("/result/signature_hex")
                .and_then(|v| v.as_str())
            {
                sigs_by_pubkey.insert(expected_pk.clone(), sig_hex.to_string());
            }
        }
    }

    Ok(sigs_by_pubkey)
}

/// Look which oracles of the contracts that wait onchain still sign prices (kind 89). The client
/// checks the signature of every event, so a relay can hide an oracle but not invent one.
pub async fn note_working_oracles(client: &Client, wt: &WatchtowerService, last: &mut u64, now: u64) {
    let oracles = wt.oracles_to_watch();
    if oracles.is_empty() || now < *last + ORACLE_LOOK_EVERY_SECS {
        return;
    }
    *last = now;
    for pubkey in oracles {
        let Ok(pk) = PublicKey::from_hex(&pubkey) else { continue };
        let filter = Filter::new()
            .author(pk)
            .kind(Kind::Custom(KIND_ATTESTATION))
            .since(Timestamp::from(now.saturating_sub(crate::service::ORACLE_SEEN_SECS)))
            .limit(3);
        let Ok(events) = client.fetch_events(filter, Duration::from_secs(10)).await else { continue };
        for at in events.iter().filter(|e| e.pubkey == pk && e.verify().is_ok()).map(|e| e.created_at.as_secs()) {
            if at <= now + 600 {
                wt.note_oracle_seen(&pubkey, at);
            }
        }
    }
}

/// Kind of the Nostracles' public dispute signature records.
pub const KIND_DISPUTE_SIGNATURE: u16 = 8881;
/// How often the watchtower looks for records that prove an offchain spend.
pub const EXIT_RECORD_LOOK_EVERY_SECS: u64 = 600;

/// For coins the operator calls spent without proof, look for the contract's oracles' records of a
/// finished offchain exit (kind 8881 with the checkpoint signature). The client checks every
/// event's signature, and the record must name its own author, so a relay cannot invent one.
pub async fn note_exit_records(client: &Client, wt: &WatchtowerService, last: &mut u64, now: u64) {
    let coins = wt.unproven_spends();
    if coins.is_empty() || now < *last + EXIT_RECORD_LOOK_EVERY_SECS {
        return;
    }
    *last = now;
    for (outpoint, oracles) in coins {
        let authors: Vec<PublicKey> = oracles.iter().filter_map(|o| PublicKey::from_hex(o).ok()).collect();
        if authors.is_empty() {
            continue;
        }
        let filter = Filter::new()
            .authors(authors.clone())
            .kind(Kind::Custom(KIND_DISPUTE_SIGNATURE))
            .custom_tag(SingleLetterTag::lowercase(Alphabet::X), outpoint.clone())
            .limit(50);
        let Ok(events) = client.fetch_events(filter, Duration::from_secs(10)).await else { continue };
        for ev in events.iter().filter(|e| authors.contains(&e.pubkey) && e.verify().is_ok()) {
            if let Some(oracle) = finished_exit_record(&ev.content, &outpoint, &ev.pubkey.to_hex()) {
                wt.note_exit_record(&outpoint, &oracle, now);
            }
        }
    }
}

/// The oracle of a kind-8881 record that finished an offchain exit of `outpoint`: an Ark record
/// with the checkpoint signature, which the oracle gives only after the server signed the exit.
pub fn finished_exit_record(content: &str, outpoint: &str, author_hex: &str) -> Option<String> {
    let v: serde_json::Value = serde_json::from_str(content).ok()?;
    let s = |k: &str| v.get(k).and_then(|x| x.as_str()).unwrap_or("").trim().to_lowercase();
    let author = author_hex.trim().to_lowercase();
    let finished = s("dispute_mode") == "ark" && s("ck_signature_hex").len() == 128;
    (s("type") == "p2pfiat-dispute-signature"
        && s("vtxo_outpoint") == outpoint.trim().to_lowercase()
        && s("oracle_pubkey_hex") == author
        && finished)
        .then_some(author)
}

/// For any watched contract in `VtxoConfirmed` with a Leaf 2 `dispute` package & signed manifest,
/// fetch live spot, build the bounty-paying dispute tx, collect `k-of-n` Nostracle signatures
/// over NIP-17 RPC, and return the finalized consensus-ready transactions keyed by `package.id`.
pub async fn resolve_pending_disputes(
    client: &Client,
    http: &reqwest::Client,
    wt: &WatchtowerService,
    now: u64,
) -> Result<HashMap<String, Transaction>> {
    let own_pk = wt.wallet.nostr_keys().public_key();
    let mut resolved: HashMap<String, Transaction> = HashMap::new();
    let mut spot_cache: HashMap<String, f64> = HashMap::new();

    for c in wt.storage.list() {
        if !matches!(c.state, WatchState::VtxoConfirmed { .. }) {
            continue;
        }
        let Some(dispute) = &c.package.dispute else { continue };
        let Some(manifest) = &dispute.manifest else { continue };
        // Settling a v4 contract takes a key of the user or the LP: only its refund is left here
        if manifest.manifest_version >= 4 {
            continue;
        }
        // Before the end of the term the oracles sign only with the user's consent: wait for it
        if manifest.manifest_version == 3 && now < manifest.ends_at {
            continue;
        }

        // The oracles sign only once the contract's delay has passed; asking earlier wastes minutes
        match wt.ready_to_exit(&c).await {
            Ok(true) => {}
            Ok(false) => continue,
            Err(e) => {
                log::warn!("{}: cannot check the exit delay: {e:#}", c.package.id);
                continue;
            }
        }

        // A Nostracle that signed a dispute tx for this coin refuses every other tx for it, so
        // a retry must rebuild exactly the first attempt's tx: reuse its timestamp and spot.
        let cur = manifest.currency.trim().to_uppercase();
        let (dispute_ts, live_spot) = if let Some(p) = c.pending_dispute {
            (p.dispute_timestamp, p.live_spot)
        } else {
            let live_spot = if let Some(&p) = spot_cache.get(&cur) {
                p
            } else {
                match fetch_live_spot_price(http, &cur).await {
                    Ok(p) => {
                        spot_cache.insert(cur.clone(), p);
                        p
                    }
                    Err(e) => {
                        log::warn!("{}: Leaf 2 dispute skipped (no {cur} spot): {e:#}", c.package.id);
                        continue;
                    }
                }
            };
            let pending = PendingDispute { dispute_timestamp: now, live_spot };
            if let Err(e) = wt.storage.update(&c.package.id, |w| w.pending_dispute = Some(pending)) {
                log::warn!("{}: could not persist pending dispute: {e:#}", c.package.id);
                continue;
            }
            (now, live_spot)
        };

        let built = match build_watchtower_dispute_tx(
            dispute,
            &c.package.bounty,
            live_spot,
            dispute_ts,
            DEFAULT_DISPUTE_MINER_FEE_SATS,
        ) {
            Ok(b) => b,
            Err(e) => {
                log::warn!("{}: build Leaf 2 dispute tx failed: {e:#}", c.package.id);
                continue;
            }
        };

        let threshold = dispute.oracle_quorum.threshold;
        let leaves = dispute_leaves(dispute);
        let primary = match leaf_request(&built, dispute, &leaves[0]) {
            Ok(l) => l,
            Err(e) => {
                log::warn!("{}: Leaf 2 dispute leaf invalid: {e:#}", c.package.id);
                continue;
            }
        };
        let mut reqs = vec![primary];
        reqs.extend(leaves[1..].iter().filter_map(|spec| leaf_request(&built, dispute, spec).ok()));

        // Round 1: each oracle signs the fixed tx for a leaf that contains its own key (the
        // primary leaf if it is in it). A Nostracle refuses leaves without its key, so asking
        // everyone for the primary leaf would hide the online oracles outside it.
        let all_oracles: Vec<String> = dispute
            .oracle_quorum
            .oracles
            .iter()
            .map(|o| o.pubkey.trim().to_lowercase())
            .collect();
        let mut sigs_by_leaf: Vec<HashMap<String, String>> = vec![HashMap::new(); reqs.len()];
        for (idx, pks) in plan_round1(&reqs, &all_oracles) {
            match request_dispute_signatures(
                client,
                own_pk,
                &pks,
                pks.len(),
                &reqs[idx].rpc_params,
                DISPUTE_RPC_TIMEOUT,
                &format!("r1l{idx}"),
            )
            .await
            {
                Ok(s) => sigs_by_leaf[idx] = s,
                Err(e) => log::warn!("{}: Leaf 2 sign_dispute RPC failed (leaf {idx}): {e:#}", c.package.id),
            }
        }
        let verified: Vec<HashMap<String, [u8; 64]>> = reqs
            .iter()
            .zip(&sigs_by_leaf)
            .map(|(r, s)| verified_signers(r, s))
            .collect();
        if verified.iter().all(|m| m.is_empty()) {
            // Nobody signed, so no Nostracle locked this tx: the next cycle may build a fresh one.
            let _ = wt.storage.update(&c.package.id, |w| w.pending_dispute = None);
        }

        // Round 2: the primary leaf if all its oracles are live, else the first committed leaf
        // whose oracles all are; ask only those that have not signed that leaf yet.
        let Some((idx, missing)) = plan_round2(&reqs, &verified, threshold) else {
            log::warn!(
                "{}: fewer than {threshold} Nostracles answered for any dispute leaf",
                c.package.id
            );
            continue;
        };
        let mut sigs = sigs_by_leaf[idx].clone();
        if !missing.is_empty() {
            log::info!(
                "{}: asking {} to sign dispute leaf {idx}",
                c.package.id,
                missing.iter().map(|k| &k[..8]).collect::<Vec<_>>().join(", ")
            );
            match request_dispute_signatures(
                client,
                own_pk,
                &missing,
                missing.len(),
                &reqs[idx].rpc_params,
                DISPUTE_RPC_TIMEOUT,
                "r2",
            )
            .await
            {
                Ok(s) => sigs.extend(s),
                Err(e) => {
                    log::warn!("{}: Leaf 2 round-2 sign_dispute failed: {e:#}", c.package.id);
                    continue;
                }
            }
        }
        let leaf = reqs.swap_remove(idx);

        match assemble_dispute_tx_witness(&built, &leaf, threshold, &sigs) {
            Ok(final_tx) => {
                log::info!(
                    "{}: assembled autonomous Leaf 2 dispute tx ({cur} @ {live_spot:.2}, user={} sats, lp={} sats, bounty={} sats)",
                    c.package.id,
                    built.user_payout_sats,
                    built.lp_payout_sats,
                    built.bounty_sats
                );
                resolved.insert(c.package.id.clone(), final_tx);
            }
            Err(e) => {
                log::warn!("{}: Leaf 2 witness assembly failed: {e:#}", c.package.id);
            }
        }
    }

    Ok(resolved)
}

#[cfg(test)]
mod feed_cache_tests {
    use super::*;

    fn pk(n: u8) -> PublicKey {
        Keys::parse(&format!("{:064x}", n as u64 + 1)).unwrap().public_key()
    }

    #[test]
    fn first_fetch_is_full_then_incremental_with_overlap() {
        let mut c = OracleFeedCache::default();
        let o = pk(1);
        assert_eq!(c.since_for(&o), None);
        c.record_fetch(o, 10_000);
        assert_eq!(c.since_for(&o), Some(10_000 - ORACLE_FETCH_OVERLAP_SECS));
    }

    #[test]
    fn a_newly_wanted_event_forces_one_full_fetch_of_its_oracle() {
        let mut c = OracleFeedCache::default();
        let (o1, o2) = (pk(1), pk(2));
        let mut wanted = BTreeSet::from([(o1, "ev-a".to_string())]);
        c.note_wanted(&wanted);
        c.record_fetch(o1, 10_000);
        c.record_fetch(o2, 10_000);
        c.note_wanted(&wanted);
        assert!(c.since_for(&o1).is_some(), "same wanted set keeps the incremental window");
        wanted.insert((o1, "ev-b".to_string()));
        c.note_wanted(&wanted);
        assert_eq!(c.since_for(&o1), None, "new event of o1: full fetch again");
        assert!(c.since_for(&o2).is_some(), "other oracles stay incremental");
    }

    #[test]
    fn event_maturity_reads_nostracle_event_ids() {
        assert_eq!(event_maturity("BTCUSD-1765000000"), Some(1_765_000_000));
        assert_eq!(event_maturity("ev-a"), None);
        assert_eq!(event_maturity("nodash"), None);
    }

    #[test]
    fn attestation_window_starts_at_the_earliest_maturity() {
        let w = |ids: &[&str]| ids.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let a = w(&["BTCUSD-10000", "BTCEUR-20000"]);
        assert_eq!(attestation_window(&a, None, 5_000), AttestationWindow::NotYet);
        assert_eq!(
            attestation_window(&a, None, 12_000),
            AttestationWindow::Window { since: 10_000 - ORACLE_FETCH_OVERLAP_SECS, until: None }
        );
        // incremental after a fetch, never before the earliest maturity
        assert_eq!(
            attestation_window(&a, Some(15_000), 16_000),
            AttestationWindow::Window { since: 15_000, until: None }
        );
        assert_eq!(
            attestation_window(&a, Some(1_000), 16_000),
            AttestationWindow::Window { since: 10_000 - ORACLE_FETCH_OVERLAP_SECS, until: None }
        );
        // long after the latest maturity the window is closed at the end
        let end = 20_000 + ATTESTATION_LATE_SECS;
        assert_eq!(
            attestation_window(&a, None, end + 1),
            AttestationWindow::Window { since: 10_000 - ORACLE_FETCH_OVERLAP_SECS, until: Some(end) }
        );
        assert_eq!(attestation_window(&a, Some(end + 100), end + 200), AttestationWindow::NotYet);
        assert_eq!(attestation_window(&w(&["BTCUSD-1", "custom"]), None, 9), AttestationWindow::Unknown);
    }

    #[test]
    fn gift_wrap_rescan_is_rate_limited() {
        let mut c = OracleFeedCache::default();
        assert!(c.wrap_scan_due(1_000));
        c.last_wrap_scan = Some(1_000);
        assert!(!c.wrap_scan_due(1_000 + GIFT_WRAP_RESCAN_SECS - 1));
        assert!(c.wrap_scan_due(1_000 + GIFT_WRAP_RESCAN_SECS));
    }
}
