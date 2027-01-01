# 上下文引擎

单租户可选模块。管理台入口为 `/context-engine`。分配 `context:read` 可检索和打开引用，分配 `context:write` 可在管理范围内创建文档、提交修订、停用或恢复文档和撤销修订。首次创建集合时初始化默认空间。**新集合默认全员可读**，具有读取权限的用户均能检索其中发布的文档。已有集合和文档可分别限定角色或部门，读取须同时符合两级受众。目录和版本历史列出可管理的文档。设置阅读范围还须持有 `context:share` 与 `context:write`。集合和文档的管理范围取两项权限交集，变更整个集合还须覆盖其全部文档。发布敏感材料前先限制受众。新集合与文档按内部资料处理，默认仅本地使用。

## 初始化数据库

1. 按仓库现有步骤准备普通业务账号 `verluma_app` 及其业务表授权。仅迁移任务使用 `DATABASE_MIGRATE_URL` 执行 `pnpm --filter @verluma/db db:migrate`。已有库按账本追加，派生工程从选定模块生成基线。首次迁移会收回模块对象的默认授权。个人库的 push 过滤采纳表，创建、升级和恢复模块须执行迁移。
2. 由数据库管理员在同一个库准备独立账号。下面是合并进程的示例，登录认证由部署环境单独配置。角色名使用最多 63 个字符的英文标识符，避开 `none`。不要给普通业务账号授予角色切换能力。

```sql
CREATE ROLE ctx_reader NOLOGIN;
CREATE ROLE ctx_source NOLOGIN;
CREATE ROLE ctx_intake NOLOGIN;
CREATE ROLE ctx_revoker NOLOGIN;
CREATE ROLE ctx_worker NOLOGIN;
CREATE ROLE ctx_publisher NOLOGIN;
CREATE ROLE context_runtime LOGIN NOINHERIT;
GRANT CONNECT ON DATABASE verluma TO context_runtime;
GRANT USAGE ON SCHEMA public TO ctx_reader, ctx_source, ctx_intake,
  ctx_revoker, ctx_worker, ctx_publisher;
GRANT verluma_app, ctx_reader, ctx_source, ctx_intake, ctx_revoker, ctx_worker,
  ctx_publisher TO context_runtime WITH INHERIT FALSE, SET TRUE;
```

3. 保存角色映射文件。首次绑定必须显式传入 `previous: null`。登录账号 `context_runtime` 只负责在事务中切换角色，不加入映射。

```json
{
  "previous": null,
  "next": {
    "app": "verluma_app",
    "reader": "ctx_reader",
    "source": "ctx_source",
    "intake": "ctx_intake",
    "revoker": "ctx_revoker",
    "worker": "ctx_worker",
    "publisher": "ctx_publisher"
  }
}
```

4. 在迁移环境用对象所有者连接运行 `pnpm --filter @verluma/db db:context:bind /absolute/path/roles.json`。绑定成功后保存完整的 `next`。换绑时把它原样放入 `previous`，同时提供新的完整 `next`，在撤权完成前保留旧角色。绑定事务只处理映射内的对象授权。更换登录账号还须由管理员撤回旧成员关系、停止旧连接并轮换凭据。
5. API 和 Worker 仅使用普通 `DATABASE_URL` 和专用 `CONTEXT_DATABASE_URL`，后者指向同库的 `context_runtime`。把 `next` 对象序列化为 `CONTEXT_DATABASE_ROLES`。两项均未配置时关闭读写和队列消费，缺一项会阻止启动。运行进程禁止使用迁移账号。使用真实 Hatchet，确保 API 与 Worker 连接同一租户及命名空间。

分离进程时宜分别创建两个 NOINHERIT 登录账号，只授予各自的 SET 成员关系，运行时只传对应子集。两端均需 `app`、`source`，API 还需 `reader`、`intake`、`revoker`，Worker 还需 `worker`、`publisher`。数据库绑定工具始终接收完整映射。不要向终端用户发放这些数据库凭据。

## 从旧版升级

- 先在隔离库备份并验证恢复，排空或停止旧 Worker，再更新迁移、角色绑定和 API。新旧 Worker 不应同时处理同一批任务。对已绑定的部署，使用原来的完整角色映射作为 `previous`，新的完整映射作为 `next`，角色名不变时两者相同。重新绑定以获得新增列的精确权限。API 和 Worker 启动时检查同库、不同登录账号、角色成员关系和列授权。
- 新建库在初始迁移中校验原件与映射。沿用旧增量迁移且约束仍为 `NOT VALID` 的库，新增或更新的数据仍受约束。仅在这种情况下，由数据库管理员在维护窗口核对旧行和锁等待后执行 `ALTER TABLE public.context_revisions VALIDATE CONSTRAINT context_revisions_source_check;`。旧的纯文本行允许两列均为空。发布时点、阅读策略变更序号和原件映射需随库一并备份。
- 旧 `document-v1`、`section-v1` 仍按原算法构建和定位。旧 `section-v1` 需人工复核，重新提交原文才能切换到新版切分。旧 `structure-v1` 和 `structure-v2` 文件构建只读复核。新版不会把尚在队列中的旧尝试直接提升为当前版本。两个旧阶段即使都已完成，发布仍可能未生效，应同时查看当前指针和回执。队列中的 `structure-v3` 仍按原算法和指纹完成，已发布的旧构建保持不变。用新请求键主动重建可用的原修订，采用 `structure-v4`。旧映射不足，或 PDF、Word 仍用 v1、v2 解析器时，重新提交原件生成新修订，不要直接更新映射或把旧解析结果标为新版。
- 回退文档时从版本历史选择仍有效、未撤销的原修订，核对最新构建号后重新构建。使用新的发布序号并保留历史。并发发布或修改受众出现冲突时先刷新。部署回退需保留支持新构建的读取端，或在维护窗口使用已验证的整库和程序备份。

