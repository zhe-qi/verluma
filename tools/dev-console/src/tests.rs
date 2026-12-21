use crate::{
    app::App,
    detail::{Page, rows},
    read_events,
    store::Store,
    text::{clean, fit},
    ui,
};
use crossterm::event::KeyCode::*;
use ratatui::{Terminal, backend::TestBackend};
use serde_json::{Value, json};
use std::{
    sync::mpsc,
    time::{Duration, Instant},
};
use unicode_width::UnicodeWidthStr;

fn send(app: &mut App, mut event: Value) {
    for (k, v) in json!({"session":"session","v":1,"app":"api","time":"08:28:59"})
        .as_object()
        .unwrap()
    {
        if event[k].is_null() {
            event[k] = v.clone();
        }
    }
    app.store
        .receive(&serde_json::to_vec(&event).unwrap(), app.focus)
        .unwrap();
}

fn sample() -> App {
    let mut app = App::default();
    send(
        &mut app,
        json!({"type":"service","state":"ready","address":"http://localhost:3000"}),
    );
    send(
        &mut app,
        json!({"type":"summary","traceId":"共享","kind":"http","requestId":"r1","method":"GET","path":"/readyz","durationMs":10,"statusCode":200,"dbQueries":1,"txDurationMs":0,"otelTraceId":"shared","otelSpanId":"server"}),
    );
    app
}

fn snapshot(app: &mut App, w: u16, h: u16) -> String {
    let mut terminal = Terminal::new(TestBackend::new(w, h)).unwrap();
    terminal.draw(|frame| ui::draw(frame, app)).unwrap();
    let mut output = String::new();
    for line in terminal.backend().buffer().content().chunks(w.into()) {
        let mut value = String::new();
        let mut skip = 0;
        for cell in line {
            if skip == 0 {
                value.push_str(cell.symbol());
                skip = cell.symbol().width().saturating_sub(1);
            } else {
                skip -= 1;
            }
        }
        output.push_str(value.trim_end());
        output.push('\n');
    }
    output
}

fn page(app: &App, tab: usize) -> String {
    rows(
        &app.store,
        app.selected().unwrap(),
        tab,
        &Page::default(),
        100,
    )
    .items
    .iter()
    .map(|r| r.line.to_string())
    .collect::<Vec<_>>()
    .join("\n")
}

#[test]
fn buffer_snapshots() {
    let mut app = sample();
    send(
        &mut app,
        json!({"type":"detail","requestId":"r1","request":{"state":"empty"},"response":{"state":"ok","mediaType":"application/json","data":{"结果":"就绪","节点":[1,2]}}}),
    );
    let empty = snapshot(&mut App::default(), 34, 9);
    let wide = snapshot(&mut app, 92, 15);
    app.key(Enter);
    app.key(Char('3'));
    let narrow = snapshot(&mut app, 42, 15);
    assert_eq!(
        empty,
        include_str!("../tests/empty.snap").replace("\r\n", "\n")
    );
    assert_eq!(
        wide,
        include_str!("../tests/wide.snap").replace("\r\n", "\n")
    );
    assert_eq!(
        narrow,
        include_str!("../tests/narrow.snap").replace("\r\n", "\n")
    );
}

#[test]
fn focus_survives_rollover_filter_and_return() {
    let mut app = sample();
    send(
        &mut app,
        json!({"type":"log","line":"异常","level":"error","app":"admin"}),
    );
    app.key(Up);
    app.key(Enter);
    for i in 0..650 {
        send(&mut app, json!({"type":"log","line":i.to_string()}));
    }
    assert_eq!(app.store.entries.len(), 500);
    assert_eq!(app.copy(false), Some("共享"));
    assert_eq!(app.copy(true), Some("shared"));
    app.key(Esc);
    assert_eq!(app.selected().unwrap().request_id, "r1");
    app.key(End);
    assert_eq!(app.selected().unwrap().line, "649");
    app.key(Char('h'));
    assert_eq!(app.list().len(), 1);
    app.key(Char('h'));
    app.key(Right);
    app.key(Char('/'));
    for c in "SHARED".chars() {
        app.key(Char(c));
    }
    app.key(Enter);
    assert_eq!(app.list().len(), 1);
}

