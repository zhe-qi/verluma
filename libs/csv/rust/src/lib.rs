//! 每个实例服务一个任务。只跨边界传递字节、状态码和位置。
mod read;
#[cfg(test)]
mod tests;
mod write;

use std::cell::RefCell;

const BOM: &[u8; 3] = b"\xef\xbb\xbf";

// 行列由调用方按 CSV 边界维护，只需验证这一段是否完整合法。
// simdutf8 对不足 64 字节的片段直接使用标准库。
fn utf8(value: &[u8]) -> Option<&str> {
    simdutf8::basic::from_utf8(value).ok()
}

// 返回首个控制字符、双引号或逗号的字节位置。UTF-8 的非 ASCII 字节均可跳过。
#[inline]
fn text_prefix(input: &[u8]) -> usize {
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    let tail = {
        use core::arch::wasm32::*;
        let (blocks, tail) = input.as_chunks::<16>();
        for (index, &[a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p]) in blocks.iter().enumerate()
        {
            // rustc 1.92 将固定长度数组解构编译成单次非对齐 v128.load。
            let bytes = u8x16(a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p);
            let control = u8x16_lt(bytes, u8x16_splat(32));
            let quote = u8x16_eq(bytes, u8x16_splat(b'"'));
            let comma = u8x16_eq(bytes, u8x16_splat(b','));
            let special = v128_or(control, v128_or(quote, comma));
            if v128_any_true(special) {
                return index * 16 + u8x16_bitmask(special).trailing_zeros() as usize;
            }
        }
        tail
    };
    #[cfg(not(all(target_arch = "wasm32", target_feature = "simd128")))]
    let tail = input;
    input.len() - tail.len()
        + tail
            .iter()
            .position(|&b| b < 32 || matches!(b, b'"' | b','))
            .unwrap_or(tail.len())
}

// 顺序与 src/types.ts 中的 reasons 一致。
#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Reason {
    Protocol = 100,
    InvalidUtf8,
    DuplicateBom,
    ControlCharacter,
    BareQuote,
    AfterQuote,
    UnclosedQuote,
    EmptyFile,
    EmptyHeader,
    DuplicateHeader,
    ColumnMismatch,
    MaxBytes,
    MaxRows,
    MaxColumns,
    MaxCells,
    MaxRecordBytes,
    MaxFieldBytes,
    Overflow,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Error {
    reason: Reason,
    line: u32,
    column: u32,
}

impl Reason {
    fn at(self, line: u32, column: u32) -> Error {
        Error {
            reason: self,
            line,
            column,
        }
    }
}

fn protocol() -> Error {
    Reason::Protocol.at(0, 0)
}

#[derive(Clone, Copy)]
struct Limits {
    bytes: usize,
    rows: u32,
    columns: u32,
    cells: u32,
    record: usize,
    field: usize,
    frame: usize,
    batch_rows: u32,
}

impl Limits {
    fn valid(self) -> bool {
        self.bytes > 0
            && self.rows > 0
            && (1..=65536).contains(&self.columns)
            && self.cells > 0
            && self.field > 0
            && self.record > 0
            && self.frame <= 8 * 1024 * 1024
            && self.record <= self.frame
            && self.frame - self.record >= 12 + 4 * self.columns as usize
            && (1..=65536).contains(&self.batch_rows)
    }
}

#[repr(u32)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Status {
    Need = 0,
    Header,
    Rows,
    Done,
    Bytes,
}

#[derive(Default)]
struct Batch {
    bytes: Vec<u8>,
    ordinal: u32,
    consumed: usize,
}

enum Codec {
    Read(read::Reader),
    Write(write::Writer),
}

struct Session {
    limits: Limits,
    codec: Codec,
    input: Vec<u8>,
    offset: usize,
    finishing: bool,
}

impl Session {
    fn reserve(&mut self, len: usize) -> *mut u8 {
        if self.finishing || self.offset != self.input.len() || len == 0 || len > self.limits.frame
        {
            return std::ptr::null_mut();
        }
        self.input.resize(len, 0);
        self.offset = 0;
        self.input.as_mut_ptr()
    }