## 文件接入

- 不安装 Python 可直接传 UTF-8 TXT、Markdown、CSV。目录只展示实际就绪的格式。单份原件和解析后正文分别最多 16 MiB。小于等于 700 KiB 可直接传输，大文件用 512 KiB 分片和原件 SHA-256 封口。Redis 按会话暂存 600 秒，每账号每个 10 分钟窗口最多写入 128 片。分片含原始内容，须像原件一样限制读取、持久化与备份。回执丢失时先按原请求键重试封口。只有明确收到分片不可用才重新暂存。
- 可选的本机进程处理 PDF、PNG、JPEG、DOCX、XLSX、PPTX。按以下方式在仓库根目录安装，镜像部署时将解释器、依赖与脚本一起放入 API 环境，替换绝对路径。默认镜像不含该 Python 环境。

```sh
base="$PWD/apps/api/src/infra/context-engine"
venv="$PWD/.cache/context-parser/venv"
uv venv --python 3.12 "$venv"
uv pip sync --python "$venv/bin/python" --require-hashes --only-binary :all: "$base/requirements.lock"
"$venv/bin/python" -I -B "$base/parser.py" --check </dev/null
```

```sh
export CONTEXT_PARSER='{"python":"/opt/parser/bin/python","script":"/opt/parser/parser.py","timeoutMs":60000}'
```

- 启动自检加载解析依赖和本地 OCR 权重。配置存在但缺脚本、依赖或权重会阻止 API 启动。Worker 只核对入库原件、解析正文和位置映射并构建索引，不重复调用 OCR。API 每个解析器实例并发上限为 1，单次超时可配至 120 秒。部署时隔离不可信文件处理进程，限制文件系统、网络出口、内存和 CPU。现有资源限额不能替代操作系统沙箱。
- 原件和正文摘要分开记录。引用支持从 1 起算的页、段落、单元格、幻灯片及左上角为原点的归一化区域。字节半开区间对应实际解析正文。扫描、混排、遗漏风险和识别置信度都须对照原件核验。待复核内容仍可定位，不用于自动确认、计算或送模摘录。授权阅读接口不返回原始二进制。

## 提交和读取

- 创建后保存文档 ID。提交时同一文档、操作者和请求键只受理一次。网络中断时沿用原键和原内容，修改标题或正文须用新键。修订、构建、Outbox 与审计共用一次数据库事务，提交后才通知队列。
- 受理成功后返回修订 ID、构建 ID 和发布序号。构建阶段复核提交者权限，核对完整片段与映射回执后才能切换当前版本。暂时性错误最多重试三次，每次间隔 61 秒。排障时按构建 ID 查阶段与投递状态，修复永久失败原因后用新键提交。撤销立即影响后续读取，旧引用不会跳到新版。
- 新提交的直接输入正文走本机 Markdown 解析和 `structure-v4` 切分，保留整篇原文和 UTF-8 字节定位，正文上限 32768 个 UTF-16 码元。检索结合中文词、相邻双字和完整标识符。带分隔符的路径、参数和错误码区分大小写。先按授权范围和有效版本预选至多 96 个片段，再按词频、标题与短语匹配返回至多 16 个片段。请求内固定业务时点，按完整键批量复读，遇到换版最多补检一轮。每轮重新核对会话、角色、受众、采纳和当前发布。
- 长 TXT 和 Markdown 章节按完整记录、段落和清单分配父证据。表格、围栏、长句和折行保留结构边界。过短、过长或条件分散时回退到保守切分。子块仅用于检索，交付仍使用完整父证据和适用范围。
- 兼容入口 `utf8-v1` 按问题和条目 JSON 的 UTF-8 字节计量，最多 131072。预算不足时不做字符截断。仅提供本地文档依据，`explainExport` 的本人导出权限返回 `notChecked`，不代替实际业务授权。部分候选放不下时另报 `remainingDocuments` 预算缺口。

## 任务核验与替换

