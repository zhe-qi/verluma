use serde::Deserialize;
use serde_json::value::RawValue;
use std::collections::VecDeque;
use std::time::{Duration, Instant};

pub const VERSION: u8 = 1;
const TTL: Duration = Duration::from_secs(600);
const HISTORY: usize = 500;
const BUDGET: usize = 16 * 1024 * 1024;

#[derive(Deserialize)]
struct Header<'a> {
    v: u8,
    session: &'a str,
    #[serde(rename = "type")]
    event: &'a str,
}

#[derive(Deserialize)]
pub struct Service {
    pub app: String,
    pub state: String,
    #[serde(default)]
    pub address: String,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Entry {
    #[serde(skip)]
    pub id: u64,
    pub time: String,
    pub app: String,
    pub kind: String,
    pub level: String,
    pub line: String,
    pub method: String,
    pub path: String,
    pub trace_id: String,
    pub request_id: String,
    pub otel_trace_id: String,
    pub otel_span_id: String,
    pub sampled: Option<bool>,
    pub status_code: Option<u16>,
    pub duration_ms: Option<f64>,
    pub db_queries: Option<u32>,
    pub tx_duration_ms: Option<f64>,
    pub warnings: Vec<String>,
    pub error_tag: String,
    pub error_code: String,
    pub error_message: String,
    pub origin_request_id: String,
    pub location: String,
    pub job_name: String,
    pub run_id: String,
    pub attempt: Option<u32>,
    pub aborted: bool,
    pub timeout: bool,
    #[serde(skip)]
    pub evicted: bool,
}

fn number_matches(value: Option<f64>, filter: &str) -> bool {
    let Some(value) = value else { return false };
    let raw = filter.trim_start_matches(['<', '>', '=']);
    let Ok(limit) = raw.parse::<f64>() else {
        return false;
    };
    match &filter[..filter.len() - raw.len()] {
        ">" => value > limit,
        "<" => value < limit,
        ">=" => value >= limit,
        "<=" => value <= limit,
        "=" | "" => value == limit,
        _ => false,
    }
}

impl Entry {
    fn prepare(&mut self) {
        if self.kind == "http" {
            self.line = format!("{} {}", self.method, self.path);
        } else if !self.job_name.is_empty() {
            self.line = self.job_name.clone();
            if let Some(attempt) = self.attempt.filter(|&n| n > 1) {
                self.line += &format!("  第 {attempt} 次尝试");
            }
        } else if self.line.is_empty() {
            self.line = self.kind.clone();
        }
        if self.status_code >= Some(500)
            || self.timeout
            || !self.error_tag.is_empty()
            || !self.error_code.is_empty()
        {
            self.level = "error".into();
        } else if self.level != "error"
            && (self.status_code >= Some(400)
                || !self.warnings.is_empty()
                || self.aborted
                || (self.kind == "job" && self.attempt > Some(1)))
        {
            self.level = "warn".into();
        } else if self.level.is_empty() {
            self.level = "info".into();
        }
    }

    pub fn matches(&self, query: &str) -> bool {
        query
            .split_whitespace()
            .all(|term| match term.split_once(':') {
                Some(("status", status)) => self.status_code.is_some_and(|code| {
                    status.split(',').any(|s| match s.strip_suffix("xx") {
                        Some(group) => group.parse::<u16>() == Ok(code / 100),
                        None => s.parse::<u16>() == Ok(code),
                    })
                }),
                Some(("duration", ms)) => number_matches(self.duration_ms, ms),
                Some(("db", count)) => number_matches(self.db_queries.map(f64::from), count),
                Some(("tx", ms)) => number_matches(self.tx_duration_ms, ms),
                Some(("method", method)) => self.method.eq_ignore_ascii_case(method),
                Some(("path", path)) => self.path.to_lowercase().contains(path),
                Some(("service", service)) => self.app.eq_ignore_ascii_case(service),
                Some(("level", level)) => self.level == level,
                Some(("kind", kind)) => self.kind == kind,
                _ => self.contains(term),
            })
    }

