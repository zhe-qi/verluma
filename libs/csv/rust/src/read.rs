use super::{BOM, Batch, Error, Limits, Reason, Status};
use std::collections::BTreeSet;

#[derive(PartialEq, Eq)]
enum State {
    Start,
    Bare,
    Quoted,
    Closed,
}

// 直接在可复用的记录缓冲写帧。字段跨块保留原字节，到字段或物理行末校验
// 完整 UTF-8 段，既能识别截断字符，也能报告引号内的准确出错行。
struct Record {
    bytes: Vec<u8>,
    field: usize,
    validated: usize,
    raw: usize,
    columns: u32,
    start: u32,
    state: State,
}

impl Record {
    fn new() -> Self {
        Self {
            bytes: vec![0; 12],
            field: 12,
            validated: 12,
            raw: 0,
            columns: 1,
            start: 1,
            state: State::Start,
        }
    }

    fn reset(&mut self) {
        self.bytes.truncate(12);
        self.field = 12;
        self.validated = 12;
        self.raw = 0;
        self.columns = 1;
        self.state = State::Start;
    }

    fn validate(&mut self, line: u32) -> Result<(), Error> {
        super::utf8(&self.bytes[self.validated..])
            .ok_or_else(|| Reason::InvalidUtf8.at(line, self.columns))?;
        self.validated = self.bytes.len();
        Ok(())
    }

    fn end_field(&mut self, line: u32) -> Result<(), Error> {
        self.validate(line)?;
        let len = (self.bytes.len() - self.field) as u32;
        self.bytes[self.field - 4..self.field].copy_from_slice(&len.to_le_bytes());
        Ok(())
    }

    fn header(&self) -> Result<(), Error> {
        let mut seen = BTreeSet::new();
        let mut rest = &self.bytes[8..];
        let mut any = false;
        let mut duplicate = None;
        for column in 1..=self.columns {
            let (len, fields) = rest.split_first_chunk::<4>().ok_or_else(super::protocol)?;
            let (value, next) = fields.split_at(u32::from_le_bytes(*len) as usize);
            any |= !value.is_empty();
            if !seen.insert(value) && duplicate.is_none() {
                duplicate = Some(column);
            }
            rest = next;
        }
        if !any {
            return Err(Reason::EmptyHeader.at(self.start, 1));
        }
        if let Some(column) = duplicate {
            return Err(Reason::DuplicateHeader.at(self.start, column));
        }
        Ok(())
    }
}

pub(super) struct Reader {
    limits: Limits,
    source_positions: bool,
    total: usize,
    line: u32,
    cells: u32,
    ordinal: u32,
    // 起始 BOM 及紧随的重复 BOM 都可能被切在任意字节。
    prefix: usize,
    bom: bool,
    checking_prefix: bool,
    cr: bool,
    pending: bool,
    record: Record,
}

impl Reader {
    pub(super) fn new(limits: Limits, source_positions: bool) -> Self {
        Self {
            limits,
            source_positions,
            total: 0,
            line: 1,
            cells: 0,
            ordinal: 0,
            prefix: 0,
            bom: false,
            checking_prefix: true,
            cr: false,
            pending: false,
            record: Record::new(),
        }
    }

    fn prefix(&mut self, byte: u8) -> Result<bool, Error> {
        if byte == BOM[self.prefix] {
            self.prefix += 1;
            if self.prefix == BOM.len() {
                if self.bom {
                    return Err(Reason::DuplicateBom.at(1, 1));
                }
                self.bom = true;
                self.prefix = 0;
            }
            return Ok(true);
        }
        self.checking_prefix = false;
        for &part in &BOM[..self.prefix] {
            self.consume(part)?;
        }
        self.prefix = 0;
        Ok(false)
    }

    fn next_line(&mut self) -> Result<(), Error> {
        self.line = self
            .line
            .checked_add(1)
            .ok_or_else(|| Reason::Overflow.at(self.line, self.record.columns))?;
        Ok(())
    }

    fn consume(&mut self, byte: u8) -> Result<bool, Error> {
        let paired = byte == b'\n' && self.cr;
        self.cr = byte == b'\r';
        let newline = matches!(byte, b'\r' | b'\n');
        let terminator = newline && self.record.state != State::Quoted;
        if terminator && paired {
            return Ok(false);
        }
        // 普通导入忽略空行，原件定位模式保留空行并计入行数和单元格预算。
        if terminator && self.record.raw == 0 && !self.source_positions {
            self.next_line()?;
            return Ok(false);
        }

        let record = &mut self.record;
        let line = self.line;
        let column = record.columns;
        if record.raw == 0 {
            record.start = line;
            if self.ordinal == self.limits.rows {
                return Err(Reason::MaxRows.at(line, 1));
            }
            if self.cells == self.limits.cells {
                return Err(Reason::MaxCells.at(line, 1));
            }
        }
        if terminator {
            self.complete(self.total - 1)?;
            self.next_line()?;
            return Ok(true);
        }
        if record.raw == self.limits.record {
            return Err(Reason::MaxRecordBytes.at(line, column));
        }
        record.raw += 1;
        if byte < 32 && byte != b'\t' && !newline {
            return Err(Reason::ControlCharacter.at(line, column));
        }
        if byte == b',' && record.state != State::Quoted {
            record.end_field(line)?;
            if column == self.limits.columns {
                return Err(Reason::MaxColumns.at(line, column + 1));
            }
            if column == self.limits.cells - self.cells {
                return Err(Reason::MaxCells.at(line, column + 1));
            }
            record.columns += 1;
            record.bytes.extend_from_slice(&[0; 4]);
            record.field = record.bytes.len();
            record.validated = record.field;
            record.state = State::Start;
            return Ok(false);
        }

        match (&record.state, byte) {
            (State::Start, b'"') => {
                record.state = State::Quoted;
                return Ok(false);
            }
            (State::Quoted, b'"') => {
                record.state = State::Closed;
                return Ok(false);
            }
            (State::Closed, b'"') => record.state = State::Quoted,
            (State::Bare, b'"') => return Err(Reason::BareQuote.at(line, column)),
            (State::Closed, _) => return Err(Reason::AfterQuote.at(line, column)),
            (State::Start, _) => record.state = State::Bare,
            _ => {}
        }
        if record.bytes.len() - record.field == self.limits.field {
            return Err(Reason::MaxFieldBytes.at(line, column));
        }
        record.bytes.push(byte);
        if newline && !paired {
            record.validate(line)?;
            self.next_line()?;
        }
        Ok(false)
    }