#[test]
fn request_identity_and_json_navigation() {
    let mut app = sample();
    send(
        &mut app,
        json!({"type":"detail","requestId":"r2","request":{"state":"ok","data":{"nested":{"x":"敏感字段已隐藏","y":"目标"}}},"response":{"state":"truncated"}}),
    );
    send(
        &mut app,
        json!({"type":"summary","traceId":"共享","kind":"http","requestId":"r2","statusCode":503,"errorTag":"DB","errorCode":"FAILED"}),
    );
    send(
        &mut app,
        json!({"type":"detail","requestId":"r1","request":{"state":"ok","data":{"ready":1}},"response":{"state":"empty"}}),
    );
    send(
        &mut app,
        json!({"session":"other","type":"detail","requestId":"r2","request":{"state":"ok","data":{"forbidden":1}},"response":{"state":"empty"}}),
    );
    send(&mut app, json!({"v":2,"type":"summary","requestId":"r3"}));
    app.key(Enter);
    assert!(page(&app, 0).contains("FAILED"));
    assert!(!page(&app, 1).contains("forbidden"));
    assert!(!page(&app, 1).contains("ready"));
    assert_eq!(page(&app, 2).trim(), "已截断");
    app.key(Tab);
    assert!(snapshot(&mut app, 80, 24).contains("目标"));
    app.key(Enter);
    assert!(!snapshot(&mut app, 80, 24).contains("目标"));
    for k in [Char('/'), Char('目'), Char('标'), Enter] {
        app.key(k);
    }
    assert!(
        snapshot(&mut app, 80, 24)
            .lines()
            .any(|s| s.starts_with('›') && s.contains("目标"))
    );
    app.key(Esc);
    app.key(Esc);
    app.key(Up);
    assert!(page(&app, 1).contains("ready"));
    assert!(page(&app, 2).contains("空内容"));
}

#[test]
fn waterfall_grouping_and_late_children() {
    let mut app = sample();
    app.key(Enter);
    app.key(Char('4'));
    assert!(page(&app, 3).contains("未到达"));
    for (id, parent, offset, duration) in [
        ("b", "server", 2, 5),
        ("a", "server", 1, 3),
        ("wrong", "peer", 1, 3),
        ("missing", "unknown", 1, 2),
        ("server", "remote", 0, 10),
        ("peer", "remote", 1, 2),
    ] {
        send(
            &mut app,
            json!({"type":"span","otelTraceId":"shared","otelSpanId":id,"name":format!("SQL {id}"),"startMs":offset,"durationMs":duration,"parentSpanId":parent}),
        );
    }
    send(
        &mut app,
        json!({"type":"summary","kind":"http","requestId":"r2","traceId":"共享","otelTraceId":"shared","otelSpanId":"peer"}),
    );
    send(
        &mut app,
        json!({"type":"summary","kind":"job","jobName":"task","runId":"run1","attempt":2,"traceId":"共享"}),
    );
    let text = page(&app, 3);
    assert!(text.contains("3 个 Span   0 → 10.0ms"));
    assert!(text.contains("缺失父节点 · 1"));
    assert!(!text.contains("SQL wrong") && !text.contains("SQL peer"));
    assert!(
        text.contains("run1")
            && text
                .lines()
                .any(|s| s.starts_with("尝试") && s.ends_with('2'))
    );
    assert!(text.contains("迟到"));
    assert!(
        text.lines()
            .any(|s| s.contains("SQL a") && s.contains("····━━━━━━━━━━━━"))
    );
    assert!(
        text.lines()
            .any(|s| s.contains("SQL b") && s.contains("········━━━━━━━━━━━━━━━━━━━━"))
    );
    app.key(Esc);
    app.key(Char('e'));
    assert_eq!(app.list().len(), 1);
}