- 管理台可选择定位、多跳、汇总、枚举、统计、诊断、导出解释、任务恢复。`assess` 接收版本 2 的问题、可见集合、补充方面、可选的业务有效时刻和获知时刻，以及字节、词元、时间和费用限制。读历史也按当前身份、受众、启停和撤销状态核权。`readEvidence` 接收本轮的不透明引用，不能用修订号跨主体复用。
- 查看每个需求的核验状态、证据编号、未覆盖条件与下一步。定位成功只说明找到了对应原文。配套段落会标为背景，相关段落不直接证明业务陈述。明确冲突、缺口或待核验时，保留可读依据并阻断依赖步骤。诊断、权限、回执和写入结果仍须业务服务核实。
- v2 优先为不同需求和冲突原文留出空间。重复正文及近似片段降权，冲突双方无法同时交付时保留冲突和预算缺口。普通查询无命中时仅在剩余轮次、时间和候选额度内本地补查，背景材料不能单独证明结论。查询与业务规则版本参与代次校验。
- 汇总、枚举、统计固定本次可见清单。续查进度绑定会话、查询、条件和发布代次，有效 600 秒，重新读取累计原文，最多 1024 个证据单元。单批预算无法容纳累计资料时请缩小集合或增加预算。结构化模式只接受可核验的 CSV 和工作表。列和筛选值按原串精确匹配，枚举可逐行或按值去重并保留所有位置。计算返回明细、分母、单位和按指定小数位的半偶舍入。缺表头、单位冲突或清单不完整时不输出结果。未明确结构化条件的自然语言枚举仅供核对。
- 内部调用方可通过 [ports.ts](ports.ts) 提供 `ContextBackend`。来源模式自行维护索引、校验可见性，返回本次快照的原生键。整引擎模式提交与同一任务、时点和版本绑定的证据包。两者均需支持权威回读和代次检查。宿主在交付前重核登录和读取权限，统计或枚举重算明细。独立系统故障不会静默切换库。`ContextAssembly` 可替换排序与词元计算，`ContextModels` 仅允许符合外发授权的目标。详见 [独立来源与查询测试](service.test.ts)。

### 业务提交前复核

1. 在写事务外调用 [StepContextProvider.check](../../shared/context-provider.ts)。由业务层确定查询、必须同时定位的主题和剩余执行时间。明确否定返回 `refuted`，分歧返回 `conflict`。核对通过时只向本人交付当轮引用，服务端把目标版本和查询绑定到 `generation` 与 `proof`，禁止持久化引用或原文。
2. 确认和提交登记时，在事务外用 [CreationReview.validate](../../shared/creation-binding.ts) 的 `lock: false` 复核原凭据。内置实现只重查身份、受众、当前发布清单、规则版本与时间边界。资料变更后重新检索并请用户重新核对。独立来源只提供只读核验，若需把资料设为强制前提，适配器还须提供与业务事务一致的复核能力。
3. [首次写入](../../shared/creation-receipt.ts)使用同库专用连接和普通应用角色。会话、审计、幂等服务均在此连接重新装配。写入前用 `lock: true` 在保存点内锁定默认空间并核对清单，恢复应用角色后才能执行业务写入。锁冲突或凭据失效时暂停，已有成功回执可单独查账。普通人工保存无需资料凭据。

内置[原文判定](logic.ts)要求正文给出明确关系。例如“配送进度的字典类型编码为 shipment_step”“公告草稿保存前请核实受众”可交给本人复核。仅命中标题、词语共现、列表数量或待批提案均不足。新增业务时用真实资料和反例补齐判定测试，变更判定规则时同步更新 [stepGeneration](service.ts) 的版本，确保旧凭据失效。

所有影响可见清单的写入口都须沿用现有空间共享锁，直到发布、启停、撤销或受众变更事务结束。新增直写脚本或适配器也须遵守这一约定。强制前提的首次提交会短暂独占默认空间行，避免在锁内检索或外发。用 [双连接回归测试](service.test.ts) 核对锁竞争、连接身份与回滚。

## 持久检索与当次云授权

默认只在本地检索。主线使用 PostgreSQL 词项投影、Tantivy 磁盘索引和硅基流动的 Qwen3 模型。先按下方说明安装 Tantivy，创建独占目录并核对 pgvector。API 和 Worker 使用相同的向量空间及计费配置，通过密钥管理注入 `CONTEXT_SILICONFLOW_KEY`。示例金额是该平台的累计上限，部署前须重新核对单价、实际可用额及允许外发的范围。

```sh
export CONTEXT_RETRIEVAL='{"tantivy":"/app/bin/context-search","indexDirectory":"/var/lib/verluma/search","timeoutMs":12000,"assembly":"layered","vectors":{"provider":"siliconflow","revision":"v1","mode":"auto","batchSize":16}}'
export CONTEXT_SILICONFLOW='{"ledger":"/var/lib/verluma/context-calls.sqlite","ceilingCny":"5","timeoutMs":25000}'
```

- 发布同时写入词项。集合与文档均为 `public`，各自的 `egress_policy_id` 均允许检索（`siliconflow-retrieval-v1` 或 `qwen-deepseek-text-v1`），且原件无需人工复核时，Worker 才可在发布后将获准的正文分批送至 `Qwen/Qwen3-Embedding-8B`。模型输出为 1024 维，在当前工作区及空间内按内容摘要复用。补建沿用当前构建标识重送 `context-engine.build`，更换模型版本另设 `revision`。先核对构建检查中的未完成块、失败与待核账批次，再决定是否重送。
- 管理台“使用云检索”只授权本次原问向量化。API 调用 `assess` 时传 `cloudRetrieval: 'qwen'` 和正数金额字符串 `budget.maxCostCny`。选 `'qwen-rerank'` 另允许 `Qwen/Qwen3-Reranker-8B` 处理获准候选，逐字摘录由 `generate` 单独控制。精排池通常为 8 条，多对象或分数接近时可扩至 16 或 12 条。融合分数不作为缩池依据。根据剩余费用、输入字节和词元额度限制批次，少于两条时跳过，保留原排名。后续补查留在本地。历史、续查、汇总、枚举和统计不接受云检索。普通核验不沿用上次授权。
- 云检索缺配置、权限或预算时检查缺口和降级记录，不自动改用 BGE。`indexDirectory` 不能与 `resident` 或 `dense` 混用。硅基流动向量空间不能搭配本机 `reranker`。词法、磁盘和向量通路分别报告候选数。`warmed` 是当轮新装入 Tantivy 的块数。已派发批次可能尚未结算，收到过期或中断响应时应先核账。

