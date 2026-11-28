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
