# CSV 内部协议 v3

公开签名见 src/types.ts，入口 createCsvPool(options: CsvPoolOptions): Promise<CsvPool>。消息见 src/protocol.ts。workerData 为 { module: WebAssembly.Module }。每任务独占实例，结束后执行 abort、清零全部线性内存并丢弃实例，异常或取消直接销毁线程。无输入时也须 finish。每次 push 保留当前单块，随后的 pull 驱动 WASM，先由 Worker 消耗当前块，耗尽后下次 pull 回 need。finish 收到 ack 后反复 pull 直到 done。每次只允许一条在途请求。写入 push 传已转换的原值字符串批，Worker 编码成帧，Rust 负责唯一一次中和和实际输出计量。首帧只有表头，ordinal=0，接下来数据从 1 起。

写入请求 `push` 必须携带 `fields`、`ordinal` 和 `frameLength`。最后一项为主线程组批时计算的完整二进制输入帧字节数，不含 CSV 转义及中和。Worker 限定申请大小，向线性内存直接编码，检查字段边界、实际写入长度及整帧长度。帧长缺失、非法、截断或多余均按 `PROTOCOL_ERROR` 终止，不向 Rust 提交部分帧。读请求仍只携带原始字节。主程序、Worker 和 WASM 必须同版交付。

WASM 无导入，生产目标启用 SIMD128，导出 memory（最大 2048 页）、以下函数，允许 __data_end 和 __heap_base。参数和返回均为 u32（JS 取无符号），abort 返回 void。

- version() = 3
- start(mode, maxBytes, maxRows, maxColumns, maxCells, maxRecordBytes, maxFieldBytes, maxInFlightBytes, batchRows) 返回 0 或错误状态。mode 0 普通读、1 写、2 带原件定位读取，省略 maxRows 传 0xffffffff。
- reserve(len) 返回输入缓冲区地址，失败 0。每次只写入一个新块，len > 0，可能增长内存，须重取视图。
- push(offset, len, target, rows) 处理该输入缓冲区 offset 起的 len 字节，返回状态。读可只消耗部分，下次按 consumed() 推进，写入一次消耗完整帧，输出一个块。写入端主线程按帧长和最坏转义后长度限批，单条可超目标，保证有效批在硬上限内。push 不以空输入模拟 EOF。
- finish(target, rows) 反复调用至结束。abort() 丢弃上下文。
- consumed(), output(), length(), ordinal(), line(), column() 返回本次消耗、输出地址、输出长度、首记录序号、错误物理行及列（未知 0）。
- 状态 0 需要输入（push 须耗尽），1 表头，2 数据，3 完成（仅 finish），4 CSV 字节，错误 100 + src/types.ts reasons 的零基下标。当下一条完整记录超出当前批目标时，保留其终止符的消费额度，下次 push 先发暂存行并确认该字节，防止块尾记录等待上游新数据。读输出帧或写输入帧使用小端 u32。先写记录数，每条写物理起始行（写入传 0）和列数，每个字段写字节长度及 UTF-8 原文。有效长度为 `4 + 8 × 记录数 + 4 × 字段数 + 文本字节数`，首条序号在外层。任何改变内存的调用后重取视图。禁止异常原文。

模式 2 由读请求的 `sourcePositions: true` 启用。每条记录的所有字段之后再追加三个小端 u32，分别是末物理行号、原件起始字节和结束字节。行号从 1 起、两端包含；字节从 0 起、左闭右开，包含起始 BOM，不含记录终止符。CRLF、单独 CR、LF 各计一行。表头及数据行使用相同布局。此模式下首行为空按空表头拒绝，后续空行以单个空字段输出，计入行数和单元格预算。模式 0 仍忽略空行。

所有限额正 u32，maxColumns ≤ 65536，batch.maxRows ≤ 65536，maxInFlightBytes ≤ 8 MiB，至少 maxRecordBytes + 12 + 4 * maxColumns，模式 2 另加 12 字节。target 和 adaptive 上限 ≤ maxInFlightBytes。maxCells 含表头，maxRows 不含。maxRecordBytes 按 CSV 实际字节（含引号、逗号和字段内换行，不含 BOM 和记录终止符），maxFieldBytes 按解引号后的 UTF-8（写时含中和前缀）。总字节含 BOM 和终止符。全空表头指所有字段长度为零，判重使用原值。首字段以 U+FEFF 开头时写入加引号，避免重复 BOM。单条超目标独发。非法帧、状态、版本统一 PROTOCOL_ERROR。
