use crate::store::{Entry, Side, Store};
use crate::text::*;
use ratatui::style::Color;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Default)]
pub struct Page {
    pub cursor: usize,
    pub folded: HashSet<String>,
    pub query: String,
    pub anchor: Option<u64>,
}

pub struct Row {
    pub line: StyledLine,
    pub branch: Option<String>,
    pub span: Option<u64>,
}

impl Row {
    pub fn matches(&self, query: &str) -> bool {
        self.line.to_string().to_lowercase().contains(query)
    }
}

pub struct Rows {
    pub items: Vec<Row>,
    width: usize,
}

impl Rows {
    pub fn selection(&self, page: &Page) -> usize {
        if let Some(id) = page.anchor
            && let Some(index) = self.items.iter().position(|row| row.span == Some(id))
        {
            return index;
        }
        page.cursor.min(self.items.len().saturating_sub(1))
    }

    pub fn new(width: usize) -> Self {
        Self {
            items: Vec::new(),
            width: width.max(18),
        }
    }

    fn push(&mut self, line: impl Into<StyledLine>) {
        self.items.push(Row {
            line: line.into(),
            branch: None,
            span: None,
        });
    }

    fn section(&mut self, label: &str) {
        if !self.items.is_empty() {
            self.push("");
        }
        self.push(ink(label, MINT));
    }

    fn field(&mut self, label: &str, value: &str, color: Color) {
        if value.is_empty() {
            return;
        }
        let label_width = 14;
        let narrow = self.width < 48;
        if narrow && !label.is_empty() {
            self.push(ink(label, DIM));
        }
        let indent = if narrow { 2 } else { label_width };
        for (index, part) in wrap(value, self.width - indent).into_iter().enumerate() {
            let label = if index == 0 && !narrow { label } else { "" };
            self.push(vec![ink(fit(label, indent), DIM), ink(part, color)]);
        }
    }

    fn overview(&mut self, store: &Store, entry: &Entry) {
        if entry.kind.is_empty() {
            self.section(&format!("{}   {}", entry.app, entry.time));
            for part in wrap(&entry.line, self.width) {
                self.push(ink(part, PLAIN));
            }
            return;
        }

        self.section("摘要");
        self.field(
            "事件",
            if entry.job_name.is_empty() {
                &entry.line
            } else {
                &entry.job_name
            },
            PLAIN,
        );
        let status = if entry.timeout {
            "连接超时".into()
        } else if entry.aborted {
            "客户端断开".into()
        } else {
            entry.status_code.map(|s| s.to_string()).unwrap_or_default()
        };
        self.field(
            "状态",
            &status,
            match entry.level.as_str() {
                "error" => RED,
                "warn" => GOLD,
                _ => MINT,
            },
        );
        if let Some(ms) = entry.duration_ms {
            self.field("总耗时", &elapsed(ms), PLAIN);
        }
        if let Some(count) = entry.db_queries {
            let mut db = format!("{count} 次查询");
            if let Some(ms) = entry.tx_duration_ms {
                db += &format!("   最长事务 {}", elapsed(ms));
            }
            self.field("数据库", &db, PLAIN);
        }
        self.field("任务运行 ID", &entry.run_id, PLAIN);
        if let Some(n) = entry.attempt {
            self.field("尝试", &n.to_string(), PLAIN);
        }
        self.field("错误", &entry.error_tag, RED);
        self.field("错误码", &entry.error_code, RED);
        self.field("说明", &entry.error_message, RED);
        self.field("来源请求", &entry.origin_request_id, BLUE);
        self.field("位置", &entry.location, GOLD);
        for warning in &entry.warnings {
            self.field("告警", warning, GOLD);
        }
        self.section("追踪标识");
        self.field("Request ID", &entry.request_id, PLAIN);
        self.field("Trace ID", &entry.trace_id, BLUE);
        self.field("OTel Trace", &entry.otel_trace_id, LILAC);
        self.field("OTel Span", &entry.otel_span_id, LILAC);
        if entry.sampled == Some(false) {
            self.field("采样", "未采样", GOLD);
        }
        self.related(store, entry);
    }