#[test]
fn expired_and_oversize_body_is_inaccessible() {
    let mut app = sample();
    send(
        &mut app,
        json!({"type":"detail","requestId":"r1","request":{"state":"ok","data":"x".repeat(32768)},"response":{"state":"empty"}}),
    );
    assert_eq!(app.store.dropped, 1);
    assert!(app.store.detail(app.selected().unwrap()).is_none());
    send(
        &mut app,
        json!({"type":"detail","requestId":"r1","request":{"state":"ok","data":123},"response":{"state":"skipped"}}),
    );
    assert!(page(&app, 2).contains("未采集"));
    assert!(app.store.expire(Instant::now() + Duration::from_secs(600)));
    assert!(page(&app, 1).contains("已淘汰"));
    assert!(app.store.detail(app.selected().unwrap()).is_none());
}

#[test]
fn cache_is_bounded_by_bytes_before_history_size() {
    let mut store = Store::default();
    for id in 0..300 {
        let event = json!({"v":1,"session":"x","type":"detail","requestId":id.to_string(),"request":{"state":"ok","data":"x".repeat(32000)},"response":{"state":"ok","data":"x".repeat(32000)}});
        store
            .receive(&serde_json::to_vec(&event).unwrap(), None)
            .unwrap();
    }
    let first = crate::store::Entry {
        request_id: "0".into(),
        ..Default::default()
    };
    let last = crate::store::Entry {
        request_id: "299".into(),
        ..Default::default()
    };
    assert!(store.detail(&first).is_none());
    assert!(store.detail(&last).is_some());
}

#[test]
fn bounded_framing_and_terminal_controls() {
    let mut input = vec![b'x'; 128 * 1024];
    input.extend_from_slice(b"tail\n{}\n");
    let (tx, rx) = mpsc::sync_channel(2);
    read_events(input.as_slice(), tx).unwrap();
    assert_eq!(
        rx.into_iter().collect::<Vec<_>>(),
        [vec![], b"{}\n".to_vec()]
    );
    let hostile = "\x1b]52;c;AAAA\x07\n\u{202e}隐藏";
    assert!(!clean(hostile).chars().any(char::is_control));
    let mut app = sample();
    send(&mut app, json!({"type":"log","line":hostile}));
    assert!(!snapshot(&mut app, 63, 20).contains('\x1b'));
    assert_eq!(fit("中文测试", 4), "中… ");
    assert_eq!(fit("e\u{301}字", 3), "e\u{301}字");
}

#[test]
fn terminal_can_shrink_below_minimum() {
    let mut app = sample();
    for (w, h) in [
        (1, 1),
        (27, 8),
        (28, 9),
        (40, 10),
        (62, 14),
        (90, 14),
        (132, 20),
    ] {
        snapshot(&mut app, w, h);
        app.key(Enter);
        for t in '1'..='4' {
            app.key(Char(t));
            snapshot(&mut app, w, h);
        }
        app.key(Esc);
    }
}

#[test]
fn paused_log_row_does_not_move_as_older_rows_are_evicted() {
    let mut app = App::default();
    for i in 0..15 {
        send(&mut app, json!({"type":"log","line":format!("old #{i}")}));
    }
    let position = |a: &mut App| {
        snapshot(a, 80, 14)
            .lines()
            .position(|s| s.contains("old #13"))
    };
    snapshot(&mut app, 80, 14);
    app.key(Up);
    let before = position(&mut app).unwrap();
    app.key(Enter);
    for i in 0..550 {
        send(&mut app, json!({"type":"log","line":i.to_string()}));
    }
    app.key(Esc);
    assert_eq!(position(&mut app), Some(before));
    app.key(Down);
    assert_ne!(app.selected().unwrap().line, "old #13");
}

#[test]
fn task_attempts_require_an_exact_origin_for_attribution() {
    let mut app = sample();
    app.key(Enter);
    for (origin, attempt) in [("r1", 1), ("r1", 2), ("r2", 3)] {
        send(
            &mut app,
            json!({"type":"summary","kind":"job","traceId":"共享","jobName":"demo","originRequestId":origin,"runId":"run","attempt":attempt}),
        );
    }
    let summary = page(&app, 0);
    assert_eq!(summary.matches("本请求投递").count(), 2);
    assert_eq!(summary.matches("任务运行 ID").count(), 3);
    assert!(summary.contains("r2"));
}