## 可选外发摘录

默认无外发。启用前核对适用法域、价格、模型标识、缓存和保留期限，单独通过密钥管理提供 `CONTEXT_EXTRACTOR_KEY`。不要把密钥放入 JSON、项目文件或浏览器。配置示例只用于单机共享持久账本。

```sh
export CONTEXT_EXTRACTOR='{"ledger":"/var/lib/verluma/context-calls.sqlite","ceilingCny":"5","timeoutMs":15000}'
```

只有已批准的集合及文档均属 `public` 且两级 `egress_policy_id` 各自为 `deepseek-extract-text-v1` 或 `qwen-deepseek-text-v1` 时，才允许向 [适配器](../../infra/context-engine/models.ts) 指定的 DeepSeek 目标送审。由企业数据管理流程明确维护这两级标记。管理台更改受众不会开启外发。每次使用均须单独确认并限定费用。只有可核实的整段原文能进入摘录，失败时最多修复一次，仍无法核对则保留本地结果和降级说明。不能用生成结果替代原文。

账本目录须可写且仅允许服务账号访问，同机多个进程使用同一持久文件。每次出站前先预留保守上限，若余额、请求限额或可用预算不足则保留本地能力。未知用量继续占用预留，先依据供应方账单核实，禁止删除账本恢复额度。多机部署须为 [CallBudget](../../infra/context-engine/models.ts) 接入共享事务存储，否则保持外发关闭。

## 分词与助手引用

含此模块的 API 镜像在构建阶段将 jieba-rs 编译为 WASM。运行时只需 Node.js。源码运行时没有配置 `CONTEXT_SEGMENTER_WASM` 就使用 Node.js 的 ICU 中文分词。要复现镜像策略，在仓库根目录用 Rust 1.92、支持 wasm32 的 Clang 与 llvm-ar 构建，然后把生成文件的绝对路径传给 API。

```sh
rustup target add wasm32-unknown-unknown
cargo build --locked --release --target wasm32-unknown-unknown \
  --manifest-path apps/api/src/infra/context-engine/Cargo.toml --target-dir .cache/context-engine/rust
export CONTEXT_SEGMENTER_WASM="$PWD/.cache/context-engine/rust/wasm32-unknown-unknown/release/context_segmenter.wasm"
```

只使用可信的本地构建产物。已配置但加载或自检失败会中止启用模块的 API 启动。独立 Worker 不加载词典。更换分词器不需重建索引，可能改变排名。宽事件的 `contextPolicy` 可区分 `jieba-v2` 与 `icu-v2`。已建词项投影的组在 PostgreSQL 先筛选候选键再回读正文。旧组缺投影时仍需扫描相应片段，升级后应补建。

独立检索不需要 AI。两者同时安装并具备 `ai:use` 和 `context:read` 时，助手可调用只读工具 `queryDocuments`。Harness 按问题和剩余预算选择定位、分项补查或本地分批清点。汇总、枚举和统计须核对同一代次的完整清单。涉及个人资格、导出进度或任务恢复时，另向业务服务实时查询。文档不能授权或证明执行成功。点击引用会重新核权并定位到原修订。受众变化、换版、撤销或复读失败后清除摘录。再次进入会话须重新查询。

模型只获得状态、未核验标记和下一步提示，文档正文、标题和引用不会作为工具结果送给模型。原始提问仍遵循助手自身的模型和会话配置。相似句中的期限或许可方向不一致会提示可能冲突。词面匹配无法判定复杂例外或个人资格。证据不足时请补充制度名、操作阶段或准确错误码。

## 可选本机检索配置

默认保留 PostgreSQL 词法检索。兼容入口按排名填充，v2 在交付时另做需求覆盖和多样性排序。可在 API 环境通过 `CONTEXT_RETRIEVAL` 指定一个严格的 JSON 对象。以下为兼容旧版的小集合内存方案，独立 Worker 不启动这些评分进程。启用持久化时使用上方的磁盘和向量配置。

```json
{
  "tantivy": "/opt/verluma/bin/context-search",
  "reranker": {
    "python": "/opt/verluma/venv/bin/python",
    "script": "/opt/verluma/models.py",
    "models": "/opt/verluma/models"
  },
  "timeoutMs": 6000,
  "assembly": "layered",
  "traceDecisions": false
}
```

