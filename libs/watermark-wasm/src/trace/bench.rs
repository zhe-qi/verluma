use super::{Detection, Options, Result, decode, inverted, read_channel};
use image::{
    RgbImage,
    codecs::jpeg::JpegEncoder,
    imageops::{self, FilterType},
};
use veilmark_core::ScreenReader;

struct Row {
    theme: &'static str,
    attack: &'static str,
    hit: Option<Detection>,
    pass: bool,
    control: bool,
}

fn resized_jpeg(img: &RgbImage, percent: u32, quality: u8) -> Result<RgbImage> {
    let resized = imageops::resize(
        img,
        img.width() * percent / 100,
        img.height() * percent / 100,
        FilterType::Lanczos3,
    );
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, quality).encode_image(&resized)?;
    Ok(image::load_from_memory(&jpeg)?.into_rgb8())
}

fn measure(
    reader: &ScreenReader,
    theme: &'static str,
    attack: &'static str,
    image: RgbImage,
    id: u32,
) -> Result<Row> {
    let hit = decode(reader, image)?;
    let channel = if theme == "light" {
        "light"
    } else {
        "dark-inverted"
    };
    let pass = hit
        .as_ref()
        .is_some_and(|h| h.id == id && h.channel == channel);
    Ok(Row {
        theme,
        attack,
        hit,
        pass,
        control: false,
    })
}

fn theme_rows(
    reader: &ScreenReader,
    theme: &'static str,
    marked_path: &str,
    clean_path: &str,
    id: u32,
) -> Result<Vec<Row>> {
    let image = image::open(marked_path)?.into_rgb8();
    let clean = image::open(clean_path)?.into_rgb8();
    let (w, h) = image.dimensions();
    if w <= 1000 || h <= 700 || clean.dimensions() != (w, h) {
        return Err("每组截图须同尺寸，且宽高分别大于 1000、700 像素以支持不同裁剪位置".into());
    }
    let mut rows = Vec::new();
    for (attack, x, y) in [
        ("裁剪左上偏置 70% Q75", (w - 1000) / 8, (h - 700) / 8),
        ("裁剪居中 70% Q75", (w - 1000) / 2, (h - 700) / 2),
        (
            "裁剪右下偏置 70% Q75",
            (w - 1000) * 7 / 8,
            (h - 700) * 7 / 8,
        ),
    ] {
        let crop = imageops::crop_imm(&image, x, y, 1000, 700).to_image();
        rows.push(measure(
            reader,
            theme,
            attack,
            resized_jpeg(&crop, 70, 75)?,
            id,
        )?);
    }
    for (attack, percent, q) in [
        ("整图 70% Q60", 70, 60),
        ("整图 70% Q65", 70, 65),
        ("整图 80% Q60", 80, 60),
        ("整图 80% Q65", 80, 65),
    ] {
        rows.push(measure(
            reader,
            theme,
            attack,
            resized_jpeg(&image, percent, q)?,
            id,
        )?);
    }
    rows.insert(0, measure(reader, theme, "原图", image, id)?);
    for (attack, channel, img) in [
        ("无水印原图", "light", clean.clone()),
        ("无水印反色", "dark-inverted", inverted(clean)),
    ] {
        let hit = read_channel(reader, &img, channel)?;
        rows.push(Row {
            theme,
            attack,
            pass: hit.is_none(),
            control: true,
            hit,
        });
    }
    Ok(rows)
}

pub fn run(reader: &ScreenReader, mut options: Options) -> Result<bool> {
    let id: u32 = options
        .remove("--expected-id")
        .ok_or("缺少 --expected-id")?
        .parse()?;
    let format = options
        .remove("--format")
        .unwrap_or_else(|| "markdown".into());
    let mut inputs = Vec::new();
    for theme in ["light", "dark"] {
        let marked = options
            .remove(&format!("--{theme}"))
            .ok_or("缺少水印截图")?;
        let clean = options
            .remove(&format!("--clean-{theme}"))
            .ok_or("缺少无水印截图")?;
        inputs.push((theme, marked, clean));
    }
    if !options.is_empty() || id == 0 || !matches!(format.as_str(), "markdown" | "json") {
        return Err("无效的基准参数".into());
    }
    let mut rows = Vec::new();
    for (theme, marked, clean) in inputs {
        rows.extend(theme_rows(reader, theme, &marked, &clean, id)?);
    }
    let pass = rows.iter().all(|r| r.pass);
    let controls = rows.iter().filter(|r| r.control).count();
    let false_positives = rows.iter().filter(|r| r.control && r.hit.is_some()).count();
    let rate = false_positives as f64 / controls as f64;
    if format == "json" {
        let records = rows
            .iter()
            .map(|r| {
                format!(
                    r#"{{"theme":"{}","attack":"{}","pass":{},"detection":{}}}"#,
                    r.theme,
                    r.attack,
                    r.pass,
                    r.hit
                        .as_ref()
                        .map(Detection::json)
                        .unwrap_or_else(|| "null".into())
                )
            })
            .collect::<Vec<_>>();
        println!(
            r#"{{"expectedId":{id},"pass":{pass},"cleanChannelTests":{controls},"falsePositives":{false_positives},"falsePositiveRate":{rate},"rows":[{}]}}"#,
            records.join(",")
        );
    } else {
        println!(
            "预期载荷 {id}。\n\n|主题|条件|解码通道|载荷 ID|置信值|通过|\n|---|---|---|---:|---:|---|"
        );
        for row in &rows {
            let result = row
                .hit
                .as_ref()
                .map(|h| format!("{}|{}|{:.3}", h.channel, h.id, h.report.confidence))
                .unwrap_or_else(|| "未检出|—|—".into());
            println!(
                "|{}|{}|{}|{}|",
                row.theme,
                row.attack,
                result,
                if row.pass { "是" } else { "否" }
            );
        }
        println!(
            "\n无水印截图按通道计算的误报率为 {false_positives}/{controls}（{:.1}%）。",
            rate * 100.0
        );
        println!("\n整体门禁{}", if pass { "通过" } else { "失败" });
    }
    Ok(pass)
}
