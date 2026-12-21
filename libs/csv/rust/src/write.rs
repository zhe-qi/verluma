use super::{BOM, Batch, Error, Limits, Reason, Status, protocol, text_prefix};
use std::collections::BTreeSet;

struct Frame<'a>(&'a [u8]);

impl<'a> Frame<'a> {
    fn number(&mut self) -> Result<u32, Error> {
        let (number, rest) = self.0.split_first_chunk::<4>().ok_or_else(protocol)?;
        self.0 = rest;
        Ok(u32::from_le_bytes(*number))
    }

    fn field(&mut self, line: u32, column: u32) -> Result<&'a str, Error> {
        let len = self.number()? as usize;
        let (value, rest) = self.0.split_at_checked(len).ok_or_else(protocol)?;
        self.0 = rest;
        super::utf8(value).ok_or_else(|| Reason::InvalidUtf8.at(line, column))
    }
}

fn formula(text: &str) -> bool {
    text.starts_with(['\t', '\r', '\n'])
        || text
            .trim_start_matches(|ch: char| ch.is_whitespace() || ch == '\u{feff}')
            .starts_with(['=', '+', '-', '@', '＝', '＋', '－', '＠'])
}

// 借用帧里的字段。用单独一位表示首个单引号，避免创建中和后的文本副本。
#[derive(Default)]
struct Header<'a> {
    names: BTreeSet<&'a str>,
    safe: BTreeSet<(bool, &'a str)>,
    any: bool,
    duplicate: Option<u32>,
    collision: Option<u32>,
}

impl<'a> Header<'a> {
    fn check(&mut self, text: &'a str, prefix: bool, column: u32) {
        self.any |= !text.is_empty();
        if !self.names.insert(text) && self.duplicate.is_none() {
            self.duplicate = Some(column);
        }
        let key = match text.strip_prefix('\'') {
            Some(rest) => (true, rest),
            None => (prefix, text),
        };
        if !self.safe.insert(key) && self.collision.is_none() {
            self.collision = Some(column);
        }
    }

    fn validate(self) -> Result<(), Error> {
        if !self.any {
            return Err(Reason::EmptyHeader.at(1, 1));
        }
        if let Some(column) = self.duplicate.or(self.collision) {
            return Err(Reason::DuplicateHeader.at(1, column));
        }
        Ok(())
    }
}

pub(super) struct Writer {
    limits: Limits,
    total: usize,
    width: u32,
    rows: u32,
    cells: u32,
    line: u32,
}

impl Writer {
    pub(super) fn new(limits: Limits) -> Self {
        Self {
            limits,
            total: 0,
            width: 0,
            rows: 0,
            cells: 0,
            line: 1,
        }
    }

    fn room(&mut self, used: usize, extra: usize, column: u32) -> Result<(), Error> {
        if extra > self.limits.bytes - self.total {
            return Err(Reason::MaxBytes.at(self.line, column));
        }
        if extra > self.limits.frame - used {
            return Err(protocol());
        }
        self.total += extra;
        Ok(())
    }

    fn next_line(&mut self, column: u32) -> Result<(), Error> {
        self.line = self
            .line
            .checked_add(1)
            .ok_or_else(|| Reason::Overflow.at(self.line, column))?;
        Ok(())
    }

