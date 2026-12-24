# 在 Verluma 中开发和验证功能

## 按任务选择入口

假设你接到一个需求，要给用户列表加一个筛选条件。先看这个功能现有的页面、接口和测试，再决定改哪些文件。自己开发和让助手写代码，都可以从同一条命令开始。

```bash
pnpm context users --json
```

先找管理台页面、路由、契约和 API 实现，再看权限与同目录测试。`extraTests` 会列出本项目已安装的跨模块回归用例。比如修改用户查询时，还要核对列表总数和数据范围。

不确定领域名时，运行 `pnpm context` 列出当前项目的领域。查询也接受分组路径和路由键。结果来自本地源码，`guides`、`skills` 和 `versions` 分别指向开发说明、任务指南和本机版本。`dependencies` 只列模块清单声明的硬依赖。要找其他模块对这段代码的调用，请再查符号引用。

| 现在要做什么             | 先读哪份指南                                                       |
| ------------------------ | ------------------------------------------------------------------ |
| 添加字段、筛选或批量操作 | [扩展已有业务](../.agents/skills/extend-existing-feature/SKILL.md) |
| 接入可选模块             | [模块接入](../.agents/skills/add-optional-module/SKILL.md)         |
| 排查请求或后台任务失败   | [运行时排障](../.agents/skills/debug-runtime/SKILL.md)             |
| 验证事务、权限或并发     | [服务回归测试](../.agents/skills/write-service-test/SKILL.md)      |
| 分析查询次数和执行计划   | [查询优化](../.agents/skills/optimize-query/SKILL.md)              |

## 选择操作和范围

