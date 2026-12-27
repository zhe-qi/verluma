mod app;
mod detail;
mod store;
mod text;
mod ui;

use app::App;
use crossterm::{
    clipboard::CopyToClipboard,
    event::{self, Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers},
    execute,
};
use serde_json::json;
use std::{
    io::{self, BufRead, IsTerminal, Read, Write},
    process::ExitCode,
    sync::mpsc,
    time::{Duration, Instant},
};

fn read_events(mut reader: impl BufRead, sender: mpsc::SyncSender<Vec<u8>>) -> io::Result<()> {
    const LIMIT: u64 = 128 * 1024;
    loop {
        let mut line = Vec::new();
        if reader.by_ref().take(LIMIT).read_until(b'\n', &mut line)? == 0 {
            return Ok(());
        }
        if !line.ends_with(b"\n") {
            reader.skip_until(b'\n')?;
            line.clear();
        }
        if sender.send(line).is_err() {
            return Ok(());
        }
    }
}

fn input(key: KeyEvent) -> Option<String> {
    use KeyCode::*;
    let data = match key.code {
        Char(c) if key.modifiers.contains(KeyModifiers::CONTROL) && c.is_ascii_alphabetic() => {
            return Some(char::from(c.to_ascii_uppercase() as u8 & 31).to_string());
        }
        Char(c) => return Some(c.to_string()),
        Enter => "\r",
        Tab => "\t",
        Backspace => "\x7f",
        Delete => "\x1b[3~",
        Home => "\x1b[H",
        End => "\x1b[F",
        Up => "\x1b[A",
        Down => "\x1b[B",
        Right => "\x1b[C",
        Left => "\x1b[D",
        _ => return None,
    };
    Some(data.into())
}

fn control(app: &mut App, key: KeyEvent) -> io::Result<()> {
    use KeyCode::*;
    if app.editing.is_some() || app.help {
        app.key(key.code);
        return Ok(());
    }
    let mut message = if app.interacting {
        if key.code == Esc {
            app.interacting = false;
            return Ok(());
        }
        let Some(data) = input(key) else {
            return Ok(());
        };
        json!({"action":"input", "data":data})
    } else if let Char(c @ ('y' | 'Y' | 'c')) = key.code {
        let text = if c == 'c' {
            app.query_command()
        } else {
            app.copy(c == 'Y').map(str::to_owned)
        };
        app.notice = match text {
            Some(ref id)
                if execute!(
                    io::stdout(),
                    CopyToClipboard::to_clipboard_from(id.as_str())
                )
                .is_ok() =>
            {
                "已发送复制请求 · 需终端支持 OSC 52"
            }
            Some(_) => "终端不支持复制",
            None => "此记录无可用追踪标识",
        };
        return Ok(());
    } else if app.viewer.is_none() && matches!(key.code, Char('r' | 'R' | 'x' | 's' | 'i' | 'd')) {
        if key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
            || key.kind == KeyEventKind::Repeat
        {
            return Ok(());
        }
        if app.service == 0 && !matches!(key.code, Char('R' | 'd')) {
            app.notice = "请先用 ← → 选择单个服务";
            return Ok(());
        }
        app.notice = "";
        match key.code {
            Char('i') => {
                app.interacting = matches!(
                    app.store.services[app.service - 1].state.as_str(),
                    "running" | "ready" | "unhealthy"
                );
                if !app.interacting {
                    app.notice = "请先启动服务"
                }
                return Ok(());
            }
            Char('d') => json!({"action":"detach","app":"all"}),
            Char('R') => json!({"action":"restart","app":"all"}),
            Char('r') => json!({"action":"restart"}),
            Char('x') => json!({"action":"stop"}),
            _ => json!({"action":"start"}),
        }
    } else {
        app.key(key.code);
        return Ok(());
    };
    if message.get("app").is_none() {
        message["app"] = json!(app.service_name());
    }
    writeln!(io::stderr().lock(), "{message}")
}

fn run() -> io::Result<()> {
    let mut terminal = ratatui::try_init()?;
    // 旧版 Windows 控制台可能不支持括号粘贴。
    let _ = execute!(io::stdout(), event::EnableBracketedPaste);
    let (sender, receiver) = mpsc::sync_channel(64);
    std::thread::spawn(move || read_events(io::stdin().lock(), sender));
    let mut app = App::default();
    let mut dirty = true;
    let mut next_draw = Instant::now();
    let mut expire = next_draw;
    loop {
        let start = Instant::now();
        let mut busy = false;
        while start.elapsed() < Duration::from_millis(6) {
            let line = match receiver.try_recv() {
                Ok(line) => line,
                Err(mpsc::TryRecvError::Empty) => break,
                Err(mpsc::TryRecvError::Disconnected) => return Ok(()),
            };
            busy = true;
            if app.store.receive(&line, app.focus).is_err() {
                app.store.dropped = app.store.dropped.saturating_add(1);
            }
            dirty = true;
        }
        if start >= expire {
            dirty |= app.store.expire(start);
            expire = start + Duration::from_millis(500);
        }
        if dirty && start >= next_draw {
            if app.interacting
                && !matches!(
                    app.store.services[app.service - 1].state.as_str(),
                    "running" | "ready" | "unhealthy"
                )
            {
                app.interacting = false;
                app.notice = "服务状态变化，已退出输入模式";
            }
            terminal.draw(|frame| ui::draw(frame, &mut app))?;
            dirty = false;
            next_draw = start + Duration::from_millis(33);
        }
        // use-dev-tty 对零超时直接返回，即使已缓存按键也不例外。
        if !event::poll(Duration::from_millis(if busy { 1 } else { 16 }))? {
            continue;
        }
        match event::read()? {
            Event::Resize(_, _) => dirty = true,
            // 粘贴的日志和命令不能触发退出、停止或重启；仅在搜索时接收文本。
            Event::Paste(text) if app.editing.is_some() => {
                for c in text.chars().take(256) {
                    app.key(KeyCode::Char(c));
                }
                dirty = true;
            }
            Event::Key(key) if key.kind != KeyEventKind::Release => {
                if (key.code == KeyCode::Char('q') && app.editing.is_none() && !app.interacting)
                    || (key.code == KeyCode::Char('c')
                        && key.modifiers.contains(KeyModifiers::CONTROL))
                {
                    return Ok(());
                }
                control(&mut app, key)?;
                dirty = true;
                next_draw = Instant::now();
            }
            _ => {}
        }
    }
}

fn main() -> ExitCode {
    if std::env::args().nth(1).as_deref() == Some("--protocol-version") {
        println!("{}", store::VERSION);
        return ExitCode::SUCCESS;
    }
    if !io::stdout().is_terminal() || io::stdin().is_terminal() {
        return ExitCode::FAILURE;
    }
    // 不把可能包含响应内容的 panic 消息输出到启动器。
    std::panic::set_hook(Box::new(|_| {}));
    let result = run();
    let _ = execute!(io::stdout(), event::DisableBracketedPaste);
    let restored = ratatui::try_restore();
    if result.is_ok() && restored.is_ok() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    }
}

#[cfg(test)]
mod tests;
