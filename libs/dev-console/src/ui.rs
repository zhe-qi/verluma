use crate::{
    app::App,
    detail::rows,
    store::{Entry, Service},
    text::*,
};
use ratatui::{
    Frame,
    layout::Rect,
    style::{Color, Stylize},
    text::Line,
    widgets::Block,
};

const DIVIDER: Color = Color::Indexed(239);

fn put(f: &mut Frame, area: Rect, row: usize, line: impl Into<StyledLine>) {
    if row < area.height as usize {
        f.render_widget(
            line.into(),
            Rect::new(area.x, area.y + row as u16, area.width, 1),
        );
    }
}

fn palette(index: usize) -> Color {
    [MINT, LILAC, BLUE, GOLD][index % 4]
}

fn state(service: &Service) -> (&'static str, Color) {
    match service.state.as_str() {
        "ready" => ("就绪", MINT),
        "running" => ("运行中", BLUE),
        "stopped" => ("已停止", DIM),
        "failed" => ("失败", RED),
        "unhealthy" => ("不健康", RED),
        "restarting" => ("重启中", GOLD),
        "stopping" => ("停止中", GOLD),
        _ => ("启动中", GOLD),
    }
}

fn service_tabs(f: &mut Frame, app: &App, area: Rect) {
    let services = &app.store.services;
    let ready = services.iter().filter(|s| s.state == "ready").count();
    let summary = ink(format!("{ready}/{} 就绪  ", services.len()), DIM);
    let width = area.width as usize - summary.width() - 2;
    let mut tabs = vec![Line::from("  全部服务  ")];
    for (i, service) in services.iter().enumerate() {
        let (label, color) = state(service);
        let address = service
            .address
            .split_once("://")
            .map_or(service.address.as_str(), |(_, a)| a);
        let mut tab = Line::from(vec![
            ink(" ● ", color),
            ink(fit(&service.app, 18).trim_end(), palette(i)).bold(),
        ]);
        if service.state != "ready" {
            tab.push_span(ink(format!("  {label}"), color));
        }
        if !address.is_empty() {
            tab.push_span(ink(format!("  {}", fit(address, 30).trim_end()), DIM));
        }
        tab.push_span(" ");
        tabs.push(tab);
    }

    // 优先保留当前标签，向左回填完整标签，避免截断服务地址。
    let mut first = app.service;
    let mut used = tabs[first].width();
    while first > 0 && used + tabs[first - 1].width() + 2 <= width {
        first -= 1;
        used += tabs[first].width() + 2;
    }
    let mut x = 1;
    for (i, tab) in tabs.into_iter().enumerate().skip(first) {
        let size = tab.width();
        if x + size > width + 1 {
            break;
        }
        let tab = if i == app.service {
            tab.style(service_selection().bold())
        } else {
            tab
        };
        f.render_widget(tab, Rect::new(area.x + x as u16, area.y, size as u16, 1));
        x += size + 2;
    }
    put(f, area, 0, Line::from(summary).right_aligned());
}

fn header(f: &mut Frame, app: &App, area: Rect) {
    let width = area.width as usize;
    let mut head = vec![ink(" ◢◤ ", MINT), ink("VERLUMA  ", PLAIN).bold()];
    let mode = if app.focus.is_some() {
        "Ⅱ 暂停"
    } else {
        "● 实时"
    };
    head.push(ink(mode, if app.focus.is_some() { GOLD } else { MINT }));
    if app.store.dropped > 0 {
        head.push(ink(format!("  丢弃 {}", app.store.dropped), GOLD));
    }
    if app.errors {
        head.push(ink("  异常", RED));
    }
    if app.http {
        head.push(ink("  HTTP", BLUE));
    }
    if !app.filter.is_empty() {
        head.push(ink(format!("  /{}", app.filter), GOLD));
    }
    if width >= 60 {
        let logs = app.list();
        let count = logs.len();
        let errors = logs.iter().filter(|e| e.level == "error").count();
        let warnings = logs.iter().filter(|e| e.level == "warn").count();
        let tail = vec![
            ink(format!("{count} 条   "), DIM),
            ink(
                format!("{errors} 错误   "),
                if errors > 0 { RED } else { DIM },
            ),
            ink(
                format!("{warnings} 告警 "),
                if warnings > 0 { GOLD } else { DIM },
            ),
        ];
        let used: usize = head.iter().chain(&tail).map(|s| s.width()).sum();
        if used < width {
            head.push(ink(" ".repeat(width - used), DIM));
            head.extend(tail);
        }
    }
    put(f, area, 0, head);
    put(f, area, 1, ink("─".repeat(width), DIVIDER));
}