从契约和入口确定操作，列表和总数共用 `resolveDataScope(actor, action)` 产生的计划，详情和修改分别传实际操作给 `assertDataScopeAccess(actor, action, target)`。关联查询和导出等要求多项权限时，对每项做 Cedar 校验，再传操作数组取交集。禁止按用户合并、使用权限等级替代部门集合，或把 `NONE` 当作本人。参见[按操作授权与切换](security.md#按操作授权与切换)。

修改归属在同一事务检查原记录和目标部门，锁内重读角色授权，审计采用实际操作者。补充读广写窄、读窄写广、空集、撤权和无部门模块的用例，核对后台与 AI 的结果。

## 后端写入与中断

- 状态跃迁、库存和金额更新用旧状态作条件，检查 `RETURNING` 的结果。零行按业务语义处理冲突，缺失记录不得伪造 ID 或时间。
- 事务内只执行数据库操作，通知、入队和缓存失效放在提交后。不要跨并发 Fiber 共享 `CurrentTx`。
- HTTP 和 Worker 边界透传完整 Context 与 AbortSignal。两阶段领取和清理回写放在同一中断掩码内，失败回写与补偿删除用 `Effect.uninterruptible`。
- 外部 SDK 保留真实调用的窄测试。认证负例同时检查精确状态码和持久化副作用。

### 哪些错误会自动拦截

- 生产 API 使用 `Effect.ignore` 或 `Effect.ignoreCause`，在本行或上一行用注释写明「忽略原因：…」。检查只能确认说明存在，仍要核对异常是否需要恢复或上报。
- 真实 Redis 服务与 S3 对象读写在执行时检查 `CurrentTx`。`cachedJson` 在事务内直接回源。测试缓存命中与失效用独立提交的夹具，回滚事务仅验证事务内行为。直接使用原始客户端和其他 SDK 时，须单独验证外发时机。
- 导入、导出用 `withJobClaim` 保护领取和回写，只有传给 `run` 的业务段恢复中断。任务表名以 `Jobs` 结尾的 Drizzle 更新要限定旧状态并返回行。必须成功的状态回写用 `requireJobTransition` 区分任务消失和写入冲突，允许重复投递的领取操作可显式跳过。裸 SQL、封装函数和受影响行的业务含义要用并发测试核对。
- 审批锁、幂等键和流程端口用 `tupleKey` 编码文本分量。变更存量键格式前核对旧数据和升级期间的兼容性。
- `agent:check` 检查存储、Redis、Hatchet 和 AI 适配器是否保留对应测试文件。真实调用、取消、拒绝后的持久化结果及查询次数由具体测试断言，新增业务须覆盖自己的行为。

## 改完代码后怎么验证

局部间距、颜色或静态文案微调先复核差异。普通改动优先跑定向测试或文件级 lint，已通过的检查无需为提交重复执行。普通管理台源码可用 `pnpm verify --changed --quick`，保留类型、lint 和原有单测选测，跳过浏览器和端到端测试。指定基线、删除、修改测试文件或混入管理台源码以外的文件时自动恢复常规计划。

跨模块、关键交互、认证、权限、数据写入或影响不明时，预览并执行常规计划。工作区夹有其他任务时，显式传入本次全部文件和生成物。删除文件需要用 `--changed`。默认比较 HEAD 与当前工作树，包括暂存、未暂存和未被 Git 忽略的新文件。计划只读，实际运行遇到第一项失败就停止。

```bash
pnpm verify --changed --plan
pnpm verify --changed
```

想检查整个分支时，用 `pnpm verify --changed --base origin/main --plan` 切换比较起点。还没初始化 Git 的项目可以用 `pnpm verify apps/api/src/features/users/logic.ts` 直接指定文件。多个路径可以一起传，系统会合并各自的检查。例如同时改了用户查询和运行时健康检查，两边的用例都会保留。

随业务源码更新的已知注册表和路由树保留静态检查，按源码选测。`--explain --json` 用 `generatedWithSource` 标记这些产物，显示合并范围。单独改生成物、删除文件或改动共享代码仍可能触发全量单测。本地验证不自动构建临时工程。若计划包含浏览器测试，先[安装 Chromium](testing.md#browser-mode-视觉回归)。需要完整本地检查时运行 `pnpm check:ci`。

### 想知道为什么选了这些测试

```bash
pnpm verify apps/api/src/features/users/repo.ts --explain --json
```

`--explain` 只做规划。打开 `explanations`，按文件查看领域、单测范围、端到端用例和复跑命令。改了多个文件时，最终会执行合并后的 `steps`。

- 看见意料之外的全量单测时，先查 `fallbackPaths`。这里列出缺少定向覆盖的文件。
- 看见额外的用例时，查 `extraTests`。如果预期的用例没有出现，查 `unavailableTests` 里是否有已移除的模块或改过名的文件。`notes` 提醒哪些内容还没验证。
- 在模板仓里，`delivery` 说明文件随哪些模块交付、测试依赖哪些夹具，以及生成项目时是否改写内容。派生工程里的这个字段为 `null`。

### 检查失败后怎么复跑

```bash
pnpm verify --changed --json > /tmp/verify.json
```

加 `--json` 后，标准输出只写报告，子进程日志仍从标准错误输出。读报告时先看失败位置，再判断哪些测试实际运行过。

1. **找到失败步骤。** `failedStep` 是从零开始的下标，对应 `steps` 中的命令。若连计划都没生成，查看 `phase`。`executions` 按顺序给出退出码、信号和耗时。`cache` 只记录本次静态检查明确报告的缓存情况。
2. **看失败文件。** 根单测的 `unitResults.failedFiles` 包括加载失败的文件。即使失败断言数为零，文件也可能根本没有加载成功。`unitResults` 为 `null` 表示没有根单测报告。浏览器、Playwright 和模板测试分别看自己的输出。
3. **核对未执行的用例。** `skipped` 和 `skippedFiles` 记录跳过项，`todo` 和 `todoFiles` 记录尚待实现的用例。`environmentHints` 只列源码里的[测试服务变量](testing.md#可选的真实服务)，具体跳过原因仍需查看日志。
4. **先复现，再跑原计划。** `rerun` 有值时，可以按其中的参数数组执行复跑命令。修复后再完整运行一次原计划，把前次失败后没跑到的步骤补齐。

### 改了开发脚本或文档

- `pnpm verify --scripts --json` 单独检查 TypeScript 脚本，也可以把 `--scripts` 加到现有验证命令中。它在临时目录建立项目，检查 `scripts/**/*.ts` 和存在时的 `apps/api/dev/experiments/**/*.ts`。JavaScript 文件本身不做类型检查。`verify-database.ts` 需要放在派生工程的数据库包中执行，因此单独排除。
- `pnpm agent:check` 检查本地链接和章节、组件示例、关键依赖版本、日志查询、结构化搜索、选测、切片预览，以及 MCP 跨文件诊断和重命名预览。pnpm 12 会直接转发参数，测试路径紧跟 `pnpm test` 即可。
- `pnpm context --toolchain --json` 列出本机 Node、pnpm、安装包版本和锁文件摘要，按精确版本核对信任例外。来源只显示主机名。发布者身份和线上镜像版本需要另行核实。
- TypeScript MCP 能刷新同一项目中已打开的依赖。无参诊断只汇总当前连接打开过且仍存在的文件。未打开或读取失败的文件不会因此得到验证，最终以编译结果为准。

<!-- template:start -->

维护文档站时，`pnpm agent:check` 还会核对站内指南指向的本地页面和章节。请再按照[文档站说明](../apps/docs/README.md)进入独立工作区，构建站点并检查类型。

<!-- template:end -->

## 核对测试是否漏选

如果你改了用户逻辑，却只看见很少的用例，可以把验证计划与 Vitest 发现的依赖做一次对照。先运行第一条命令看现状，再用第二条命令真正执行测试并记录依赖，最后重跑第一条。

```bash
pnpm verify apps/api/src/features/users/logic.ts --compare-tests --json
pnpm test --experimental.recordDependencies apps/api/src/features/users/logic.test.ts
```

`comparison.planned` 是计划中的根单测文件数。`static` 来自源码引用，`recorded` 来自本机的 Vitest 运行记录。若计划没有根单测，`comparison` 为 `null`。浏览器、端到端和模板检查另见 `steps`。

先看 `unconditional`。这些文件在用一个不存在的路径试探时也会被选中，常见原因是还没有依赖记录，或上次运行失败。比较时已将它们排除。若这个数等于 `discovered`，这一组还没有可用的比较依据。`comparableInPlan` 是计划中真正参与比较的文件数。

然后查 `outsidePlan`，这些是依赖分析找到、计划却没选中的文件。`onlyInPlan` 则是计划选中、依赖分析没找到的文件。打开相关用例，看它们是否真的断言了这次改动的行为。共享注册表、过期缓存和没有执行过的条件分支都可能影响结果。即使两个列表都为空，仍要运行测试。

## 脚手架：`pnpm slice`

以销售模块下的「订单备注」为例。先预览要写入的路径，确认名称和分组后再去掉 `--dry-run`。

```bash
pnpm slice order-note --group sales --label "订单备注" --wire --dry-run
pnpm slice order-note --group sales --label "订单备注" --wire
pnpm context sales/order-note --json
```

生成结果包含契约、`logic.ts`、`service.ts`、`router.ts`、属性测试和切片 README。`--wire` 同步权限、注册表与 `cedar.schema.json`。第三条命令能查到新接口和权限时，就可以继续补业务逻辑。

脚手架生成的是纯规则示例。若需要数据库增删改查，参考 `params`、`roles` 或 `users`。遇到同名文件会停止写入。使用 `--force` 之前，先查看已有文件里的业务改动。

## 新增管理台页面与业务能力

- 按[管理台页面指南](../.agents/skills/admin-crud-page/SKILL.md)接入路由、权限、预取、加载骨架和双语文案。
- 扩展管理台助手时，按 [AI 能力接入指南](../.agents/skills/extend-ai-capability/SKILL.md)在业务切片的 `ai.ts` 声明能力。运行 `pnpm gen` 后用 `pnpm gen:check` 校验注册表，再核对工具权限、数据范围、审批和页面上下文。

## 宽事件日志：`pnpm logs`

先用 `pnpm dev status --json` 确认当前工作区会话和端口。需要后台运行时用 `pnpm dev up`，已有会话用 `pnpm dev attach`。在 `pnpm dev` 中按 Enter 进入请求详情，用 Tab 查看经过筛选的 JSON 和 OTel 调用链。同一业务标识可能对应多个请求，核对 `requestId` 后再定位子 Span。

开发环境把一次请求或后台任务的关键信息集中写成一条宽事件，默认保存在 `.logs/dev.ndjson`。用户报错时，从响应里找到 `traceId`，用第一条命令查看该次请求。没有具体请求编号时，可以按告警、状态码、任务名或耗时查找。

```bash
pnpm dev errors --since 5m --json
pnpm dev inspect <requestId>
pnpm dev trace <traceId>
pnpm logs --request <requestId>
pnpm logs --run <runId>
pnpm logs --trace <traceId> --verbose
pnpm logs --warnings --limit 50
pnpm logs --errors --status 5xx --summary
pnpm logs --job system.resources.cleanup --follow
pnpm logs --min-duration 500 --json
```

`--status 4xx,5xx` 可以同时筛选两类状态。需要缩小范围时加 `--path`、`--job`、`--kind` 或 `--since <ISO>`。`--min-db` 按查询次数过滤，`--min-tx` 和 `--min-duration` 分别按事务和总耗时过滤，单位为毫秒。

## 查询成本回归

一条宽事件里 `dbQueries > 10` 是排查线索。判断是否存在 N+1 查询，关键在于同一请求里多返回几行数据，SQL 次数会不会随行数增长。

| 场景           | 怎么验证                                                                                                  |
| -------------- | --------------------------------------------------------------------------------------------------------- |
| 首屏或搜索     | 看实际发出的请求。树折叠时只取根层，展开后只查对应子节点。列表要核对每页条数与游标。                      |
| 逐行读取关联   | 固定筛选条件和页大小，分别让结果返回 1 条和多条。先确认新增数据确实在这一页，再比较 SQL 次数。            |
| 写入后回读     | 连同缓存失效后的回退路径一起记录。删掉多余查询后，核对响应和审计快照。加锁或重新鉴权所需的读取应保留。    |
| 大表扫描或聚合 | 在有代表性的数据上用相同参数执行 `EXPLAIN (ANALYZE, BUFFERS)`，比较修复前后的实际行数、循环次数和缓冲块。 |

<!-- module:departments -->

可以对照[用户查询成本用例](../apps/api/src/features/departments/user-query-cost.test.ts)查看如何同时验证业务结果和查询次数。

<!-- endmodule -->

## 缺陷与排障验证

先让同一条行为断言在旧实现上失败，修复后重跑，保留两次结果。如果连续修改仍未解决问题，回到浏览器发出的请求，用响应中的 `traceId` 找到对应宽事件，再检查 SQL 和业务错误码。从第一个偏离预期的环节开始做最小复现。

修订审查指南时，可以从历史缺陷里挑一对修复前后的改动，在新对话中分别交给审查助手，不提前告诉它答案。记录漏报和误报，才能判断指南是否真的有帮助。

## 可选的 Effect 诊断

把 [@effect/tsgo 0.79.0](https://github.com/Effect-TS/tsgo/blob/%40effect%2Ftsgo%400.79.0/README.md) 的 `effect-tsgo` 放进 PATH，或用 `EFFECT_TSGO_BIN` 指向可执行文件。在仓库根目录运行 `node scripts/dev/effect-diagnostics.ts --json`。命令不会安装依赖。

脚本用本地 TypeScript 文件清单核对 Effect 4 插件覆盖，报告三个用正反样本验证过的规则，分别是 `missingEffectContext`、`floatingEffectInVitest` 和 `missingStarInYieldEffectGen`。退出码 `0` 表示覆盖完整且没有命中，`1` 表示发现问题，`2` 表示工具或覆盖检查失败。遇到 `2` 先看 `coverage` 和 `error`，遇到 `1` 看 `findings`。交付前仍需类型检查和行为测试。

## 开发任务评测

`pnpm agent:eval` 用来比较开发助手完成同一任务的表现。它列出任务、核对证据、汇总结果，不会调用模型。以给用户列表加筛选条件为例，可以先查看题目和验收点。

```bash
pnpm agent:eval --json
pnpm agent:eval --task filter
```

每轮使用同一基线的独立工程和新对话。把 `prompt` 交给开发助手，验收人按 `checks` 逐项验证并保存测试输出与差异。裁剪任务使用最小模板。验收一次记一次尝试，失败也计入。每次人工纠正记一次干预。没有采集到 token 用量时填 `null`。

将每轮结果保存成 JSON 数组中的一行。例如，助手加好了筛选，但清空筛选后仍停留在第二页，就可以这样记录。

```json
[
  {
    "task": "filter",
    "passed": false,
    "attempts": 1,
    "tokens": null,
    "interventions": 0,
    "misses": ["清空筛选未重置页码"],
    "evidence": "第 2 页清空后仍请求 page=2"
  }
]
```

用 `pnpm agent:eval --report results.json --json` 查看通过率、首次无干预通过率、平均尝试次数、已知 token 均值、人工干预和遗漏项。先看 `missingTasks` 还有哪些任务没测，再查 `byTask` 的样本量与结果。做得多的任务会更影响 `passRate`。若希望每个已测任务权重一样，看 `coveredTaskPassRate`。最低的单项通过率见 `lowestTaskPassRate`。

### 记录证据与前后配对

每轮验证完成后，在对应工程中立即生成记录。以下示例假设 `--changed` 覆盖了本轮全部改动。

```bash
pnpm verify --changed --json > /tmp/verify-filter.json
pnpm agent:eval --task filter --variant v1 --artifact /tmp/verify-filter.json --json
```

把第二条命令返回的完整对象放进对应结果行的 `receipt`。前后两份报告用相同的任务和变体编号，每组各一行。准备好后再比较。

```bash
pnpm agent:eval --report candidate.json --baseline baseline.json --json
```

比较时会核对 Git 基线或派生锁、Node、依赖锁摘要、已安装领域和任务定义。结果列出哪些组进步或退步，以及尝试次数、人工干预、验证步骤和耗时的变化。差值按候选减基线计算。没有 `receipt` 的旧报告只能单独汇总。

显式传入的参数值不能为空。计划、空报告、执行状态矛盾或单测摘要与步骤不符的报告会被拒绝。根单测有跳过、TODO 或缺少应有结果时，记录会标为 `incomplete`。验证失败或不完整的行不能填通过。

记录保留原报告的 SHA-256，不复制日志，也不执行报告中的命令。环境信息采集自当时的工程，无法证明未提交内容相同或报告来源可信。请保留原报告、代码差异和业务断言，并单独检查权限、持久化、界面和模块裁剪结果。

<!-- module:ai -->

## AI 评估与 OTel 链路

要评估管理台里的 AI 助手，使用 `pnpm ai:eval`。若要比较开发助手改代码的效果，见[开发任务评测](#开发任务评测)。完整模板还有随 `pnpm test` 运行的 `apps/api/src/features/ai/eval.test.ts`。裁剪部门或导出模块后，这份跨模块用例不会交付。

先用 `pnpm ai:eval --dry-run` 预览 `scripts/ai-eval-cases.json` 中的用例和评分维度。下面的命令会调用真实模型，可能产生费用。先确认模型、样本和预算，再按[模型配置定义](../apps/api/src/infra/ai-env.ts)配置并启动 API。真实模型评估默认不进入 CI。

本项目的 `/api/ai/chat` 要求使用已登录测试账号的 Cookie。可通过环境变量 `AI_EVAL_COOKIE` 或参数 `--cookie` 提供。只有目标服务另行支持 Bearer 时，才使用 `AI_EVAL_TOKEN` 或 `--token`。

```bash
pnpm ai:eval --save-baseline .ai-eval/baseline.json
pnpm ai:eval --baseline .ai-eval/baseline.json
pnpm ai:eval --judge --json
```

第一条保存基线。修改提示词、工具描述或 `AI_REDACT_FIELDS` 后再跑第二条对照。第三条额外启用模型评分。API 地址默认 `http://127.0.0.1:3000`，可通过 `AI_EVAL_BASE_URL` 或 `--base-url` 修改。来源校验失败时核对 `AI_EVAL_ORIGIN`。

追踪一次模型调用时，在 `verluma-ai` 下依次查看 `ai.generate`、`ai.step`、`ai.tool`。这些 span 由 `apps/api/src/infra/ai-telemetry.ts` 写入。`apps/api/src/infra/otel.layer.ts` 读取 `OTEL_SERVICE_NAME` 和 `OTEL_EXPORTER_OTLP_ENDPOINT`，为后者拼接 `/v1/traces` 与 `/v1/logs`。当前没有读取 `OTEL_EXPORTER_OTLP_HEADERS`，需要认证头时请扩展 exporter 或通过 Collector 转发。

<!-- endmodule -->
