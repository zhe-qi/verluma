# @verluma/excelize

仅供 API 表格适配层使用。先安装 Go 1.27.5，运行 `pnpm --filter @verluma/excelize build`，再运行 `pnpm test libs/excelize/src`。生产设置绝对路径 `EXCELIZE_BIN_PATH`。开发和测试可使用工作区内的本机构建。每次调用启动一个受限进程，进程不接收业务路径、数据库或对象存储配置。

## 标准流协议 v3

参数依次为操作（`check`、`inspect`、`read`、`structured`、`write`）和 `3`。API、Worker 和可执行文件须配套升级。双方检查参数与握手版本，拒绝不支持完整预检或结构化行的 v1、v2 程序。帧头为小端 u32（计入类型，不计入这四字节）、u8 类型，随后为载荷。控制帧为 UTF-8 JSON，空帧仅含类型。标准错误不转发。握手、错误帧上限 64 KiB，其他帧上限由握手指定，最多 64 MiB。

1. Node 发送 1 HELLO，字段为 version、op、limits、batch，读取时另有 sheets、values。limits 仅包括 maxInputBytes、maxOutputBytes、maxUnzipBytes、maxTempBytes、maxRows、maxColumns、maxCells、maxFrameBytes 和 maxSheets。batch.rows 限制批行数，batch.bytes 统计各行的编码长度，单行可独占一批。Go 以 2 READY 回显 version、op 和 limits。
2. 读取或检查时，Node 发送若干 3 FILE 原始文件分块，然后发送空帧 4 END。检查返回 5 INFO，字段为 sheets，各工作表有 index、name、visible 和 dimension。读取按指定顺序返回 6 ROWS，Node 每次请求下一批时发送空帧 7 ACK。
3. 写入时，Node 发送 8 SHEET（name、columns、sampleRows，每列包含 header 和可选 width），按需发送 12 SAMPLE，再发送若干 6 ROWS 和空帧 9 SHEET_END。每帧等 Go 确认 7 ACK 后再继续。最后一表结束后 Node 发送 4 END，Go 返回若干 3 FILE。
4. 普通读写的 6 ROWS 依次为工作簿内工作表索引（从 0 起）、表名字节数、UTF-8 表名、全局批序号（从 1 起）、行数，每行是物理行号（从 1 起，写入时表头占首行）、列数和各格文本。每格为字节数和 UTF-8 文本。所有整数均为小端 u32。
5. Go 发送 10 DONE（bytes 为读入或写出文件的字节数）。Node 关闭输入并检查无尾随数据、退出码为零后才可提交暂存结果。发生错误时 Go 发送 11 ERROR（稳定 code 和可选的 reason、sheetIndex、row、column）并退出。

12 SAMPLE 与 6 ROWS 共用编码、递增的批序号、字节上限与逐批 ACK。两者各自从物理行 2 开始。省略 `width` 时，Go 按表头和样本显示宽度的最大值加 2，限制在 12～48，在写表头前设置。数组取前 100 行，其他来源只用表头。样本从原数组重放一次，只保留各列最大值，不写临时文件，不重复计费。显式列宽原样保留。

## 版本检查与结构化读取

`checkExcelize(signal)` 调用 `check`，READY 后直接返回 bytes 为 0 的 DONE，不收发文件。部署检查还用合成工作簿执行普通读写、检查和结构化读取。

`readStructuredRows` 调用 `structured`。预检与 Excelize 行迭代共用同一快照。每张表先发 5 INFO，包含 index、name、visible、width、sheetCount、rowCount、date1904、reviewRequired 和 merges（起列、起行、末列、末行，均从 1 起）。隐藏表与空表可以没有行帧。6 ROWS 为全局小端 u32 批序号及 UTF-8 JSON 行数组。行有物理行号 line、visible 和稀疏 cells，单元格有物理列号 column、visible、formula、type、formatId、format 和 value。type 使用 OOXML 类型，错误为 e，未指定时为 n。format 为自定义代码，内置格式按编号识别。公式与数组缓存、错误、隐藏行列及合并从属格不传值。每批等待空 ACK，所有 INFO 和 ROWS 载荷累计受 maxOutputBytes 限制。

结构化操作另外限制单部件 24 MiB、解压比 250 倍（不足 1 MiB 按 1 MiB 放行）、XML 90 万节点和 96 层、单元格及合并和公式覆盖合计 25 万格，并在展开前核对共享字符串引用的字节数。拒绝宏、嵌入对象、外链工作簿和可能改变数字显示的差异格式。普通读写仍使用原有配额与值模式。

知识库按实际表宽写制表符分隔的记录，换行、引号和制表符按 CSV 规则转义。保留常规数值的原始十进制和文本编号，百分比按十进制乘 100，日期按工作簿的 1900 或 1904 系统转换，时间按毫秒半偶舍入。隐藏格式与不确定分支不输出，复杂数字格式只保留可见的底层值并要求复核。存在跳过的隐藏数据、公式或错误时整份资料须复核，不参与确定性统计。

## 输入预检

`read`、`inspect` 和 `structured` 都先将输入复制到私有目录，在 `OpenFile` 前流式预检。单卷 ZIP 或 ZIP64 最多 1024 项，中央目录最多 8 MiB。检查本地头、描述符与记录区间，校验实际解压量、CRC 和压缩流结尾。XML 禁止 DTD，检查文档结构、命名空间、属性及实体。单个开始标签最多 1 MiB、属性最多 16384 个，嵌套最多 1024 层。

工作表按 XML 根元素识别，同时验证关系目标和共享字符串实际索引。声明范围和实际坐标共同决定每张表的矩形，所有表连同表头累计，包括未选择和隐藏的表。API 单独计算首表的非空数据行配额。预检失败只传固定原因码和数字位置，中文提示由 API 映射。磁盘、进程和协议故障仍按内部错误处理。

## 预算与流控

`maxRows` 是每表物理行上限，包含表头，`maxCells` 是跨表累计值。输出使用 ZIP32 并对未压缩内容累计检查 `maxUnzipBytes`。Excelize 流式 XML 达到 16 MiB 可能转入磁盘，写入端按转义后长度保守预留，空间不足会提前失败。部署方还需设置进程所在容器的内存与临时卷硬限制。

默认按固定目标分批。显式传入 `batch.adaptive = { minBytes, cooldownMs }` 时，初始及最大目标为 `batch.bytes`。长时间等待后目标减半，连续三批快速消费才增长，每次调整至少间隔一个冷却期。读取时握手携带 `batch.adaptive: true`，此时 Node 的 ACK 载荷为下一批的目标字节数（小端 u32），不能超过握手上限。

源和输出接收端都应响应取消信号。源被中断时会调用其迭代器的 `return()`，不依赖该调用完成来终止子进程。读取不需要后续批次时应退出循环或主动调用 `return()`，无需等待超时。
