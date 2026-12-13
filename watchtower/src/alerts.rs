//! Warnings to the user's own Nostr account when a contract coin is onchain.
//!
//! Either party can send the pre-signed refund, which pays the price of the last roll, a day after
//! the other exits open. A user who does not look for a day would lose the price change since then.
//! The watchtower has no keys to settle the contract, but it sees the coin and can send a message.

use anyhow::{ensure, Context, Result};
use kormir::bitcoin::hashes::{sha256, Hash, HashEngine};
use kormir::bitcoin::key::XOnlyPublicKey;
use kormir::bitcoin::secp256k1::{schnorr::Signature, Message, Secp256k1};
use nostr_sdk::prelude::*;
use serde::{Deserialize, Serialize};
use std::str::FromStr;
use std::time::Duration;

const TAG: &[u8] = b"p2pfiat/watchtower-alert/v1";
const APP_URL: &str = "https://p2pfiat.github.io/";
/// The second warning comes this long before the refund opens.
pub const REMIND_BEFORE_SECS: u64 = 6 * 3_600;
/// Pause between two looks at a coin, and between two tries to send a message.
pub const ALERT_EVERY_SECS: u64 = 300;
/// Relays that hold where people read their private messages (kind 10050).
pub const DISCOVERY_RELAYS: [&str; 3] = ["wss://purplepag.es", "wss://relay.damus.io", "wss://nos.lol"];

/// Where the user wants warnings, signed with the contract key: the LP knows the package too, and
/// must not be able to send the warnings elsewhere.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AlertSpec {
    /// Nostr pubkey (64 hex), or empty for no warnings.
    pub pubkey: String,
    pub created_at: u64,
    pub sig: String,
}

impl AlertSpec {
    pub fn digest(outpoint: &str, pubkey: &str, created_at: u64) -> [u8; 32] {
        let tag = sha256::Hash::hash(TAG);
        let mut e = sha256::Hash::engine();
        e.input(tag.as_ref());
        e.input(tag.as_ref());
        e.input(format!("{outpoint}|{pubkey}|{created_at}").as_bytes());
        sha256::Hash::from_engine(e).to_byte_array()
    }

