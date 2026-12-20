//! Own network use: this process's network counters (`/proc/self/net/dev`: in a container,
//! everything the container sends and receives, protocol overhead included), added up per
//! UTC day in a small JSON file next to the data, so the use can be followed over a month.
//! Reads counters only, never packets.
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// How often the counters are read.
pub const SAMPLE_EVERY: Duration = Duration::from_secs(60);
/// How often a summary is logged.
pub const LOG_EVERY_SECS: u64 = 3600;
/// Days kept in the file.
pub const KEEP_DAYS: usize = 400;

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bytes {
    /// Received.
    pub rx: u64,
    /// Sent.
    pub tx: u64,
}

impl Bytes {
    fn plus(self, o: Bytes) -> Bytes {
        Bytes {
            rx: self.rx.saturating_add(o.rx),
            tx: self.tx.saturating_add(o.tx),
        }
    }
}

/// Bytes per UTC day (`YYYY-MM-DD`), and the counters last read.
#[derive(Debug, Default, Serialize, Deserialize)]
pub struct Ledger {
    pub days: BTreeMap<String, Bytes>,
    #[serde(default)]
    pub last: Option<Bytes>,
}

impl Ledger {
    /// Add what the counters moved since the last reading to the day of `t`. Counters lower
    /// than before mean a new container (or a reboot): they count from zero again.
    pub fn add(&mut self, counters: Bytes, t: u64) {
        let moved = match self.last {
            Some(l) if counters.rx >= l.rx && counters.tx >= l.tx => Bytes {
                rx: counters.rx - l.rx,
                tx: counters.tx - l.tx,
            },
            _ => counters,
        };
        self.last = Some(counters);
        let day = self.days.entry(day_of(t)).or_default();
        *day = day.plus(moved);
        while self.days.len() > KEEP_DAYS {
            let first = self.days.keys().next().cloned();
            if let Some(k) = first {
                self.days.remove(&k);
            }
        }
    }

    /// The day of `t`.
    pub fn day(&self, t: u64) -> Bytes {
        self.days.get(&day_of(t)).copied().unwrap_or_default()
    }

    /// The calendar month (UTC) of `t`, up to now.
    pub fn month(&self, t: u64) -> Bytes {
        let prefix = &day_of(t)[..8];
        self.days
            .iter()
            .filter(|(d, _)| d.starts_with(prefix))
            .fold(Bytes::default(), |a, (_, b)| a.plus(*b))
    }

    /// The last 30 days, today included.
    pub fn last_30_days(&self, t: u64) -> Bytes {
        (0..30)
            .filter_map(|i| self.days.get(&day_of(t.saturating_sub(i * 86400))))
            .fold(Bytes::default(), |a, b| a.plus(*b))
    }
}

/// Total of all interfaces but loopback, from `/proc/net/dev` text.
pub fn parse_net_dev(text: &str) -> Bytes {
    let mut out = Bytes::default();
    for line in text.lines().skip(2) {
        let Some((name, rest)) = line.split_once(':') else {
            continue;
        };
        if name.trim() == "lo" {
            continue;
        }
        let f: Vec<&str> = rest.split_whitespace().collect();
        if f.len() < 9 {
            continue;
        }
        out.rx = out.rx.saturating_add(f[0].parse().unwrap_or(0));
        out.tx = out.tx.saturating_add(f[8].parse().unwrap_or(0));
    }
    out
}