fn log_row(app: &App, e: &Entry, width: usize, selected: bool) -> StyledLine {
    let color = match e.level.as_str() {
        "error" => RED,
        "warn" => GOLD,
        _ if e.kind == "http" => MINT,
        _ => PLAIN,
    };
    let mut row = vec![ink(if selected { "› " } else { "  " }, MINT)];
    let mut remaining = width - 2;
    if width >= 62 {
        row.push(ink(fit(&e.time, 10), DIM));
        remaining -= 10;
    }
    if width >= 48 || e.kind.is_empty() {
        let size = if width >= 62 { 10 } else { 7 };
        let service = app
            .store
            .services
            .iter()
            .position(|s| s.app == e.app)
            .unwrap_or(0);
        row.push(ink(fit(&e.app, size - 1) + " ", palette(service)));
        remaining -= size;
    }
    let tail = if let Some(ms) = e.duration_ms {
        let status = if e.timeout {
            "超时".into()
        } else if e.aborted {
            "中断".into()
        } else {
            e.status_code.map(|n| n.to_string()).unwrap_or_default()
        };
        format!("  {status} {:>9} ", elapsed(ms))
    } else {
        String::new()
    };
    let size = remaining.saturating_sub(ink(&tail, color).width());
    let body = if matches!(e.level.as_str(), "error" | "warn") {
        color
    } else {
        PLAIN
    };
    row.push(ink(fit(&e.line, size), body));
    row.push(ink(tail, color));
    Line::from(row)
}

fn logs(f: &mut Frame, app: &App, area: Rect, mini: bool) {
    let w = area.width as usize;
    let mut heading = vec![];
    if w >= 62 && (area.y > 2 || mini) {
        heading.push(ink("  时间      服务      事件", DIM));
        heading.push(ink(format!("{}状态     耗时 ", " ".repeat(w - 40)), DIM));
    } else if mini {
        heading.push(ink("  日志", DIM));
    } else {
        heading.push(ink(" ", DIM));
        heading.push(ratatui::text::Span::styled(
            format!(" ▶ {} ", clean(app.service_name())),
            service_selection().bold(),
        ));
        heading.push(ink("  ", DIM));
        if let Some(i) = app.service.checked_sub(1) {
            let service = &app.store.services[i];
            let (label, color) = state(service);
            heading.push(ink(format!("{label}  {}", service.address), color));
        } else {
            for service in &app.store.services {
                heading.push(ink(format!("● {}  ", service.app), state(service).1));
            }
        }
    }
    put(f, area, 0, heading);
    let list = app.list();
    let height = area.height as usize - 1;
    if list.is_empty() {
        let msg = if app.errors || app.http || !app.filter.is_empty() {
            "没有匹配记录"
        } else {
            "等待服务输出…"
        };
        put(
            f,
            area,
            height / 2 + 1,
            Line::from(ink(msg, DIM)).centered(),
        );
        return;
    }
    let selected = list
        .iter()
        .position(|e| Some(e.id) == app.focus)
        .unwrap_or(list.len() - 1);
    let anchor = if app.focus.is_some() {
        app.focus_row.min(height - 1)
    } else {
        selected.min(height - 1)
    };
    // 环形缓存轮换时，已淘汰的上文留空，不能把选中行推到其他屏幕行。
    let gap = anchor.saturating_sub(selected);
    if gap > 0 {
        put(f, area, gap, ink("  … 前序记录已淘汰", DIM));
    }
    let first = selected.saturating_sub(anchor);
    for (i, e) in list.iter().enumerate().skip(first).take(height - gap) {
        let y = i - first + gap + 1;
        if selected == i {
            f.render_widget(
                Block::new().style(highlight()),
                Rect::new(area.x, area.y + y as u16, area.width, 1),
            );
        }
        put(f, area, y, log_row(app, e, w, selected == i));
    }
}