    fn field(
        &mut self,
        text: &str,
        prefix: bool,
        column: u32,
        remaining: usize,
        out: &mut Vec<u8>,
    ) -> Result<(), Error> {
        let len = text.len() + usize::from(prefix);
        if len > self.limits.field {
            return Err(Reason::MaxFieldBytes.at(self.line, column));
        }
        let mut quote =
            self.width == 1 && text.is_empty() || column == 1 && text.starts_with('\u{feff}');
        let mut quotes = 0;
        let bytes = text.as_bytes();
        let mut rest = bytes;
        // 跳过长段普通文本。相邻分隔符太近时改为顺序扫描，避免反复匹配重叠的向量。
        // 首个控制字符也交给下方循环，保证 CRLF 配对和错误位置都只处理一次。
        while rest.len() >= 16 {
            let skipped = text_prefix(rest);
            let dense = skipped < 16 && rest.len() < bytes.len();
            rest = &rest[skipped..];
            if dense {
                break;
            }
            match rest.split_first() {
                Some((b'"', tail)) => {
                    quotes += 1;
                    rest = tail;
                }
                Some((b',', tail)) => {
                    quote = true;
                    rest = tail;
                }
                _ => break,
            }
        }
        let mut cr = false;
        for &b in rest {
            match b {
                b'"' => quotes += 1,
                b',' => quote = true,
                b'\n' | b'\r' => {
                    quote = true;
                    if b == b'\r' || !cr {
                        self.next_line(column)?;
                    }
                }
                0..=8 | 11..=12 | 14..=31 => {
                    return Err(Reason::ControlCharacter.at(self.line, column));
                }
                _ => {}
            }
            cr = b == b'\r';
        }
        quote |= quotes > 0;
        let encoded = usize::from(column > 1) + 2 * usize::from(quote) + len + quotes;
        if encoded > remaining {
            return Err(Reason::MaxRecordBytes.at(self.line, column));
        }
        self.room(out.len(), encoded, column)?;
        out.reserve(encoded);
        if column > 1 {
            out.push(b',');
        }
        if quote {
            out.push(b'"');
        }
        if prefix {
            out.push(b'\'');
        }
        if quotes == 0 {
            out.extend_from_slice(bytes);
        } else if quotes == bytes.len() {
            out.resize(out.len() + 2 * quotes, b'"');
        } else if quotes * 16 <= bytes.len() {
            // 稀疏引号间整段复制，避免普通长文本逐字节写入。
            let mut start = 0;
            for pos in memchr::memchr_iter(b'"', bytes) {
                out.extend_from_slice(&bytes[start..=pos]);
                out.push(b'"');
                start = pos + 1;
            }
            out.extend_from_slice(&bytes[start..]);
        } else {
            // 平均每个向量有多个引号时，连续遍历比反复搜索短片段更合适。
            for b in text.bytes() {
                if b == b'"' {
                    out.push(b'"');
                }
                out.push(b);
            }
        }
        if quote {
            out.push(b'"');
        }
        Ok(())
    }

    pub(super) fn push(
        &mut self,
        input: &[u8],
        target: usize,
        rows: u32,
        batch: &mut Batch,
    ) -> Result<Status, Error> {
        let mut frame = Frame(input);
        let count = frame.number()?;
        let header = self.width == 0;
        if count == 0
            || count > rows
            || (count > 1 && input.len() > target)
            || count as usize > frame.0.len() / 8
            || (header && count != 1)
        {
            return Err(protocol());
        }
        let out = &mut batch.bytes;
        if header {
            self.room(0, BOM.len(), 1)?;
            out.extend_from_slice(BOM);
        }
        for index in 0..count {
            if !header {
                if self.rows == self.limits.rows {
                    return Err(Reason::MaxRows.at(self.line, 1));
                }
                if index == 0 {
                    batch.ordinal = self.rows + 1;
                }
            }
            if frame.number()? != 0 {
                return Err(protocol());
            }
            let columns = frame.number()?;
            if columns as usize > frame.0.len() / 4 {
                return Err(protocol());
            }
            if columns > self.limits.columns {
                return Err(Reason::MaxColumns.at(self.line, self.limits.columns + 1));
            }
            if columns > self.limits.cells - self.cells {
                return Err(Reason::MaxCells.at(self.line, self.limits.cells - self.cells + 1));
            }
            if header {
                self.width = columns;
            } else if columns != self.width {
                return Err(Reason::ColumnMismatch.at(self.line, columns.min(self.width) + 1));
            }
            self.cells += columns;
            let start = out.len();
            let mut names = Header::default();
            for column in 1..=columns {
                let text = frame.field(self.line, column)?;
                let prefix = formula(text);
                if header {
                    names.check(text, prefix, column);
                }
                self.field(
                    text,
                    prefix,
                    column,
                    self.limits.record - (out.len() - start),
                    out,
                )?;
            }
            if header {
                names.validate()?;
            } else {
                self.rows += 1;
            }
            self.room(out.len(), 2, columns)?;
            out.extend_from_slice(b"\r\n");
            self.next_line(columns)?;
        }
        if !frame.0.is_empty() || (count > 1 && out.len() > target) {
            return Err(protocol());
        }
        batch.consumed = input.len();
        Ok(Status::Bytes)
    }

    pub(super) fn finish(&self) -> Result<Status, Error> {
        if self.width == 0 {
            return Err(Reason::EmptyFile.at(1, 1));
        }
        Ok(Status::Done)
    }
}