    fn contains(&self, query: &str) -> bool {
        query.is_empty()
            || [
                &self.line,
                &self.trace_id,
                &self.request_id,
                &self.otel_trace_id,
                &self.otel_span_id,
                &self.app,
                &self.error_tag,
                &self.error_message,
                &self.origin_request_id,
                &self.error_code,
                &self.run_id,
                &self.location,
                &self.kind,
            ]
            .into_iter()
            .chain(&self.warnings)
            .any(|s| s.to_lowercase().contains(query))
            || self
                .status_code
                .is_some_and(|s| s.to_string().contains(query))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Side {
    pub state: String,
    #[serde(default)]
    pub data: Box<RawValue>,
    #[serde(default)]
    pub media_type: String,
    pub bytes: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Detail {
    pub request_id: String,
    pub request: Side,
    pub response: Side,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Span {
    pub otel_trace_id: String,
    pub otel_span_id: String,
    #[serde(default)]
    pub parent_span_id: String,
    pub name: String,
    pub start_ms: f64,
    pub duration_ms: f64,
    #[serde(default)]
    pub error: bool,
    #[serde(default)]
    pub location: String,
    #[serde(skip)]
    pub sequence: u64,
}

struct Cached<T> {
    value: T,
    at: Instant,
    bytes: usize,
}

#[derive(Default)]
pub struct Store {
    session: String,
    sequence: u64,
    pub dropped: u64,
    pub services: Vec<Service>,
    pub entries: VecDeque<Entry>,
    // 仅缓存原始 JSON 片段。浏览时再解析，避免大量小对象放大内存。
    details: VecDeque<Cached<Detail>>,
    spans: VecDeque<Cached<Span>>,
    bytes: usize,
}

impl Store {
    pub fn detail(&self, entry: &Entry) -> Option<&Detail> {
        self.details
            .iter()
            .rev()
            .map(|item| &item.value)
            .find(|d| d.request_id == entry.request_id)
    }

    pub fn trace<'a>(&'a self, id: &'a str) -> impl Iterator<Item = &'a Span> {
        self.spans
            .iter()
            .map(|item| &item.value)
            .filter(move |s| s.otel_trace_id == id)
    }

    pub fn expire(&mut self, now: Instant) -> bool {
        let before = self.bytes;
        while let Some(first) = self.spans.front() {
            if self.spans.len() <= 8192 && now.duration_since(first.at) < TTL {
                break;
            }
            self.bytes -= self.spans.pop_front().unwrap().bytes;
        }
        while let Some(first) = self.details.front() {
            if self.details.len() <= HISTORY
                && self.bytes <= BUDGET
                && now.duration_since(first.at) < TTL
            {
                break;
            }
            let old = self.details.pop_front().unwrap();
            self.bytes -= old.bytes;
            if let Some(entry) = self
                .entries
                .iter_mut()
                .rev()
                .find(|e| e.request_id == old.value.request_id)
            {
                entry.evicted = true;
            }
        }
        while self.bytes > BUDGET {
            self.bytes -= self.spans.pop_front().unwrap().bytes;
        }
        self.bytes != before
    }

    pub fn receive(&mut self, line: &[u8], pinned: Option<u64>) -> Result<(), serde_json::Error> {
        let header = serde_json::from_slice::<Header>(line)?;
        if header.v != VERSION || header.session.is_empty() {
            return Ok(());
        }
        if self.session.is_empty() {
            self.session = header.session.into();
        } else if self.session != header.session {
            return Ok(());
        }
        self.sequence += 1;
        let at = Instant::now();
        let bytes = line.len();
        match header.event {
            "service" => {
                let service = serde_json::from_slice::<Service>(line)?;
                if let Some(old) = self.services.iter_mut().find(|s| s.app == service.app) {
                    *old = service;
                } else if self.services.len() < 256 {
                    self.services.push(service);
                }
            }
            "summary" | "log" => {
                let mut entry = serde_json::from_slice::<Entry>(line)?;
                entry.prepare();
                entry.id = self.sequence;
                if self.entries.len() == HISTORY {
                    // 浏览时给当前行保留一个位置，其余条目继续滚动。
                    let preserve_first = Some(self.entries[0].id) == pinned;
                    self.entries.remove(usize::from(preserve_first));
                }
                self.entries.push_back(entry);
            }
            "detail" => {
                let value = serde_json::from_slice::<Detail>(line)?;
                if value.request_id.is_empty()
                    || value.request.data.get().len() > 32768
                    || value.response.data.get().len() > 32768
                {
                    self.dropped = self.dropped.saturating_add(1);
                    return Ok(());
                }
                self.details.push_back(Cached { value, at, bytes });
                self.bytes += bytes;
                self.expire(at);
            }
            "span" => {
                let mut value = serde_json::from_slice::<Span>(line)?;
                value.sequence = self.sequence;
                self.spans.push_back(Cached { value, at, bytes });
                self.bytes += bytes;
                self.expire(at);
            }
            "dropped" => {
                #[derive(Deserialize)]
                struct Dropped {
                    count: u64,
                }
                self.dropped = self
                    .dropped
                    .saturating_add(serde_json::from_slice::<Dropped>(line)?.count);
            }
            _ => {}
        }
        Ok(())
    }
}
