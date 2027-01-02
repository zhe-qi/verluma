use std::cell::RefCell;
thread_local! {
    static BUFFER: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}
// 每次导出使用独立 Worker 和独立 WASM 实例。
#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    BUFFER.with_borrow_mut(|v| {
        v.resize(len, 0);
        v.as_mut_ptr()
    })
}

#[cfg(not(feature = "verify"))]
mod editor;
#[cfg(feature = "verify")]
#[no_mangle]
pub extern "C" fn verify() -> bool {
    use image::ImageDecoder;
    let input = BUFFER.take();
    let Ok(decoder) = image::codecs::webp::WebPDecoder::new(std::io::Cursor::new(input)) else {
        return false;
    };
    let (w, h) = decoder.dimensions();
    if w != h || !matches!(w, 256 | 512 | 1024) {
        return false;
    }
    let mut decoded = vec![0; decoder.total_bytes() as usize];
    decoder.read_image(&mut decoded).is_ok()
}
