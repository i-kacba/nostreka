// SPDX-License-Identifier: MPL-2.0
//! How many bytes each service sent and received directly and through the relay,
//! as `shared/traffic.mjs`. The file never leaves this computer.

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

const DAYS_KEPT: usize = 30;

#[derive(Clone, Copy, Default, Serialize, Deserialize)]
struct Bytes {
    direct: u64,
    relay: u64,
}

type Services = BTreeMap<String, Bytes>;

static COUNTED: Mutex<Services> = Mutex::new(BTreeMap::new());

pub fn count(service: &str, direct: bool, bytes: usize) {
    let mut counted = COUNTED.lock().unwrap();
    if !counted.contains_key(service) {
        counted.insert(service.to_owned(), Bytes::default());
    }
    let row = counted.get_mut(service).unwrap();
    *if direct { &mut row.direct } else { &mut row.relay } += bytes as u64;
}

/// Add what was counted since the last call to `{ day: { service: { direct, relay } } }`.
pub fn save(file: &Path) {
    let counted = std::mem::take(&mut *COUNTED.lock().unwrap());
    if counted.is_empty() {
        return;
    }
    // The first write, or a damaged file, starts over.
    let mut days: BTreeMap<String, Services> =
        std::fs::read(file).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok()).unwrap_or_default();
    let today = days.entry(today()).or_default();
    for (service, bytes) in counted {
        let row = today.entry(service).or_default();
        row.direct += bytes.direct;
        row.relay += bytes.relay;
    }
    while days.len() > DAYS_KEPT {
        days.pop_first();
    }
    let Ok(mut text) = serde_json::to_vec_pretty(&days) else { return };
    text.push(b'\n');
    // Numbers are not worth interrupting a connection for.
    let part = file.with_extension("json.tmp");
    let _ = std::fs::write(&part, text).and_then(|()| std::fs::rename(&part, file));
}

/// Today in UTC as `YYYY-MM-DD`: Howard Hinnant's `civil_from_days`.
fn today() -> String {
    let z = super::now_ms().div_euclid(86_400_000) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!("{year:04}-{month:02}-{day:02}")
}
