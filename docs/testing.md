# 测试命令与约定

## 分层与命令

讨论、调查和提交已验证的改动不启动业务测试。局部间距、颜色或静态文案微调先复核差异和诊断。会影响焦点、遮挡、响应式或操作流程时，补对应场景。普通改动优先跑定向测试或文件级 lint。

常规 `pnpm verify` 按来源分别选择根单测、组件和页面流程，再合并去重。普通管理台迭代可用 `--quick` 暂缓部分界面检查。加入文档、翻译或直接修改的测试时，各自保留必要检查。语言包仍做编译、翻译键和参数对照及语言切换。指定基线、装配和全局配置按常规计划，删除和直接改动的测试不受快速模式影响。检查 `deferred` 和 `coverageComplete`，本次改动的必要行为在交付前补齐。其余回归确认有 CI 覆盖后可暂缓，报告未验证范围，不把计划或暂缓项计为通过。

影响不明或涉及共享行为时先预览，范围匹配才执行第二条命令。跨文件或跨模块本身不要求扩大。范围过宽时直接跑相关用例，关键交互和涉及的认证、权限、隔离、写入、删除、迁移等风险必须验证。

```bash
pnpm verify --changed --plan
pnpm verify --changed
```

想复现一个问题时，直接指定测试文件。例如 `pnpm test apps/api/src/features/users/logic.test.ts` 只运行用户模块的逻辑测试。文件名写错、没有匹配的用例时，命令会失败。还没有 Git 历史的新工程也可以这样运行。

| 你改了什么            | 先验证什么                                | 适合的工具                                 |
| --------------------- | ----------------------------------------- | ------------------------------------------ |
| 契约原语或 `logic.ts` | 边界输入、往返转换和状态变化              | Vitest、`fast-check`                       |
| 服务或数据库查询      | 事务是否提交、可见范围、错误码和 SQL 次数 | `@effect/vitest`、PGlite、Fastify `inject` |
| 组件或布局            | 键盘和鼠标操作、不同尺寸下的显示效果      | Vitest Browser Mode、Chromium              |
| 管理台页面            | 从登录到实际操作，含失败提示和 403 页面   | Playwright                                 |
| 已有纯函数的测试      | 把判断条件改错后，测试能否发现            | Stryker、`@stryker-mutator/vitest-runner`  |

### 限定本次任务和页面场景

并行改动用完整任务路径替换 `--changed`，包括生成物、删除和重命名两端。普通 `--plan` 只规划，`--collect` 额外调用 Playwright 列出用例，不启动服务或浏览器。登录准备单独计数。先看 `wide` 和 `scope`。本地整层回退或超过 10 条业务 E2E 时会保留完整清单，以未完成退出。先排除无关路径，公共入口确实需要扩大时用 `--allow-wide` 执行。CI 不受此提醒线限制。

```bash
pnpm verify apps/admin/src/stores/tabs-store.ts --plan
pnpm verify apps/admin/src/features/context-engine/reader-catalog.tsx --collect --json
pnpm verify apps/admin/src/features/context-engine/reader-catalog.tsx
```

含知识库和 AI 的工程会选中目录组件和连续两问。场景映射见 [scenarios.ts](../scripts/verify/scenarios.ts)。修改场景时同步检查路径、标签和跨域消费者。可定位的单条用例按声明选择，共享辅助、参数化或边界不明确时保留整份文件。多个标签取并集，整文件覆盖其局部场景。混合选择使用临时清单，不用全局过滤排除其他文件。

