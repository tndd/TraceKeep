//! On-demand, bounded raw log explorer query engine (Datadog-style search, facets, histogram, pagination).
//! Read-only over saved .jsonl and .jsonl.gz files; never touches running collectors.
use crate::Sources;
use chrono::{DateTime, Local, Utc};
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    cmp::Ordering,
    collections::{BTreeMap, BTreeSet, BinaryHeap},
    io::{BufRead, BufReader, Read},
    path::Path,
    time::Instant,
};

const FILE_LIMIT: u64 = 512 * 1024 * 1024;
const LINE_LIMIT: usize = 8 * 1024 * 1024 + 2;
const REFERENCE_LIMIT: usize = 32 * 1024 * 1024;
const HISTOGRAM_BUCKETS: usize = 60;
const MAX_LIMIT: usize = 500;
const MAX_OFFSET: usize = 20_000;

#[derive(Clone, Copy)]
pub struct StreamSpec {
    pub key: &'static str,
    pub prefix: &'static str,
    pub sensor: bool,
    pub default_enabled: bool,
    pub category: &'static str,
    pub label: &'static str,
}

pub const STREAM_SPECS: &[StreamSpec] = &[
    StreamSpec { key: "events", prefix: "events-", sensor: false, default_enabled: true, category: "system", label: "Windowsイベント" },
    StreamSpec { key: "coordinator", prefix: "coordinator-", sensor: false, default_enabled: true, category: "system", label: "コーディネーター" },
    StreamSpec { key: "evidence", prefix: "evidence-", sensor: false, default_enabled: true, category: "system", label: "イベント収集" },
    StreamSpec { key: "extended", prefix: "extended-", sensor: false, default_enabled: true, category: "system", label: "カバレッジ集計" },
    StreamSpec { key: "maintenance", prefix: "maintenance-", sensor: false, default_enabled: true, category: "system", label: "圧縮・保全" },
    StreamSpec { key: "storage", prefix: "storage-", sensor: false, default_enabled: true, category: "system", label: "ストレージ・NVMe" },
    StreamSpec { key: "reliability", prefix: "detail-reliability-", sensor: false, default_enabled: true, category: "system", label: "信頼性履歴" },
    StreamSpec { key: "power", prefix: "detail-power-", sensor: false, default_enabled: true, category: "system", label: "電源・ACPI" },
    StreamSpec { key: "configurationJournal", prefix: "detail-configurationJournal-", sensor: false, default_enabled: true, category: "system", label: "構成変更履歴" },
    StreamSpec { key: "crashConfiguration", prefix: "detail-crashConfiguration-", sensor: false, default_enabled: true, category: "system", label: "ダンプ構成" },
    StreamSpec { key: "diskSpace", prefix: "detail-diskSpace-", sensor: false, default_enabled: true, category: "system", label: "空き容量" },
    StreamSpec { key: "dumpArchive", prefix: "detail-dumpArchive-", sensor: false, default_enabled: true, category: "system", label: "ダンプ保管" },
    StreamSpec { key: "werArchive", prefix: "detail-werArchive-", sensor: false, default_enabled: true, category: "system", label: "WER保管" },
    StreamSpec { key: "sessions", prefix: "sessions-", sensor: false, default_enabled: true, category: "system", label: "セッション" },
    StreamSpec { key: "errors", prefix: "errors-", sensor: false, default_enabled: true, category: "system", label: "収集エラー" },
    StreamSpec { key: "cpu", prefix: "cpu-auto-", sensor: true, default_enabled: false, category: "telemetry", label: "CPUセンサー" },
    StreamSpec { key: "board", prefix: "board-auto-", sensor: true, default_enabled: false, category: "telemetry", label: "基板センサー" },
    StreamSpec { key: "activity", prefix: "activity-", sensor: false, default_enabled: false, category: "telemetry", label: "GPU・負荷" },
    StreamSpec { key: "performance", prefix: "detail-performance-", sensor: false, default_enabled: false, category: "telemetry", label: "性能カウンター" },
    StreamSpec { key: "processes", prefix: "detail-processes-", sensor: false, default_enabled: false, category: "telemetry", label: "プロセス" },
    StreamSpec { key: "gpuDetails", prefix: "detail-gpuDetails-", sensor: false, default_enabled: false, category: "telemetry", label: "GPU詳細" },
    StreamSpec { key: "inventory", prefix: "detail-inventory-", sensor: false, default_enabled: false, category: "telemetry", label: "機器・ドライバー" },
];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawLogQuery {
    pub start: String,
    pub end: String,
    #[serde(default)]
    pub streams: Vec<String>,
    #[serde(default)]
    pub levels: Vec<String>,
    #[serde(default)]
    pub search: String,
    #[serde(default)]
    pub include_providers: Vec<String>,
    #[serde(default)]
    pub exclude_providers: Vec<String>,
    #[serde(default)]
    pub exclude_powershell: bool,
    #[serde(default)]
    pub sort: String,
    #[serde(default)]
    pub offset: usize,
    #[serde(default)]
    pub limit: usize,
}

#[derive(serde::Deserialize)]
struct Selection<'a> {
    #[serde(borrow)]
    time: Option<&'a str>,
    #[serde(borrow)]
    sha256: Option<&'a str>,
}

fn outside_without_reference(line: &[u8], a: i64, b: i64) -> bool {
    serde_json::from_slice::<Selection<'_>>(line)
        .ok()
        .is_some_and(|header| {
            header.sha256.is_none()
                && header
                    .time
                    .and_then(|t| DateTime::parse_from_rfc3339(t).ok())
                    .is_some_and(|t| {
                        let time = t.timestamp_millis();
                        time < a || time >= b
                    })
        })
}