- `tantivy` 指向下方构建的本机程序。未设置 `indexDirectory` 时每次用获准快照建立内存索引，最多 96 个片段，进程退出即释放。配合 `"resident": true` 时每个进程缓存最近一次的索引，按标题、内容和顺序逐项比对，变化时重新构建，上限 512 个片段，空闲 60 秒结束进程。撤权不会主动清除其他空闲进程的内存，每次请求都要重新从数据库取得可见快照。超出容量时停用对应增强路径并保留授权范围内的词法召回，不截取部分数据冒充全集。
- `dense` 使用与 `reranker` 相同的三个路径字段，另须提供数值 `minScore`。使用本机 BGE-small-zh-v1.5 计算余弦相似度，实验值 0.55。向量与词法各取最多 16 项，等权 RRF（k=60）融合，仍须匹配完整标识符。按授权快照重算或复用进程内向量，不持久化。未启用常驻 Tantivy 时可见集上限 96。
- `reranker` 指向独立 Python 环境、配套程序和本地 BGE 量化模型目录。按候选分布和组件容量取前 4、8、12 或 16 项，重新核权后精排，少于两项时跳过。每个 API 进程最多同时使用两个模型进程，空闲时复用。关闭 API 时释放。选配程序、模型和 Python 环境需另行部署，基础镜像不内置这些增强项。
- 使用可信、只读的绝对路径。子进程从标准输入接收本机已授权文本和问题，不能指定返回正文或引用。部署方仍需限制其文件访问和网络出口。单批输入最多 8 MiB，输出最多 16 KiB。每阶段超时默认 4000 毫秒，可设置 1 至 15000。运行时超时、过载、格式不符或启动失败会标记降级，仍可用的本地词法结果继续交付。撤权仍拒绝请求。
- `assembly` 可选 `ranked` 或 `layered`。后者仅在无法容纳全部原文时使用连续段落摘录，先覆盖后展开，保留精确定位。摘要有 `remainingText` 预算缺口，整篇放不下则有 `remainingDocuments` 缺口。助手遇到任意预算缺口均不据此下结论。
- 查询宽事件记录组件、阶段耗时、重试和降级状态。临时开启 `traceDecisions` 可在受限日志核对候选原始名次、分数、精排分数、交付位置和层级。未运行的精排没有分数。日志不保存原问、正文、文档标识或可打开的引用。按部署环境控制日志读取和保留期限。

## 从回执排查构建

在管理台选择“检查构建”，填入同一回执的文档 ID 和构建 ID，点击“查询进度”。刚提交的回执会自动填入。需要 `context:write` 和对应文档管理范围。解析与索引分别显示状态和尝试次数，两阶段完成后仍须确认当前发布指针。遇到“等待自动重试”先等下一轮，失败停止后可点“修正后重新提交”，重新提供标题与正文并确认提交新修订。此操作只沿用文档 ID，不复用原请求键、旧内容或已撤销的版本。

“查看分块”另需 `context:read` 以及当前集合与文档的阅读资格。按当前构建逐页取回实际子块及原文行、字节范围，默认每页 10 条，最多 25 条且受 512 KiB 限制。展开时另行回读父证据。文件和新提交的直接输入正文按结构切分，保留父级范围、表头和例外。超出单页字节预算的单块只显示序号和原文范围，可继续翻页。旧 `document-v1` 构建和重试仍按整篇处理。旧 `section-v1` 按同级标题分块，结构不明时保留整篇。引用使用原文位置与 UTF-8 半开字节区间。作者应把约束放在同节或紧邻的“例外”小节，自动识别无法保证跨节语义。检查窗口不预取正文，关窗、改动 ID 或重新查询时清除当前结果。窗口中的内容是读取时的快照，需重新查看以确认最新状态。

## 停用与调试

使用“停用文档”临时停止展示。停用期间检索、旧引用和回放均不返回该文档。恢复后仍按当时的生效指针、修订有效期和阅读资格核验。永久撤销某个修订需用“撤销修订”，恢复文档不会恢复已撤销的修订。

同时有 `context:write` 和 `context:read` 时可在“检索与交付”设置字节预算并调试。只显示自己有权检索的候选的排序、交付位置和阶段耗时。调试信息不提供额外正文。正常且有候选时可在 60 秒内用同一账号、会话和参数回放一次，重新读取全部获准候选，核对版本、内容及交付指纹。失败也会消耗该次回放。共享状态服务仅保存版本键、摘要指纹和无正文清单，不保存问题和原文。共用状态服务的 API 实例可消费同一凭据。回放使用原候选重做组装，页面显示原检索耗时。状态失效、换版、撤权或分词策略变更时请重新检索。

## Tantivy 持久索引

含上下文模块的容器镜像已安装 `/app/bin/context-search`，默认不启用磁盘检索。为运行账号挂载专用持久目录并配置 `indexDirectory`。源码部署可从仓库根目录编译，将生成的 `.cache/context-engine/bench/release/context-benchmark` 安装到配置的绝对路径。

```sh
cargo build --locked --release --manifest-path apps/api/src/infra/context-engine/tantivy/Cargo.toml --target-dir .cache/context-engine/bench
```

正式路径为 [宿主适配](../../infra/context-engine/disk-index.ts) 调用 [分组索引](../../infra/context-engine/tantivy/src/groups.rs) 的 `--index-v3`。每个目录一个写者。旧 `--index` v2 逐键替换仅作兼容，使用不同目录。`--serve`、`--search` 和离线入口保留原分词与字面词项查询。

### 使用和维护

