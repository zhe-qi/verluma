# 服务端盲水印与截图溯源

服务端将 `payloadId` 按大端编码为 4 字节，用 veilmark-core 0.2.0（MIT）的屏幕水印格式渲染 256×256 图块。密钥按 UTF-8 编码做 SHA-256，将摘要前 8 字节依次读成两个大端 u32，分别作为 block seed 和 payload seed。浏览器收到 PNG Data URL、边长与载荷 ID。浅色图块使用 `multiply`，深色图块取相反灰度后使用 `screen`，叠加层使用完全不透明的像素。

## 构建

在 Node 26、rustc / Cargo 1.92.0 环境下执行。WASM 只需标准库与 veilmark-core。原生 CLI 通过 image 0.25 读取 PNG 和 JPEG。

```sh
rustup target add wasm32-unknown-unknown
pnpm --filter @verluma/watermark-wasm build:wasm
cd libs/watermark-wasm
cargo build --locked --release --bin veilmark-trace
```

仓库内的 `wasm/veilmark_screen.wasm` 可直接用于 API 部署。构建脚本锁定 Cargo 依赖，归一化编译时源码路径。Node 调用导出的 `tile_buffer()` 和 `screen_tile_rgba(id, blockSeed, payloadSeed, out)`，返回值为写入字节数。C ABI 直接复用 veilmark-core，无需 wasm-bindgen。生成器将不透明灰度图编码成 8 位灰度 PNG，反解为 RGBA 后 alpha 恒为 255。

## 离线解码

以下命令在本包目录执行。密钥可通过环境变量 `WATERMARK_BLIND_SECRET` 或 `--secret` 提供，需要 `openssl` 可执行文件。直接传入十进制 `--block-seed` 和 `--payload-seed` 时无需 OpenSSL。

```sh
target/release/veilmark-trace decode screenshot.png
target/release/veilmark-trace decode --secret verluma-public-screen-benchmark-v1 benchmark-output/dark.png
```

先读原图，未检出再读 RGB 反色图。只有通过格式校验和 CRC 的结果才返回载荷。JSON 包含检测通道、载荷十六进制、u32 ID、导频相关峰值、置信值、可读区域占比、估计误码率与图块周期。置信值表示平均软判决强度。命中退出 0，双通道漏检退出 2，参数或文件错误退出 1。

## 截图与基准

从仓库根目录执行。首次使用可运行 `pnpm --filter @verluma/admin test:browser:install` 安装项目 Playwright 对应的 Chromium。

```sh
pnpm --filter @verluma/watermark-wasm bench
pnpm --filter @verluma/watermark-wasm bench --url http://localhost:5173/example
pnpm --filter @verluma/watermark-wasm bench --offline
```

默认优先截取本地管理台的真实 `/example` 路由，通过既有 E2E 数据桩加载表格。没有本地服务时改用包含表格和详情抽屉的离线 HTML，深色背景与卡片为 `#09090b` 和 `#18181b`。浏览器以 1440×900、DPR 1 截图，图块固定平铺整个视口。可指定 `--output` 保存四张截图、Markdown 和 JSON 报告。基准使用公开测试向量，默认 ID 为 `0x12345678`。若需对实际产品的水印覆盖区域做验收，可直接把其已签发截图及干净对照交给 CLI。

```sh
cd libs/watermark-wasm/benchmark-output
../target/release/veilmark-trace bench --secret verluma-public-screen-benchmark-v1 \
  --light light.png --dark dark.png --clean-light clean-light.png --clean-dark clean-dark.png \
  --expected-id 305419896 --format markdown
```

`--format json` 适合 CI。门禁要求两个主题的每份有水印样本都通过 CRC、读回预期 ID 并命中预期通道，两份干净截图在两个通道共四次读取都应未检出。任一失败退出 2，同时输出所有结果。误报率分母按干净截图的通道读取次数计算。缩放使用 Lanczos3，JPEG 编码使用 image 的质量参数，结果衡量这组重编码条件。

## 门禁结论

服务端适配器默认关闭深色下发。真实页面的深色在八个条件均正确识别，离线深色在两个 JPEG Q60 条件漏检。浅色通过原图和全部裁剪 Q75 条件，在整图缩放叠加 Q60/Q65 时漏检。完整数值与背景灰阶量化对照见[实测报告](benchmarks/README.md)。