fn remember(
    cache: &mut BTreeMap<String, Value>,
    bytes: &mut usize,
    hash: String,
    result: &Value,
    limit: usize,
) {
    if let Some(old) = cache.remove(&hash) {
        *bytes = bytes.saturating_sub(old.to_string().len());
    }
    let size = result.to_string().len();
    if size > limit {
        return;
    }
    if cache.len() >= 64 || bytes.saturating_add(size) > limit {
        cache.clear();
        *bytes = 0;
    }
    *bytes += size;
    cache.insert(hash, result.clone());
}

#[derive(Clone, Debug)]
struct SearchTerm {
    negated: bool,
    field: Option<String>,
    value: String,
}

#[derive(Clone, Debug)]
struct SearchExpr {
    branches: Vec<Vec<SearchTerm>>,
}

impl SearchExpr {
    fn parse(input: &str) -> Self {
        let tokens = tokenize_search(input);
        let mut branches: Vec<Vec<SearchTerm>> = Vec::new();
        let mut current: Vec<SearchTerm> = Vec::new();
        for tok in tokens {
            if tok.eq_ignore_ascii_case("OR") && !current.is_empty() {
                branches.push(std::mem::take(&mut current));
                continue;
            }
            if let Some(term) = parse_term(&tok) {
                current.push(term);
            }
        }
        if !current.is_empty() {
            branches.push(current);
        }
        Self { branches }
    }

    fn is_empty(&self) -> bool {
        self.branches.is_empty()
    }

    fn matches(&self, meta: &EntryMeta, raw: &Value) -> bool {
        if self.branches.is_empty() {
            return true;
        }
        let mut raw_text_cache: Option<String> = None;
        self.branches.iter().any(|branch| {
            branch.iter().all(|term| {
                let hit = match_term(term, meta, raw, &mut raw_text_cache);
                if term.negated { !hit } else { hit }
            })
        })
    }
}

fn tokenize_search(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut in_quotes = false;
    for ch in input.chars() {
        match ch {
            '"' => in_quotes = !in_quotes,
            c if c.is_whitespace() && !in_quotes => {
                if !cur.is_empty() {
                    out.push(std::mem::take(&mut cur));
                }
            }
            c => cur.push(c),
        }
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

fn parse_term(token: &str) -> Option<SearchTerm> {
    let (negated, rest) = match token.strip_prefix('-') {
        Some(r) if !r.is_empty() => (true, r),
        _ => (false, token),
    };
    if rest.is_empty() {
        return None;
    }
    if let Some((k, v)) = rest.split_once(':') {
        if !k.is_empty() && !v.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.') {
            return Some(SearchTerm {
                negated,
                field: Some(k.to_ascii_lowercase()),
                value: v.to_ascii_lowercase(),
            });
        }
    }
    Some(SearchTerm {
        negated,
        field: None,
        value: rest.to_ascii_lowercase(),
    })
}

fn value_matches_ci(v: &Value, needle: &str) -> bool {
    match v {
        Value::String(s) => s.to_ascii_lowercase().contains(needle),
        Value::Number(n) => n.to_string().to_ascii_lowercase().contains(needle),
        Value::Bool(b) => b.to_string() == needle,
        Value::Null => needle == "null",
        _ => v.to_string().to_ascii_lowercase().contains(needle),
    }
}

fn match_term(
    term: &SearchTerm,
    meta: &EntryMeta,
    raw: &Value,
    raw_text_cache: &mut Option<String>,
) -> bool {
    let needle = term.value.as_str();
    if let Some(field) = term.field.as_deref() {
        return match field {
            "stream" => meta.stream.to_ascii_lowercase().contains(needle),
            "level" | "status_level" | "severity" => meta.level == needle,
            "provider" | "source" | "service" => meta.source.to_ascii_lowercase().contains(needle),
            "channel" => meta.channel.to_ascii_lowercase().contains(needle),
            "id" | "eventid" => meta.event_id.is_some_and(|id| id.to_string() == needle),
            "file" => meta.file.to_ascii_lowercase().contains(needle),
            "event" => raw
                .get("event")
                .is_some_and(|v| value_matches_ci(v, needle)),
            "status" => raw
                .get("status")
                .is_some_and(|v| value_matches_ci(v, needle)),
            "worker" => raw
                .get("worker")
                .is_some_and(|v| value_matches_ci(v, needle)),
            other => {
                if let Some(obj) = raw.as_object() {
                    if let Some((_, val)) = obj.iter().find(|(k, _)| k.eq_ignore_ascii_case(other)) {
                        return value_matches_ci(val, needle);
                    }
                }
                let text = raw_text_cache
                    .get_or_insert_with(|| raw.to_string().to_ascii_lowercase());
                text.contains(needle)
            }
        };
    }
    if meta.message.to_ascii_lowercase().contains(needle)
        || meta.source.to_ascii_lowercase().contains(needle)
        || meta.stream.to_ascii_lowercase().contains(needle)
        || meta.channel.to_ascii_lowercase().contains(needle)
        || meta.event_id.is_some_and(|id| id.to_string() == needle)
    {
        return true;
    }
    let text = raw_text_cache.get_or_insert_with(|| raw.to_string().to_ascii_lowercase());
    text.contains(needle)
}

struct EntryMeta {
    ts: i64,
    time: String,
    stream: &'static str,
    level: &'static str,
    source: String,
    channel: String,
    event_id: Option<i64>,
    message: String,
    file: String,
    line: u64,
    compressed: bool,
}

struct RawEntry {
    meta: EntryMeta,
    raw: Value,
}

struct HeapItem {
    key: (i64, usize, u64),
    desc: bool,
    entry: RawEntry,
}

impl PartialEq for HeapItem {
    fn eq(&self, other: &Self) -> bool {
        self.key == other.key
    }
}
impl Eq for HeapItem {}
impl PartialOrd for HeapItem {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for HeapItem {
    fn cmp(&self, other: &Self) -> Ordering {
        if self.desc {
            // Min-heap on key so pop() drops the oldest and keeps the newest `cap` entries.
            other.key.cmp(&self.key)
        } else {
            // Max-heap on key so pop() drops the newest and keeps the oldest `cap` entries.
            self.key.cmp(&other.key)
        }
    }
}

fn is_better(candidate: (i64, usize, u64), worst: (i64, usize, u64), desc: bool) -> bool {
    if desc {
        candidate > worst
    } else {
        candidate < worst
    }
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let prefix: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{prefix}…")
    } else {
        prefix
    }
}

fn extract_xml_preview(xml: &str) -> String {
    let mut pairs: Vec<(String, String)> = Vec::new();
    let mut rest = xml;
    while let Some(pos) = rest.find("<Data") {
        rest = &rest[pos + 5..];
        let Some(tag_end) = rest.find('>') else { break };
        let header = &rest[..tag_end];
        if header.ends_with('/') {
            rest = &rest[tag_end + 1..];
            continue;
        }
        rest = &rest[tag_end + 1..];
        let Some(close) = rest.find("</Data>") else { break };
        let value = rest[..close].trim();
        rest = &rest[close + 7..];
        if value.is_empty() {
            continue;
        }
        let name = extract_attr(header, "Name").unwrap_or("Data");
        pairs.push((name.to_owned(), truncate_str(value, 48)));
        if pairs.len() >= 12 {
            break;
        }
    }
    if pairs.is_empty() {
        return String::new();
    }
    let priority = [
        "BugcheckCode",
        "SleepInProgress",
        "PowerButtonTimestamp",
        "ProductId",
        "MiniportName",
        "RequestDuration_ms",
        "Command",
        "SrbStatus",
        "SenseKey",
        "ErrorSource",
        "Component",
    ];
    pairs.sort_by_key(|(k, _)| {
        priority
            .iter()
            .position(|p| p.eq_ignore_ascii_case(k))
            .unwrap_or(100)
    });
    pairs
        .into_iter()
        .take(3)
        .map(|(k, v)| format!("{k}={v}"))
        .collect::<Vec<_>>()
        .join(" · ")
}

fn extract_attr<'a>(header: &'a str, attr: &str) -> Option<&'a str> {
    for quote in ['\'', '"'] {
        let needle = format!("{attr}={quote}");
        if let Some(start) = header.find(&needle) {
            let after = &header[start + needle.len()..];
            if let Some(end) = after.find(quote) {
                return Some(&after[..end]);
            }
        }
    }
    None
}

