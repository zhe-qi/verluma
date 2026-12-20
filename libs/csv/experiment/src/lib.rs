// 仅用于受控的合成样本。两个目标共享解析、统计、写入代码。
type Table = Vec<Vec<String>>;
fn read(input: &[u8]) -> Result<(Table, Vec<u32>), String> {
    if input.len() > 20 * 1024 * 1024 || input.iter().any(|b| *b < 32 && !matches!(b, 9 | 10 | 13))
    {
        return Err("输入无效".into());
    }
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .flexible(true)
        .from_reader(input);
    let mut rows = vec![];
    let mut numbers = vec![];
    let mut line = 1;
    let mut record = csv::StringRecord::new();
    let mut cells = 0;
    while reader.read_record(&mut record).map_err(|e| e.to_string())? {
        if !rows.is_empty() {
            numbers.push(line);
            cells += record.len();
        }
        if numbers.len() > 50000 || cells > 500000 || record.len() > 256 {
            return Err("超过表格限制".into());
        }
        let mut row = Vec::with_capacity(record.len());
        for field in &record {
            let mut cr = false;
            for b in field.bytes() {
                if b == 13 || (b == 10 && !cr) {
                    line += 1
                }
                cr = b == 13;
            }
            row.push(field.to_owned());
        }
        rows.push(row);
        line += 1;
    }
    while rows.last().is_some_and(|r| r.iter().all(String::is_empty)) {
        rows.pop();
    }
    numbers.truncate(rows.len().saturating_sub(1));
    let width = rows.first().map_or(0, Vec::len);
    if width * numbers.len() > 500000 {
        return Err("超过单元格限制".into());
    }
    for row in rows.iter_mut().skip(1) {
        if row.len() < width {
            row.resize(width, String::new());
        }
    }
    Ok((rows, numbers))
}
fn write(mut rows: Table) -> Result<Vec<u8>, String> {
    let mut writer = csv::WriterBuilder::new()
        .terminator(csv::Terminator::CRLF)
        .from_writer(vec![239, 187, 191]);
    for row in &mut rows {
        for field in row.iter_mut() {
            if field
                .trim_start_matches([' ', '\t', '\r', '\n'])
                .starts_with(['=', '+', '-', '@'])
            {
                field.insert(0, '\'');
            }
        }
        writer.write_record(row.iter()).map_err(|e| e.to_string())?;
    }
    writer.into_inner().map_err(|e| e.to_string())
}
fn run(input: &[u8], mode: u32) -> Result<Vec<u8>, String> {
    match mode {
        0 => serde_json::to_vec(&read(input)?).map_err(|e| e.to_string()),
        1 => write(serde_json::from_slice(input).map_err(|e| e.to_string())?),
        _ => {
            let (rows, _) = read(input)?;
            let total: u64 = rows
                .iter()
                .skip(1)
                .filter(|r| r[1] == "启用")
                .map(|r| r[0].parse::<u64>().unwrap_or_default())
                .sum();
            Ok(total.to_string().into_bytes())
        }
    }
}
#[cfg(not(target_arch = "wasm32"))]
mod native {
    use super::*;
    use napi::bindgen_prelude::{Buffer, BufferSlice};
    use napi_derive::napi;
    #[napi]
    pub fn bytes(input: BufferSlice, mode: u32) -> napi::Result<Buffer> {
        run(&input, mode)
            .map(Buffer::from)
            .map_err(napi::Error::from_reason)
    }
    #[napi]
    pub fn parse(input: BufferSlice) -> napi::Result<(Vec<Vec<String>>, Vec<u32>)> {
        read(&input).map_err(napi::Error::from_reason)
    }
    #[napi]
    pub fn encode(input: Vec<Vec<String>>) -> napi::Result<Buffer> {
        write(input)
            .map(Buffer::from)
            .map_err(napi::Error::from_reason)
    }
}
#[cfg(target_arch = "wasm32")]
mod wasm {
    use std::cell::RefCell;
    thread_local! {static DATA:RefCell<Vec<u8>>=const{RefCell::new(Vec::new())};}
    #[no_mangle]
    pub extern "C" fn reserve(len: usize) -> *mut u8 {
        DATA.with_borrow_mut(|v| {
            v.resize(len, 0);
            v.as_mut_ptr()
        })
    }
    #[no_mangle]
    pub extern "C" fn process(mode: u32) -> i32 {
        DATA.with_borrow_mut(|v| match super::run(v, mode) {
            Ok(out) => {
                *v = out;
                v.len() as i32
            }
            Err(_) => -1,
        })
    }
    #[no_mangle]
    pub extern "C" fn output() -> *const u8 {
        DATA.with_borrow(|v| v.as_ptr())
    }
}