    fn related(&mut self, store: &Store, entry: &Entry) {
        if entry.trace_id.is_empty() {
            return;
        }
        let mut first = true;
        for other in store.entries.iter().rev().filter(|e| {
            e.id != entry.id
                && (e.trace_id == entry.trace_id
                    || (!entry.request_id.is_empty() && e.origin_request_id == entry.request_id)
                    || (!entry.origin_request_id.is_empty()
                        && entry.origin_request_id == e.request_id))
        }) {
            if first {
                self.section("关联记录 · 独立计时");
                first = false;
            }
            let status = other
                .status_code
                .map(|code| format!("  {code}"))
                .unwrap_or_default();
            let title = if other.job_name.is_empty() {
                &other.line
            } else {
                &other.job_name
            };
            self.field(&other.time, &format!("{title}{status}"), BLUE);
            self.field("Request ID", &other.request_id, DIM);
            if !other.origin_request_id.is_empty() && other.origin_request_id == entry.request_id {
                self.field("任务来源", "本请求投递", MINT);
            } else if !other.run_id.is_empty() {
                self.field("来源请求", &other.origin_request_id, DIM);
            }
            self.field("任务运行 ID", &other.run_id, LILAC);
            if let Some(n) = other.attempt {
                self.field("尝试", &n.to_string(), PLAIN);
            }
        }
    }

    fn body(&mut self, side: &Side, page: &Page) {
        let (state, color) = match side.state.as_str() {
            "ok" => ("已采集", MINT),
            "empty" => ("空内容", DIM),
            "truncated" => ("已截断", GOLD),
            _ => ("未采集", DIM),
        };
        let size = side.bytes.map(|b| format!("   {b} B")).unwrap_or_default();
        self.push(vec![
            ink(state, color),
            ink(format!("   {}{size}", side.media_type), DIM),
        ]);
        if side.state == "ok" || (side.state == "truncated" && side.data.get() != "null") {
            self.push("");
            if let Ok(value) = serde_json::from_str(side.data.get()) {
                self.json(page, &value, "$", "$", 0);
            } else {
                self.push(ink("内容格式无效或嵌套过深", GOLD));
            }
        }
    }

    fn json(&mut self, page: &Page, value: &Value, key: &str, path: &str, depth: usize) {
        let indent = "  ".repeat(depth.min(self.width / 6));
        let folded = page.folded.contains(path);
        let (val, color) = match value {
            Value::Object(obj) => (format!("{{ {} }}", obj.len()), DIM),
            Value::Array(arr) => (format!("[ {} ]", arr.len()), DIM),
            Value::String(_) => (value.to_string(), MINT),
            Value::Null => ("null".into(), DIM),
            _ => (value.to_string(), GOLD),
        };
        let branch = value.is_object() || value.is_array();
        let marker = if !branch {
            "  "
        } else if folded {
            "▸ "
        } else {
            "▾ "
        };
        let prefix = format!("{indent}{marker}");
        let label = format!("{key}  ");
        let line = StyledLine::from(vec![ink(&prefix, DIM), ink(&label, BLUE), ink(&val, color)]);
        if line.width() <= self.width {
            self.items.push(Row {
                line,
                span: None,
                branch: branch.then(|| path.into()),
            });
        } else {
            let padding = indent.len() + 2;
            for (i, part) in wrap(&(label + &val), self.width - padding)
                .iter()
                .enumerate()
            {
                let pre = if i == 0 {
                    prefix.clone()
                } else {
                    " ".repeat(padding)
                };
                self.items.push(Row {
                    line: vec![ink(pre, DIM), ink(part, color)].into(),
                    span: None,
                    branch: (i == 0 && branch).then(|| path.into()),
                });
            }
        }
        if folded {
            return;
        }
        if let Value::Array(items) = value {
            for (i, v) in items.iter().enumerate() {
                self.json(
                    page,
                    v,
                    &format!("[{i}]"),
                    &format!("{path}/{i}"),
                    depth + 1,
                );
            }
        } else if let Value::Object(obj) = value {
            for (i, (k, v)) in obj.iter().enumerate() {
                self.json(page, v, k, &format!("{path}/{i}"), depth + 1);
            }
        }
    }

