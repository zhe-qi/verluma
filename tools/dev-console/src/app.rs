use crate::{
    detail::{Page, rows},
    store::{Entry, Store},
};
use crossterm::event::KeyCode;
use unicode_segmentation::UnicodeSegmentation;

#[derive(Default)]
pub struct Viewer {
    pub tab: usize,
    pub pages: [Page; 4],
}

#[derive(Default)]
pub struct App {
    pub store: Store,
    pub service: usize,
    pub errors: bool,
    pub http: bool,
    pub filter: String,
    pub focus: Option<u64>,
    pub focus_row: usize,
    pub viewer: Option<Viewer>,
    pub editing: Option<String>,
    pub help: bool,
    pub interacting: bool,
    pub help_top: usize,
    pub notice: &'static str,
    pub width: usize,
    pub height: usize,
}

impl App {
    pub fn service_name(&self) -> &str {
        self.service
            .checked_sub(1)
            .and_then(|i| self.store.services.get(i))
            .map_or("全部", |s| &s.app)
    }

    pub fn list(&self) -> Vec<&Entry> {
        self.store
            .entries
            .iter()
            .filter(|entry| {
                (self.service == 0 || entry.app == self.service_name())
                    && (!self.errors || matches!(entry.level.as_str(), "warn" | "error"))
                    && (!self.http || entry.kind == "http")
                    && entry.matches(&self.filter)
            })
            .collect()
    }

    pub fn selected(&self) -> Option<&Entry> {
        if let Some(id) = self.focus {
            self.store.entries.iter().find(|e| e.id == id)
        } else {
            self.list().last().copied()
        }
    }

    pub fn copy(&self, otel: bool) -> Option<&str> {
        self.selected()
            .map(|e| {
                if otel {
                    e.otel_trace_id.as_str()
                } else {
                    e.trace_id.as_str()
                }
            })
            .filter(|id| !id.is_empty())
    }

    // 剪贴板里的命令只能由固定前缀和单个安全参数构成。
    pub fn query_command(&self) -> Option<String> {
        [self.copy(false), self.copy(true)]
            .into_iter()
            .flatten()
            .find(|id| {
                !id.starts_with('-')
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            })
            .map(|id| format!("pnpm logs --trace {id}"))
    }

    pub fn key(&mut self, key: KeyCode) {
        use KeyCode::*;
        self.notice = "";
        if let Some(input) = &mut self.editing {
            match key {
                Char(c) if input.len() < 256 && !c.is_control() => input.push(c),
                Backspace => {
                    if let Some((i, _)) = input.grapheme_indices(true).next_back() {
                        input.truncate(i);
                    }
                }
                Esc => self.editing = None,
                Enter => {
                    let query = input.to_lowercase();
                    self.editing = None;
                    if let Some(view) = &mut self.viewer {
                        let page = &mut view.pages[view.tab];
                        page.query = query;
                        page.folded.clear();
                        page.cursor = 0;
                        page.anchor = None;
                        if !page.query.is_empty() {
                            self.navigate(Enter);
                        }
                    } else {
                        self.filter = query;
                        self.focus = None;
                    }
                }
                _ => {}
            }
            return;
        }
        if self.help {
            match key {
                Esc | Char('?') | Enter => {
                    self.help = false;
                    self.help_top = 0;
                }
                Up => self.help_top = self.help_top.saturating_sub(1),
                Down => self.help_top = self.help_top.saturating_add(1),
                _ => {}
            }
            return;
        }
        match key {
            Char('?') => self.help = true,
            Char('/') => self.editing = Some(String::new()),
            _ if self.viewer.is_some() => self.navigate(key),
            Left | Right | Char('e' | 'h') => {
                let count = self.store.services.len() + 1;
                match key {
                    Left => self.service = (self.service + count - 1) % count,
                    Right => self.service = (self.service + 1) % count,
                    Char('e') => self.errors = !self.errors,
                    _ => self.http = !self.http,
                }
                self.focus = None;
            }
            Esc if !self.filter.is_empty() => {
                self.filter.clear();
                self.focus = None;
            }
            Esc | End => self.focus = None,
            Enter => {
                if self.focus.is_none() {
                    self.focus_row = self.list().len().min(self.height).saturating_sub(1);
                }
                if let Some(entry) = self.selected() {
                    self.focus = Some(entry.id);
                    let mut view = Viewer::default();
                    // 正文首行是采集状态，默认停在树根，直接 Enter 即可收起。
                    view.pages[1].cursor = 2;
                    view.pages[2].cursor = 2;
                    self.viewer = Some(view);
                }
            }
            Up | Down | Home | PageUp | PageDown => {
                let list = self.list();
                let index = list
                    .iter()
                    .position(|e| Some(e.id) == self.focus)
                    .unwrap_or(list.len().saturating_sub(1));
                let pos = offset(key, index, list.len(), self.height);
                let focus = list.get(pos).map(|e| e.id);
                let bottom = self.height.saturating_sub(1);
                let row = if self.focus.is_some() {
                    self.focus_row.min(bottom)
                } else {
                    index.min(bottom)
                };
                self.focus_row = match key {
                    Home => 0,
                    Up | PageUp => row.saturating_sub(index - pos),
                    _ => (row + pos - index).min(bottom),
                };
                self.focus = focus;
            }
            _ => {}
        }
    }

    fn navigate(&mut self, key: KeyCode) {
        use KeyCode::*;
        let Some(view) = &mut self.viewer else { return };
        let Some(e) = self.store.entries.iter().find(|e| Some(e.id) == self.focus) else {
            return;
        };
        let page = &mut view.pages[view.tab];
        match key {
            Esc if !page.query.is_empty() => page.query.clear(),
            Esc => self.viewer = None,
            Tab | Right if e.kind == "http" => view.tab = (view.tab + 1) % 4,
            BackTab | Left if e.kind == "http" => view.tab = (view.tab + 3) % 4,
            Char(c @ '1'..='4') if e.kind == "http" => view.tab = (c as usize) - ('1' as usize),
            _ => {
                let contents = rows(&self.store, e, view.tab, page, self.width);
                page.cursor = contents.selection(page);
                let list = contents.items;
                let len = list.len();
                if len == 0 {
                    return;
                }
                match key {
                    Enter | Char(' ') if page.query.is_empty() => {
                        if let Some(path) = &list[page.cursor].branch
                            && !page.folded.remove(path)
                        {
                            page.folded.insert(path.clone());
                        }
                    }
                    Enter | Char('n' | 'N') if !page.query.is_empty() => {
                        let start = usize::from(key != Enter);
                        let next = (start..len + start)
                            .map(|n| {
                                if key == Char('N') {
                                    (page.cursor + len - n) % len
                                } else {
                                    (page.cursor + n) % len
                                }
                            })
                            .find(|&i| list[i].matches(&page.query));
                        if let Some(i) = next {
                            page.cursor = i;
                        } else {
                            self.notice = "当前页无匹配";
                        }
                    }
                    _ => page.cursor = offset(key, page.cursor, len, self.height),
                }
                page.anchor = list[page.cursor].span;
            }
        }
    }
}

fn offset(key: KeyCode, pos: usize, len: usize, height: usize) -> usize {
    use KeyCode::*;
    let last = len.saturating_sub(1);
    match key {
        Up => pos.saturating_sub(1),
        Down => (pos + 1).min(last),
        PageUp => pos.saturating_sub(height),
        PageDown => (pos + height).min(last),
        Home => 0,
        End => last,
        _ => pos,
    }
}