    // 普通文本连续复制，只有引号、分隔符、控制字符和限额边界逐字节处理。
    fn copy_text(&mut self, input: &[u8]) -> usize {
        let record = &mut self.record;
        if !matches!(record.state, State::Bare | State::Quoted) {
            return 0;
        }
        let cap = input
            .len()
            .min(self.limits.bytes - self.total)
            .min(self.limits.record - record.raw)
            .min(self.limits.field - (record.bytes.len() - record.field));
        let text = &input[..cap];
        let len = super::text_prefix(text);
        if len > 0 {
            self.cr = false;
            self.total += len;
            record.raw += len;
            record.bytes.extend_from_slice(&text[..len]);
        }
        len
    }

    fn complete(&mut self, end: usize) -> Result<(), Error> {
        let record = &mut self.record;
        record.end_field(self.line)?;
        if self.cells == 0 {
            record.header()?;
        } else {
            // 建立每条记录和每个字段时已分别检查行与单元格余量。
            self.ordinal += 1;
        }
        self.cells += record.columns;
        record.bytes[..4].copy_from_slice(&record.start.to_le_bytes());
        record.bytes[4..8].copy_from_slice(&record.columns.to_le_bytes());
        if self.source_positions {
            // 半开区间不含记录终止符，起始 BOM 归表头。此时无需预读 CR 后的字节。
            let start = if self.ordinal == 0 {
                0
            } else {
                end - record.raw
            };
            record.bytes.extend_from_slice(&self.line.to_le_bytes());
            record
                .bytes
                .extend_from_slice(&(start as u32).to_le_bytes());
            record.bytes.extend_from_slice(&(end as u32).to_le_bytes());
        }
        self.pending = true;
        Ok(())
    }

    fn emit(&mut self, batch: &mut Batch, count: u32) -> Status {
        if count == 1 {
            batch.bytes.extend_from_slice(&[0; 4]);
            batch.ordinal = self.ordinal;
        }
        batch.bytes[..4].copy_from_slice(&count.to_le_bytes());
        batch.bytes.extend_from_slice(&self.record.bytes);
        self.pending = false;
        self.record.reset();
        if batch.ordinal == 0 {
            Status::Header
        } else {
            Status::Rows
        }
    }

    pub(super) fn push(
        &mut self,
        input: &[u8],
        target: usize,
        rows: u32,
        batch: &mut Batch,
    ) -> Result<Status, Error> {
        let mut count = 0;
        if self.pending {
            // 上次已解析并计量该终止符，发送暂存行时才向调用方确认消费。
            batch.consumed = 1;
            count += 1;
            let status = self.emit(batch, count);
            if count == rows || batch.bytes.len() >= target {
                return Ok(status);
            }
        }
        while batch.consumed < input.len() {
            let byte = input[batch.consumed];
            if byte >= 32 && !matches!(byte, b'"' | b',') {
                let copied = self.copy_text(&input[batch.consumed..]);
                if copied > 0 {
                    batch.consumed += copied;
                    continue;
                }
            }
            if self.total == self.limits.bytes {
                return Err(Reason::MaxBytes.at(self.line, self.record.columns));
            }
            self.total += 1;
            batch.consumed += 1;
            if self.checking_prefix && self.prefix(byte)? {
                continue;
            }
            if self.consume(byte)? {
                // 只暂存这一条已完成的记录，下次调用先发送它，再消耗新字节。
                if count > 0 && batch.bytes.len() + self.record.bytes.len() > target {
                    // 保留终止符的输入额度。即使正好处于块尾，也必须先排出此行再拉新块。
                    batch.consumed -= 1;
                    return Ok(Status::Rows);
                }
                count += 1;
                let status = self.emit(batch, count);
                if status == Status::Header || count == rows || batch.bytes.len() >= target {
                    return Ok(status);
                }
            }
        }
        Ok(if count == 0 {
            Status::Need
        } else {
            Status::Rows
        })
    }

    pub(super) fn finish(&mut self, batch: &mut Batch) -> Result<Status, Error> {
        if self.pending {
            return Ok(self.emit(batch, 1));
        }
        if self.prefix > 0 {
            return Err(Reason::InvalidUtf8.at(1, 1));
        }
        if self.record.state == State::Quoted {
            self.record.validate(self.line)?;
            return Err(Reason::UnclosedQuote.at(self.line, self.record.columns));
        }
        if self.record.raw > 0 {
            self.complete(self.total)?;
            return Ok(self.emit(batch, 1));
        }
        if self.cells == 0 {
            return Err(Reason::EmptyFile.at(1, 1));
        }
        Ok(Status::Done)
    }
}
