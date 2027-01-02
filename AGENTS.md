# Verluma 开发约定

仓库使用 TypeScript、pnpm、PostgreSQL 18。预发布 API 见[版本基线](docs/versions.md)。

## 核心工程约定

- 保持最小 Diff，优先复用相邻实现。同类用例达到三处再提炼。
- 新增 npm 依赖先确认。修改 TS、lint、format、knip 配置、静态 Cedar 策略及迁移门禁须明确授权。
- 涉及疑似手机号、身份证或真实姓名的字段，先与用户确认加密或脱敏需求。
- 标识符、路径、环境变量和提交前缀用英文。注释、文档、错误提示、Scalar 说明、PG 注释和默认文案用简体中文。
- 编写 Effect 前先安装依赖并完整阅读 `apps/api/node_modules/effect/AGENTS.md`。事务、补偿和并发见[后端写入与中断](docs/ai-workflow.md#后端写入与中断)。
- 遵循 `.oxlintrc.json` 中的 `verluma/*` 架构规则：后端禁止裸 `new Date()` / `Temporal.Now`、`Effect.gen` 内 `try/catch`。保持 `logic.ts` / `service.ts` / `repo.ts` 分层边界。完整映射联合类型时用穷举 `switch` 或 `match(...).exhaustive()`。
- [依赖图检查](docs/ai-workflow.md#定位跨文件架构违规)覆盖重新导出、函数包装和字面量动态导入。纯逻辑只用类型时写 `import type`。用 `pnpm run arch` 定位首跳，`pnpm run arch --json` 查看完整诊断。验证计划已含 `arch` 或 `check:static` 时不必另跑。
- 高精度计算统一直接使用 `effect/BigDecimal`，不做二次封装。优先从十进制字符串或 `bigint` 构造，避免用 `number` 做中间运算。除法和舍入须明确业务精度与舍入规则。
- 符号引用和重命名用本地 TypeScript MCP，批量语法迁移用 `pnpm run codemod`。

## 模块边界

- 用 `pnpm run context` 列出领域，`pnpm run context users --json` 查看切片、页面、权限、测试和相关 Skill。
  已知操作时，用 `pnpm run context users --operation assignRoles --json` 查契约、路由和直接调用，按实际改动用 `verify --plan` 核对选测。
  新增、扩展或排障见[开发流程](docs/ai-workflow.md#按任务选择入口)，业务概念见[领域词汇](docs/glossary.md)。
- 契约用相对路径，输出纯 JSON，日期传 ISO 字符串。`libs/*` 和 API 的相对导入带 `.ts` 后缀。
- 默认单租户。改动认证、数据范围、AI 工具、上传或迁移前查阅[安全不变量](docs/security.md)。
  列表用 `resolveDataScope(actor, action)` 和 `toScopeSql`，单行用 `assertDataScopeAccess(actor, action, target)`。多项必要权限取交集，转授权逐项检查，管理态包含未软删的停用角色。
- 核心通过生成的注册表使用可选模块。增删模块须同步管理台入口，检查未安装场景。
  运行 `pnpm run gen` 更新注册表，`pnpm run gen:check` 校验。权限在各域 `libs/contract/src/domains/<domain>/permissions.ts` 维护，变更后运行 `pnpm run gen` 与 `pnpm --filter @verluma/authz authz:sync`；管理台路由和文案变更分别用 `pnpm --filter @verluma/admin routes:generate` 和 `pnpm --filter @verluma/admin i18n:compile`。
- 派生工程（根目录含 `verluma.lock`）用 `pnpm run verluma updates --json` 查看[上游修复和采纳步骤](README.md#选择性采纳上游修复)。

<!-- template:start -->

- 初始化项目按 [initialize-verluma](.agents/skills/initialize-verluma/SKILL.md) 在仓库外新建副本，仅限空库，记录上游基线。存量工程保留迁移和账本，只追加增量。
- 源仓模块地图见 `scripts/template/modules.mjs` 和 `scripts/template/modules.gen.mjs`。改动可裁剪文件时须保留 `<!-- module:... -->` 与 `<!-- template:start -->` 标记及对应结束标记。开发脚本测试用 `pnpm run test:tools`。`apps/docs` 为独立工作区，不由根 `pnpm run check:ci` 校验。

<!-- template:end -->

## 验证

- 开发时按行为选最小有效验证。局部间距、颜色、字号、静态文案或注释只需复核差异和编辑器诊断。遮挡、响应式、可访问性或交互改动验证对应场景。可复现缺陷沿用已有失败证据，用同一行为断言复验；连续失败时定位调用链首次偏离点。
- 交付时只补本次行为的证据缺口。认证、权限、数据隔离、写入、撤权、删除、幂等、回执和迁移按涉及的风险实测，模拟页面不能替代服务验证。并行任务由主代理合并路径和有效结果，共用登录、端口或数据库的检查排队执行。
- 影响不明或涉及共享行为时先用 `pnpm run verify --changed --plan` 核对范围。并行改动用本任务全部路径替换 `--changed`，含生成物、删除和重命名两端。范围匹配时执行 `pnpm run verify --changed` 或对应的显式路径命令；仅跨文件或模块不要求扩大。用 `--explain --json` 查原因，`--collect` 核对页面清单。
- 遇到整层或大量页面，优先直接跑相关用例。仅当定向检查不能覆盖本次风险且需要本地验收时用 `--allow-wide`。普通管理台迭代可用 `--quick`。核对暂缓项，必要行为本地补齐，已确认由 CI 覆盖的其余回归可留给 CI。
- 修复后优先复跑失败和新增影响项，可用 `pnpm verify --resume <任务标识> --plan` 预览。输入未变的有效结果不重复跑。说明实跑、沿用及未验证范围，满足验收条件即结束。
- 指引变更由 verify 检查引用，开发工具变更运行 `pnpm run agent:check`，已有等效步骤不重复。脚本类型可合并传入 `--scripts`。
- 真实服务、模块组合与定向测试见[测试指南](docs/testing.md)。仅在明确要求、复现 CI 或完整交付验收时运行 `pnpm run check:ci`。
