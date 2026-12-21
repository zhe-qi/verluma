# Verluma 开发约定

仓库使用 TypeScript、pnpm、PostgreSQL 18。预发布 API 见[版本基线](docs/versions.md)。

## 核心工程约定

- 保持最小 Diff，优先复用相邻实现。同类用例达到三处再提炼。
- 新增 npm 依赖先确认。修改 TS、lint、format、knip 配置、静态 Cedar 策略及迁移门禁须明确授权。
- 涉及疑似手机号、身份证或真实姓名的字段，先与用户确认加密或脱敏需求。
- 标识符、路径、环境变量和提交前缀用英文。注释、文档、错误提示、Scalar 说明、PG 注释和默认文案用简体中文。
- 编写 Effect 前完整阅读 `apps/api/node_modules/effect/AGENTS.md`。事务、补偿和并发见[后端写入与中断](docs/ai-workflow.md#后端写入与中断)。
- 高精度计算统一直接使用 `effect/BigDecimal`，不做二次封装。优先从十进制字符串或 `bigint` 构造，避免用 `number` 做中间运算。除法和舍入须明确业务精度与舍入规则。
- 符号引用和重命名用本地 TypeScript MCP，批量语法迁移用 `pnpm run codemod`。

## 模块边界

- 用 `pnpm run context` 列出领域，`pnpm run context users --json` 查看切片、页面、权限、测试和相关 Skill。
  新增、扩展或排障见[开发流程](docs/ai-workflow.md#按任务选择入口)，业务概念见[领域词汇](docs/glossary.md)。
- 契约用相对路径，输出纯 JSON，日期传 ISO 字符串。`libs/*` 和 API 的相对导入带 `.ts` 后缀。
- 默认单租户。改动认证、数据范围、AI 工具、上传或迁移前查阅[安全不变量](docs/security.md)。
  列表用 `resolveDataScope` 和 `toScopeSql`，单行操作显式检查可见性。区分运行态与管理态的角色范围。
- 核心通过生成的注册表使用可选模块。增删模块须同步管理台入口，检查未安装场景。
  运行 `pnpm run gen` 更新注册表，`pnpm run gen:check` 校验。权限变更后运行 `pnpm --filter @verluma/authz authz:sync`。
- 派生工程用 `pnpm run verluma updates --json` 查看[上游修复和采纳步骤](README.md#选择性采纳上游修复)。

## 验证

- 可复现缺陷用同一行为断言验证修复前后。连续修复仍失败时保留证据，定位调用链首次偏离点。
- 先用 `pnpm run verify --changed --plan` 查看范围，再运行 `pnpm run verify --changed`。也可指定文件路径。
- 开发指引或工具变更运行 `pnpm run agent:check`，脚本类型单独运行 `pnpm run verify --scripts`。
- 真实服务、模块组合与定向测试见[测试指南](docs/testing.md)。完整检查用 `pnpm run check:ci`。
