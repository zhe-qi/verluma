# @verluma/excelize

仅供 API 表格适配层使用。先安装 Go 1.27.5，运行 `pnpm --filter @verluma/excelize build`，再运行 `pnpm test libs/excelize/src`。生产设置绝对路径 `EXCELIZE_BIN_PATH`。开发和测试可使用工作区内的本机构建。每次调用启动一个受限进程，进程不接收业务路径、数据库或对象存储配置。

## 标准流协议 v1

参数依次为操作（`inspect`、`read`、`write`）和 `1`。帧头为小端 u32（计入类型，不计入这四字节）、u8 类型，随后为载荷。控制帧为 UTF-8 JSON，空帧仅含类型。标准错误不转发。握手、错误帧上限 64 KiB，其他帧上限由握手指定，最多 64 MiB。

1. Node 发送 1 HELLO，字段为 version、op、limits、batch，读取时另有 sheets、values。limits 仅包括 maxInputBytes、maxOutputBytes、maxUnzipBytes、maxTempBytes、maxRows、maxColumns、maxCells、maxFrameBytes 和 maxSheets。batch.rows 限制批行数，batch.bytes 统计各行的编码长度，单行可独占一批。Go 以 2 READY 回显 version、op 和 limits。
2. 读取或检查时，Node 发送若干 3 FILE 原始文件分块，然后发送空帧 4 END。检查返回 5 INFO，字段为 sheets，各工作表有 index、name、visible 和 dimension。读取按指定顺序返回 6 ROWS，Node 每次请求下一批时发送空帧 7 ACK。
3. 写入时，Node 发送 8 SHEET（name、columns，每列包含 header 和 width），若干 6 ROWS，空帧 9 SHEET_END。每帧等 Go 确认 7 ACK 后再继续。最后一表结束后 Node 发送 4 END，Go 返回若干 3 FILE。
4. 6 ROWS 依次为工作簿内工作表索引（从 0 起）、表名字节数、UTF-8 表名、全局批序号（从 1 起）、行数，每行是物理行号（从 1 起，写入时表头占首行）、列数和各格文本。每格为字节数和 UTF-8 文本。所有整数均为小端 u32。
5. Go 发送 10 DONE（bytes 为读入或写出文件的字节数）。Node 关闭输入并检查无尾随数据、退出码为零后才可提交暂存结果。发生错误时 Go 发送 11 ERROR（稳定 code 和可选的 sheetIndex、row、column）并退出。

## 预算与流控

`maxRows` 是每表物理行上限，包含表头，`maxCells` 是跨表累计值。输出使用 ZIP32 并对未压缩内容累计检查 `maxUnzipBytes`。Excelize 流式 XML 达到 16 MiB 可能转入磁盘，写入端按转义后长度保守预留，空间不足会提前失败。部署方还需设置进程所在容器的内存与临时卷硬限制。

默认按固定目标分批。显式传入 `batch.adaptive = { minBytes, cooldownMs }` 时，初始及最大目标为 `batch.bytes`。长时间等待后目标减半，连续三批快速消费才增长，每次调整至少间隔一个冷却期。读取时握手携带 `batch.adaptive: true`，此时 Node 的 ACK 载荷为下一批的目标字节数（小端 u32），不能超过握手上限。

源和输出接收端都应响应取消信号。源被中断时会调用其迭代器的 `return()`，不依赖该调用完成来终止子进程。读取不需要后续批次时应退出循环或主动调用 `return()`，无需等待超时。