- 指定绝对程序路径和专属索引目录的规范路径。宿主只创建缺失的最后一级。目录应归服务账号，权限 0700，拒绝软链接、非受信写入和共享目录。macOS 的系统临时目录先取真实路径。子进程工作目录为索引目录，环境为空，不传数据库凭据。
- 每轮按已核权的有序清单传 `groups: [{ key, count }]`。键由宿主按不可变构建和回执计算，必须为不重复的 64 位小写十六进制值，块数为正。内容、分块、词典或构建改变须换键或重建。宿主仍需按命中位置复读原文并复核权限。
- `warm({ groups }, read)` 仅补缺并提交。`recall({ groups, query, limit }, read)` 还检索可见组。缺组分帧回报，`read` 按本轮从零起算的全局块序返回标题、LF 和非空正文。一次至多 128 块，单块至多 1 MiB，计入转义和换行后每帧至多 8 MiB。查询最多 4096 个 UTF-16 码元，返回 1 至 128 的指定上限内的命中，按分数降序、同分位置升序。
- 切换用户及空可见集不驱逐其他构建。只有确认全局退役后才能调用 `prune(keys)`，参数是要删除的键，空数组不删。清理会使所有掩码失效。不要把单个用户看不到的构建当成全局退役。
- `deadline` 使用与 `performance.now()` 相同的绝对时标。单实例只允许一轮，已耗尽返回 budget，运行超时返回 timeout，忙、协议或目录异常返回 unavailable，回读业务错误原样返回。失败或中断关闭进程，成功空闲 60 秒后释放。`close()` 终止实例。
- 数据只在完整终帧提交，丢失回执时按完整授权清单重新打开同步。进程重开一次扫描存活块序和词数，每组仅首块存构建键。追加与清理只更新受影响组。宿主每轮按有序键与块边界计算内部摘要，最近四套清单通过本进程句柄复用。一次最多 1,048,576 组、16,777,216 块，常驻上限 4,194,304 组，每页 8192 组。这些是协议上限。百万规模实测已取消，不据此推断吞吐、内存或冷启动时间。大批预热应按实际超时预算分多轮。
- 撤回只改变可见性。私有目录仍含词项、频率、键和块序，逻辑删除的段可能保留，旧读取快照仍可能读取旧内容。无效索引应先停止查询和预热、关闭全部实例并确认释放写锁，隔离整个旧目录，在新空私有目录从当前权威清单分批预热，核对撤回、分数与回读后切换。不要在线删除单个段或锁文件。需物理清除时连同旧副本和备份按部署方保留策略处置。回滚优先关闭该路径，旧目录仅在版本兼容且重新核验当前权限后启用。

## PostgreSQL 向量索引运维

[所有者命令](../../../../../libs/db/src/context-engine/vectors.ts)只管理一个工作区、一个已登记向量空间的 HNSW 部分索引。词法路径与 Tantivy 磁盘索引独立运行。默认迁移继续使用 `real[]`，不安装扩展。未启用向量时保留纯词法，并在检索结果中标明缺失通道。

### 启用前

