# @verluma/csv

私有 ESM 工作区包。生产路径为 Rust 增量读写、分块 WASM 和有界 Node Worker 池。入口只导出 [TypeScript API](src/index.ts)。[内部协议](ABI.md) 和 [历史实验](#历史整表实验存档) 供维护时查阅。

## 包交接

### 接口与用法

`createCsvPool(options: CsvPoolOptions): Promise<CsvPool>` 在启动时加载产物并验证一条线程。一个服务 Scope 持有一个池，关闭时调用 `await pool.close()`。完整类型见 [types.ts](src/types.ts)。

```ts
interface CsvPool {
  readCsv(source: AsyncIterable<Uint8Array>, options: CsvOptions): AsyncIterable<CsvEvent>
  writeCsv(
    headers: readonly string[],
    rows: AsyncIterable<readonly CsvCell[]>,
    options: CsvOptions,
  ): AsyncIterable<Uint8Array>
  close(): Promise<void>
}

type CsvCell = string | number | boolean | bigint | null | undefined
type CsvSource = { firstLine: number; lastLine: number; fromByte: number; toByte: number }
type CsvRow = { ordinal: number; line: number; fields: readonly string[]; source?: CsvSource }
type CsvEvent =
  | { kind: 'header'; fields: readonly string[]; source?: CsvSource }
  | { kind: 'rows'; rows: readonly CsvRow[] }
```

以下演示一次服务生命周期。实际接入从任务快照取有效限额，示例数值没有业务默认值的含义。读写顺序执行，单线程配置也可用。

```ts
import { createReadStream, createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'

import { createCsvPool, type CsvOptions } from '@verluma/csv'

const pool = await createCsvPool({
  size: 2,
  maxQueue: 2,
  queueTimeoutMs: 500,
  shutdownTimeoutMs: 5000,
})
const controller = new AbortController()
const options: CsvOptions = {
  signal: controller.signal,
  timeoutMs: 60_000,
  limits: {
    maxBytes: 256 * 1024 * 1024,
    maxColumns: 64,
    maxCells: 8_000_000,
    maxRecordBytes: 1024 * 1024,
    maxFieldBytes: 256 * 1024,
  },
  batch: { targetBytes: 64 * 1024, maxRows: 1000, maxInFlightBytes: 2 * 1024 * 1024 },
}

async function* rows() {
  yield [12345678901234567890n, ' =1+2']
  yield ['0002', '中文,"引号"']
}
async function* source() {
  yield* createReadStream('sample.csv', { signal: controller.signal, highWaterMark: 65536 })
}
try {
  await pipeline(
    pool.writeCsv(['编号', '备注'], rows(), options),
    createWriteStream('sample.csv', { flags: 'wx' }),
    { signal: controller.signal },
  )
  let width = 0
  let rejected = 0
  for await (const event of pool.readCsv(source(), options)) {
    if (event.kind === 'header') {
      width = event.fields.length
    } else {
      for (const row of event.rows) {
        if (row.fields.length !== width) {
          rejected++
          continue
        }
        // 在这里按批等待预检结果落库。序号用于幂等，物理行号用于定位。
      }
    }
  }
  // 只有正常结束且核验快照与摘要成功后，预检结果才可发布。
} finally {
  controller.abort()
  await pool.close()
}
```

- 默认首条非空物理记录为表头。表头事件只发一次，空文件、全空或重复表头失败。数据序号和物理行号从 1 起，表头不占数据序号。只跳过引号外长度为零的物理行。保留空格、制表符、显式空串、嵌入换行和原列数。短行与多列行交给 API 记录位置及问题码，不补齐、不截断、不进入确认集合。
- 按需传入 `sourcePositions: true` 读取表头和数据行的 `source`。物理行从 1 起，包含首末行。原件字节范围为 `[fromByte, toByte)`，包含起始 BOM，不含记录终止符。此模式下首行为空会拒绝，后续空行以单个空字段计入数据行和单元格预算，帧下限增加 12 字节。
- 写入用 JS 的 `String` 转换，`null` 和 `undefined` 为空串，超出安全整数范围的整数须传字符串或 `bigint`。输出 UTF-8 BOM、逗号和 CRLF，单列空串显式引用。制表符、CR、LF 开头，或跳过前导空白后以 `= + - @ ＝ ＋ － ＠` 开头的值，在原值前加一次单引号。表头同时检查原值和中和后重名。不要在上游重复中和。只保证导出文件字节，表格软件重存行为另行验收。
- 只接受 UTF-8，拒绝重复起始 BOM、NUL、其他禁用 C0、裸引号、闭引号后杂字符、未闭合引号与残缺字符。源失败、任何超限、提前退出均不可发布此前已消费的部分结果。

### 构建和验证

在仓库根目录运行，使用已有 pnpm 工作区依赖、Node 26、Rust **1.92.0** 和 `wasm32-unknown-unknown` 标准库。Rust 使用 [memchr 2.8.4](https://docs.rs/memchr/2.8.4/memchr/) 和 [simdutf8 0.1.5](https://docs.rs/simdutf8/0.1.5/simdutf8/)，由 [Cargo.lock](rust/Cargo.lock) 锁定，随包提供 [MIT 许可](LICENSES.md)。首次构建需能下载依赖，离线构建须预先运行 `cargo fetch --locked --manifest-path libs/csv/rust/Cargo.toml` 并保留 Cargo 缓存。生产 JS 无 npm 运行依赖。构建复用仓库已有 `vite-plus/pack` 的 Rolldown，测试复用 Vitest。

```sh
rustup target add wasm32-unknown-unknown
pnpm --filter @verluma/csv build
pnpm --filter @verluma/csv test
cargo fmt --manifest-path libs/csv/rust/Cargo.toml --check
cargo clippy --manifest-path libs/csv/rust/Cargo.toml --locked --all-targets -- -D warnings
pnpm exec tsc --ignoreConfig --noEmit --module NodeNext --target esnext --lib esnext,esnext.temporal --types node --allowImportingTsExtensions --erasableSyntaxOnly --verbatimModuleSyntax --strict --noUncheckedIndexedAccess --noImplicitOverride --noFallthroughCasesInSwitch --skipLibCheck libs/csv/src/*.ts
pnpm exec vp lint -c .oxlintrc.json libs/csv
```

[构建脚本](scripts/build.mjs) 检查编译器版本，执行 `cargo build --locked --release --target wasm32-unknown-unknown` 并固定最大页数及 `+simd128`。只交付一份 WASM，运行时必须支持 SIMD128。API 内联代码、Worker、WASM 使用内部协议 v3，须一起更新，版本不一致时启动失败。独立打包 ESM，核验 WASM 导入、导出、内存段和版本，使用临时目录中的真实产物执行读写断言后才替换目标文件。测试命令包含构建、Rust 单测及包内 Vitest。产物不提交。

| 源产物                         | API 与后台镜像的运行位置                |
| ------------------------------ | --------------------------------------- |
| `libs/csv/dist/csv-worker.mjs` | `/app/apps/api/dist/csv/csv-worker.mjs` |
| `libs/csv/dist/csv.wasm`       | `/app/apps/api/dist/csv/csv.wasm`       |

部署方传入的绝对目录 `assetDir` 优先，随后读取绝对路径 `VERLUMA_CSV_ASSET_DIR`，配置无效直接失败。两者均未指定时，生产使用上表目录，非容器部署需显式指定。仅 `NODE_ENV=development/test` 或 Vitest 从当前工作目录向上寻找 `pnpm-workspace.yaml` 和包名，再核对产物时间。开发中遇到 `BINARY_MISSING` 先运行 `pnpm --filter @verluma/csv build`。业务请求不得提供路径。

### 资源配置和取消

| 参数                                               | 硬约束与含义                                                                                                                                                                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `size`、`maxQueue`                                 | 固定线程数上限和 FIFO 等候数上限。正 u32，队列可为 0。首线程启动验证，其余按需创建。先按部署预算与 Hatchet 可达并发校准，不读取空闲内存扩池。                                                                                                                      |
| `queueTimeoutMs`、`shutdownTimeoutMs`、`timeoutMs` | 毫秒整数，1 至 2,147,483,647。停机宽限可为 0。任务第一次拉取时冻结配置，等待上限取排队时限和任务剩余时间较小者。消费暂停、源等待、线程重建均计入总时限。                                                                                                           |
| `limits`                                           | 正 u32。`maxBytes` 累计输入原始字节或最终输出字节，包含 BOM 与换行。`maxRows?` 可省略，只计数据行。`maxCells` 含表头和异常列数行。`maxColumns` 至多 65,536。                                                                                                       |
| `maxRecordBytes`、`maxFieldBytes`                  | 记录按 CSV 实际字节，含引号、逗号、内部换行，不含 BOM 与记录终止符。字段按去引号后 UTF-8，写入时含中和前缀。                                                                                                                                                       |
| `batch.maxRows`、`targetBytes`、`maxInFlightBytes` | 正整数。单批最多 65,536 行，目标不超过帧硬上限。帧上限至少 `maxRecordBytes + 12 + 4 * maxColumns`，最多 8 MiB。超过目标的单条合法记录独发。                                                                                                                        |
| `batch.adaptive?`                                  | 省略时固定目标。显式配置 `{minBytes,maxBytes,cooldownMs}`，满足 `1 ≤ minBytes ≤ targetBytes ≤ maxBytes ≤ maxInFlightBytes`，冷却期为正毫秒整数。以平滑行宽预估行数。消费间隔连续 3 次达到 8 ms 后减半，连续 8 次不超过 2 ms 后增加 25%，调整受冷却期和上下界限制。 |

一次只允许一个未决 `next()` 和一个未确认批次。输入块最大 256 KiB 且不超过帧上限，超大外部块分段复制。不分离调用方的缓冲区。小视图在拉取时脱离底层缓冲区。超大块被分完前仍需持有源提供的原块，请存储适配器也限制单次读取和底层缓冲大小。写入按字段预留一次中和、两侧引号和双写字节。主线程最多查找 16 次引号，未扫描部分按每个 UTF-16 码元最多增加一个字节预留，最多额外暂存一条已拉取的待发记录。Worker 复用组批时计算的帧长，直接编码并逐格核验边界。Rust 按实际转义结果计量。池复用编译模块，线程独占任务，每任务新实例，正常结束擦除线性内存后丢弃，异常销毁线程。

`maxInFlightBytes` 约束单个帧及待确认输出。另行计入输入与未完成记录、预读记录、JS 字符串和数组、线程间结构化克隆、WASM 内存（每实例硬上限 2,048 页即 128 MiB）、Worker 堆、上传分段与重试副本。多进程部署按容器合算，参考下方峰值并预留余量。

- 传入任务的 `AbortSignal`，同一取消机制覆盖对象读写和数据库分页。取消、超时、提前退出或异常先解除阻塞，调用上游 `return()`，Node Readable 同时销毁。对不响应的 `return()` 和异步销毁各设 100 ms 清理窗口，等待线程真正退出才归还名额。超时仍未关闭的 Readable 保留一个不引用任务的单次错误监听器，接收迟到的销毁错误。包无法强行停止任意外部迭代器的底层 I/O，调用方须主动取消。显式 `return()` 正常结束，挂起的拉取以 `CANCELLED` 拒绝。
- `close()` 返回同一 Promise，立即拒绝新任务、取消排队、限时排空、终止剩余线程，并等待线程退出与已出队任务的限时清理。线程崩溃或协议失败后按需重建，连续失败从 20–40 ms 指数退避并加抖动，上限约 5.12 s。包不重放任务。

### 错误分类

仅按 `CsvError.code`、可选 `reason`、`line` 和 `column` 分类。错误没有明文片段或原始 cause。完整原因码在 [types.ts](src/types.ts)。业务日志不得记录事件、源、字段值或任务明文。

| code                                                 | 调用方处理                                                                                                                               |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `FILE_INVALID`、`LIMIT_EXCEEDED`                     | 编码、语法、表头、单元格、写入列数或配额失败。输入在受理前失败可映射 422，受理后只登记失败原因。导出侧按服务错误处理。确定性失败不重试。 |
| `QUEUE_FULL`、`QUEUE_TIMEOUT`                        | 提交前容量不足映射设施码 SERVICE_UNAVAILABLE 和 503。后台仅在可安全重放时有限退避。                                                      |
| `CANCELLED`、`POOL_CLOSED`                           | 保留 Fiber 中断，停止领取新任务。停机时未完成的任务取消。                                                                                |
| `INVALID_CONFIG`、`BINARY_MISSING`、`PROTOCOL_ERROR` | 配置、产物或版本问题，启动失败或脱敏 500。映射 Hatchet 不可重试错误。                                                                    |
| `TIMEOUT`、`PROCESS_CRASHED`、`SOURCE_ERROR`         | 超时、线程退出、源读取失败。先核对执行状态与副作用，仅已确认可重放的瞬时失败允许有限重试。                                               |

### 实测与复现

#### 本轮优化

Rust 读写共用 SIMD128 搜索首个控制字符、逗号或双引号，尾部不足 16 字节时逐字节检查。长 UTF-8 片段使用 simdutf8，行列位置仍由 CSV 状态机维护。写出时无引号整段复制，稀疏引号按 [csv-core 的分段写法](https://docs.rs/csv-core/latest/src/csv_core/writer.rs.html) 用 memchr 定位。密集引号走连续循环，全引号一次填充。

本轮 WASM 45,724 B，Worker 11,595 B。11 项 Rust 测试与 78 项 Vitest 测试通过。额外用新旧 WASM 对照 5,000 组随机输入，802 组成功输出逐字节一致，4,198 组拒绝结果的错误码和行列相同。独立复查还用真实线程比对了 195 行跨边界样本，写出 270,574 字节完全一致，并核对了回读、伪造帧长和中断回收。

2026-12-21，Apple M3、Node 26.15.1。固定目标 512 KiB、每批最多 512 行、单帧上限 8 MiB，与本轮 API 适配器保持一致。普通中文、稀疏引号、密集转义三组各 1 万行，每组 CSV 均为 63,238,926 字节。文本列分别为 2,100 个汉字、带一个双引号的长文本、包含 350 组引号和 CRLF 的混合文本，转义后每格均为 6,300 字节。另测 10 万行短文本。每条记录由实验脚本按需合成。

[macOS 第一轮](experiment/optimization-macos.jsonl) 和 [第二轮](experiment/optimization-repeat.jsonl) 按全部六种次序交错执行，合计 288 组。下表每个版本每个样本各取 12 个独立进程的中位数。CPU 为进程内所有线程用户态和内核态时间之和，实际耗时为从造数到消费及摘要核对的时间，单位均为 ms。变化按新版与优化前的 CPU 中位数计算，负值表示减少。RSS 单位为 MiB，批次不含表头。标量组使用同一份新版源码，单独关闭 SIMD128 构建。

| 操作       | 优化前 CPU | 新版标量 CPU | 新版 SIMD CPU | CPU 变化 |      实际耗时 |    数据批次 |      峰值 RSS |
| ---------- | ---------: | -----------: | ------------: | -------: | ------------: | ----------: | ------------: |
| 普通中文写 |      282.6 |        248.6 |         159.2 |   −43.7% | 277.0 → 122.3 |   122 → 122 |   96.8 → 99.0 |
| 普通中文读 |      317.0 |        304.8 |         258.1 |   −18.6% | 286.4 → 292.3 |   625 → 625 |   92.6 → 93.5 |
| 稀疏引号写 |      332.8 |        253.9 |         155.4 |   −53.3% | 315.6 → 119.0 |   244 → 122 |   92.8 → 99.2 |
| 稀疏引号读 |      287.2 |        323.9 |         259.5 |    −9.7% | 277.6 → 257.0 |   625 → 625 |   93.1 → 93.8 |
| 密集转义写 |      397.4 |        427.9 |         322.4 |   −18.9% | 379.6 → 321.3 |   218 → 167 |   95.3 → 97.6 |
| 密集转义读 |      682.0 |        728.7 |         695.8 |    +2.0% | 678.6 → 701.1 | 1112 → 1112 |   92.1 → 92.9 |
| 短文本写   |      265.7 |        253.9 |         250.1 |    −5.9% | 227.4 → 202.9 |   196 → 196 | 104.4 → 103.7 |
| 短文本读   |      280.4 |        266.0 |         298.1 |    +6.3% | 266.4 → 329.4 |   228 → 228 | 100.5 → 102.2 |

- 稀疏引号写入从 244 批减至 122 批，峰值 RSS 中位数增加 6.3 MiB。相对新版标量组，SIMD 使三类长字段写入的 CPU 中位数分别下降 36.0%、38.8%、24.7%，因此保留 SIMD128。密集样本仍按上界预留，避免主线程逐个计数数百万个引号。
- 机器同时运行其他构建，实际耗时受调度影响明显。两轮长字段写入的 CPU 改善方向一致。读取结果有分化，密集和短文本读取的 CPU 中位数分别增加 2.0% 和 6.3%。[短文本补测](experiment/optimization-short.jsonl) 交换新旧顺序，每进程连跑 5 次，4 对进程读取每次平均 CPU 的中位数约为 196 → 185 ms，写入约为 164 → 166 ms。短文本没有稳定提速结论。

[Linux ARM64 全部 60 组](experiment/optimization-linux.jsonl) 在下方 2 CPU、384 MiB、只读且无网络的容器中完成。15 类任务均通过优化前、新版标量、新版 SIMD、Node 流式四路摘要和字节数核对，包括慢消费者、百万行和连续 400 个任务。宿主机负载变化大，仅凭一次顺序运行不能判断版本差距。

[Linux 交换顺序补测](experiment/optimization-linux-repeat.jsonl) 的新版本两次各完成 400 个混合任务。吞吐 324,628 和 691,965 行/秒，事件循环 p99 为 11.58 和 5.61 ms，峰值 RSS 248.65 和 246.20 MiB，关闭后 GC 到 118.14 和 122.86 MiB。两次吞吐相差一倍以上。百万行短文本两轮读写也都比对应的旧版慢，读取 7.59 和 5.97 秒，写入 5.03 和 1.87 秒。不要用这组混合负载数据承诺部署容量。

[Linux 百万行读取专项](experiment/optimization-linux-read.jsonl) 随后在负载相对较低时交错测试四轮，优化前、标量、SIMD 的耗时中位数分别为 2.31、2.04、2.24 秒，峰值 RSS 中位数均约 113.5 MiB。结合前面的慢样本，未证实短文本读取有稳定收益。所有组均保持同一字节总数与摘要。

**复跑方法**

[实验脚本](experiment/stream.mjs) 的 `compare` 按调用适配器的批配置，逐组隔离进程并检查摘要与字节数。`before` 为修改前冻结的包，`scalar` 为相同新版 Rust 源码关闭 SIMD128 后单独构建的实验产物，`fixed` 为正式新版，`node` 为独立的 Node 流式对照。标量产物只放在被忽略的实验目录，生产没有引擎开关。`paired` 按三个版本的全部六种次序交错测试，每个样本独立启动进程。

以下从仓库根目录开始。当前工作区保留了未提交的优化前快照 `libs/csv/experiment/target/opt/before/{src,dist,package.json}`。它的 WASM SHA-256 为 `3c9690f569dbf7c0838657b01852abbc6d91e6fc3d973dbd5fab0b7a08ff33e1`。复制快照时须同时保留匹配的 TS 源码与 Worker。全新检出没有这份快照，可运行 `compare current` 复测标量、新版和 Node 三组。当前正式产物直接运行单项复测，无需历史文件。

```sh
pnpm --filter @verluma/csv build
cd libs/csv
mkdir -p experiment/target/opt/scalar
CARGO_TARGET_DIR="$PWD/rust/target/bench-scalar" \
  RUSTFLAGS="-Ctarget-feature=-simd128 -Clink-arg=--max-memory=134217728" \
  cargo build --manifest-path rust/Cargo.toml --release --locked --target wasm32-unknown-unknown
cp rust/target/bench-scalar/wasm32-unknown-unknown/release/verluma_csv.wasm experiment/target/opt/scalar/csv.wasm
cp dist/csv-worker.mjs experiment/target/opt/scalar/
node --expose-gc experiment/stream.mjs fixed write sparse 10000 5 1 api
node experiment/stream.mjs compare current > rust/target/current.jsonl
# 下列两项需要前述 before 快照
node experiment/stream.mjs paired > rust/target/paired.jsonl
node experiment/stream.mjs compare > rust/target/compare.jsonl
```

容器复跑沿用下文镜像、只读挂载和资源限制，额外将 `experiment/target/opt/before` 和 `experiment/target/opt/scalar` 只读挂载到容器内相同相对目录，命令末尾追加 `compare`。

#### 首轮基线（优化前，内部协议 v1）

2026-12-21，Apple M3，16 GiB，Node 26.15.1。保留 [macOS ARM64 完整记录](experiment/stream-results.jsonl) 与 [Linux ARM64 完整记录](experiment/stream-linux.jsonl)。两轮各 57 组，按引擎、操作、样本、规模、并发、字节数与内容 SHA-256 逐项比对通过。macOS 运行中同机存在其他构建和开发负载，波动较大。下表统一使用本地 Linux 容器结果，环境为 Node 26 Alpine、2 CPU、384 MiB、非 root、只读文件系统、无网络，容器复用已构建的同一对产物。

[流式对照脚本](experiment/stream.mjs) 在独立进程里按需生成输入，只累计摘要和测量值。读校验表头、字段内容及数量，正式包额外断言每条数据的序号和物理行号。写校验最终字节摘要。Node 对照使用已有的 csv-parse 7.0.3 和 csv-stringify 6.9.0，走主线程流管道，未复刻正式包全部安全检查。启动时间单列，计时含造数、传输、校验、消费与轮间 1 ms 让出时间，不含关池。并发从调用至首次拉取源的 p95 包含初始化与等待，并非纯排队时间。

```sh
pnpm --filter @verluma/csv build
cd libs/csv
node experiment/stream.mjs > rust/target/stream-replay.jsonl
node --expose-gc experiment/stream.mjs fixed read short 1000000 1 1
node --expose-gc experiment/stream.mjs adaptive both mixed 10000 100 4
node --expose-gc experiment/stream.mjs fixed read history-long 2000 5 1
```

独立对照默认从已有工作区 pnpm 缓存解析固定版本。如果 API 已移除依赖且缓存不存在，设置 `CSV_BENCH_ROOT` 指向保有这两个库的独立实验目录（含 `node_modules`）。只测正式引擎的单条命令无需对照库。基准工具与结果仅保留在主仓库。

从仓库根目录复现 Linux 对照时，需要本地镜像和实验所用 pnpm 缓存。实测镜像 ID 为 `sha256:b5f8265fa401f25583c12802a9f402f4e0c3113ffa89b9e252c0e7915ce107f5`。

```sh
docker run --rm --pull=never --network=none --read-only --user node --memory=384m --cpus=2 \
  -v "$PWD/libs/csv/src:/work/libs/csv/src:ro" \
  -v "$PWD/libs/csv/dist:/work/libs/csv/dist:ro" \
  -v "$PWD/libs/csv/package.json:/work/libs/csv/package.json:ro" \
  -v "$PWD/libs/csv/experiment/stream.mjs:/work/libs/csv/experiment/stream.mjs:ro" \
  -v "$PWD/node_modules/.pnpm/csv-parse@7.0.3:/work/node_modules/.pnpm/csv-parse@7.0.3:ro" \
  -v "$PWD/node_modules/.pnpm/csv-stringify@6.9.0:/work/node_modules/.pnpm/csv-stringify@6.9.0:ro" \
  -w /work/libs/csv node:26-alpine node experiment/stream.mjs > libs/csv/rust/target/stream-linux-replay.jsonl
```

固定组目标 16 KiB，单批至多 2,000 行，帧上限 256 KiB。自适应组从同一目标起步，允许 4–128 KiB，冷却 10 ms。每格均为读取 / 写入。吞吐单位为行/秒，耗时与事件循环延迟单位为 ms，RSS 单位为 MiB。

| 样本                 |       Node 吞吐 |        固定吞吐 |      自适应吞吐 |    固定单任务 p50 | 固定事件循环 p99 | 固定进程峰值 RSS | 关闭并 GC 后 RSS |
| -------------------- | --------------: | --------------: | --------------: | ----------------: | ---------------: | ---------------: | ---------------: |
| 10 万行，3 轮        | 584673 / 579061 | 489659 / 459945 | 490232 / 535190 |   196.61 / 217.24 |      3.96 / 5.20 |  111.50 / 113.63 |  105.80 / 104.36 |
| 100 万行，1 轮       | 762690 / 694139 | 490065 / 578118 | 551308 / 613969 | 2040.16 / 1729.56 |      3.82 / 3.86 |  112.34 / 110.59 |  107.50 / 107.09 |
| 1 万行长文本，2 轮   |   10036 / 78897 |   17970 / 13810 |   29673 / 32726 |   514.55 / 708.90 |      4.03 / 3.75 |  104.40 / 100.16 |    97.57 / 93.98 |
| 1 万行密集转义，2 轮 |   15688 / 30776 |   16238 / 12281 |   16994 / 25736 |   586.73 / 713.86 |      3.76 / 3.72 |  103.55 / 100.43 |    97.71 / 93.81 |

- 百万行单次样本只说明这次成功。Node 流式短行吞吐更高，主线程事件循环 p99 达 1311.77 / 1444.94 ms。正式包的长文本读取更快，写入仍明显慢于 Node。长文本每行 2,100 个汉字，密集样本每行 350 组引号、逗号与嵌入 CRLF。同等文件字节下，固定组 2 列读取 131,097 行/秒，128 列为 35,089 行/秒。
- 双线程 4 路提交，100 轮，每轮两读两写各 1 万行，共 400 任务。固定组吞吐 582,358 行/秒，任务 p95 / p99 为 80.16 / 118.80 ms，事件循环 p99 为 5.06 ms，峰值 209.87 MiB，关闭后 GC 到 117.00 MiB。自适应组为 621,554 行/秒、77.24 / 93.07 ms、4.94 ms、249.30 MiB、121.53 MiB。每 10 轮 RSS 见 `checkpoints`。峰值取整个被测进程的 `resourceUsage().maxRSS`，含 Worker。GC 后 100 ms 采样 RSS，分配器未必立即归还全部内存。
- 自适应在长文本、密集转义写入有收益，额外内存成本和慢消费者退化也很明显。每批停 10 ms 的慢写下，固定组 420.52 ms，自适应 1430.02 ms。默认保持固定目标，只有实测适合的配置才传 `adaptive`。慢消费者组测每次接收批次的固定成本，各实现分批方式不同。
- WASM 40,924 B，独立 Worker 11,231 B。本机历史整表 WASM 179,992 B。另按 [旧实验](load.md) 八列样本重新逐行合成，独立复测的 5 对 [Node 与正式固定组](experiment/stream-history.jsonl) 摘要和历史文件字节数校验通过。2,000 行长文本（12,755,067 B）读取，旧整表 WASM 的中位 45.72 ms、峰值 271.92 MiB，正式流式复测中位 84.20 ms、峰值 98.45 MiB、吞吐 23,450 行/秒。旧数据预热并预制整表，新测量含造数与摘要，同时存在背景负载，不能将差异单独归因于桥接。
- 首轮 9 项 Rust 单测覆盖语法、限额、帧与生命周期。首轮 70 项 Vitest 测试使用真实 WASM 和线程，覆盖每个字节切点、逐字节及空块、超目标记录、内存增长和清零、慢消费、排队、线程崩溃、挂起、早退、并发上限、停机后无存活线程、异常脱敏与产物缺失。独立审查发现的块尾待发记录、超限后过量拉取、取消延迟、伪造异常、异步销毁、清理挂起、关闭重入与已出队任务的清理竞态均有回归断言。

### 包外接入要求

以下由 Excelize 与公共系统会话统一处理。CSV 包不依赖 API、Effect、Hatchet 或 XLSX。

**本轮接入变化**

主程序、Worker 和 WASM 需同步构建为 v3。公共交付会话请同步根目录第三方材料文档中关于 CSV 零依赖的旧描述，将 `libs/csv/LICENSES.md` 纳入完整模板与发行许可，确认构建环境可获取两个锁定的 Rust 依赖。运行镜像无需 Cargo、Rust 或额外解析引擎。

1. 在 API 工作区声明 `@verluma/csv`，同步 pnpm 锁、模块交付范围和测试影响。只允许专属 infra 适配层导入，按授权处理 lint 边界、版本和第三方声明。完整模板交付 `src/**`、`LICENSES.md`、`package.json`、`scripts/build.mjs`、Rust 源码与两个 Cargo 文件，排除实验、说明、target 与 dist。仅在导入导出和上下文引擎都不使用 CSV 时移除包、依赖、工具链与复制步骤。更新根镜像和管理台镜像、CI、开发启动与派生工程，API 和后台运行层只复制两个同版产物。
2. 通过可选模块 Layer 和 Scope 创建、关闭池。部署校验 `size` 能承接 Hatchet slots、slotCost 和并发组允许的本地文件并发，与 XLSX、常规任务共享 CPU 和内存预算。按任务冻结读写总额、字段和批次策略。读传 `maxInputBytes`，写传 `maxOutputBytes` 作为 `limits.maxBytes`。把实际剩余截止时间传入每次调用，给提交、上传及失败回写预留时间。
3. 用 acquire/use/release 托管异步迭代，确保每次拉取也能传播中断。源按需打开，先取消阻塞 I/O，再调用迭代器 return，最后等待任务回收。读取完整私有快照并校验长度、摘要、格式和规则版本。序号幂等、连续检查点、执行标识、审批、失败报告和重放归业务层。不要按文件偏移恢复，不接纳无版本任务。报告生成前释放读取名额。
4. 导出按冻结投影和唯一游标分页。下游暂存有空间才继续拉取，独立计量数据库页、编码块、S3 分段与重试。不要逐页等待分段落盘。完整结束后核验全文件摘要与长度，再登记唯一结果。取消、崩溃或超限必须中止未完成上传并清理未发布对象。

### 尚未验证

尚未验收真实 API、HTTP/oRPC、Effect Scope、数据库分页、审批、Hatchet 多副本接管和故障恢复、S3、混合 XLSX 与普通任务、模板裁剪、实际部署镜像及生产硬件容量。本地 Linux ARM64 容器只验证包级运行。`agent:check` 和 `verify --scripts` 复验通过。全仓 `verify --changed` 首次受导入导出注册表路径影响。后续计划已恢复，包含包外生成和 E2E，集成收敛后由公共系统会话重跑。这里的吞吐和 RSS 不能直接作为部署槽位或业务配额。

实现参考 [Rust CSV Reader](https://docs.rs/csv/latest/csv/struct.Reader.html)、[csv-core Reader](https://docs.rs/csv-core/latest/csv_core/struct.Reader.html)、[WebAssembly JS 接口](https://webassembly.github.io/spec/js-api/)、[Node Worker Threads](https://nodejs.org/api/worker_threads.html) 与 [Streams](https://nodejs.org/api/stream.html#buffering)。已核对本机 csv 1.4.0、csv-core 0.1.13 的读写源码，以及 Node 的 [Worker](https://github.com/nodejs/node/blob/main/lib/internal/worker.js)、[Readable](https://github.com/nodejs/node/blob/main/lib/internal/streams/readable.js) 和 V8 的 [WASM 实现](https://github.com/v8/v8/blob/main/src/wasm/wasm-js.cc)。

## 历史整表实验（存档）

以下是旧方案的记录，仅用于解释历史数据。实验使用 Apple M3、macOS ARM64、Node 26.15.1、rustc 1.92.0。Rust 依赖由 [Cargo.lock](experiment/Cargo.lock) 锁定。已有仓库依赖中 csv-parse 为 7.0.3，csv-stringify 为 6.9.0。

### 复现旧样本

旧结果对应提交 `124e67c3a58931f69fab38c73604dfc9507e8635`。在单独的该提交工作树中准备旧依赖，指定其根目录为 `CSV_HISTORY_ROOT`，再从当前仓库根目录执行。历史适配器未指定该变量时直接停止。

```sh
export CSV_HISTORY_ROOT=/path/to/old-checkout
cd libs/csv/experiment
sh build.sh
node bench.mjs > target/replay.jsonl
```

[实验脚本](experiment/bench.mjs) 为每种实现与数据规模单独启动一个 Node 进程。每个操作先校验结果，再预热两轮，串行测七轮取中位数。每轮计时前强制 GC，计时包含调用和结果转换，排除启动、初始化、造数、校验、数据库和存储。原始样本见 [results.jsonl](experiment/results.jsonl)。

- Node 直接调用项目的 parseSpreadsheetBuffer 和 buildUtf8BomCsv。
- NAPI 直接传 Buffer，返回嵌套 JS 数组，写入时传嵌套字符串数组。
- WASM 使用原生 WebAssembly API，拷入线性内存，整表通过 UTF-8 JSON 交换，导出复制为独立 Buffer。
- NAPI JSON 使用与 WASM 相同的 [Rust 核心](experiment/src/lib.rs) 和 JSON 编解码，控制数据表示差异。统计时两条 NAPI 路线执行相同代码。
- 读取返回表头、全部字符串和物理行号。写入从已有字符串表生成带 BOM 的 CSV。统计在同一次调用中解析全部行并求启用记录的编号和，只返回数值。Rust 仍在内部构建整表，统计不代表流式性能。
- 每表八列，包含中文、表情、逗号、引号、字段内 CRLF、空字段和公式前缀。长文本组每行另加 2100 个汉字。统一用解析器的 5 万行上限，实际用户导入限 2000 行，导出限 5000 行。长文本和 5 万行均为压力样本。

### 旧实验实测中位数

单位为毫秒，每格依次是读取、写入和统计。

| 样本                |                    Node |                  NAPI |                  WASM |             NAPI JSON |
| ------------------- | ----------------------: | --------------------: | --------------------: | --------------------: |
| 2000 行，155067 B   |      6.25 / 8.45 / 6.09 |    2.44 / 1.75 / 0.88 |    1.58 / 1.43 / 0.89 |    1.52 / 1.33 / 0.90 |
| 5000 行，390903 B   |   15.34 / 10.34 / 14.19 |    6.12 / 4.11 / 2.16 |    3.96 / 3.46 / 2.28 |    3.77 / 3.31 / 2.11 |
| 50000 行，4008456 B | 138.26 / 75.36 / 138.44 | 60.99 / 40.90 / 21.78 | 37.53 / 34.62 / 21.63 | 38.12 / 32.14 / 21.31 |
| 2000 行，12755067 B | 331.75 / 21.58 / 301.12 | 41.83 / 13.94 / 22.26 | 44.23 / 20.87 / 31.64 | 36.17 / 19.16 / 22.71 |

### 当时的选型结论

短文本读写时，WASM 与 NAPI JSON 的结果接近。直接跨 NAPI 转换嵌套数组耗时更长。长文本写入和统计时 NAPI 直接绑定占优。只看调用次数无法预测性能，需同时看字节量和 JS 值的构造方式。当前规模的短文本导入只节省约 5 ms，建议保留线上实现，若要推进 Rust 试点优先评估 NAPI 批量读取与直接写入。

全部正常样本均已对照 Node 校验整表、物理行号、导出字节和统计值。小样本额外覆盖短行补齐、NUL、字段内换行，这三项一致。以下两项存在差异。

- `a,b\r\n\r\n1,2` 中 Rust 跳过空行，影响行号和行数。
- `a,b\n"bad,2` 中 Rust 接受未闭合引号，Node 拒绝。

实验只处理受控字符串样本。未覆盖生产入口的全部检查、类型和错误映射。两种 Rust 入口均同步执行，取消和冷启动仍待验证。并发、事件循环延迟和峰值内存见[负载实验](load.md)。暂不可直接替换生产逻辑。