模拟 API 的页面通过仅证明前端交接。权限、写入、回执、撤权和并发仍需相应服务验证。外部目标及真实服务分开验收。执行报告与复跑示例见[检查失败后怎么复跑](ai-workflow.md#检查失败后怎么复跑)。

### 公开入口的类型回归

[使用者类型测试](../apps/api/src/composition/type-boundaries.test.ts)从路由客户端、处理器和生成注册表检查类型。运行 `pnpm exec tsc --noEmit` 核对推导和拒绝，再运行 `pnpm test apps/api/src/composition/type-boundaries.test.ts` 核对当前安装的模块。单独运行 Vitest 不会检查类型断言。

负例用同一个真实入口，每次只改变一个条件。例如先断言用户详情处理器接受带主体的上下文，再验证缺少主体时无法接入。权限拼写、缺失输入和过宽输出分别断言，避免无关的编译错误让用例误通过。可选模块用公开导出判断类型是否应出现，并与运行时安装情况对照。

### 提交前检查

- `pnpm test` 跑根目录 Vitest 配置收集的全部单测。管理台浏览器和端到端测试需要[单独运行](#browser-mode-视觉回归)。
- `pnpm check` 先检查注册表、类型、lint、[运行时依赖图](ai-workflow.md#定位跨文件架构违规)、格式和未使用代码，再跑根单测。管理台类型检查、依赖图、类型感知 lint 和 Knip 会等待 Paraglide 的消息文件生成完毕。
- `pnpm check:ci` 还会运行 `pnpm agent:check`、数据库 DDL 和 Cedar 校验。它不包含浏览器测试、变异测试或真实模型评估。主 CI 另用 PostgreSQL 18 和 Valkey 检查相关集成场景，并在普通 PR 和主分支推送时扫描新增提交。每周、发布、手动触发、扫描配置变更或无法确定提交范围时扫描完整历史。

如果怀疑某一步复用了旧结果，用 `pnpm exec vp run --dry-run --json check:graph` 查看每个任务的缓存状态。比如改了共享契约，`check:types` 和 `check:admin:types` 都应该重新检查。要排除缓存影响，可用 `pnpm exec vp run --no-cache check:graph` 强制重跑。配置了可选测试服务或启用了负载测试时，全量单测会自动禁用结果缓存。

### 修改数据库

模板仓和新工程的空库基线按 `init`、`custom`、`comment` 依次创建结构、执行自定义 SQL、写入已安装模块的全部中文注释。已有工程保留原迁移和账本，只追加增量。

仅在创建空库基线时运行 `pnpm --filter @verluma/db db:baseline`。迁移目录必须不存在或为空。命令先检查注册表，再在隔离目录生成快照和 SQL，使用 PGlite 重放并核对结构与注释，通过后才写入 `libs/db/migrations`。注册表过期时先运行 `pnpm gen`。模板装配使用同一命令。

- `init` 使用 Drizzle Schema。启用上下文引擎时，先执行模块内的 `sql/prerequisites.sql`，供列类型和检查约束引用。
- `custom` 先启用 `pg_trgm` 并创建用户搜索索引，再执行 [通用守卫](../libs/db/src/sql/initial-guards.sql) 和已安装模块的约束、函数、触发器及权限收回逻辑。
- `comment` 从 `*.comments.ts` 生成。修改源文件后可在独立工作副本中重建空库验证。已有库保留原迁移与账本，手写 SQL 的变更须另行追加增量，禁止重建后覆盖历史。

CI 运行 `pnpm --filter @verluma/db db:check-migrations`，用 Drizzle Kit 的 `generate` 只读预演比对 Schema 与迁移快照，只有 `no_changes` 通过。它不连接目标库，也不能判断手写 SQL 是否已在生产执行。若有差异，运行 `pnpm --filter @verluma/db db:generate` 并审查 SQL 和快照。

审查结构迁移后或仅改注释时，运行 `pnpm --filter @verluma/db db:comments:generate`。它在内存 PGlite 中重放本地迁移，与 `*.comments.ts` 比对，有差异时才追加注释迁移。最后用 `pnpm --filter @verluma/db db:check-ddl` 检查 DDL。

运行 `pnpm test libs/db/src`。每个派生工程都保留 [db.test.ts](../libs/db/src/db.test.ts)，用 PGlite 从空库执行本项目的真实迁移，直接检查表、列和枚举的注释差异为零，再验证时间精度、重复写入种子数据的结果和非特权账号下的租户隔离。涉及多连接或行锁时，还要[使用真实 PostgreSQL](#可选的真实服务)。

<!-- module:exports -->

安装导入导出后，同一命令还会运行 [transfer-jobs.test.ts](../libs/db/src/transfer-jobs.test.ts)。它检查导入源文件的 ETag 或版本约束、错误报告索引，以及导出表是否已移除旧的范围字段。

<!-- endmodule -->

<!-- template:start -->

### 维护模板和派生工程

改动跃迁表或状态谓词后，用 `pnpm template:check scripts/tests/state-transitions.test.mjs scripts/tests/operation-context.test.mjs` 对照真实判定函数和操作证据。修改开发指引时，技能保留任务步骤，通用规则链接到根指引的对应章节。`pnpm agent:check` 会检查约定、命令和章节引用，`pnpm template:check scripts/tests/agent-check.test.mjs` 另测规则漂移和裁剪场景。

模板仓可以按模块选测。下面第三条命令只列出计划里的测试文件。

```bash
pnpm test:scope core
pnpm test:scope ai
pnpm test:scope notices departments --plan
```

模板仓的 PR 按变更文件选测。管理台同时计算原有 UI 范围和本地候选，记录差集，合并文件后每层执行一次。PR 保留原有目录归属、整文件覆盖与生成文件本身的影响。损坏或缺失的差异清单回退完整检查。仅改翻译时运行语言切换用例，仅改浏览器测试时执行对应测试，这两种情况都跳过根单测与装配矩阵。开发工具或相关依赖变更才在 PR 中运行完整 `agent:check`，其余 PR 和派生工程只检查指引、清单与引用。涉及多个模块时，合并清单并去重。跨模块用例可以使用其他模块的测试数据。主分支推送、发布标签和手动触发的主 CI 仍跑全量单测。

每周主 CI 运行全量根单测、管理台组件和端到端测试。用本轮 Vitest 导入记录抽查最近一次修改的一个 API 逻辑或服务文件，分别核对本地和 PR 的选测范围。差异只提示复核，不自动缩减测试。抽查不代表所有变更都已覆盖。

本地 `pnpm check:ci` 最后会执行 `pnpm template:check`。日常开发使用 `pnpm verify`，装配矩阵交给 PR。需要复现裁剪问题或交付前手动验收时，用下面两条命令查看和执行完整装配矩阵。过程会生成临时项目、安装依赖并构建前后端。

```bash
node scripts/template/verify-matrix.ts --plan
node scripts/template/verify-matrix.ts
```

每周、发布标签和手动触发模板工作流时，运行完整预设与装配矩阵。开发终端相关 PR 在 Linux、macOS、Windows 各测一个平台，每周、手动触发和终端发布时测全部六个平台。

PR 的装配检查按改动缩小范围。改核心功能时验证最小工程，改可选模块时一起装上它依赖的模块，改共享装配逻辑或无法确定影响范围时验证完整矩阵。文件引擎的原生单测和 PDF 样例验收由主 CI 按影响范围执行。派生工程独立构建并验证引擎能实际读写或打印。每个工程都检查迁移、注册表、权限、类型、模块入口和构建，并运行一组业务用例。没有部门模块时，额外验证迁移与种子、用户和角色服务、主体缓存及历史范围计划，确保普通用户只能看本人数据，不能授予部门范围。

### 历史实验留下的检查项

以下是已移除实验的设计和断言。没有可核对的耗时报告，不能据此判断性能收益。

- PostgreSQL 18 并发更新时，等待行锁前取得的语句时间可能早于前一笔写入。检查更新前后值、软删后的零行返回以及时间是否倒退。父记录隐藏的样例中，全部范围应计 2 条、本人范围 1 条，直接数子表会得到 3 条。
- 翻页用 10 万条含重复时间戳的样本，按键和创建时间分别升降序核对，时间相同用主键区分。比较分次查询与条件聚合时，先固定可见范围和同一半开时间区间，再核对总数与成功数。
- PGlite 对照曾尝试跨测试文件共享迁移后的空库快照，每份测试独立恢复。管理台消息延迟编译需要单独计时，避免混入数据库初始化开销。常规测试保留进程内模板。

<!-- template:end -->

## 可选的真实服务

看到 `skipped` 时，先运行 `pnpm verify <文件路径> --json`，看 `unitResults.skippedFiles` 和 `environmentHints`。提示列出测试源码引用的环境变量，跳过的实际原因以测试日志为准。若文件本身不在派生工程里，先用 `pnpm context` 确认对应模块是否安装。

**只使用隔离的临时服务。** 部分用例会写入并提交数据。为每个 PostgreSQL 测试库分别运行一次迁移，然后把相应测试变量指向这个库。下面以通用并发用例为例，假设 `VERLUMA_TEST_POSTGRES_URL` 已在当前终端中指向一个新建的专用测试库，且账号有迁移权限。

```bash
DATABASE_MIGRATE_URL="${VERLUMA_TEST_POSTGRES_URL:?请先指定独立测试库}" pnpm --filter @verluma/db db:migrate
```

根目录的 Vitest 只接受进程环境和根目录 `.env.test.local` 里的[测试变量](../scripts/dev/test-env.ts)。进程优先，显式空值可关闭对应选项。文件按字面值读取，不展开变量。`pnpm test`、`pnpm verify` 和 `pnpm check` 都不会从 `.env`、`.env.local` 或 `.env.test` 启用真实服务。建议按命令临时指定测试地址，避免后续验证一直运行真实服务测试。

Vitest 在收集用例前核对 PostgreSQL 和 Redis 的主机、端口及库名或逻辑库编号。若与进程或开发环境文件中的 `DATABASE_URL`、`DATABASE_MIGRATE_URL`、`DATABASE_PUSH_URL` 或 `REDIS_URL` 冲突，或地址无法唯一确定目标，测试会停止。更换账号或在 `localhost` 与本机回环地址间切换都不能隔离数据。

上面的迁移命令直接读取终端变量，独立于 Vitest 检查。若使用单独的迁移账号，请将 `DATABASE_MIGRATE_URL` 指向同一测试库。执行前核实实际实例，尤其是使用 DNS 别名、代理或端口转发时。不要为通过测试给开发库迁移或清库。

- **事务和缓存**用 `VERLUMA_TEST_POSTGRES_URL` 验证事务、行锁和并发。通用缓存与认证用例分别用 `VERLUMA_TEST_REDIS_URL` 和 `VERLUMA_AUTH_TEST_REDIS_URL` 连接 Valkey。

<!-- module:ai -->

- **AI 配额与流式请求**用 `VERLUMA_AI_TEST_REDIS_URL` 验证配额脚本。流式 HTTP 测试默认使用 PGlite，配置 `VERLUMA_AI_TEST_DATABASE_URL` 后会往指定的独立空库写入种子数据。其中的审批回滚故障注入要创建函数和触发器，请单独使用该测试库的所有者账号，保持应用账号无 DDL 权限。这组 HTTP 测试和负载测试还需要部门和导出模块。
- **AI 负载对照**用 `VERLUMA_PILOT_LOAD=1` 启用。它使用本地模拟模型。请在同一台空闲机器上比较各场景的耗时和查询次数。

<!-- endmodule -->
<!-- module:external -->

- **公告提案**使用已迁移的独立空库 `VERLUMA_PROPOSAL_TEST_DATABASE_URL`。运行 `pnpm test apps/api/src/features/external-notices/service.test.ts apps/api/src/features/proposals/notice.test.ts`，通过两条 PostgreSQL 连接检查撤销与确认顺序、并发重试和业务审计。保留已提交的测试记录。浏览器交接用 `pnpm --filter @verluma/admin test:e2e e2e/external-notice.spec.ts`，该用例模拟管理端接口。

<!-- endmodule -->
<!-- module:exports -->

- **导出提案**的跨请求事务测试使用 `VERLUMA_PROPOSAL_TEST_DATABASE_URL`。它还需要 AI 模块，运行结束后会保留已提交的记录。

<!-- endmodule -->
<!-- module:approvals -->

- **审批执行器**同时需要 `VERLUMA_TEST_APPROVAL_DATABASE_URL` 和 `VERLUMA_TEST_APPROVAL_HATCHET_TOKEN`。准备独立测试库，并确认本机能连接令牌指向的 Hatchet 实例。

<!-- endmodule -->

## 生产组合与恢复演练

在可销毁的隔离环境运行下列命令。状态、对象和部署脚本会建立临时 Docker 项目，真实业务验收会执行迁移、创建用户、签发会话和写入文件。请预留磁盘和 inode，切勿指向开发库或线上端点。

- 双后端行为测试需要 `VERLUMA_TEST_POSTGRES_URL`、`VERLUMA_TEST_REDIS_URL` 和 `VERLUMA_AI_TEST_REDIS_URL`。按上文迁移后，执行 `pnpm test apps/api/src/infra/state.integration.test.ts apps/api/src/infra/captcha.layer.test.ts apps/api/src/infra/ai/quota.test.ts`。两个实例分别建连接，检查一次核销、限流、广播和租约。
- 会话始终使用 PostgreSQL 主库。保留上述通用测试变量，另将 `VERLUMA_AUTH_TEST_POSTGRES_URL` 指向单独迁移的认证测试库，`VERLUMA_AUTH_TEST_REDIS_URL` 指向独立的 Valkey 逻辑库。执行 `pnpm test apps/api/src/infra/session-store.test.ts apps/api/src/infra/auth-rate-limit.test.ts apps/api/src/http/plugins/auth.plugin.test.ts`，验证会话撤销、设备绑定、TOTP 轮换、跨实例限流，以及两种共享状态下登录和续期与撤销的竞争。
- [会话和 SSE 压测](../apps/api/src/http/plugins/session-load.test.ts)仅手动执行。在 `127.0.0.1` 准备启用 `pg_stat_statements`、已迁移且未运行种子的独立空库 `vl_session_bench`，用 `VERLUMA_TEST_POSTGRES_URL` 指定该库。执行 `VERLUMA_SESSION_BENCH=postgres pnpm test apps/api/src/http/plugins/session-load.test.ts`。改测 `redis` 时还需用 `VERLUMA_AUTH_TEST_REDIS_URL` 指定本机独立的非零空逻辑库。用例创建 400 个合成账号，验证 500 和 2,000 条本地长连接的首轮复核。目标不满足条件时跳过，须核对实际执行结果。
- 执行 `pnpm state:check --seconds 60 --concurrency 16 --users 200` 注入数据库停机并核对恢复。用 `pnpm state:transfer:check` 验证冻结后的双向切换。运维工具的授权边界见[部署手册](../scripts/deploy/README.md)。
- [对象存储验证](../scripts/deploy/storage/README.md)涵盖断线、进程中止、低容量、版本、备份恢复、摘要和引用迁移。执行 `pnpm storage:check --full --migration --browser` 和 `pnpm storage:check --disk-only`。
- 按[开发引擎说明](../scripts/deploy/workflow/README.md)预取对应平台的 Embedded 资源。生产组合需先按部署手册构建镜像，传入 `--api-image`、`--admin-image`，或使用验收默认的 `:ci` 标签。所有模块组合都能运行下列命令。先加 `--plan` 可只校验配置，`pnpm deployment:check --plan` 列出浏览器验收项。

```bash
node scripts/deploy/verify.mjs --state redis --storage external --browser --offline
node scripts/deploy/verify.mjs --state redis --storage versitygw --split --browser --offline --recovery
node scripts/deploy/verify.mjs --state postgres --storage external --split --browser --offline
node scripts/deploy/verify.mjs --state postgres --storage versitygw --browser --offline --recovery
```

`--browser` 会在临时站点强制超级管理员开启两步验证。核心检查首次登录改密、TOTP 绑定和再次登录、跨会话吊销、SSE 连接、私有文件上传下载和退出。安装运维、部门、审批或导入导出时追加对应检查。未启用部门时导入的部门编码留空，审批导出需同时安装审批和导入导出。缺少已选验收文件或依赖会使验收失败。

联网切换版本时，按[部署手册](../scripts/deploy/README.md#验证)把上一版镜像传给 `--api-image`、`--admin-image`，本版镜像传给 `--upgrade-api-image`、`--upgrade-admin-image`。用 `--recovery` 和 `--recovery --faults` 分别验证成功升级和故障恢复。框架核对运行镜像、原管理员和对象数据，业务方另验自己的变更及兼容窗口。

长稳试验请先在目标 Linux 确认空间预算，另开独立测试窗口。在上面任一条命令前添加 `VERLUMA_DEPLOYMENT_SOAK_MINUTES=1440` 或 `4320`，会在同一隔离部署中每分钟最多运行一轮浏览器业务，逐轮记录整条链路的 P50/P95/P99 和最大耗时，出现首个错误即失败退出。每轮使用两个浏览器上下文，复用首轮完成改密和绑定的账号，并按安装模块创建附件、测试账号、审批与任务。将状态测试的 `--seconds` 设为 86400 或 259200，存储测试可用 `--hours 24` 或 `--hours 72`，按需要配合 `--prefill 1000000`。单项并发和回环网络的结果无法代替整机业务混合负载。还需在实际网络按业务比例播放登录、审批、文件与定时任务，观察时延分位数、错误率、资源余量、积压、恢复耗时、越权和重复结算。单独记录预期故障和人工复核。

## Browser Mode 视觉回归

首次运行或升级 Playwright 后，先安装匹配的 Chromium。第二条命令在浏览器中测试组件，无需另起开发服务。第三条从登录开始，测试整个页面流程。

```bash
pnpm --filter @verluma/admin test:browser:install
pnpm --filter @verluma/admin test:browser
PLAYWRIGHT_CHANNEL=chromium pnpm --filter @verluma/admin test:e2e
```

**登录准备失败时先检查 `E2E_BASE_URL`。** 默认情况下，Playwright 在 `http://localhost:4173` 启动管理台，本地已有服务时可复用。`installMockApi` 会模拟后端响应，权限、持久化和异步执行还要靠服务测试验证。设置 `E2E_BASE_URL` 后，Playwright 直接访问指定地址，跳过自动启动和这组模拟响应，部分依赖模拟数据的用例也会跳过。仅想复用本地开发服务器时，保留默认设置。

安装脚本用 `--no-shell` 下载完整浏览器，因此端到端命令指定 `PLAYWRIGHT_CHANNEL=chromium`。若需要默认的 headless shell，可运行 `pnpm --filter @verluma/admin exec playwright install chromium`。

组件用例与源码放在同一目录，文件名用 `*.browser.test.{ts,tsx}`。按角色和可访问名称定位元素，等界面稳定后再用 `toMatchScreenshot()` 比对。失败时打开 `apps/admin/.vitest/index.html` 查看报告和 Trace。确认差异符合预期后，才用 `pnpm --filter @verluma/admin test:browser --update=all` 更新当前平台的基线。把 `__screenshots__/` 中对应系统的截图随用例一起提交。

## 怎样判断回归测试有效

- **异步任务**先确定故障发生时哪些数据已提交，再重试同一个任务，核对结果和副作用次数。若只用队列替身，注明测到了任务入队还是执行完成。
- **请求被拒绝**时同时检查确切的 HTTP 状态码、业务错误码和持久化结果。例如登录失败后核对会话数、失败计数和待验证凭证。仅检查 `>= 400` 会把服务器异常也当成通过。
- **按操作验证数据范围**时，用同一账号分别授予全员读取和本人修改，确认列表、总数、单条详情与批量写入各自符合对应权限。再取消单项覆盖、移除最后一份授权，分别核对恢复默认和空集。涉及多项必要权限时，还要检查交集只剩本人以及缺少归属字段的情况。
- **权限发生变化**时，先写入数据，再撤权、停用角色、软删部门或收紧脱敏规则。重新读取业务接口和审计记录，确认旧数据也遵守新权限。
- **第三方接口**保留小范围的真实 SDK 测试。用 `@aws-sdk/client-s3` 对照非空上传的签名参数，验证模型 SDK 在 `onAbort` 后如何结算用量。配置通过校验后还要能让 Fastify `ready()` 成功。表格解析覆盖业务允许的最大行列数及刚超限的情况。

### 用 Spy 验证 Effect 副作用

当需求涉及「确认前不能写入」「失败后只重试一次」或「停机时中断所有在途任务」时，用 `effect/testing` 的 `Spy.effect` 包住实际执行副作用的服务替身。每个用例单独创建 Spy。普通同步函数和 Promise 接口仍可用 `vi.fn` 或 `vi.spyOn`。

函数被调用时可能只创建了一个 Effect。同一个 Effect 可以一次都不执行，也可以被重试多次。下面的例子把 Spy 放在重试内部，能看到每次尝试。若包在整个重试流程外面，只能看到流程的最终结果。

```ts
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { Spy } from 'effect/testing'

it.effect('投递失败后只重试一次', () =>
  Effect.gen(function* () {
    const deliver = Spy.effect(() => Effect.fail('投递失败'))
    const task = deliver()
    assert.isEmpty(Spy.runs(deliver))

    yield* Effect.flip(Effect.retry(task, { times: 1 }))
    assert.lengthOf(Spy.calls(deliver), 1)
    assert.deepStrictEqual(
      Spy.runs(deliver).map(({ exit }) => exit?._tag),
      ['Failure', 'Failure'],
    )
  }),
)
```

- **重试与幂等**。按事件或审批实例 ID 筛选执行记录，核对每次尝试的参数和结果。确认前检查零次执行，重复确认后检查成功次数未增加。保留数据库、审计和外部投递断言。例如 [Webhook 重投](../apps/api/src/infra/webhook.layer.test.ts)允许处理器执行两次，但只应落库一份业务副作用。
- **并发与中断**。`Spy.awaitRuns` 只等到执行开始，此时 `exit` 可能仍为 `undefined`。用 `Deferred` 控制放行，等 Fiber 或作用域结束后再核对全部记录。`Spy.awaitExit` 会匹配已有结果，不能用同一次匹配证明多项任务都结束了。若要求纯中断，检查 `Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)`，避免漏掉清理异常。参见 [Outbox 停机](../apps/api/src/infra/outbox.test.ts)与[缓存回源](../apps/api/src/shared/cache.test.ts)。
- **验证断言**。怀疑原测试漏检时，在隔离副本中让处理器多执行一次，或让中断清理额外报错。确认新增断言因目标行为失败，再用正常实现复测。

## Property Test（`fast-check`）

把 `*.property.test.ts` 放在被测代码旁边。优先验证能用一句话说明的性质。例如，游标编码再解码应得到原值，状态变更应与 `*_TRANSITIONS` 逐项一致，PATCH 结果不应包含白名单以外的字段。用另一份相同的实现计算期望值，会把同一个错误复制进测试。

v5 使用 `import * as fc from 'fast-check'`。同步和异步判断都用 `fc.property`，测试中要等待 `await fc.assert(...)` 完成。

## 增量变异测试（Stryker）

先预览变异目标和关联测试，再按需跑基线或实际变异。默认检查相对 HEAD 改动的源码及关联测试，包含未跟踪文件。可用 `--since origin/main` 加上分支差异。

```bash
pnpm mutation --dry-run
pnpm mutation
pnpm mutation --files apps/api/src/features/users/logic.ts
pnpm mutation --files apps/api/src/features/approvals/logic.ts:171-179
pnpm mutation:all --check
pnpm mutation:all
```

`--files` 接受逗号分隔的目标源码路径，可限定行范围。`--dry-run` 仅打印选测清单。`--check` 会启动 Stryker 并在沙箱运行基线测试，不执行变异。日志分别记录初始化（含基线）和变异执行耗时。

在 `scripts/codegen/mutation-scope.ts` 维护范围和关联测试。功能目录的 `logic.ts` 和 `ai.logic.ts` 默认选同目录逻辑单测和属性测试，特殊关联补到 `related`。数据权限的 `plan.ts` 同时选 SQL 测试，契约核心文件共用核心测试和 `contracts.test.ts`。独立 Vitest 配置不加载开发环境文件，禁用可选外部测试服务。

打开 `reports/mutation.html` 检查 **Survived**（执行过但未检出）和 **NoCoverage**（没有测试执行到）。机器报告为 `reports/mutation.json`。增量记录在 `reports/stryker-incremental/`，按目标范围、测试内容、运行配置和锁文件隔离，源码差异由 Stryker 判断。间接依赖或测试辅助代码变化时，显式指定受影响的目标并加 `--force` 重跑。

<!-- module:printing -->

## 字典 PDF 与打印样例

历史镜像基准分开记录首单、20 次串行、6 组五并发的耗时和峰值内存。500 条长标签及接近输入上限的长文单独测量，小字典不能代表资源上限。异常场景检查排队取消、超时和超限后能否继续编译，以及关机时能否清理临时文件。

运行 `pnpm test:printing` 准备 Typst 和字体，验证编译器及打印接口。手工验证时分别预览含停用项、恰好 500 项和 501 项的字典。前两份清单应完整，最后一次应拒绝生成。另用缺少 `dict:read` 的账号验证拒绝访问。

模板或字体有变动时，按[打印样例验收](../apps/api/src/features/printing/examples/README.md)生成五份虚构数据样例，检查分页、中文、合计与签字区域。生成前留意 `output/pdf/` 下已有的同名文件。

<!-- endmodule -->

<!-- module:exports -->

## 本地导出 Smoke（已安装导出模块）

先运行 `pnpm build:transfers` 和 `pnpm test:transfers`。API 与 Worker 在同一份运行配置中设置 `transfers.budget`，示例见 `apps/api/config/runtime.example.json`。安全预算分别限制输入、输出、解压、临时文件、列、单元格、单条记录及字段字节。可选 `quotas` 按 `imports`、`users`、`dicts`、`params`、`audit_logs`、`login_logs` 设置业务行数。文件任务的槽位成本为 `slotCost`，每个工作流的并发上限为 `maxRuns`。不同工作流的同名分组不共享一个总额度。

先用 `pnpm test apps/api/src/infra/spreadsheet.test.ts apps/api/src/features/imports/logic.test.ts apps/api/src/features/exports/logic.test.ts` 检查格式和业务规则。管理台验收时分别下载 CSV 和 XLSX 模板，核对带逗号的角色字段、第一张工作表和无效表头。使用合成账号核对通过行数与错误报告中的空密码列。导出时用相同筛选和列顺序对照两种格式，另测审批、取消和撤权后的下载。

真实联调用一次性 PostgreSQL 18、Hatchet Lite 和独立 S3 测试服务。仅连接独立库，在执行迁移后设置 `VERLUMA_TEST_TRANSFER_DATABASE_URL`、`VERLUMA_TEST_TRANSFER_HATCHET_TOKEN` 和 `VERLUMA_TEST_TRANSFER_S3`。对象存储的临时凭据见 [storage-stream.test.ts](../apps/api/src/infra/storage-stream.test.ts)。本机 Hatchet 的 gRPC 连接需绕开代理。脚本使用独立命名空间和存储桶，保留已提交的样本供复核。

```bash
pnpm test apps/api/src/infra/storage-stream.test.ts apps/api/src/features/exports/transfer.integration.test.ts --maxWorkers=1
```

默认检查 513 行，并在同一 Node 进程创建两个独立 SDK Worker 和连接池。另可设置 `VERLUMA_TEST_TRANSFER_ROWS=100000` 或 `1000000`。百万行字典样本的 CSV 大于 64 MiB，单独的成功样本使用 128 MiB 输出、768 MiB 展开和 1 GiB 临时文件预算。分别检查预算拒绝、摘要回读、重复调度、模拟已结束调度后的接管和上传后取消。跨主机断网、容器组扩缩容及生产连接池余量仍要在交付环境单独验证。

混合调度测试用同一个导出测试文件，设置 `VERLUMA_TEST_TRANSFER_MIXED=1`，保留默认 513 行和文件权重 4。两个 SDK Worker 在同一个进程，各有 4 槽。并发创建 50 个 CSV、50 个 XLSX 和 20 个执行数据库探测的普通任务，分别记录等待及完成分位数。每 20 ms 获取一次进程 RSS 和两个 PostgreSQL 池的即时占用与等待数量。

独立进程故障测试会巡检整个库。请在一次性 PostgreSQL 实例中创建名为 `xferfault` 的专用库，应用迁移后将 `VERLUMA_TEST_FAULT_DATABASE_URL` 指向它。测试在连接前会核对库名。断连场景要求 `HATCHET_CLIENT_HOST_PORT` 指向本机 Hatchet gRPC 端口，只中断测试进程的本地连接。该用例会强杀或暂停自己启动的进程，使用独立命名空间，检查接管、旧执行恢复、超时、取消、排空、重复发布及对象回收。

导入多进程用例为 `apps/api/src/features/imports/worker-fault.integration.test.ts`。使用相同的隔离服务、专用故障测试库与独立命名空间，核对逐行提交之间强杀接管、中途撤权和检查点。测试只修改本轮创建的合成身份。

用户导入实测另设专用库 `VERLUMA_TEST_IMPORT_DATABASE_URL`。默认 100 行和显式指定的 1,000 行用例会真实创建合成账号及密码凭据，检查报告内容、大小与摘要。10 万和百万行用例只预检并取消。不要指向开发或生产数据库。避免将大样本和 AI 提案事务测试放在同一库。

```bash
pnpm test apps/api/src/features/exports/worker-fault.integration.test.ts apps/api/src/features/imports/worker-fault.integration.test.ts --maxWorkers=1
VERLUMA_TEST_IMPORT_ROWS=100 pnpm test apps/api/src/features/imports/transfer.integration.test.ts --maxWorkers=1
```

要验证从发起任务到下载文件的完整流程，先运行 `pnpm run setup --workflows` 并启动 API 和 Worker。在另一个终端中设置 `SMOKE_ADMIN_PASSWORD`，必要时用 `SMOKE_ADMIN_USERNAME` 更换默认的 `admin` 测试账号，然后运行以下命令。

```bash
node --env-file=.env scripts/dev/smoke-export.ts
```

脚本会创建字典导出任务，等待成功后下载 CSV，核对资源 ID、UTF-8 BOM 和表头。看到「字典导出 … 已完成」及行数、字节数，说明这次导出和下载都通过了。

<!-- endmodule -->