    pub fn verify(&self, outpoint: &str, user_pubkey: &str) -> Result<()> {
        ensure!(self.pubkey.is_empty() || PublicKey::from_hex(&self.pubkey).is_ok(), "invalid alert pubkey");
        let key = XOnlyPublicKey::from_str(user_pubkey).context("invalid user_pubkey")?;
        let sig = Signature::from_str(&self.sig).context("invalid alert signature")?;
        let msg = Message::from_digest(Self::digest(outpoint, &self.pubkey, self.created_at));
        Secp256k1::verification_only()
            .verify_schnorr(&sig, &msg, &key)
            .context("the alert is not signed by the user")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AlertKind {
    /// Once per account, so the user sees that the warnings arrive.
    Welcome,
    Onchain,
    Reminder,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DueAlert {
    pub contract_id: String,
    pub to: String,
    pub kind: AlertKind,
    pub text: String,
}

/// The app's own ids only: the id comes from whoever registers the package, and must not become a
/// way to send somebody a text of one's own.
fn position_name(id: &str) -> String {
    let id = id.split('@').next().unwrap_or_default();
    let ok = id.len() <= 32 && id.strip_prefix("pos-").is_some_and(|r| !r.is_empty() && r.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
    if ok { format!("position {id}") } else { "a position of yours".to_string() }
}

/// `refund_opens`: when the refund at the old price can be sent, if there is one.
pub fn alert_text(kind: AlertKind, id: &str, refund_opens: Option<u64>, now: u64) -> String {
    let name = position_name(id);
    let footer = format!("This is an automatic message. It never asks for a key, a password or a payment.\n{APP_URL}");
    let deadline = match refund_opens {
        Some(at) if now < at => format!(
            "Open p2pFiat and settle it before {} UTC. From then on you or the LP can settle it at the old price of your last roll.",
            Timestamp::from(at).to_human_datetime().replace('T', " ").trim_end_matches('Z')
        ),
        Some(_) => "Open p2pFiat and settle it now: you or the LP can already settle it at the old price of your last roll.".into(),
        None => "Open p2pFiat and settle it.".into(),
    };
    match kind {
        AlertKind::Welcome => format!(
            "Your p2pFiat watchtower will warn you here when a position of yours goes onchain and needs you.\n\n{footer}"
        ),
        AlertKind::Onchain => format!("⚠️ p2pFiat: {name} is now on Bitcoin, outside Arkade. {deadline}\n\n{footer}"),
        AlertKind::Reminder => format!("⏰ p2pFiat reminder: {name} is still open on Bitcoin. {deadline}\n\n{footer}"),
    }
}

/// A public relay: people choose these themselves, and the watchtower must not be sent to hosts in
/// its own network.
fn is_public_relay(url: &str) -> bool {
    let Ok(u) = Url::parse(url) else { return false };
    let Some(host) = u.domain() else { return false }; // an IP address has none
    u.scheme() == "wss" && u.port().is_none() && host.contains('.') && ![".local", ".localhost", ".internal", ".lan", ".home", ".onion"].iter().any(|s| host.ends_with(s))
}

/// Send `text` as a private message (NIP-17) to the relays where the receiver reads those, and to
/// `relays`. Ok when at least one relay took it. Uses connections of its own, so the receiver's
/// relays do not stay in the watchtower's pool.
pub async fn send_alert(keys: Keys, relays: &[String], discovery: &[&str], to: &str, text: &str) -> Result<()> {
    let to = PublicKey::from_hex(to)?;
    let client = Client::new(keys);
    for r in relays.iter().map(String::as_str).chain(discovery.iter().copied()) {
        client.add_relay(r).await?;
    }
    client.connect().await;
    client.wait_for_connection(Duration::from_secs(8)).await;
    let inbox = client
        .fetch_events(Filter::new().kind(Kind::InboxRelays).author(to).limit(1), Duration::from_secs(8))
        .await
        .ok()
        .and_then(|evs| evs.into_iter().max_by_key(|e| e.created_at));
    let urls: Vec<String> = inbox
        .iter()
        .flat_map(|e| e.tags.iter())
        .filter_map(|t| match t.as_slice() {
            [name, url, ..] if name == "relay" && is_public_relay(url) => Some(url.clone()),
            _ => None,
        })
        .take(5)
        .collect();
    for u in &urls {
        let _ = client.add_relay(u.as_str()).await;
    }
    if !urls.is_empty() {
        client.connect().await;
        client.wait_for_connection(Duration::from_secs(8)).await;
    }
    let sent = client.send_private_msg(to, text, []).await;
    client.shutdown().await;
    let out = sent.context("send the alert")?;
    // someone who names inbox relays does not read elsewhere
    let reached = urls.is_empty() || out.success.iter().any(|s| urls.iter().any(|u| u.trim_end_matches('/') == s.to_string().trim_end_matches('/')));
    ensure!(!out.success.is_empty() && reached, "no relay of the receiver took the alert");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_users_signature_counts_and_it_fits_one_coin() {
        use kormir::bitcoin::secp256k1::{Keypair, SecretKey};
        let secp = Secp256k1::new();
        let pair = |b: u8| Keypair::from_secret_key(&secp, &SecretKey::from_slice(&[b; 32]).unwrap());
        let (user, lp) = (pair(2), pair(3));
        let to = pair(4).x_only_public_key().0.to_string();
        let sign = |k: &Keypair| secp.sign_schnorr_no_aux_rand(&Message::from_digest(AlertSpec::digest("aa:0", &to, 7)), k).to_string();
        let user_pub = user.x_only_public_key().0.to_string();
        let good = AlertSpec { pubkey: to.clone(), created_at: 7, sig: sign(&user) };
        good.verify("aa:0", &user_pub).unwrap();
        assert!(good.verify("bb:0", &user_pub).is_err());
        assert!(AlertSpec { created_at: 8, ..good.clone() }.verify("aa:0", &user_pub).is_err());
        assert!(AlertSpec { sig: sign(&lp), ..good }.verify("aa:0", &user_pub).is_err());
    }

    /// The same vector is in mvp/test/watchtower-alert.test.mjs.
    #[test]
    fn digest_matches_the_app() {
        assert_eq!(
            hex::encode(AlertSpec::digest(&format!("{}:0", "ab".repeat(32)), &"cd".repeat(32), 1_796_000_000)),
            "67db648d9ffa7c1b3ee715b10a6883eacfde1949c66283834e5278e1618332fe"
        );
    }

    #[test]
    fn texts_name_the_deadline_and_never_repeat_a_foreign_id() {
        let t = alert_text(AlertKind::Onchain, "pos-61e7aa326739@ab", Some(1_796_000_000), 1_795_000_000);
        assert!(t.contains("position pos-61e7aa326739 is now on Bitcoin"), "{t}");
        assert!(t.contains("before 2026-11-30 "), "{t}");
        let t = alert_text(AlertKind::Reminder, "pos-x visit evil.example", Some(1), 2);
        assert!(!t.contains("evil") && t.contains("settle it now"), "{t}");
    }

    #[test]
    fn inbox_relays_must_be_public() {
        assert!(is_public_relay("wss://relay.damus.io") && is_public_relay("wss://inbox.example.com/path"));
        for bad in ["ws://relay.damus.io", "wss://127.0.0.1", "wss://[::1]", "wss://localhost", "wss://home.local", "wss://relay.example.com:8443", "x"] {
            assert!(!is_public_relay(bad), "{bad}");
        }
    }
}