/// `YYYY-MM-DD` (UTC) of a unix time.
pub fn day_of(t: u64) -> String {
    // Howard Hinnant's civil_from_days.
    let z = (t / 86400) as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// Megabytes, one decimal.
pub fn mb(b: u64) -> String {
    format!("{:.1} MB", b as f64 / 1_048_576.0)
}

/// One log line: today, this month, last 30 days.
pub fn summary(l: &Ledger, t: u64) -> String {
    let (d, m, l30) = (l.day(t), l.month(t), l.last_30_days(t));
    format!(
        "network use: today {} in / {} out, this month {} in / {} out, last 30 days {} in / {} out",
        mb(d.rx),
        mb(d.tx),
        mb(m.rx),
        mb(m.tx),
        mb(l30.rx),
        mb(l30.tx)
    )
}

/// The ledger file next to `db_file`.
pub fn ledger_path(db_file: &Path) -> PathBuf {
    db_file.with_file_name("traffic.json")
}

pub fn load(path: &Path) -> Ledger {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

pub fn save(path: &Path, l: &Ledger) -> Result<()> {
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec_pretty(l)?)
        .with_context(|| format!("write {tmp:?}"))?;
    std::fs::rename(&tmp, path).with_context(|| format!("rename to {path:?}"))?;
    Ok(())
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Read the counters every minute into the ledger at `path`, and log a summary every hour.
/// Never returns. Without `/proc/self/net/dev` (not Linux) it logs once and waits forever.
pub async fn run(path: PathBuf) {
    let mut ledger = load(&path);
    let mut logged_at = 0;
    let mut every = tokio::time::interval(SAMPLE_EVERY);
    every.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    loop {
        every.tick().await;
        let text = match std::fs::read_to_string("/proc/self/net/dev") {
            Ok(s) => s,
            Err(e) => {
                log::info!("network use is not measured here: /proc/self/net/dev: {e}");
                std::future::pending::<()>().await;
                return;
            }
        };
        let t = now();
        ledger.add(parse_net_dev(&text), t);
        if let Err(e) = save(&path, &ledger) {
            log::warn!("network use: {e:#}");
        }
        if t >= logged_at + LOG_EVERY_SECS {
            logged_at = t;
            log::info!("{}", summary(&ledger, t));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DEV: &str = "Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 5000 10 0 0 0 0 0 0 5000 10 0 0 0 0 0 0
  eth0: 1000 7 0 0 0 0 0 0 300 4 0 0 0 0 0 0
  eth1: 24 1 0 0 0 0 0 0 6 1 0 0 0 0 0 0
";

    #[test]
    fn counts_all_interfaces_but_loopback() {
        assert_eq!(parse_net_dev(DEV), Bytes { rx: 1024, tx: 306 });
        assert_eq!(parse_net_dev(""), Bytes::default());
    }

    #[test]
    fn days_are_utc_dates() {
        assert_eq!(day_of(0), "1970-01-01");
        assert_eq!(day_of(1_797_689_400), "2026-12-19");
        assert_eq!(day_of(951_782_400), "2000-02-29");
        assert_eq!(day_of(1_798_761_599), "2026-12-31");
        assert_eq!(day_of(1_798_761_600), "2027-01-01");
    }

    #[test]
    fn adds_what_moved_per_day_and_survives_a_restart() {
        let day = 1_797_638_400; // 2026-12-19 00:00 UTC
        let mut l = Ledger::default();
        l.add(Bytes { rx: 100, tx: 10 }, day + 60);
        l.add(Bytes { rx: 250, tx: 30 }, day + 120);
        assert_eq!(l.day(day), Bytes { rx: 250, tx: 30 });
        // A new container: counters start again.
        l.add(Bytes { rx: 40, tx: 4 }, day + 180);
        assert_eq!(l.day(day), Bytes { rx: 290, tx: 34 });
        // The next day.
        l.add(Bytes { rx: 140, tx: 14 }, day + 86400 + 5);
        assert_eq!(l.day(day + 86400), Bytes { rx: 100, tx: 10 });
        assert_eq!(l.month(day), Bytes { rx: 390, tx: 44 });
        assert_eq!(l.last_30_days(day + 86400), Bytes { rx: 390, tx: 44 });
        // Next month: a fresh month total.
        let jan = 1_798_761_600;
        l.add(Bytes { rx: 150, tx: 15 }, jan);
        assert_eq!(l.month(jan), Bytes { rx: 10, tx: 1 });
        assert_eq!(l.last_30_days(jan).rx, 400);
    }

    #[test]
    fn keeps_a_bounded_number_of_days() {
        let mut l = Ledger::default();
        for i in 0..(KEEP_DAYS as u64 + 10) {
            l.add(Bytes { rx: i, tx: i }, i * 86400);
        }
        assert_eq!(l.days.len(), KEEP_DAYS);
        assert!(!l.days.contains_key("1970-01-01"));
    }

    #[test]
    fn the_file_round_trips() {
        let dir = tempfile::tempdir().unwrap();
        let path = ledger_path(&dir.path().join("events.json"));
        assert_eq!(path, dir.path().join("traffic.json"));
        let mut l = load(&path);
        l.add(Bytes { rx: 5, tx: 6 }, 0);
        save(&path, &l).unwrap();
        let back = load(&path);
        assert_eq!(back.days, l.days);
        assert_eq!(back.last, Some(Bytes { rx: 5, tx: 6 }));
    }
}
