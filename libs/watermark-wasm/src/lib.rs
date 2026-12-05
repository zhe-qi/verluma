//! 只在服务端实例化。宿主须在下一次调用前读取像素。
#![cfg(target_arch = "wasm32")]

use veilmark_core::{Keys, screen::TILE_PX};

const BYTES: usize = TILE_PX * TILE_PX * 4;
static mut TILE: [u8; BYTES] = [0; BYTES];

#[unsafe(no_mangle)]
pub extern "C" fn tile_buffer() -> *mut u8 {
    (&raw mut TILE).cast()
}

#[unsafe(no_mangle)]
pub extern "C" fn screen_tile_rgba(id: u32, block: u32, payload: u32, out: *mut u8) -> usize {
    if id == 0 || out != tile_buffer() {
        return 0;
    }
    let Ok(tile) = veilmark_core::screen_tile_rgba(&id.to_be_bytes(), Keys::new(block, payload))
    else {
        return 0;
    };
    // 目标已限定为本实例的静态缓冲区，单线程 WASM 内无并发访问。
    unsafe { tile_buffer().copy_from_nonoverlapping(tile.as_ptr(), BYTES) };
    BYTES
}
