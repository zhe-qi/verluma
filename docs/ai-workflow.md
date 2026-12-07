# AI 开发命令与核验清单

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
pnpm logs -- --trace <traceId> --verbose
pnpm logs -- --warnings --limit 50
pnpm logs -- --errors --status 5xx --summary
pnpm logs -- --job export-csv --follow
pnpm logs -- --min-duration 500 --json
```

- 过滤器：`--trace` / `--status 4xx,5xx` / `--path` / `--job` / `--kind` / `--min-db` / `--min-tx` / `--min-duration` / `--since <ISO>`。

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

## 查询成本回归

Wide Event 的 `dbQueries > 10` 为可疑信号，逐场景核验：

| 场景         | 核验方式                                                                                 |
| :----------- | :--------------------------------------------------------------------------------------- |
| 首屏/搜索    | 核对入口请求：树折叠只拉根层、展开只拉对应子节点；分页核对页大小与游标。                 |
| 逐行读关联   | 同条件对比 1 条与多条主记录非空页，确认新增记录在页内且 SQL 次数不随主记录数线性增长。   |
| 写后回读     | 记录写路径（含缓存回退）SQL，断言多余读取消失并核对响应与审计快照；需加锁/重鉴权时保留。 |
| 大表扫描聚合 | 用代表性数据与同参数对比修复前后 `EXPLAIN (ANALYZE, BUFFERS)` 的实际行数、循环与缓冲块。 |

参考用例：[query-cost.test.ts](../apps/api/src/features/departments/user-query-cost.test.ts)。

## 缺陷与排障验证

- **可复现 Bug**：先在旧实现上运行目标行为断言确认按预期失败，修复后重跑同一断言并记录两次结果。
- **跨层故障 / 连续修复未果**：保留改动与证据，沿前端请求 → 响应 `traceId` → `pnpm logs -- --trace <traceId> --verbose` → SQL/业务码定位首次偏离预期的环节，最小复现后再改。
- **修订审查 Skill**：选历史缺陷/修复 diff 对，在新上下文盲测漏报与误报。