    fn timeline(&mut self, store: &Store, entry: &Entry) {
        if entry.sampled == Some(false) {
            self.push(ink("未采样 · 无调用链", GOLD));
            return;
        }
        if entry.otel_trace_id.is_empty() || entry.otel_span_id.is_empty() {
            self.push(ink("未采集 OpenTelemetry 追踪", DIM));
            return;
        }
        let mut spans: Vec<_> = store.trace(&entry.otel_trace_id).collect();
        spans.sort_by(|a, b| a.start_ms.total_cmp(&b.start_ms));
        let Some(&root) = spans.iter().find(|s| s.otel_span_id == entry.otel_span_id) else {
            self.push(ink("服务端 Span 未采集、未到达或已淘汰", GOLD));
            return;
        };
        // 按真实父子关系选择子树。相同追踪里的其他服务端 Span 可能共享外部父节点。
        let ids: HashSet<_> = spans.iter().map(|s| s.otel_span_id.as_str()).collect();
        let server_ids: HashSet<_> = store
            .entries
            .iter()
            .filter(|e| e.kind == "http" && e.otel_trace_id == entry.otel_trace_id)
            .map(|e| e.otel_span_id.as_str())
            .collect();
        let mut children = HashMap::<_, Vec<_>>::new();
        let mut missing = 0;
        for span in &spans {
            if !span.parent_span_id.is_empty()
                && !server_ids.contains(span.otel_span_id.as_str())
                && !ids.contains(span.parent_span_id.as_str())
            {
                missing += 1;
            }
            children
                .entry(span.parent_span_id.as_str())
                .or_default()
                .push(*span);
        }
        let mut stack = vec![(root, 0)];
        let mut seen = HashSet::new();
        let mut subtree = Vec::new();
        while let Some((span, depth)) = stack.pop() {
            if !seen.insert(&span.otel_span_id) {
                continue;
            }
            subtree.push((span, depth));
            if let Some(group) = children.get(span.otel_span_id.as_str()) {
                stack.extend(group.iter().rev().map(|s| (*s, depth + 1)));
            }
        }
        let origin = root.start_ms;
        let window = root.duration_ms.max(f64::EPSILON);
        let wide = self.width >= 58;
        let bar_width = if wide {
            self.width * 2 / 5
        } else {
            self.width - 12
        };
        let name_width = if wide {
            self.width - bar_width - 12
        } else {
            self.width
        };
        let caption = format!(
            "{} 个 Span   0 → {}",
            subtree.len(),
            elapsed(root.duration_ms)
        );
        self.push(ink(caption, MINT));
        if missing > 0 {
            self.push(ink(format!("缺失父节点 · {missing} 个未归属"), GOLD));
        }
        self.push("");
        for (span, depth) in subtree {
            let color = if span.error {
                RED
            } else {
                [MINT, BLUE, LILAC, GOLD][depth % 4]
            };
            let indent = "  ".repeat(depth.min(name_width / 5));
            let label = format!(
                "{indent}{}{}",
                if span.error {
                    "× "
                } else if depth > 0 {
                    "↳ "
                } else {
                    ""
                },
                span.name
            );
            let offset = span.start_ms - origin;
            let start = ((offset / window * bar_width as f64).floor() as usize).min(bar_width);
            let end = (((offset + span.duration_ms) / window * bar_width as f64).ceil() as usize)
                .max(start + 1)
                .min(bar_width);
            let mut row = vec![ink(fit(&label, name_width), color)];
            if !wide {
                self.push(row);
                row = vec![];
            }
            row.extend([
                ink("·".repeat(start), DIM),
                ink("━".repeat(end - start), color),
                ink("·".repeat(bar_width - end), DIM),
                ink(format!(" {:>10}", elapsed(span.duration_ms)), color),
            ]);
            self.items.push(Row {
                line: row.into(),
                branch: None,
                span: Some(span.sequence),
            });
            if ink(&label, PLAIN).width() > name_width {
                self.field("", &span.name, color);
            }
            if span.sequence > entry.id || offset + span.duration_ms > window + 0.01 {
                self.field(
                    "迟到",
                    &format!("起点 {offset:.2}ms · 图示仅含响应区间"),
                    GOLD,
                );
            }
            self.field("位置", &span.location, GOLD);
        }
    }
}

pub fn rows(store: &Store, entry: &Entry, tab: usize, page: &Page, width: usize) -> Rows {
    let mut rows = Rows::new(width);
    match tab {
        0 => rows.overview(store, entry),
        1 | 2 => {
            if let Some(detail) = store.detail(entry) {
                rows.body(
                    if tab == 1 {
                        &detail.request
                    } else {
                        &detail.response
                    },
                    page,
                );
            } else if entry.evicted {
                rows.push(ink("详情已淘汰", GOLD));
            } else {
                rows.push(ink("未采集或尚未收到详情", DIM));
            }
        }
        _ => {
            rows.timeline(store, entry);
            rows.related(store, entry);
        }
    }
    rows
}
