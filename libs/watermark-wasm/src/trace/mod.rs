mod bench;

use image::RgbImage;
use std::{
    collections::HashMap,
    env,
    error::Error,
    io::Write,
    process::{Command, Stdio},
};
use veilmark_core::{Error as VeilError, Keys, ScreenReader, screen::ScreenReport};

type Result<T> = std::result::Result<T, Box<dyn Error>>;
type Options = HashMap<String, String>;

fn keys(options: &mut Options) -> Result<Keys> {
    let secret = options.remove("--secret");
    let block = options.remove("--block-seed");
    let payload = options.remove("--payload-seed");
    if block.is_some() || payload.is_some() {
        if secret.is_some() {
            return Err("密钥与种子参数互斥".into());
        }
        return Ok(Keys::new(
            block.ok_or("缺少 --block-seed")?.parse()?,
            payload.ok_or("缺少 --payload-seed")?.parse()?,
        ));
    }
    let secret = secret
        .or_else(|| env::var("WATERMARK_BLIND_SECRET").ok())
        .filter(|s| !s.is_empty())
        .ok_or("请提供密钥或完整种子对")?;
    // 通过 stdin 传给系统 OpenSSL，子进程命令行不携带密钥。
    let mut child = Command::new("openssl")
        .args(["dgst", "-sha256", "-binary"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    child
        .stdin
        .take()
        .ok_or("无法传入密钥")?
        .write_all(secret.as_bytes())?;
    let digest = child.wait_with_output()?;
    if !digest.status.success() || digest.stdout.len() != 32 {
        return Err("SHA-256 派生失败".into());
    }
    Ok(Keys::new(
        u32::from_be_bytes(digest.stdout[0..4].try_into()?),
        u32::from_be_bytes(digest.stdout[4..8].try_into()?),
    ))
}

struct Detection {
    channel: &'static str,
    report: ScreenReport,
    id: u32,
}

impl Detection {
    fn json(&self) -> String {
        let r = &self.report;
        format!(
            r#"{{"channel":"{}","hex":"{}","payloadId":{},"confidence":{},"pilotZ":{},"flatCoverage":{},"ber":{},"tilePx":{}}}"#,
            self.channel,
            r.payload_hex(),
            self.id,
            r.confidence,
            r.pilot_z,
            r.flat_coverage,
            r.ber_estimate,
            r.tile_px
        )
    }
}

fn read_channel(
    reader: &ScreenReader,
    image: &RgbImage,
    channel: &'static str,
) -> Result<Option<Detection>> {
    match reader.extract_rgb(image, image.width(), image.height()) {
        Ok(report) => {
            let id = u32::from_be_bytes(report.payload.as_slice().try_into()?);
            Ok(Some(Detection {
                channel,
                report,
                id,
            }))
        }
        Err(VeilError::NotDetected { .. }) => Ok(None),
        Err(err) => Err(err.into()),
    }
}

fn inverted(mut image: RgbImage) -> RgbImage {
    for value in image.as_mut() {
        *value = 255 - *value;
    }
    image
}

fn decode(reader: &ScreenReader, image: RgbImage) -> Result<Option<Detection>> {
    if let Some(hit) = read_channel(reader, &image, "light")? {
        return Ok(Some(hit));
    }
    read_channel(reader, &inverted(image), "dark-inverted")
}

pub fn run() -> Result<bool> {
    let mut args = env::args().skip(1);
    let command = args.next().ok_or("需要 decode 或 bench 子命令")?;
    let mut options = Options::new();
    let mut paths = Vec::new();
    while let Some(arg) = args.next() {
        if arg.starts_with("--") {
            let value = args.next().ok_or("选项缺少值")?;
            if options.insert(arg, value).is_some() {
                return Err("选项重复".into());
            }
        } else {
            paths.push(arg);
        }
    }
    let reader = ScreenReader::new(keys(&mut options)?);
    match command.as_str() {
        "decode" if paths.len() == 1 && options.is_empty() => {
            let hit = decode(&reader, image::open(&paths[0])?.into_rgb8())?;
            println!(
                "{}",
                hit.as_ref()
                    .map(Detection::json)
                    .unwrap_or_else(|| r#"{"result":"NotDetected"}"#.into())
            );
            Ok(hit.is_some())
        }
        "bench" if paths.is_empty() => bench::run(&reader, options),
        _ => Err("子命令或参数无效，请参见 README.md".into()),
    }
}