fn find_sensor(row: &Value, name: &str, sensor_type: &str) -> Option<f64> {
    row["sensors"].as_array()?.iter().find_map(|s| {
        if s["name"] == name && s["type"] == sensor_type && s["available"] != false {
            s["value"].as_f64()
        } else {
            None
        }
    })
}

fn has_nonempty_array(row: &Value, key: &str) -> bool {
    row.get(key)
        .and_then(Value::as_array)
        .is_some_and(|a| !a.is_empty())
}

fn classify_and_summarize(
    stream: &'static str,
    row: &Value,
) -> (&'static str, String, String, Option<i64>, String) {
    match stream {
        "events" => {
            let provider = row["provider"].as_str().unwrap_or("Unknown").to_owned();
            let channel = row["channel"].as_str().unwrap_or("").to_owned();
            let event_id = row["id"].as_i64();
            let raw_level = row["level"].as_i64().unwrap_or(4);
            let level = match raw_level {
                1 | 2 => "error",
                3 => "warn",
                _ => "info",
            };
            let mut parts = Vec::new();
            if !channel.is_empty() {
                parts.push(channel.clone());
            }
            if let Some(id) = event_id {
                parts.push(format!("ID {id}"));
            }
            if let Some(xml) = row["xml"].as_str() {
                let preview = extract_xml_preview(xml);
                if !preview.is_empty() {
                    parts.push(preview);
                }
            }
            let message = if parts.is_empty() {
                provider.clone()
            } else {
                parts.join(" · ")
            };
            (level, provider, channel, event_id, truncate_str(&message, 200))
        }
        "coordinator" => {
            let event = row["event"].as_str().unwrap_or("event");
            let worker = row["worker"].as_str().unwrap_or("coordinator");
            let level = if event.contains("error") || event.contains("fail") {
                "error"
            } else if event.contains("stall") || event.contains("exit") {
                "warn"
            } else {
                "info"
            };
            let mut msg = format!("{event} · {worker}");
            if let Some(backend) = row["backend"].as_str() {
                msg.push_str(&format!(" ({backend})"));
            }
            if let Some(pid) = row["pid"].as_u64() {
                msg.push_str(&format!(" pid={pid}"));
            }
            if let Some(age) = row["logAgeSeconds"].as_f64() {
                msg.push_str(&format!(" age={age:.1}s"));
            }
            (level, worker.to_owned(), String::new(), None, msg)
        }
        "errors" => {
            let err = row["error"].as_str().unwrap_or("error");
            (
                "error",
                "activity".to_owned(),
                String::new(),
                None,
                truncate_str(err, 200),
            )
        }
        "sessions" => {
            let status = row["status"].as_str().unwrap_or("session-started");
            let level = if status.contains("exceed") { "warn" } else { "info" };
            let mut msg = status.to_owned();
            if let Some(iv) = row["intervalSeconds"].as_f64() {
                msg.push_str(&format!(" · interval={iv}s"));
            }
            if let Some(samples) = row["samples"].as_u64() {
                msg.push_str(&format!(" · samples={samples}"));
            }
            (level, "sessions".to_owned(), String::new(), None, msg)
        }
        "evidence" => {
            let event = row["event"].as_str().unwrap_or("heartbeat");
            let has_err = has_nonempty_array(row, "errors") || event.contains("failed");
            let level = if has_err {
                "error"
            } else if event.contains("lost") || event.contains("reset") {
                "warn"
            } else {
                "info"
            };
            let mut msg = event.to_owned();
            if let Some(ch) = row["channel"].as_str() {
                msg.push_str(&format!(" · {ch}"));
            }
            if let Some(chs) = row["channels"].as_array() {
                let recovered: u64 = chs
                    .iter()
                    .filter_map(|c| c["recovered"].as_u64())
                    .sum();
                msg.push_str(&format!(" · {} ch · +{recovered} events", chs.len()));
            }
            if let Some(dur) = row["sampleDurationMs"].as_u64() {
                msg.push_str(&format!(" · {dur}ms"));
            }
            if let Some(err) = row["error"].as_str() {
                msg.push_str(&format!(" · {}", truncate_str(err, 120)));
            }
            (level, "evidence".to_owned(), String::new(), None, msg)
        }
        "extended" => {
            let err_count = row["errors"].as_array().map(|a| a.len()).unwrap_or(0);
            let mod_count = row["modules"].as_object().map(|m| m.len()).unwrap_or(0);
            let level = if err_count > 0 { "error" } else { "info" };
            let msg = if err_count > 0 {
                format!("coverage · {mod_count} modules · {err_count} errors")
            } else {
                format!("coverage · {mod_count} modules ok")
            };
            (level, "extended".to_owned(), String::new(), None, msg)
        }
        "maintenance" => {
            let phase = row["phase"].as_str().unwrap_or("idle");
            let err_count = row["errors"].as_array().map(|a| a.len()).unwrap_or(0);
            let file_count = row["files"].as_array().map(|a| a.len()).unwrap_or(0);
            let level = if err_count > 0 { "warn" } else { "info" };
            let msg = format!("{phase} · {file_count} files · {err_count} deferred/errors");
            (level, "maintenance".to_owned(), String::new(), None, msg)
        }
        "storage" => {
            let err_count = row["errors"].as_array().map(|a| a.len()).unwrap_or(0)
                + row["nvme"]["errors"]
                    .as_array()
                    .map(|a| a.len())
                    .unwrap_or(0);
            let level = if err_count > 0 { "warn" } else { "info" };
            let nvme = &row["nvme"]["disks"][0];
            let temp = nvme["health"]["temperatureC"]
                .as_f64()
                .map(|t| format!("{t:.0}°C"))
                .unwrap_or_else(|| "—".into());
            let unsafe_sd = nvme["health"]["counters"]["unsafeShutdowns"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| {
                    nvme["health"]["counters"]["unsafeShutdowns"]
                        .as_u64()
                        .map(|n| n.to_string())
                })
                .unwrap_or_else(|| "—".into());
            let media = nvme["health"]["counters"]["mediaErrors"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| {
                    nvme["health"]["counters"]["mediaErrors"]
                        .as_u64()
                        .map(|n| n.to_string())
                })
                .unwrap_or_else(|| "—".into());
            let msg = format!(
                "NVMe {temp} · unsafeShutdowns={unsafe_sd} · mediaErrors={media} · errors={err_count}"
            );
            (level, "storage".to_owned(), String::new(), None, msg)
        }
        "cpu" => {
            let temp = find_sensor(row, "Core (Tctl/Tdie)", "Temperature");
            let load = find_sensor(row, "CPU Total", "Load");
            let power = find_sensor(row, "Package", "Power");
            let msg = format!(
                "Tctl {} · Load {} · Pkg {}",
                temp.map(|v| format!("{v:.1}°C")).unwrap_or_else(|| "—".into()),
                load.map(|v| format!("{v:.1}%")).unwrap_or_else(|| "—".into()),
                power.map(|v| format!("{v:.1}W")).unwrap_or_else(|| "—".into()),
            );
            ("telemetry", "cpu".to_owned(), String::new(), None, msg)
        }
        "board" => {
            let v12 = find_sensor(row, "+12V", "Voltage");
            let vrm = find_sensor(row, "VRM MOS", "Temperature");
            let fan = find_sensor(row, "CPU Fan", "Fan");
            let msg = format!(
                "+12V {} · VRM {} · Fan {}",
                v12.map(|v| format!("{v:.3}V")).unwrap_or_else(|| "—".into()),
                vrm.map(|v| format!("{v:.1}°C")).unwrap_or_else(|| "—".into()),
                fan.map(|v| format!("{v:.0}rpm")).unwrap_or_else(|| "—".into()),
            );
            ("telemetry", "board".to_owned(), String::new(), None, msg)
        }
        "activity" => {
            let has_err = has_nonempty_array(row, "errors");
            let level = if has_err { "error" } else { "telemetry" };
            let g = &row["gpu"][0];
            let gtemp = g["temperatureC"].as_str().unwrap_or("—");
            let gpow = g["powerW"].as_str().unwrap_or("—");
            let inst = g["instantPowerW"].as_str();
            let gen = g["pcieLinkGen"].as_str();
            let width = g["pcieLinkWidth"].as_str();
            let cload = row["cpuLoadPercent"]
                .as_u64()
                .map(|v| format!("{v}%"))
                .unwrap_or_else(|| "—".into());
            let mut msg = format!("GPU {gtemp}°C · {gpow}W");
            if let Some(ip) = inst {
                msg.push_str(&format!(" (inst {ip}W)"));
            }
            if let (Some(gn), Some(wd)) = (gen, width) {
                msg.push_str(&format!(" · Gen{gn} x{wd}"));
            }
            msg.push_str(&format!(" · CPU {cload}"));
            (level, "activity".to_owned(), String::new(), None, msg)
        }
        _ => {
            // detail-* modules (reliability, power, configurationJournal, crashConfiguration, diskSpace, dumpArchive, werArchive, performance, processes, gpuDetails, inventory)
            let module = row["module"].as_str().unwrap_or(stream);
            let status = row["status"].as_str().unwrap_or("ok");
            let unchanged = row["unchanged"].as_bool().unwrap_or(false);
            let issues_count = row["result"]["issues"]
                .as_array()
                .map(|a| a.len())
                .unwrap_or(0);
            let level = if status == "error" || has_nonempty_array(row, "errors") {
                "error"
            } else if status == "partial" || issues_count > 0 {
                "warn"
            } else if matches!(stream, "performance" | "processes" | "gpuDetails" | "inventory") {
                "telemetry"
            } else {
                "info"
            };
            let mut msg = format!("{module} · {status}");
            if unchanged {
                msg.push_str(" (unchanged)");
            }
            if let Some(dur) = row["durationMs"].as_u64() {
                msg.push_str(&format!(" · {dur}ms"));
            }
            if issues_count > 0 {
                if let Some(src) = row["result"]["issues"][0]["source"].as_str() {
                    msg.push_str(&format!(" · {src}"));
                } else {
                    msg.push_str(&format!(" · {issues_count} issues"));
                }
            }
            (level, module.to_owned(), String::new(), None, msg)
        }
    }
}