fn detail(f: &mut Frame, app: &App, area: Rect) {
    let Some(view) = &app.viewer else { return };
    let Some(entry) = app.selected() else { return };
    let w = area.width as usize;
    put(f, area, 0, log_row(app, entry, w, true));
    let page = &view.pages[view.tab];
    let content = rows(&app.store, entry, view.tab, page, app.width);
    let cursor = content.selection(page);
    let rows = content.items;
    let height = area.height as usize - 3;
    let first = cursor
        .saturating_sub(height / 2)
        .min(rows.len().saturating_sub(height));
    let mut tabs = vec![];
    let numbered = w >= 48;
    for (i, name) in ["概览", "请求", "响应", "调用链"].iter().enumerate() {
        if i > 0 && entry.kind != "http" {
            break;
        }
        let label = if numbered {
            format!(" {} {name} ", i + 1)
        } else {
            format!(" {name} ")
        };
        tabs.push(if i == view.tab {
            ink(label, MINT).bold().underlined()
        } else {
            ink(label, DIM)
        });
    }
    let meter = format!("{}/{} ", cursor + 1, rows.len());
    let used = tabs.iter().map(|t| t.width()).sum::<usize>() + meter.len();
    if used < w {
        tabs.push(ink(" ".repeat(w - used), DIM));
        tabs.push(ink(meter, DIM));
    }
    put(f, area, 1, tabs);
    put(f, area, 2, ink("─".repeat(w), DIM));
    for (i, row) in rows.into_iter().enumerate().skip(first).take(height) {
        let y = i - first + 3;
        if i == cursor {
            f.render_widget(
                Block::new().style(highlight()),
                Rect::new(area.x, area.y + y as u16, area.width, 1),
            );
        }
        let mut line = StyledLine::from(ink(if i == cursor { "› " } else { "  " }, MINT));
        let hit = !page.query.is_empty() && row.matches(&page.query);
        line.spans.extend(row.line.spans);
        if hit {
            line = line.underlined();
        }
        put(f, area, y, line);
    }
}

fn help(f: &mut Frame, app: &mut App, area: Rect) {
    let keys = [
        ("← →", "切换服务"),
        ("↑ ↓", "选择记录或滚动详情"),
        ("PgUp / PgDn", "翻页"),
        ("Home / End", "首条 / 跟随最新"),
        ("e / h", "仅异常 / 仅 HTTP"),
        ("Enter", "打开详情 / 折叠 JSON"),
        ("Tab / 1–4", "切换详情页"),
        ("/", "日志过滤 / 详情页搜索"),
        ("n / N", "下个 / 上个匹配"),
        ("y / Y", "复制业务 / OTel 追踪 ID"),
        ("c", "复制日志查询命令"),
        ("r / R", "重启所选 / 全部服务"),
        ("x / s", "停止 / 启动所选服务"),
        ("i", "向所选服务输入，Esc 返回"),
        ("d", "分离并保留后台服务"),
        ("过滤示例", "service:api status:5xx"),
        ("耗时与查询", "duration:>500 db:>10"),
        ("请求", "method:post path:/api"),
        ("Esc", "清除搜索或返回"),
        ("q / Ctrl+C", "退出"),
    ];
    let columns = if area.width >= 80 { 2 } else { 1 };
    let size = area.width as usize / columns;
    put(f, area, 0, ink("  快捷键", MINT));
    let n = keys.len() / columns;
    app.help_top = app.help_top.min(n.saturating_sub(area.height as usize - 1));
    for row in app.help_top..n {
        let mut line = StyledLine::default();
        for i in 0..columns {
            let (key, action) = keys[i * n + row];
            line.push_span(ink(fit(&format!("  {key}"), 15), BLUE));
            line.push_span(ink(fit(action, size - 15), PLAIN));
        }
        put(f, area, row + 1 - app.help_top, line);
    }
}