按[数据库与迁移边界](../../../../../docs/security.md#数据库与迁移边界)完成备份、正式迁移和角色隔离。部署端显式注入指向三个向量表所有者的 `DATABASE_MIGRATE_URL`，须给出用户名、单主机和数据库。使用直连或会话池。命令不加载环境文件，不回退到应用账号，模型和索引服务均不接收此连接。

目标为 PostgreSQL 18 和安装在 `public` 的 pgvector 1.0.x。由 DBA 在主库、备库和恢复环境准备匹配的扩展文件，在目标库核对模式的创建权限，确认没有非受信角色可创建对象。首次启用由有权账号单独执行以下操作。已有扩展先检查版本和模式，不能以 `IF NOT EXISTS` 代替检查。参考 [PostgreSQL 安装说明](https://www.postgresql.org/docs/18/sql-createextension.html)和 [pgvector 1.0 升级说明](https://github.com/pgvector/pgvector/tree/v1.0.0#10)。

```sql
CREATE EXTENSION vector WITH SCHEMA public VERSION '1.0.0';
```

下列命令从源仓根目录执行。先从构建登记记录取得目标 `workspace` 和 `space`。前者是 UUID，后者是 64 位小写十六进制的完整空间标识。每次执行一条，先核对输出。

```bash
pnpm --filter @verluma/db db:context:vectors check
pnpm --filter @verluma/db db:context:vectors status --workspace "$workspace" --space "$space"
pnpm --filter @verluma/db db:context:vectors build --workspace "$workspace" --space "$space" --m 16 --ef-construction 64
```

- `check` 输出 JSON。核对服务器版本、已安装版本与模式、HNSW 余弦操作类、数组转换、距离运算符和三张表的归属。未就绪时退出码为 1。`availableVersion` 仅表示服务器上可安装的默认版本。命令不安装、升级或卸载扩展。
- `status` 无需扩展。核对 `space` 中的提供方、模型、版本、维度与归一化。`statistics` 含向量总行数、已填行数和数组存储字节，另按批次统计条数、词元、截断、累计耗时与费用。汇总和各状态分列，金额及大整数为字符串。`knownCostCny` 只合计已记录费用，包括有账单的废弃批次。没有已知费用时为 null。`unpricedBatches` 和 `uncertain` 需对账，禁止直接重发。数值不代表全量发布覆盖率或查询端费用。
- `index.bytes` 为该索引主文件字节数，数组字节未计整表和 TOAST 管理开销。索引名为 `ce_hnsw_` 加 `SHA-256(小写工作区 UUID + ":" + 空间标识)` 的前 40 位十六进制。数据库登记决定维度，必须为 1–2000 且归一化为 `l2`。默认 `m=16`、`ef_construction=64`，范围分别为 2–100 和 2×m 至 1000。见[参数定义](https://github.com/pgvector/pgvector/blob/v1.0.0/src/hnsw.h)和[构建校验](https://github.com/pgvector/pgvector/blob/v1.0.0/src/hnswbuild.c)。
- `build` 同参数且正常时返回 `changed=false`。参数变化需先评估无索引期间的精确检索或纯词法容量，确认退役后再建。命令不调整全局内存、扫描策略和统计，不清理表或其他空间。

### 维护与故障恢复

写操作与迁移、角色绑定共用会话锁 `verluma:migrations`，遇忙立即失败。维护窗口内禁止其他会话绕过该锁手动改名、替换或删除目标对象。锁等待 5 秒，写操作单语句上限 1 小时，检查和状态查询 2 分钟。[并发构建](https://www.postgresql.org/docs/18/sql-createindex.html#SQL-CREATEINDEX-CONCURRENTLY)在事务块外执行，仍要扫描表、等待旧事务，需预留新旧索引并存、WAL 和临时空间。用 `pg_stat_progress_create_index` 查看进度。

```bash
pnpm --filter @verluma/db db:context:vectors repair --workspace "$workspace" --space "$space"
pnpm --filter @verluma/db db:context:vectors rebuild --workspace "$workspace" --space "$space"
pnpm --filter @verluma/db db:context:vectors retire --workspace "$workspace" --space "$space" --confirm "$index_name"
```

1. 失败先查 `status`。`absent` 时核对上次构建日志和遗留物，再用 `build`。`invalid` 时解除阻塞、补足资源后用 `repair`。它只对已确认归属的无效索引执行 `REINDEX INDEX CONCURRENTLY`。`ready` 时修复跳过。目录标志不能检测所有物理损坏，怀疑损坏时先停用该近似通道，核对原始数组，再用 `rebuild` 并发重建，最后复核查询计划和精确对照。
2. `conflict` 表示同名对象的表、类型、表达式、谓词、参数或管理注释不符。所有写操作均拒绝。首次构建使用随机临时名，在短事务中改名并写入包含空间和定义摘要的中文注释。取消、超时等可回收失败会尽量保留无效索引供修复。断连、进程被杀等可能留下标准错误中记录的 `ce_build_…`。重建失败也可能遗留 `_ccnew` 或 `_ccold`。由 DBA 按日志、OID、完整定义和[上游恢复说明](https://www.postgresql.org/docs/18/sql-reindex.html#SQL-REINDEX-CONCURRENTLY)逐个核查，不按前缀自动认领或删除。
3. 确认空间已停用、没有在途读取或回滚依赖后，将人工核对的 `index.name` 赋给 `index_name`。仅 `retire` 执行[单索引并发删除](https://www.postgresql.org/docs/18/sql-dropindex.html)，不级联、不删向量、空间或批次。`dropping` 时先确认原操作是否结束，再复核并重试退役。每次变更后检查返回状态，保存操作回执。

### 空间切换与查询

主线为硅基流动 `Qwen/Qwen3-Embedding-8B`、1024 维、L2。仅在用户显式选择离线配置时使用 BGE 512 维。提供方、模型版本、预处理、维度或归一化变化须登记新空间。按授权回填并追平增量，核对截断、未结算、有效发布覆盖和可见范围，独立验收精确与近似召回。成对切换查询编码器和空间键。回滚时恢复旧配对并按当前权限、撤销状态和发布版本复核。不得跨空间混排或自动换模型。本命令不调用模型，不更改应用路由。

下例只展示候选距离排序的计划形状。业务查询还须限制可见候选、构建尝试和当前有效发布并回读原件。空间和维度须与查询编码器一致。

```sql
SELECT content_sha256
FROM public.context_embeddings
WHERE workspace_id = $1::uuid AND space_id = $2 AND embedding IS NOT NULL
ORDER BY (embedding::public.vector(1024)) OPERATOR(public.<=>) $3::public.vector(1024)
LIMIT 5;
```

[部分索引](https://www.postgresql.org/docs/18/indexes-partial.html)要求规划时能证明谓词。用代表性数据执行 `EXPLAIN (ANALYZE, BUFFERS, SETTINGS)`，核对实际索引名和排序。小空间、窄过滤、通用参数计划可能走普通索引后精确排序。按实际可见范围比较漏召和成本，勿全局关闭顺序扫描或强迫所有请求走 HNSW。精确对照须确认执行计划未用近似索引。

## 本机文档与查询嵌入

仅在部署方显式选择离线配置时使用 BGE。外部模型失败时不得自动切换到本机模型，两个模型的向量也不能混查。

[TypeScript 适配器](../../infra/context-engine/embeddings.ts)仅编码调用方传入的文本。[Python 进程](../../infra/context-engine/embed.py)复用已核验的模型和分词器，不读取数据库或其他文档。构建时传入获准且需要更新的块，查询时只传问题。内容复用、权限、代次切换和发布进度须在持久化索引链路维护。业务端须检查截断计数，不能把缺少尾部的表示当作完整覆盖。

### 固定版本与来源

| 属性     | 值                                                                    |
| -------- | --------------------------------------------------------------------- |
| 模型     | `Xenova/bge-small-zh-v1.5`                                            |
| 版本     | `v1-999a17ff4e1105e394725c1acaa562b1c5add78ed6c01d6b10e401a0efdd227d` |
| 表示     | CPU 量化 ONNX，最后一层第一个词元（CLS），float32，512 维，L2 归一化  |
| 分词     | 原始 WordPiece 分词器，保留特殊词元，最多 512 词元，从右侧截断        |
| 查询前缀 | `为这个句子生成表示以用于检索相关文章：`。文档不加前缀                |

[BAAI 上游模型卡](https://huggingface.co/BAAI/bge-small-zh-v1.5)说明了查询指令、CLS 与归一化，许可标注 MIT。[Xenova 转换页](https://huggingface.co/Xenova/bge-small-zh-v1.5)指向该上游，未另列独立许可。模板不附权重和分词文件。部署方须核对来源，商业分发前复核转换产物的许可与随附声明，保留适用的版权和许可文本。

从 [Xenova 仓库](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781)准备只读的 `onnx/model_quantized.onnx` 和 `tokenizer.json`，改为下列本地名。[量化权重页](https://huggingface.co/Xenova/bge-small-zh-v1.5/blob/main/onnx/model_quantized.onnx)也列出了相同 SHA-256。

| 本地文件                                 |       字节 | SHA-256                                                            |
| ---------------------------------------- | ---------: | ------------------------------------------------------------------ |
| `bge-small-zh-v1.5-model_quantized.onnx` | 24,010,842 | `15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc` |
| `bge-small-zh-v1.5-tokenizer.json`       |    439,125 | `48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26` |

每个新进程在推理前校验类型、长度和完整 SHA-256，只把读到且已核验的字节交给分词器与推理会话。版本由两个文件摘要、模型名、三个直接依赖的实际版本、分词和截断规则、独立量化、池化、归一化、维度及查询指令共同生成。两端校验版本，错配时拒绝该批。更换任一项时重新验收、构建新代次并成对切换文档与查询编码器。

### 安装与运行

使用独立 CPython 3.12 环境。本机验证版本为 3.12.12、[NumPy 2.6.0](https://github.com/numpy/numpy/blob/main/LICENSE.txt)（BSD-3-Clause）、[ONNX Runtime 1.32.0](https://github.com/microsoft/onnxruntime/blob/main/LICENSE)（MIT）、[Tokenizers 0.23.3](https://github.com/huggingface/tokenizers/blob/main/LICENSE)（Apache-2.0）。发布镜像还需保留所用二进制包及传递依赖的适用声明。

以下命令从仓库根目录执行。先在构建环境准备匹配系统与架构的 Python、uv 缓存或离线 wheel 目录。部署时只使用[锁文件](../../infra/context-engine/embeddings.lock)，缺件即失败。使用离线 wheel 目录时在同步命令增加 `--no-index --find-links "$wheelhouse"`。

```bash
base=apps/api/src/infra/context-engine
venv="$PWD/.cache/context-delivery/embedding/.venv"
models="$PWD/.cache/context-engine/models"
uv venv --offline --python 3.12 "$venv"
uv pip sync --offline --python "$venv/bin/python" --require-hashes --only-binary :all: "$base/embeddings.lock"
uv pip check --offline --python "$venv/bin/python"
"$venv/bin/python" -I -B "$base/embed_test.py" "$models"
```

仅在维护[依赖清单](../../infra/context-engine/embeddings.in)时用 `uv pip compile --python "$venv/bin/python" --generate-hashes --universal --python-version 3.12 --no-header --output-file "$base/embeddings.lock" "$base/embeddings.in"` 重新锁定。此步骤可访问公开软件包索引，推理时不执行。macOS arm64 已用预备缓存离线复建，20 个包通过检查，重复编译的锁文件字节一致。

- 服务全生命周期共享一个 `localEmbeddings({ python, script, models })`。三个参数均为受信绝对路径，依次指向虚拟环境解释器、`embed.py` 和模型目录。同步构造，首批才启动进程。退出时调用 `close()`，空闲 60 秒自动回收进程。
- 每次 `embed('document' | 'query', texts, signal)` 支持 1–64 条。单条及每页文本合计均不超过 1 MiB UTF-8。按条数和字节数拆页，默认每页 16 条，`batchSize` 为 1–64。单实例同时只处理一页，最多接纳 16 个调用、合计 64 MiB 文本。页间轮转，分开处理不同请求。
- `threads` 默认 1，范围 1–4。只调整 ONNX 算子内线程，分词和其他数值库限制并行。`timeoutMs` 默认 30000，范围 1–120000。排队和全部分页共享同一次截止时间。队列取消只移除本项，运行中取消、超时、响应错配、异常输出和管道错误都会丢弃未交付的整次结果。进程退出后才可启动替代进程，不自动重放失败输入。
- 页协议逐行传输 JSON。响应须匹配版本、模型、请求 ID、行数、序号、词元、截断标记、维度及归一化约束。错误不传递输入、路径、标准错误或第三方异常。子进程使用独立环境、隔离模式和只读本机文件，导入运行库前禁用 ORT 遥测，开启 [Hugging Face 离线与禁用遥测选项](https://huggingface.co/docs/huggingface_hub/en/package_reference/environment_variables)。Python 审计钩子拦截套接字、写文件与外部命令。原生库仍需部署侧禁止出站网络、限制内存、使用低权限账号并只读挂载模型。
- `tokens` 是实际送入模型的词元总数，包含查询指令、CLS、SEP，不含截掉的尾部。`truncated` 是发生截断的条数。需定位具体超长块时按原范围重新切分后再构建。`elapsedMs` 为调用侧墙钟毫秒，包含排队、冷启动、传输及响应校验，重叠调用的耗时不能相加当作 CPU 时间。`costCny` 固定为字符串 `'0'`，只表示没有外部推理账单。