struct StreamResult {
    stream: &'static str,
    matched: usize,
    powershell_hidden: usize,
    level_counts: BTreeMap<&'static str, usize>,
    provider_counts: BTreeMap<String, usize>,
    buckets: Vec<[usize; 4]>,
    heap: BinaryHeap<HeapItem>,
    issues: Vec<String>,
    invalid_lines: usize,
}

fn level_index(level: &str) -> usize {
    match level {
        "error" => 0,
        "warn" => 1,
        "info" => 2,
        _ => 3,
    }
}

#[allow(clippy::too_many_arguments)]
fn scan_stream(
    spec_idx: usize,
    spec: StreamSpec,
    root: &Path,
    a: i64,
    b: i64,
    search: &SearchExpr,
    level_filter: &BTreeSet<String>,
    include_providers: &BTreeSet<String>,
    exclude_providers: &BTreeSet<String>,
    exclude_powershell: bool,
    desc: bool,
    cap: usize,
) -> StreamResult {
    let mut out = StreamResult {
        stream: spec.key,
        matched: 0,
        powershell_hidden: 0,
        level_counts: BTreeMap::new(),
        provider_counts: BTreeMap::new(),
        buckets: vec![[0usize; 4]; HISTOGRAM_BUCKETS],
        heap: BinaryHeap::with_capacity(cap.min(1024)),
        issues: Vec::new(),
        invalid_lines: 0,
    };

    let files = match crate::log_files::daily_paths(root, spec.prefix) {
        Ok(v) => v,
        Err(e) => {
            out.issues.push(e.to_string());
            return out;
        }
    };
    let min_day = DateTime::from_timestamp_millis(a)
        .unwrap()
        .with_timezone(&Local)
        .format("%Y%m%d")
        .to_string();
    let max_day = DateTime::from_timestamp_millis(
        b - 1 + if spec.prefix == "events-" { 86_400_000 } else { 0 },
    )
    .unwrap()
    .with_timezone(&Local)
    .format("%Y%m%d")
    .to_string();

    let span = (b - a).max(1);
    let mut ref_cache: BTreeMap<String, Value> = BTreeMap::new();
    let mut ref_bytes = 0usize;
    let mut seen_events: BTreeSet<(String, i64, String)> = BTreeSet::new();

    for path in files
        .into_iter()
        .filter(|(day, _)| day >= &min_day && day <= &max_day)
        .map(|(_, path)| path)
        .take(4)
    {
        let file_name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        let compressed = file_name.ends_with(".gz");
        let res = (|| -> Result<(), String> {
            let mut file = crate::log_files::open_snapshot(&path).map_err(|e| e.to_string())?;
            let mut reader = BufReader::new(file.by_ref().take(FILE_LIMIT));
            let mut discarding = false;
            let mut line_no = 0u64;
            loop {
                let mut line = Vec::new();
                let count = Read::by_ref(&mut reader)
                    .take(LINE_LIMIT as u64)
                    .read_until(b'\n', &mut line)
                    .map_err(|e| e.to_string())?;
                if count == 0 {
                    break;
                }
                if line.last() != Some(&b'\n') {
                    if count == LINE_LIMIT {
                        if !discarding {
                            out.invalid_lines += 1;
                        }
                        discarding = true;
                    }
                    continue;
                }
                line_no += 1;
                if discarding {
                    discarding = false;
                    continue;
                }
                if line.iter().all(u8::is_ascii_whitespace) {
                    continue;
                }
                let slice = line.strip_prefix(&[239, 187, 191]).unwrap_or(&line);
                if slice.len() > 512 && outside_without_reference(slice, a, b) {
                    continue;
                }
                let mut row = match serde_json::from_slice::<Value>(slice) {
                    Ok(r) => r,
                    Err(_) => {
                        out.invalid_lines += 1;
                        continue;
                    }
                };
                if let Some(hash) = row["sha256"].as_str().map(str::to_owned) {
                    if !row["result"].is_null() {
                        remember(&mut ref_cache, &mut ref_bytes, hash, &row["result"], REFERENCE_LIMIT);
                    } else if row["unchanged"] == true {
                        if let Some(v) = ref_cache.get(&hash) {
                            row["result"] = v.clone();
                        }
                    }
                }
                let Some(time_str) = row["time"].as_str().map(str::to_owned) else {
                    out.invalid_lines += 1;
                    continue;
                };
                let Some(ts) = DateTime::parse_from_rfc3339(&time_str)
                    .ok()
                    .map(|t| t.timestamp_millis())
                else {
                    out.invalid_lines += 1;
                    continue;
                };
                if ts < a || ts >= b {
                    continue;
                }

                // Deduplicate replayed Windows event rows by (channel, recordId, time).
                if spec.key == "events" {
                    let ch = row["channel"].as_str().unwrap_or("").to_owned();
                    let rid = row["recordId"].as_i64().unwrap_or(0);
                    if !seen_events.insert((ch, rid, time_str.clone())) {
                        continue;
                    }
                    if exclude_powershell
                        && row["provider"]
                            .as_str()
                            .is_some_and(|p| p.contains("PowerShell"))
                    {
                        out.powershell_hidden += 1;
                        continue;
                    }
                }

                let (level, source, channel, event_id, message) =
                    classify_and_summarize(spec.key, &row);

                let meta = EntryMeta {
                    ts,
                    time: time_str,
                    stream: spec.key,
                    level,
                    source,
                    channel,
                    event_id,
                    message,
                    file: file_name.clone(),
                    line: line_no,
                    compressed,
                };

                if !search.is_empty() && !search.matches(&meta, &row) {
                    continue;
                }

                let src_lower = meta.source.to_ascii_lowercase();
                let provider_ok = (include_providers.is_empty()
                    || include_providers.contains(&src_lower))
                    && !exclude_providers.contains(&src_lower);
                let level_ok = level_filter.is_empty() || level_filter.contains(level);

                if provider_ok {
                    *out.level_counts.entry(level).or_insert(0) += 1;
                }
                if level_ok {
                    *out.provider_counts.entry(meta.source.clone()).or_insert(0) += 1;
                }
                if !provider_ok || !level_ok {
                    continue;
                }

                out.matched += 1;
                let bucket = (((ts - a) as u128 * HISTOGRAM_BUCKETS as u128) / span as u128)
                    .min((HISTOGRAM_BUCKETS - 1) as u128) as usize;
                out.buckets[bucket][level_index(level)] += 1;

                if cap == 0 {
                    continue;
                }
                let key = (ts, spec_idx, line_no);
                if out.heap.len() < cap {
                    out.heap.push(HeapItem {
                        key,
                        desc,
                        entry: RawEntry { meta, raw: row },
                    });
                } else if let Some(worst) = out.heap.peek() {
                    if is_better(key, worst.key, desc) {
                        out.heap.pop();
                        out.heap.push(HeapItem {
                            key,
                            desc,
                            entry: RawEntry { meta, raw: row },
                        });
                    }
                }
            }
            Ok(())
        })();
        if let Err(e) = res {
            out.issues.push(format!("{file_name}: {e}"));
        }
    }

    out
}

