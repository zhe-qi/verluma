# AI 开发命令与核验清单

## 按任务选择入口

`pnpm context` 列出当前业务领域。用 `pnpm context users --json` 查询契约、后端、权限、前端路径、路由和同目录测试。支持分组路径和路由键。单领域结果中，`extraTests` 是当前安装下与该领域有关的额外回归。`guides`、`skills` 和 `versions` 提供适用指引、技能入口与本地版本。索引从当前源码即时生成，dependencies 表示模块清单声明的硬依赖，跨域调用另查引用。

| 任务                 | 入口                                                               |
| -------------------- | ------------------------------------------------------------------ |
| 字段、筛选、批量操作 | [扩展已有业务](../.agents/skills/extend-existing-feature/SKILL.md) |
| 接入模块             | [可选模块](../.agents/skills/add-optional-module/SKILL.md)         |
| 请求或任务失败       | [运行时排障](../.agents/skills/debug-runtime/SKILL.md)             |
| 事务、权限或并发     | [服务回归测试](../.agents/skills/write-service-test/SKILL.md)      |
| 查询数量和执行计划   | [查询优化](../.agents/skills/optimize-query/SKILL.md)              |

```bash
pnpm verify --changed --plan --json
pnpm verify --changed
pnpm verify --changed --base origin/main --plan
pnpm verify apps/api/src/features/users/logic.ts
pnpm verify apps/api/src/features/users/repo.ts --explain --json
pnpm verify --scripts --json
pnpm context --toolchain --json
pnpm agent:check
```

默认比较 HEAD 与当前文件，并包含未跟踪源码。无 Git 历史的派生项目直接传文件路径。计划只读，运行遇错即停。加 `--json` 时 stdout 输出计划、状态和完成步数，子进程日志进入 stderr。

- `--explain` 只生成计划。逐项看 `explanations` 中的领域、单测范围、端到端用例和单文件复跑命令。模板仓另有 `delivery`，列出交付规则、可选模块归属、测试夹具、所需模块组合和内容改写标记。派生工程该项为 `null`。实际执行以合并后的 `steps` 为准。
- `fallbackPaths` 列出导致全量回退的未覆盖路径。`extraTests` 是当前可用的跨域回归，`unavailableTests` 是规则命中但本地不存在的测试，先核对安装模块和文件名。`notes` 标注未纳入验证的内容。
- 执行后按顺序查看 `executions` 的退出码、信号和耗时。仅当本次静态检查明确报告缓存命中时填写 `cache`。失败时 `failedStep` 是从零开始的步骤下标，规划前错误看 `phase`。可将 `rerun` 按参数数组交给进程执行，修复后仍要跑完整原计划。
- 真实运行的根单测结果写入 `unitResults`。先看 `failedFiles`、`skippedFiles` 和 `skipped`，文件加载失败时失败断言数可能仍为零。跳过时 `environmentHints` 只提示源码引用的环境变量名，具体原因以日志为准。`null` 表示没有根单测报告。Browser、Playwright 和模板用例另看各自输出。
- `--scripts` 可以单独运行，也能加到文件或变更验证前。它在临时目录生成项目，检查 `scripts/**/*.ts` 及存在时的 `apps/api/dev/experiments/**/*.ts`，不检查 JS 文件本身，排除需放入派生工程数据库包才能运行的 `verify-database.ts`。默认检查范围不变。
- `context --toolchain` 读取当前 Node、pnpm、安装包版本和锁文件摘要，按精确版本对照信任例外与锁定依赖，只显示来源主机。该报告无法证明包的发布者身份或线上镜像版本。
- 多个路径一起验证时按文件合并需求。单独改 `users/repo.ts` 会补选已安装的跨域成本与并发用例，追加 `libs/runtime/src/health.ts` 仍会覆盖健康检查。
- TypeScript MCP 的单文件、批量诊断与代码操作会刷新同一项目中已打开的依赖。无参诊断只汇总当前连接打开过且仍存在的文件。未打开文件或拉取失败时不能据此判定类型通过，最终以编译结果为准。

共享代码可能触发全量测试，模板装配变更还会生成临时工程。浏览器测试需安装 Chromium。交付前仍运行 `pnpm check:ci`。

`pnpm agent:check` 核验本地指引、组件示例、关键依赖版本、日志查询、结构化搜索、测试筛选、切片预览、MCP 跨文件诊断和重命名预览。pnpm 12 直接转发参数，测试路径紧跟 `pnpm test`，不要额外插入参数结束标记。

## 核对测试是否漏选