#[test]
fn structured_filters_and_query_copy() {
    let mut app = sample();
    for query in [
        "service:api status:2xx method:get path:/ready",
        "duration:>=10 db:>0 tx:0 kind:http",
        "status:404,200 level:info",
    ] {
        app.filter = query.into();
        assert_eq!(app.list().len(), 1, "{query}");
    }
    for query in [
        "status:5xx",
        "path:/admin",
        "db:>1",
        "duration:>10",
        "tx:bad",
    ] {
        app.filter = query.into();
        assert!(app.list().is_empty(), "{query}");
    }
    app.filter.clear();
    assert_eq!(
        app.query_command().as_deref(),
        Some("pnpm logs --trace shared")
    );
    send(&mut app, json!({"type":"summary","traceId":"abc;echo foo"}));
    assert!(app.query_command().is_none());
}

#[test]
fn service_control_requires_selection() {
    use crossterm::event::{KeyEvent, KeyModifiers};
    let mut app = sample();
    for c in ['x', 'r', 's', 'i'] {
        crate::control(&mut app, KeyEvent::new(Char(c), KeyModifiers::NONE)).unwrap();
        assert!(!app.interacting);
        assert!(app.notice.contains("单个服务"));
    }
    app.key(Right);
    crate::control(&mut app, KeyEvent::new(Char('i'), KeyModifiers::NONE)).unwrap();
    assert!(snapshot(&mut app, 92, 16).contains("输入 → api"));
    crate::control(&mut app, KeyEvent::new(Esc, KeyModifiers::NONE)).unwrap();
    assert!(!app.interacting);
}

#[test]
fn sidebar_alignment_and_scroll() {
    let mut app = sample();
    send(
        &mut app,
        json!({"type":"service","app":"admin","state":"restarting"}),
    );
    app.key(Right);
    let view = snapshot(&mut app, 90, 14);
    let panel: Vec<_> = view
        .lines()
        .filter_map(|line| line.split_once('│').map(|(left, _)| left))
        .collect();
    assert!(panel.iter().all(|line| line.width() == 25));
    assert!(panel[3].starts_with("  ▶ api") && panel[3].ends_with("就绪  "));
    assert!(panel[4].starts_with("    localhost:3000"));
    assert!(panel[6].starts_with("    admin") && panel[6].ends_with("重启中  "));
    for i in 0..8 {
        send(
            &mut app,
            json!({"type":"service","app":format!("服务-{i}-长名称测试"),"state":"ready","address":"http://localhost:5173"}),
        );
    }
    for _ in 1..app.store.services.len() {
        app.key(Right);
    }
    let view = snapshot(&mut app, 90, 14);
    assert!(view.contains("  ▶ 服务-7-"));
    assert!(view.contains("    localhost:5173"));
}

#[test]
fn selection_moves_with_service_in_color_and_monochrome() {
    let mut app = sample();
    send(
        &mut app,
        json!({"type":"service","app":"admin","state":"ready","address":"http://localhost:5173"}),
    );
    let mut terminal = Terminal::new(TestBackend::new(104, 18)).unwrap();
    for (index, start, end) in [(0, 3, 3), (1, 5, 6), (2, 8, 9), (0, 3, 3)] {
        terminal.draw(|frame| ui::draw(frame, &mut app)).unwrap();
        assert_eq!(app.service, index);
        let buffer = terminal.backend().buffer();
        for y in [3, 5, 6, 8, 9] {
            let active = (start..=end).contains(&y);
            assert_eq!(buffer[(2, y)].symbol() == "▶", y == start);
            // 双宽字的第二格由终端绘制，不单独存放样式。
            let mut x = 1;
            while x < 24 {
                let cell = &buffer[(x, y)];
                let selected = cell.bg == crate::text::MINT
                    || cell.modifier.contains(ratatui::style::Modifier::REVERSED);
                assert_eq!(selected, active, "坐标 {x},{y}");
                x += cell.symbol().width().max(1) as u16;
            }
        }
        app.key(Right);
    }
}