pub fn query(sources: &Sources, q: &RawLogQuery) -> Result<Value, String> {
    let started = Instant::now();
    let a = DateTime::parse_from_rfc3339(&q.start)
        .map_err(|_| "Invalid start timestamp")?
        .timestamp_millis();
    let b = DateTime::parse_from_rfc3339(&q.end)
        .map_err(|_| "Invalid end timestamp")?
        .timestamp_millis();
    if b <= a || b - a > 7_200_000 {
        return Err("Select a positive range of at most two hours".into());
    }

    let limit = if q.limit == 0 { 200 } else { q.limit.min(MAX_LIMIT) };
    let offset = q.offset.min(MAX_OFFSET);
    let cap = offset + limit;
    let desc = q.sort != "asc";

    let selected: Vec<(usize, StreamSpec)> = if q.streams.is_empty() {
        STREAM_SPECS
            .iter()
            .enumerate()
            .filter(|(_, s)| s.default_enabled)
            .map(|(i, s)| (i, *s))
            .collect()
    } else {
        let wanted: BTreeSet<&str> = q.streams.iter().map(String::as_str).collect();
        STREAM_SPECS
            .iter()
            .enumerate()
            .filter(|(_, s)| wanted.contains(s.key))
            .map(|(i, s)| (i, *s))
            .collect()
    };

    let search = SearchExpr::parse(&q.search);
    let level_filter: BTreeSet<String> = q
        .levels
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let include_providers: BTreeSet<String> = q
        .include_providers
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let exclude_providers: BTreeSet<String> = q
        .exclude_providers
        .iter()
        .map(|s| s.to_ascii_lowercase())
        .collect();
    let exclude_powershell = q.exclude_powershell;

    let results: Vec<StreamResult> = std::thread::scope(|scope| {
        let mut handles = Vec::with_capacity(selected.len());
        for (idx, spec) in selected.iter().copied() {
            let root = if spec.sensor {
                sources.sensor_root.as_path()
            } else {
                sources.activity_root.as_path()
            };
            let search = &search;
            let level_filter = &level_filter;
            let include_providers = &include_providers;
            let exclude_providers = &exclude_providers;
            handles.push(scope.spawn(move || {
                scan_stream(
                    idx,
                    spec,
                    root,
                    a,
                    b,
                    search,
                    level_filter,
                    include_providers,
                    exclude_providers,
                    exclude_powershell,
                    desc,
                    cap,
                )
            }));
        }
        handles
            .into_iter()
            .map(|h| h.join().expect("raw log stream scanner panicked"))
            .collect()
    });

    let mut total_matched = 0usize;
    let mut powershell_hidden = 0usize;
    let mut stream_counts: BTreeMap<&'static str, usize> = BTreeMap::new();
    let mut level_counts: BTreeMap<&'static str, usize> = BTreeMap::from([
        ("error", 0),
        ("warn", 0),
        ("info", 0),
        ("telemetry", 0),
    ]);
    let mut provider_counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut buckets = vec![[0usize; 4]; HISTOGRAM_BUCKETS];
    let mut issues = Vec::new();
    let mut invalid_lines = 0usize;
    let mut merged: Vec<HeapItem> = Vec::new();

    for r in results {
        total_matched += r.matched;
        powershell_hidden += r.powershell_hidden;
        stream_counts.insert(r.stream, r.matched);
        for (lvl, cnt) in r.level_counts {
            *level_counts.entry(lvl).or_insert(0) += cnt;
        }
        for (prov, cnt) in r.provider_counts {
            *provider_counts.entry(prov).or_insert(0) += cnt;
        }
        for (i, b_arr) in r.buckets.into_iter().enumerate() {
            for j in 0..4 {
                buckets[i][j] += b_arr[j];
            }
        }
        issues.extend(r.issues);
        invalid_lines += r.invalid_lines;
        merged.extend(r.heap.into_iter());
    }

    if desc {
        merged.sort_by(|x, y| y.key.cmp(&x.key));
    } else {
        merged.sort_by(|x, y| x.key.cmp(&y.key));
    }

    let page: Vec<Value> = merged
        .into_iter()
        .skip(offset)
        .take(limit)
        .map(|item| {
            let m = item.entry.meta;
            json!({
                "id": format!("{}:{}:{}", m.stream, m.file, m.line),
                "time": m.time,
                "ts": m.ts,
                "stream": m.stream,
                "level": m.level,
                "source": m.source,
                "channel": m.channel,
                "eventId": m.event_id,
                "message": m.message,
                "file": m.file,
                "line": m.line,
                "compressed": m.compressed,
                "raw": item.entry.raw,
            })
        })
        .collect();

    let mut top_providers: Vec<(String, usize)> = provider_counts.into_iter().collect();
    top_providers.sort_by(|x, y| y.1.cmp(&x.1).then_with(|| x.0.cmp(&y.0)));
    top_providers.truncate(30);

    let step_ms = (b - a) as f64 / HISTOGRAM_BUCKETS as f64;
    let histogram: Vec<Value> = buckets
        .into_iter()
        .enumerate()
        .map(|(i, c)| {
            let bs = a + (i as f64 * step_ms).round() as i64;
            let be = a + ((i + 1) as f64 * step_ms).round() as i64;
            json!({
                "start": bs,
                "end": be,
                "error": c[0],
                "warn": c[1],
                "info": c[2],
                "telemetry": c[3],
                "total": c[0] + c[1] + c[2] + c[3],
            })
        })
        .collect();

    let catalog: Vec<Value> = STREAM_SPECS
        .iter()
        .map(|s| {
            json!({
                "key": s.key,
                "label": s.label,
                "category": s.category,
                "defaultEnabled": s.default_enabled,
                "count": stream_counts.get(s.key).copied(),
            })
        })
        .collect();

    let has_more = offset + page.len() < total_matched;

    Ok(json!({
        "schemaVersion": 1,
        "start": q.start,
        "end": q.end,
        "startMs": a,
        "endMs": b,
        "queriedAt": Utc::now().to_rfc3339(),
        "durationMs": started.elapsed().as_millis() as u64,
        "totalMatched": total_matched,
        "offset": offset,
        "limit": limit,
        "hasMore": has_more,
        "powershellHidden": powershell_hidden,
        "invalidLines": invalid_lines,
        "issues": issues,
        "entries": page,
        "histogram": histogram,
        "facets": {
            "streams": catalog,
            "levels": level_counts,
            "providers": top_providers.into_iter().map(|(name, count)| json!({"name": name, "count": count})).collect::<Vec<_>>(),
        }
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{write::GzEncoder, Compression};
    use std::fs;
    use std::io::Write;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "tracekeep-rawlogs-{name}-{}",
            Utc::now().timestamp_nanos_opt().unwrap()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn parses_datadog_style_search_queries_with_or_negation_and_fields() {
        let dir = temp_dir("search");
        let day = Local::now().format("%Y%m%d").to_string();
        let base = Local::now() - chrono::Duration::minutes(10);
        let t1 = (base + chrono::Duration::seconds(10)).to_rfc3339();
        let t2 = (base + chrono::Duration::seconds(20)).to_rfc3339();
        let t3 = (base + chrono::Duration::seconds(30)).to_rfc3339();

        let events_path = dir.join(format!("events-{day}.jsonl"));
        let rows = format!(
            "{}\n{}\n{}\n",
            json!({"time":t1,"channel":"System","recordId":10,"provider":"Microsoft-Windows-Kernel-Power","id":41,"level":1,"xml":"<Event><EventData><Data Name='BugcheckCode'>0</Data></EventData></Event>"}),
            json!({"time":t2,"channel":"PS","recordId":11,"provider":"Microsoft-Windows-PowerShell","id":4103,"level":4,"xml":null}),
            json!({"time":t3,"channel":"System","recordId":12,"provider":"Microsoft-Windows-WHEA-Logger","id":19,"level":3,"xml":"<Event><EventData><Data Name='ErrorSource'>PCIe</Data></EventData></Event>"}),
        );
        fs::write(&events_path, rows).unwrap();

        let coord_path = dir.join(format!("coordinator-{day}.jsonl"));
        fs::write(
            &coord_path,
            format!(
                "{}\n",
                json!({"time":t2,"event":"worker-stalled","worker":"evidence","pid":123,"logAgeSeconds":140.5})
            ),
        )
        .unwrap();

        let sources = Sources {
            sensor_root: dir.clone(),
            activity_root: dir.clone(),
        };

        // 1. Exclude PowerShell + OR search
        let res = query(
            &sources,
            &RawLogQuery {
                start: base.to_rfc3339(),
                end: (base + chrono::Duration::minutes(5)).to_rfc3339(),
                streams: vec!["events".into(), "coordinator".into()],
                levels: vec![],
                search: "id:41 OR stalled".into(),
                include_providers: vec![],
                exclude_providers: vec![],
                exclude_powershell: true,
                sort: "desc".into(),
                offset: 0,
                limit: 50,
            },
        )
        .unwrap();

        assert_eq!(res["totalMatched"], 2);
        assert_eq!(res["powershellHidden"], 1);
        let entries = res["entries"].as_array().unwrap();
        assert_eq!(entries[0]["stream"], "coordinator");
        assert_eq!(entries[0]["level"], "warn");
        assert_eq!(entries[1]["stream"], "events");
        assert_eq!(entries[1]["eventId"], 41);
        assert!(entries[1]["message"]
            .as_str()
            .unwrap()
            .contains("BugcheckCode=0"));

        // 2. Negated term filter
        let res2 = query(
            &sources,
            &RawLogQuery {
                start: base.to_rfc3339(),
                end: (base + chrono::Duration::minutes(5)).to_rfc3339(),
                streams: vec!["events".into()],
                levels: vec![],
                search: "-provider:WHEA".into(),
                include_providers: vec![],
                exclude_providers: vec![],
                exclude_powershell: true,
                sort: "asc".into(),
                offset: 0,
                limit: 50,
            },
        )
        .unwrap();
        assert_eq!(res2["totalMatched"], 1);
        assert_eq!(res2["entries"][0]["eventId"], 41);

        // 3. Level facet preserves counts before level filter
        let res3 = query(
            &sources,
            &RawLogQuery {
                start: base.to_rfc3339(),
                end: (base + chrono::Duration::minutes(5)).to_rfc3339(),
                streams: vec!["events".into()],
                levels: vec!["error".into()],
                search: String::new(),
                include_providers: vec![],
                exclude_providers: vec![],
                exclude_powershell: true,
                sort: "desc".into(),
                offset: 0,
                limit: 50,
            },
        )
        .unwrap();
        assert_eq!(res3["totalMatched"], 1);
        assert_eq!(res3["facets"]["levels"]["error"], 1);
        assert_eq!(res3["facets"]["levels"]["warn"], 1);

        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn pagination_and_gzip_logs_return_exact_sorted_slices() {
        let dir = temp_dir("gzip");
        let day = Local::now().format("%Y%m%d").to_string();
        let base = Local::now() - chrono::Duration::minutes(5);
        let mut raw_bytes = String::new();
        for i in 0..10 {
            let t = (base + chrono::Duration::seconds(i * 5)).to_rfc3339();
            raw_bytes.push_str(&format!(
                "{}\n",
                json!({"time":t,"event":"worker-start","worker":format!("w{i}"),"pid":100+i})
            ));
        }
        let gz_path = dir.join(format!("coordinator-{day}.jsonl.gz"));
        let mut enc = GzEncoder::new(fs::File::create(&gz_path).unwrap(), Compression::default());
        enc.write_all(raw_bytes.as_bytes()).unwrap();
        enc.finish().unwrap();

        let sources = Sources {
            sensor_root: dir.clone(),
            activity_root: dir.clone(),
        };
        let page2 = query(
            &sources,
            &RawLogQuery {
                start: base.to_rfc3339(),
                end: (base + chrono::Duration::minutes(2)).to_rfc3339(),
                streams: vec!["coordinator".into()],
                levels: vec![],
                search: String::new(),
                include_providers: vec![],
                exclude_providers: vec![],
                exclude_powershell: false,
                sort: "desc".into(),
                offset: 3,
                limit: 4,
            },
        )
        .unwrap();
        assert_eq!(page2["totalMatched"], 10);
        assert_eq!(page2["hasMore"], true);
        let entries = page2["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 4);
        assert_eq!(entries[0]["source"], "w6");
        assert_eq!(entries[3]["source"], "w3");
        assert_eq!(entries[0]["compressed"], true);

        let hist_sum: u64 = page2["histogram"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b["total"].as_u64().unwrap())
            .sum();
        assert_eq!(hist_sum, 10);

        fs::remove_dir_all(dir).unwrap();
    }
}