当业务改动只选出几份测试，或怀疑导入关系跨领域时，先对照当前计划和 Vitest 的依赖判断。第一条命令只生成计划，第二条才执行测试并记录本轮依赖。记录后重跑第一条。

```bash
pnpm verify apps/api/src/features/users/logic.ts --compare-tests --json
pnpm test --experimental.recordDependencies apps/api/src/features/users/logic.test.ts
```

- `comparison.planned` 是原计划选中的根单测文件数。`static` 分析源码引用，`recorded` 依赖本机 Vitest 缓存。浏览器、端到端和模板检查另见 `steps`。计划没有根单测时 `comparison` 为 `null`。
- 先看 `unconditional`。用不存在的探测路径也被选中的文件可能尚无依赖记录，或上次执行失败。两份差集都排除这些文件。若它等于 `discovered`，这一组没有可用的比较依据。`comparableInPlan` 表示计划中有多少文件可参与比较。
- `outsidePlan` 是依赖分析找到、计划未选的候选，`onlyInPlan` 是相反方向。结合实际调用和断言确认是否应补充关联。共享注册表、已过期的记录或尚未执行的条件分支都会影响结果。差集为空也不能替代测试。

## 可选的 Effect 诊断

在 PATH 提供 [@effect/tsgo 0.78.0](https://github.com/Effect-TS/tsgo/blob/%40effect%2Ftsgo%400.78.0/README.md) 的 `effect-tsgo`，或用 `EFFECT_TSGO_BIN` 指向该可执行文件。在仓库根目录运行 `node scripts/dev/effect-diagnostics.ts --json`。命令不会安装依赖。

脚本用本地 TypeScript 文件清单核对 Effect 4 插件覆盖，只展示经正反样本验证的 `missingEffectContext`、`floatingEffectInVitest` 和 `missingStarInYieldEffectGen`。退出码 0 表示覆盖完整且三条规则无命中，1 表示有命中，2 表示工具或覆盖检查失败。先看 `coverage`、`error` 和 `findings`，交付仍需类型检查与行为测试。

## 开发任务评测

`pnpm agent:eval --json` 列出五个固定任务和验收点。每次使用同一基线的独立工程和新对话，给开发助手提供 `pnpm agent:eval --task filter` 中的 prompt，验收人逐项执行 checks，保存测试输出与差异。裁剪任务使用最小模板。计入所有失败尝试，每轮验收算一次尝试，人工纠正计一次干预，未采集到的 token 数填 null。

将结果保存为 JSON 数组，例如以下格式示意。用 `pnpm agent:eval --report <文件> --json` 统计通过率、首次无干预通过率、平均尝试次数、已知 token 均值、人工干预与遗漏项。逐次通过率 `passRate` 可能受高频任务影响。对照 `byTask` 的样本量、首次通过与人工介入，`coveredTaskPassRate` 对已覆盖任务等权，`lowestTaskPassRate` 指出最低通过率。未覆盖的任务单独列在 `missingTasks`，不能当作已验收。只比较同一任务集和条件下的结果，统计命令不启动模型。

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

### 记录证据与前后配对

在每个独立工程里完成验证后立即生成记录。以下命令演示采集格式，实际路径应覆盖该变体的全部改动。

```bash
pnpm verify --changed --json > /tmp/verify-filter.json
pnpm agent:eval --task filter --variant v1 --artifact /tmp/verify-filter.json --json
pnpm agent:eval --report candidate.json --baseline baseline.json --json
```

把第二条输出的整个对象放入对应结果行的 `receipt` 字段。前后两份结果用相同的任务和变体编号，每组各一行。第三条命令核对 Git 基线或派生锁、Node、依赖锁摘要、安装领域和任务定义，输出改善、退步及每组的尝试、干预、验证步骤和耗时差值。差值为候选减基线。未附记录的旧数据只支持单份汇总。

记录保留原报告的 SHA-256，不复制日志或执行其中的命令。计划、空报告和步骤状态矛盾会被拒绝。根单测有跳过或缺少应有结果时，记录标为 `incomplete`。验证失败或不完整的行不得填通过。环境按采集时的工程读取，不能证明未提交内容相同或报告来源可信。验收人仍须保留原报告、差异和业务断言，单独检查权限、持久化、界面和裁剪结果。

## 脚手架：`pnpm slice`

```bash
pnpm slice <name> --group system --label "<中文名>" --wire --dry-run
pnpm slice <name> --group system --label "<中文名>" --wire
```

- 生成纯规则切片（contract、`logic.ts`、`service.ts`、`router.ts`、`*.property.test.ts`、切片 README）；`--wire` 同步权限、`pnpm gen` 与 `cedar.schema.json`。
- DB-backed CRUD 参照 `params` / `roles` / `users` 扩展；文件冲突默认拒写，`--force` 前核对 diff。

## 新增管理台页面与 AI 能力

- 新增管理台页面按 [管理台 CRUD Skill](../.agents/skills/admin-crud-page/SKILL.md)接入路由、权限、预取、加载骨架和双语文案。
- 扩展管理台 AI 助手时，按 [AI 能力接入 Skill](../.agents/skills/extend-ai-capability/SKILL.md)在业务切片的 `ai.ts` 声明能力。`pnpm gen` 更新能力注册表，`pnpm gen:check` 校验生成结果。按改动范围核对工具权限、数据范围、审批和页面上下文。

## 宽事件日志：`pnpm logs`

开发态 Wide Event 落盘 `.logs/dev.ndjson`（含 `suspected N+1` / `slow transaction`）：

```bash
pnpm logs --trace <traceId> --verbose
pnpm logs --warnings --limit 50
pnpm logs --errors --status 5xx --summary
pnpm logs --job export-csv --follow
pnpm logs --min-duration 500 --json
```

- 过滤器：`--trace` / `--status 4xx,5xx` / `--path` / `--job` / `--kind` / `--min-db` / `--min-tx` / `--min-duration` / `--since <ISO>`。

<!-- module:ai -->

## AI 评估与 OTel 链路

- 确定性回归：`apps/api/src/features/ai/eval.test.ts`（纳入 `pnpm test`）。
- `--dry-run` 预览用例和评分维度。真模型评估使用 `scripts/ai-eval-cases.json`，需启动配置了实际模型的 API，默认不进入 CI。模型端点、凭证和容量配置见 [后端环境变量定义](../apps/api/src/infra/env.ts)。

```bash
pnpm ai:eval --dry-run
pnpm ai:eval --cookie "$AI_EVAL_COOKIE" --save-baseline .ai-eval/baseline.json
pnpm ai:eval --cookie "$AI_EVAL_COOKIE" --baseline .ai-eval/baseline.json
pnpm ai:eval --cookie "$AI_EVAL_COOKIE" --judge --json
```

- 参数/环境：`--cookie` / `--token`（`AI_EVAL_COOKIE` / `AI_EVAL_TOKEN`）、`--base-url`（`AI_EVAL_BASE_URL`，默认 `http://127.0.0.1:3000`）、`AI_EVAL_ORIGIN`。改 prompt / 工具描述 / `AI_REDACT_FIELDS` 后用 `--baseline` 对比回归。
- OTel 导出：`apps/api/src/infra/otel.layer.ts` 读取 `OTEL_EXPORTER_OTLP_ENDPOINT`（拼 `/v1/traces` 与 `/v1/logs`）与 `OTEL_SERVICE_NAME`（当前未读 `OTEL_EXPORTER_OTLP_HEADERS`，需认证头须扩展 exporter 或走 Collector）。`apps/api/src/infra/ai-telemetry.ts` 以 tracer `verluma-ai` 生成 `ai.generate` → `ai.step` → `ai.tool` 三层 span。

<!-- endmodule -->

## 查询成本回归

Wide Event 的 `dbQueries > 10` 为可疑信号，逐场景核验：

| 场景         | 核验方式                                                                                 |
| :----------- | :--------------------------------------------------------------------------------------- |
| 首屏/搜索    | 核对入口请求：树折叠只拉根层、展开只拉对应子节点；分页核对页大小与游标。                 |
| 逐行读关联   | 同条件对比 1 条与多条主记录非空页，确认新增记录在页内且 SQL 次数不随主记录数线性增长。   |
| 写后回读     | 记录写路径（含缓存回退）SQL，断言多余读取消失并核对响应与审计快照；需加锁/重鉴权时保留。 |
| 大表扫描聚合 | 用代表性数据与同参数对比修复前后 `EXPLAIN (ANALYZE, BUFFERS)` 的实际行数、循环与缓冲块。 |

<!-- module:departments -->

参考用例：[user-query-cost.test.ts](../apps/api/src/features/departments/user-query-cost.test.ts)。

<!-- endmodule -->

## 缺陷与排障验证

- **可复现 Bug**：先在旧实现上运行目标行为断言确认按预期失败，修复后重跑同一断言并记录两次结果。
- **跨层故障 / 连续修复未果**：保留改动与证据，沿前端请求 → 响应 `traceId` → `pnpm logs --trace <traceId> --verbose` → SQL/业务码定位首次偏离预期的环节，最小复现后再改。
- **修订审查 Skill**：选历史缺陷/修复 diff 对，在新上下文盲测漏报与误报。