    fn process(
        &mut self,
        request: Option<(usize, usize)>,
        target: usize,
        rows: u32,
        batch: &mut Batch,
    ) -> Result<Status, Error> {
        if target == 0 || target > self.limits.frame || rows == 0 || rows > self.limits.batch_rows {
            return Err(protocol());
        }
        match request {
            Some((offset, len)) => {
                if self.finishing
                    || offset != self.offset
                    || len == 0
                    || len != self.input.len() - offset
                {
                    return Err(protocol());
                }
                let input = &self.input[offset..];
                let status = match &mut self.codec {
                    Codec::Read(reader) => reader.push(input, target, rows, batch)?,
                    Codec::Write(writer) => writer.push(input, target, rows, batch)?,
                };
                self.offset += batch.consumed;
                Ok(status)
            }
            None => {
                if self.offset != self.input.len() {
                    return Err(protocol());
                }
                self.finishing = true;
                match &mut self.codec {
                    Codec::Read(reader) => reader.finish(batch),
                    Codec::Write(writer) => writer.finish(),
                }
            }
        }
    }
}

// 不接受外部传入指针。reserve 只允许申请一个有硬上限的独占块。
#[derive(Default)]
struct Instance {
    session: Option<Session>,
    output: Batch,
    error: Option<Error>,
}

thread_local! {
    static INSTANCE: RefCell<Instance> = RefCell::default();
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn version() -> u32 {
    3
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn start(
    mode: u32,
    max_bytes: usize,
    max_rows: u32,
    max_columns: u32,
    max_cells: u32,
    max_record: usize,
    max_field: usize,
    max_frame: usize,
    batch_rows: u32,
) -> u32 {
    let limits = Limits {
        bytes: max_bytes,
        rows: max_rows,
        columns: max_columns,
        cells: max_cells,
        record: max_record,
        field: max_field,
        frame: max_frame,
        batch_rows,
    };
    INSTANCE.with_borrow_mut(|instance| {
        if instance.session.is_some() || !limits.valid() {
            return Reason::Protocol as u32;
        }
        let codec = match mode {
            0 => Codec::Read(read::Reader::new(limits, false)),
            1 => Codec::Write(write::Writer::new(limits)),
            2 if limits.frame - limits.record >= 24 + 4 * limits.columns as usize => {
                Codec::Read(read::Reader::new(limits, true))
            }
            _ => return Reason::Protocol as u32,
        };
        *instance = Instance {
            session: Some(Session {
                limits,
                codec,
                input: Vec::new(),
                offset: 0,
                finishing: false,
            }),
            ..Instance::default()
        };
        0
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn reserve(len: usize) -> *mut u8 {
    INSTANCE.with_borrow_mut(|instance| {
        instance
            .session
            .as_mut()
            .map_or(std::ptr::null_mut(), |session| session.reserve(len))
    })
}

fn process(request: Option<(usize, usize)>, target: usize, rows: u32) -> u32 {
    INSTANCE.with_borrow_mut(|instance| {
        let batch = &mut instance.output;
        batch.bytes.clear();
        batch.ordinal = 0;
        batch.consumed = 0;
        let result = instance
            .session
            .as_mut()
            .ok_or_else(protocol)
            .and_then(|session| session.process(request, target, rows, batch));
        match result {
            Ok(status) => {
                if status == Status::Done {
                    instance.session = None;
                }
                status as u32
            }
            Err(error) => {
                instance.session = None;
                instance.output = Batch::default();
                instance.error = Some(error);
                error.reason as u32
            }
        }
    })
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn push(offset: usize, len: usize, target: usize, rows: u32) -> u32 {
    process(Some((offset, len)), target, rows)
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn finish(target: usize, rows: u32) -> u32 {
    process(None, target, rows)
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn abort() {
    INSTANCE.with_borrow_mut(|instance| *instance = Instance::default());
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn consumed() -> usize {
    INSTANCE.with_borrow(|instance| instance.output.consumed)
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn output() -> *const u8 {
    INSTANCE.with_borrow(|instance| instance.output.bytes.as_ptr())
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn length() -> usize {
    INSTANCE.with_borrow(|instance| instance.output.bytes.len())
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn ordinal() -> u32 {
    INSTANCE.with_borrow(|instance| instance.output.ordinal)
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn line() -> u32 {
    INSTANCE.with_borrow(|instance| instance.error.map_or(0, |error| error.line))
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn column() -> u32 {
    INSTANCE.with_borrow(|instance| instance.error.map_or(0, |error| error.column))
}
