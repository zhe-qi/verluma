use super::BUFFER;
use fast_image_resize::{images::Image, FilterType, PixelType, ResizeAlg, ResizeOptions, Resizer};
use image::{imageops, RgbaImage};
#[no_mangle]
pub extern "C" fn render(
    w: u32,
    h: u32,
    x: f64,
    y: f64,
    size: f64,
    n: u32,
    r: u32,
    flip: i32,
    b: f32,
    c: f32,
    s: f32,
) -> *mut u8 {
    let pixels = BUFFER.take();
    let input = Image::from_vec_u8(w, h, pixels, PixelType::U8x4).unwrap();
    let mut dst = Image::new(n, n, PixelType::U8x4);
    let opt = ResizeOptions::new()
        .crop(x, y, size.min(w as f64 - x), size.min(h as f64 - y))
        .resize_alg(ResizeAlg::Convolution(FilterType::Lanczos3));
    Resizer::new().resize(&input, &mut dst, &opt).unwrap();
    let mut im = RgbaImage::from_raw(n, n, dst.into_vec()).unwrap();
    if flip < 0 {
        imageops::flip_horizontal_in_place(&mut im);
    }
    im = match r {
        1 => imageops::rotate90(&im),
        2 => imageops::rotate180(&im),
        3 => imageops::rotate270(&im),
        _ => im,
    };
    for px in im.pixels_mut() {
        let l = px[0] as f32 * 0.213 + px[1] as f32 * 0.715 + px[2] as f32 * 0.072;
        for ch in &mut px.0[..3] {
            *ch = (((l + (*ch as f32 - l) * s) * b - 127.5) * c + 128.) as u8;
        }
    }
    let mut result = im.into_raw();
    let ptr = result.as_mut_ptr();
    BUFFER.set(result);
    ptr
}
