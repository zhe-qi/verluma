# AI 编程工作流（Verluma 自有 Skills + CLI）

> 上游库文档在 `.agents/skills/`；这里收录**项目自有**工作流 Skill、确定性脚手架与开发态可观测性入口。

## 项目自有 Skills

| Skill                | 触发场景                          | 关键产物                                            |
| :------------------- | :-------------------------------- | :-------------------------------------------------- |
| `new-vertical-slice` | 新增后端切片 / 业务域             | 契约 → FCIS 四文件 → 权限点 → 聚合接线 → 验收       |
| `safe-db-migration`  | 改 PG Schema、生成/审查迁移       | `drizzle-kit generate` + DDL 门禁 + 中文注释同步    |
| `cedar-policy`       | 新增权限点、改 `.cedar`、排查 403 | `ACTIONS` SSOT + `authz:validate` + Wide Event 排查 |
| `admin-crud-page`    | 新增管理台列表/详情/表单          | `<Can />`、`applyServerError`、`ListPageShell`      |
| `adversarial-review` | 合并前只读对抗审查                | 状态机/数据范围/事务/PII/契约漂移/水测试清单        |
| `ast-codemod`        | 跨文件符号重构 / AST 批量迁移     | MCP `references` / `rename` + `pnpm codemod`        |

## 脚手架：`pnpm slice`

```bash
pnpm slice order-note --group system --label "订单备注" --wire --dry-run
pnpm slice order-note --group system --label "订单备注" --wire
```

- 默认生成**纯规则切片**：状态跃迁 contract、`logic.ts` 纯核心、Effect 壳、薄路由、property test、切片 README。
- `--wire` 接入权限、契约聚合与 API 路由，并同步 Cedar schema。预览与执行使用相同选项。
- DB-backed CRUD 不在脚手架里硬生成；按切片 README 从 `params` / `roles` / `users` 黄金切片扩展。
- 生成文件冲突时默认拒绝写入；`--force` 覆盖前先确认 diff。

## 开发态可观测性：`pnpm logs`

Wide Event 开发态落盘 `.logs/dev.ndjson`（含 `⚠ suspected N+1` / `⚠ slow transaction`）。Coding Agent 用只读 CLI 自查：

```bash
pnpm logs -- --trace <traceId> --verbose     # 按错误响应里的 traceId 查完整请求
pnpm logs -- --warnings --limit 50           # N+1 / 慢事务
pnpm logs -- --errors --status 5xx --summary # 错误聚合
pnpm logs -- --job export-csv --follow       # 跟踪异步任务
pnpm logs -- --min-duration 500 --json       # 机器可读
```

- 时间过滤用绝对 ISO：`--since 2026-11-26T10:00:00Z`。
- 过滤器：`--trace` / `--status 4xx,5xx` / `--path` / `--job` / `--kind` / `--min-db` / `--min-tx` / `--min-duration`。
- 凭据已在 Wide Event 单一出口脱敏；仍不要把 `fields` 原样贴到公开 issue。

## 查询成本回归

按一次用户操作检查预取、页面请求、service、repo 和实际 SQL。Wide Event 的 `dbQueries > 10` 告警可用于定位可疑请求。固定多查一次或单条 SQL 扫描大量记录时，应针对具体行为取证。

| 场景                         | 验证方法                                                                                                                                                                                                                  |
| :--------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 首屏或搜索取数过多           | 在页面入口记录请求。部门树折叠时只请求根层，展开后只请求对应父节点的子层。分页搜索核对请求的页大小和续查游标。只需展示「加载更多」时可多取一行判断有无下一页。                                                            |
| 逐行读取关联                 | 用同一身份、过滤条件、页大小和缓存状态，分别请求有 1 条和多条主记录的非空页。确认新增记录实际出现在页内、关联结果正确，比较实际 SQL 次数是否随主记录数增长。                                                              |
| 写后回读或重复聚合           | 记录触发问题的路径及 SQL；包括有缓存时的失败回退路径。断言多余的读取消失，并核对响应、审计快照等消费结果。重新鉴权、锁定记录或读取更新快照时保留所需查询。                                                                |
| 大表分页、精确计数或聚合扫描 | 对实际生成的只读 SQL，在代表性 PostgreSQL 数据和相同参数下比较修复前后的 `EXPLAIN (ANALYZE, BUFFERS)`。检查权限谓词、排序、各节点的实际行数、循环次数及缓冲块访问量。小表顺序扫描可能合理；页大小也不能代表实际扫描行数。 |

