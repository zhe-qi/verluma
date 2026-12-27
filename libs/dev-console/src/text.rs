use ratatui::style::{Color, Style};
use ratatui::text::{Line, Span};
use std::sync::LazyLock;
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

pub const MINT: Color = Color::Indexed(86);
pub const BLUE: Color = Color::Indexed(111);
pub const LILAC: Color = Color::Indexed(147);
pub const GOLD: Color = Color::Indexed(222);
pub const RED: Color = Color::Indexed(210);
pub const DIM: Color = Color::Indexed(245);
pub const PLAIN: Color = Color::Reset;
static COLOR: LazyLock<bool> = LazyLock::new(|| std::env::var_os("NO_COLOR").is_none());

pub fn style(color: Color) -> Style {
    if *COLOR {
        Style::new().fg(color)
    } else {
        Style::new()
    }
}

// 服务选择与日志光标分开呈现，关闭颜色时仍能看见整块选区。
pub fn service_selection() -> Style {
    if *COLOR {
        Style::new().bg(Color::Indexed(235)).fg(Color::White)
    } else {
        Style::new().reversed()
    }
}

pub fn highlight() -> Style {
    if *COLOR {
        Style::new().bg(Color::Indexed(236)).fg(Color::White)
    } else {
        Style::new().bold()
    }
}

// 所有来自进程的可见文本都走这个出口，避免 ANSI 或双向控制字符改写界面。
pub fn clean(text: &str) -> String {
    text.chars().map(|c| {
        if c.is_control() || matches!(c, '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}' | '\u{2028}' | '\u{2029}') { '�' }
        else { c }
    }).collect()
}

pub fn ink(text: impl AsRef<str>, color: Color) -> Span<'static> {
    Span::styled(clean(text.as_ref()), style(color))
}

pub fn fit(text: &str, width: usize) -> String {
    let text = clean(text);
    let mut size = text.width();
    if size <= width {
        return text + &" ".repeat(width - size);
    }
    if width == 0 {
        return String::new();
    }
    size = 0;
    let mut result = String::new();
    for g in text.graphemes(true) {
        if size + g.width() >= width {
            break;
        }
        result.push_str(g);
        size += g.width();
    }
    result.push('…');
    result + &" ".repeat(width - size - 1)
}

pub fn wrap(text: &str, width: usize) -> Vec<String> {
    let mut parts = vec![String::new()];
    let mut used = 0;
    for g in text.graphemes(true) {
        let length = g.width();
        if used > 0 && length + used > width {
            parts.push(String::new());
            used = 0;
        }
        used += length;
        parts.last_mut().unwrap().push_str(g);
    }
    parts
}

pub fn elapsed(ms: f64) -> String {
    if ms >= 1000.0 {
        format!("{:.2}s", ms / 1000.0)
    } else if ms >= 10.0 {
        format!("{ms:.1}ms")
    } else if ms > 0.0 && ms < 0.01 {
        format!("{:.1}µs", ms * 1000.0)
    } else {
        format!("{ms:.2}ms")
    }
}

pub type StyledLine = Line<'static>;
