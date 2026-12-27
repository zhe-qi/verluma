---
name: ast-codemod
description: 在 Verluma 做跨文件 AST 结构化搜索/改写时使用。符号级重命名使用本地 TypeScript MCP 的 references 和 rename；批量语法迁移用 ast-grep（pnpm codemod）。
---

# 符号级重构与 AST 改写

## 工具分工

按[核心工程约定](../../../AGENTS.md#核心工程约定)区分符号操作与语法迁移。

| 场景 | 首选工具 |
| :--- | :--- |
| 改一个符号（函数/类型/字段）的名称 | MCP `references` → `rename`（显式传 `dry_run: true` 预览） |
| 查某个位置的真实类型/JSDoc | MCP `hover` |
| 改文件后确认类型错误 | MCP `diagnostics` |
| 批量语法迁移（API 换姿势、Zod/React/CLI 升级） | `ast-grep`（`pnpm codemod`） |
| 纯文本配置/文档替换 | `rg` / 编辑器，但不要用于符号级重构 |

本地 MCP 已写入 `.mcp.json`（`verluma-ts-symbols`），由支持 MCP 的客户端启动；手工调试可运行 `pnpm mcp:ts`（stdio，日志走 stderr）。

## 符号级重命名流程（MCP）

1. 用 `references` 查看调用点。传入 `file`、`line`、`character` 时，行和列从 0 开始。
2. 调用 `rename`，传入定位参数、`new_name` 和 `dry_run: true`。核对预览文件及已有 diff；省略 `dry_run` 会直接写盘。
3. 核对后对同一目标显式传 `dry_run: false` 执行，审查 diff 后按[验证约定](../../../AGENTS.md#验证)检查受影响的调用点。

## AST 批量改写流程（ast-grep）

```bash
# 1. 预览匹配（默认不写盘）
pnpm codemod --pattern 'z.string().email()' --rewrite 'z.email()' --lang ts --glob 'libs/**/*.ts'

# 2. Agent 可读的 JSON 预览
pnpm codemod --pattern 'z.string().uuid()' --rewrite 'z.uuid()' --lang ts --json

# 3. 确认后写盘
pnpm codemod --pattern 'z.string().email()' --rewrite 'z.email()' --lang ts --glob 'libs/**/*.ts' --apply
```

- 模式是 **tree-sitter AST pattern**，不是正则；用 `$A`、`$$$ARGS` 等元变量。
- 先缩小 `--path` / `--glob`；跨包迁移再放宽到 `apps/` + `libs/`。
- 不确定匹配边界时加 `--strictness ast|relaxed|signature` 对比结果。
- 禁止用 ast-grep 做符号重命名（会漏掉重导出/同名字段）；改符号名用 MCP。
- `--apply` 前检查已有的暂存和未暂存改动。执行后对照预览审查 diff，按改动范围验证。需要撤销时仅反向应用本次补丁。

## 典型安全迁移

- Zod v4：`z.string().email()` → `z.email()`，`z.string().uuid()` → `z.uuid()`。
- 统一内部 API 调用：先用 `references` 确认调用点，再设计 AST pattern。
- 不要批量改写 Effect/SQL/权限判断；这些必须逐处人工审查并由测试兜底。