回归用例沿用同一条行为断言核对修复前后。查询次数按具体用例比较；例如，按用户分页后批量取角色，两次查询可保持清晰的分页语义。[GitLab 查询次数测试](https://docs.gitlab.com/development/database/query_recorder/) · [PostgreSQL 18 执行计划](https://www.postgresql.org/docs/18/using-explain.html)

**已验证的样例。** 在独立上下文审查用户更新片段时，原清单接受了写后回读；加入查询成本项后，审查指出了可复用的写入结果，并接受了复用结果的对照片段。用 PGlite 运行同一条测试，旧实现写后发出 3 条详情 SQL，修复版为 0 条。另一个逐用户查角色的对照实现，在一页从 1 人增至 20 人时由 2 条增长到 21 条，批量实现的查询次数保持一致。[用户查询回归用例](../apps/api/src/features/users/query-cost.test.ts)

## 符号级代码智能：`.mcp.json` + TypeScript 7 API

`.mcp.json` 注册了本地 stdio MCP `verluma-ts-symbols`，由支持 MCP 的 Coding Agent 自动启动：

| 常用工具                     | 用途                                      |
| :--------------------------- | :---------------------------------------- |
| `find_symbol` / `definition` | 按名称查符号 / 跳到声明                   |
| `references` / `hover`       | 查引用 / 读取类型和文档                   |
| `diagnostics`                | 查询文件诊断                              |
| `rename`                     | 重命名符号，先显式传 `dry_run: true` 预览 |

```bash
pnpm mcp:smoke   # 临时项目中检查工具清单、跨文件重命名预览和文件内容
```

- 用 `file`、`line`、`character` 定位时，行、列均从 0 开始。客户端可通过 `tools/list` 查看当前工具及参数。
- 先查 `references`，再以 `new_name` 和 `dry_run: true` 调用 `rename`，核对预览涉及的文件和已有 diff。省略 `dry_run` 会直接写盘。执行时显式传 `dry_run: false`，随后检查 diff 并运行 `pnpm typecheck` 和相关测试。
- `pnpm mcp:ts` 启动 stdio 服务。升级 TypeScript 或 MCP 适配器后，运行上面的冒烟命令。

## AST 结构化改写：`pnpm codemod`

```bash
# 预览（默认不写盘）
pnpm codemod -- --pattern 'z.string().email()' --rewrite 'z.email()' --lang ts --glob 'libs/**/*.ts'
# Agent 可读预览
pnpm codemod -- --pattern 'z.string().uuid()' --rewrite 'z.uuid()' --lang ts --json
# 确认后写盘
pnpm codemod -- --pattern 'z.string().email()' --rewrite 'z.email()' --lang ts --glob 'libs/**/*.ts' --apply
```

- `pnpm codemod` 是 `ast-grep run` 的安全包装：默认预览，`--apply` 才 `--update-all`。
- 模式是 AST pattern，不是正则；用 `$A` / `$$$ARGS` 元变量，先缩小 `--path`/`--glob`。
- AST 改写用于批量语法迁移；符号重命名使用 MCP `rename`。
- 写盘前检查目标文件已有的工作区与暂存区差异；写盘后审查本次差异并运行 `pnpm check`。需要撤销时仅反向应用本次补丁，保留同文件的其他改动。

## 推荐闭环

```text
在非生产 API 的 /doc 查看 Scalar 接口文档
  → pnpm slice / 手工契约
  → 写 logic.ts + property test
  → 跨文件重构：references → rename 预览 / pnpm codemod
  → pnpm typecheck && pnpm test
  → pnpm mutation（只跑变更）
  → pnpm logs -- --trace ...（开发态验证）
  → pnpm check
```

- 同类模式出现第 3 次再抽象；不要抽万能 `BaseCrudService`。
- 任何 PII 字段先暂停询问用户；不要擅自加密/脱敏。

## 可选工作流：用 OpenSpec 约定业务行为

常规增删改查和局部修复可以直接沿用上面的开发流程。当一条业务规则同时影响管理台、API 和后台任务，需要多人或多个开发会话共同实现时，可以在自己的项目中启用 OpenSpec。例如，设计按部门导出用户的功能时，先约定「提交导出后、生成文件前，管理员失去该部门的访问权限」时任务应如何处理，再把约定写成验收场景，用集成测试验证。规格记录业务行为，接口字段和校验规则以 `libs/contract` 为准。接入步骤见 [OpenSpec 官方指南](https://github.com/Fission-AI/OpenSpec#quick-start)。

## 可选工作流：发版前用 Cloudflare `security-audit-skill` 做全仓安全审计

日常 PR / diff 审查继续走项目自有的 [adversarial-review](../.agents/skills/adversarial-review/SKILL.md)（快、贴合 Verluma 架构红线）。当临近发版、跨阶段里程碑，或对认证、鉴权、Webhook、MCP/A2A 等核心安全边界做大改后，可用 Cloudflare 开源的 [cloudflare/security-audit-skill](https://github.com/cloudflare/security-audit-skill) 做一次全仓或重点子域的深度审计。

- **核心机制**：六阶段文件落盘流水线（侦察建图与 `coverage-ledger.json` 覆盖账本 → 按单元分派隔离子 Agent 狩猎 → **全新独立验证 Agent 尝试证伪** → JSON Schema 校验输出 `confirmed` / `needs_validation` / `rejected` → 独立复核 → 输出报告），支持跨多次运行增量补扫。
- **Verluma 重点审计面**：`apps/api/src/http/`（Fastify 插件链、Better Auth 会话与 Bearer 透传、SSE、MCP、A2A、Webhook 验签）、`libs/authz/`（Cedar 策略求值与边界）、`apps/api/src/shared/`（`resolveDataScope()` 部门范围隔离、事务边界）以及异步任务权限失效窗口。
- **运行要求**：按上游要求在隔离容器或受限沙箱内执行；审计产出的 `architecture.md`、`coverage-ledger.json`、`findings.json` 与报告放在工作区外或临时忽略目录，不直接混入业务提交。

```bash
npx skills add https://github.com/cloudflare/security-audit-skill --skill security-audit
```

## 可选外部 Skills：按需选用 `mattpocock/skills`

不建议整仓安装 [mattpocock/skills](https://github.com/mattpocock/skills)，也不要在 Verluma 中执行其 `setup-matt-pocock-skills`（会生成独立 `docs/agents/` 规范，与现有 `AGENTS.md` 和 `.agents/skills/` 冲突）。日常开发中可按需单独选用以下 3 项（推荐装在个人全局目录）：

- **`grill-me` / `grill-with-docs`（需求与边界拷问）**：开启新业务域或设计复杂状态机前，顺着决策树把边界条件、异常流与取舍问清再写代码；`grill-with-docs` 会结合仓库现有文档反问，适合跨端需求。
- **`handoff`（跨会话交接）**：大需求拆分多个会话推进时，将现状、关键决策、踩坑与下一步压缩为结构化交接稿，减少新会话重新摸底成本。
- **`improve-codebase-architecture`（架构体检）**：偶尔作为只读顾问检查模块耦合与“浅模块”问题；实际重构仍以 Verluma 的 FCIS 四文件边界与 Rule of Three 为准。

## Superpowers 借鉴清单

以下复选框供每次任务按场景使用。审查 Skill 的维护入口在其 `SKILL.md`，可复现 Bug 的验收和连续修复无效时的排障要求见根目录 [AGENTS.md](../AGENTS.md) 第 7 条。

- [ ] **修改审查 Skill 前，用历史 diff 做一次盲测。** 选一份已知修复结果的改动，只给审查者看缺陷版本的 diff 和必要上下文，另存预期发现。例如，列表查询按部门过滤，分页总数却统计了全表。先用当前版本的 `adversarial-review` 审查，看它能否指出遗漏过滤的查询、受影响的 `total` 字段及可见影响。若漏报，再调整 Skill，用新会话在相同输入上复测，同时核对新增发现有无误报。保留两次输出，作为此次修订的依据。[项目审查 Skill](../.agents/skills/adversarial-review/SKILL.md) · [上游做法](https://github.com/obra/superpowers/blob/main/skills/writing-skills/SKILL.md)

- [ ] **修复可复现的 Bug 时，让同一条行为断言先失败、再通过。** 例如，部门树要求展开时才加载子级，可在浏览器测试中记录子级请求：等待根节点呈现，断言尚未请求子级；展开一个有子级的节点，再断言只请求了该节点的子级。先在旧实现上确认失败原因是提前发起了请求，再修复并重跑同一用例。验收时记录用例名、原先失败的断言及修复后的结果。[项目测试指南](./testing.md) · [上游做法](https://github.com/obra/superpowers/blob/main/skills/test-driven-development/SKILL.md)

- [ ] **跨层故障或连续修复无效时，找出行为第一次偏离预期的位置。** 例如，管理台保存失败时，先在浏览器确认请求是否发出、响应是什么；若响应带有 `traceId`，用 `pnpm logs -- --trace <traceId> --verbose` 查同一次请求。对照请求参数、业务错误码和已有数据库操作记录，选一个能解释现象的原因，并写下什么观察结果能排除它。用最小复现验证，再决定修改哪一层。排障记录应能回答“哪一步开始出错，哪条证据支持这个判断”。[上游做法](https://github.com/obra/superpowers/blob/main/skills/systematic-debugging/SKILL.md)

### 首次验证记录

- **审查。** 两次独立盲审使用同一份构造的分页改动，唯一区别是 `total` 的取值。有缺陷的版本对全部记录计数，审查指出了泄露的字段和影响，并给出跨范围测试建议。改为对可见记录计数后，另一场审查给出可以合并的结论。
- **回归。** 在 Vite 测试进程内临时启用折叠分支预取。Chromium 中子行仍然隐藏，但首次展示的请求记录多出了根部门 ID，部门树用例在该断言失败。移除变异后，登录准备与同一部门树用例均通过。测试使用模拟 API。
- **日志。** 用已有开发日志中一条 HTTP 401 的完整 `traceId` 查询，精确核对 JSON 输出只命中该请求，并验证 `--verbose` 输出。此次验证覆盖日志检索；具体故障仍需结合请求和服务端证据判断原因。