fn footer(f: &mut Frame, app: &App, area: Rect) {
    put(f, area, 0, ink("─".repeat(area.width as usize), DIVIDER));
    let wide = area.width >= 88;
    let query = app
        .viewer
        .as_ref()
        .map(|v| v.pages[v.tab].query.as_str())
        .unwrap_or("");
    let hint = if app.interacting {
        format!(
            " Esc 返回 · 输入 → {}   Ctrl+C 退出全部",
            app.service_name()
        )
    } else if let Some(input) = &app.editing {
        let prefix = if app.viewer.is_some() {
            "页内搜索"
        } else {
            "过滤"
        };
        format!(" {prefix} / {input}▏")
    } else if app.help {
        " ↑↓ 浏览   Esc 返回".into()
    } else if !app.notice.is_empty() {
        format!(" {}", app.notice)
    } else if !query.is_empty() {
        format!(" /{query}   n/N 跳转   Esc 清除")
    } else {
        let shortcuts: &[(&str, &str)] = if area.width < 40 {
            if app.viewer.is_some() {
                &[("Tab", "切换"), ("Esc", "返回"), ("?", "帮助")]
            } else {
                &[("↵", "详情"), ("?", "帮助"), ("q", "退出")]
            }
        } else if app.viewer.is_some() && app.selected().is_some_and(|e| e.kind != "http") {
            &[
                ("↑↓", "浏览"),
                ("/", "搜索"),
                ("Esc", "返回"),
                ("?", "帮助"),
            ]
        } else if app.viewer.is_some() {
            if wide {
                &[
                    ("Tab", "切换"),
                    ("↑↓", "浏览"),
                    ("Enter", "折叠"),
                    ("/", "搜索"),
                    ("y/Y", "复制"),
                    ("Esc", "返回"),
                    ("?", "帮助"),
                    ("q", "退出"),
                ]
            } else {
                &[
                    ("Tab", "切换"),
                    ("Esc", "返回"),
                    ("/", "搜索"),
                    ("?", "帮助"),
                ]
            }
        } else if wide {
            &[
                ("←→", "服务"),
                ("↑↓", "选择"),
                ("Enter", "详情"),
                ("e", "异常"),
                ("h", "HTTP"),
                ("/", "过滤"),
                ("End", "跟随"),
                ("?", "帮助"),
                ("q", "退出"),
            ]
        } else {
            &[
                ("↑↓", "选择"),
                ("↵", "详情"),
                ("/", "过滤"),
                ("?", "帮助"),
                ("q", "退出"),
            ]
        };
        let mut line = Line::default();
        for (i, (key, action)) in shortcuts.iter().enumerate() {
            let gap = if i == 0 {
                " "
            } else if wide {
                "   "
            } else {
                "  "
            };
            line.push_span(ink(format!("{gap}{key}"), BLUE).bold());
            line.push_span(ink(format!(" {action}"), DIM));
        }
        put(f, area, 1, line);
        return;
    };
    put(
        f,
        area,
        1,
        ink(
            hint,
            if app.editing.is_some() || app.interacting {
                GOLD
            } else {
                MINT
            },
        ),
    );
}

pub fn draw(f: &mut Frame, app: &mut App) {
    let area = f.area();
    let (w, h) = (area.width, area.height);
    if w < 28 || h < 9 {
        put(f, area, 0, ink("请放大终端 · q 退出", GOLD));
        return;
    }
    header(f, app, area);
    let mut body = Rect::new(0, 2, w, h - 4);
    app.height = (body.height - if app.viewer.is_some() { 3 } else { 1 }) as usize;
    if app.help {
        help(f, app, body);
    } else if app.viewer.is_some() {
        if w >= 132 {
            let panel = w / 3;
            logs(f, app, Rect::new(0, 2, panel - 1, h - 4), true);
            for i in 0..h - 4 {
                put(f, Rect::new(panel - 1, 2 + i, 1, 1), 0, ink("│", DIM));
            }
            body.x = panel;
            body.width -= panel;
        }
        app.width = body.width as usize - 3;
        detail(f, app, body);
    } else {
        if w >= 90 && h >= 14 {
            service_tabs(f, app, body);
            body.y += 2;
            body.height -= 2;
            app.height -= 2;
        }
        logs(f, app, body, false);
    }
    footer(f, app, Rect::new(0, h - 2, w, 2));
}
