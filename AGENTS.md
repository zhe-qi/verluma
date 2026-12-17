# Verluma 架构与开发约定

本文件保持少于 150 行。仓库使用 TypeScript、pnpm、PostgreSQL 18。依赖版本与预发布 API 见 [版本基线](docs/versions.md)。

## 架构地图

- `libs/contract` 的 `domains/<domain>` 声明 Zod v4 契约与权限点。注册表聚合得到 `adminContract` 和 `ACTIONS`。
- `libs/authz` 用 Cedar WASM 求值。静态策略和策略模板独立加载，权限变更后同步生成的 Cedar Schema。
- `libs/db/src/schema` 按领域维护表、约束、中文注释与种子贡献。共享时间与主键规则见 `columns.ts`。
- `libs/db-comments` 比对 PostgreSQL 注释，`libs/runtime` 提供 Effect 引导、健康探针、Wide Events 与优雅停机。
- `apps/api` 以 Fastify、oRPC、Better Auth、Effect 和 Hatchet 实现垂直切片。
- `apps/admin` 使用 React、TanStack Router/Query/Form/Table 与 Base UI。默认界面文案为简体中文。
- `libs/registry-plugin` 按已安装领域生成契约、权限、Schema、路由、任务、AI 能力及可选模块的接入点。

## 模块边界

- 核心包含账号、会话、角色、Cedar 动作鉴权和审计写入。
- `apps/api/src/shared/module-manifest.ts` 定义 `ModuleManifest`。
  切片在 `features/<domain>/module.ts` 导出 `moduleManifest`。
- 用 `id`、`deps` 和 `contributes` 声明依赖及扩展。按需贡献 Layer、HTTP 插件、任务、下载处理器、审计留存、看板指标或范围策略。
- 运行 `pnpm gen` 更新注册表，`pnpm gen:check` 校验。调整权限后运行 `pnpm --filter @verluma/authz authz:sync`。
- 部门模块拥有用户归属、角色部门范围与子树查询。核心通过生成的 `scopeStrategy` 访问这些能力。
- 无部门时，超管或显式全量角色可访问全量数据，其余部门范围收窄为本人。历史部门计划投影 SQL 时也按 owner 约束。
- 管理台的可选入口由 `apps/admin/src/config/*.gen.ts` 装配。文件路由、预取、表单、菜单与页面骨架须与安装结果一致。
- 生成派生项目时，按安装结果重建注册表、路由树、Cedar Schema 和干净初始迁移。
- 测试用服务替身在 `apps/api/src/testing/stubs/`。生产配置必须拒绝测试提供方，包括最终解析出的 AI 模型。

## 核心工程约定

1. 编写 Effect 代码前完整阅读 `apps/api/node_modules/effect/AGENTS.md`。
   使用 `Context.Service`、`Context.Reference` 和 `Effect.fn`。服务按 Guard Clause 线性编排。
   预期错误使用 `ERROR_CATALOG` 的 TaggedError。缺失记录显式返回错误，禁止伪造 ID 或时间兜底。
2. `Effect.promise` 拒绝会产生 Defect。需忽略预期错误时使用 `tryPromise` 与 `ignore`。
   在生成器中用 Effect 组合子处理异常和资源回收，使用 `Cause.pretty` 记录失败原因。
   失败回写与补偿删除使用 `uninterruptible`。HTTP 和 Worker 执行边界透传完整 Context 与 AbortSignal。
3. 状态跃迁、库存或金额使用带旧状态条件的原子更新与 `RETURNING`。零行按业务语义返回冲突。
   事务仅执行数据库操作。外部通知、队列与缓存失效移到提交后。禁止跨并发 Fiber 共享 `CurrentTx`。
4. 默认单租户。列表依次用 `resolveDataScope`、`toScopeSql` 投影行权限，单行操作显式检查可见性。
   多租户按需启用 PostgreSQL RLS、`withTenant` 与租户维度的 Redis、SSE、S3 键。
5. 契约路径相对，输出纯 JSON。日期在契约中传 ISO 字符串，后端使用 Effect Clock 和 Temporal。
   `libs/*` 与 API 的相对导入带 `.ts` 后缀，内部包通过 exports 或子路径访问。管理台支持 `@/`。
6. 遇疑似手机号、身份证或真实姓名等字段，先与用户确认加密或脱敏需求。
7. 保持最小 Diff。修改 TS、lint、format、knip 配置、静态 Cedar 策略及迁移门禁须明确授权，新增 npm 依赖先确认。
   可复现缺陷用同一行为断言验证修复前后。连续修复仍失败时，保留证据并定位调用链首次偏离点。
8. 标识符、路径、环境变量和提交前缀用英文。Why 注释、文档、错误提示、Scalar 文档、PG 注释与默认文案用简体中文。
9. `logic.ts` 只做纯计算。有限状态用语义化判别联合，消费端用 `match(...).exhaustive()` 收口。
   `repo.ts` 只依赖 DbService。`service.ts` 负责 Effect 编排。
   `router.ts` 和 `tasks.ts` 为入站适配器。admin/client 通过认证中间件注入 `CurrentActor`。
10. 外键明确删除语义，按用例检查软删除、启停和访问范围。分页和聚合先明确单位，避免连接导致重复计数。
    列表按页取，树按层取。查询成本回归检查实际请求范围、SQL 次数与代表性数据执行计划。

## 安全与验证

- 配置读写复用同一校验与规范化规则。高风险配置和认证前置查询区分缺失、损坏及异常，失败时关闭访问。
- 密码、Passkey、2FA 等入口对齐禁用态、强制改密及行锁。AI 工具审计、历史回放和资源上传沿用权限与限额。
- 运行态仅加载活跃角色和有效部门。管理态防越级、绑定替换和审计前值包含未软删的停用角色，并在事务内锁定。
- 两阶段领取与清理回写同处中断掩码。外部 SDK 边界保留真实窄测试，认证负例同时断言精确状态码与持久化副作用。
- 可包含分隔符的复合标识符使用可逆元组编码。异常应提供诊断、隔离故障或执行恢复；确需忽略时就地说明原因。
- 个人可重建库可用 `db:push`，共享库使用版本化迁移和官方迁移器，核对锁、超时及增量升级。
- 服务单测使用 Vitest 与 `@effect/vitest`。安全与并发测试需要真实 PostgreSQL、Valkey 时配置对应测试 URL。

## 选择性采纳上游修复

- 在派生工程根目录执行 `pnpm verluma updates --json`。旧工程从上游正式发布说明中的克隆命令启动 CLI。[Verluma 发布](https://github.com/zhe-qi/verluma/releases)
- 用 `pnpm verluma patch <修复 ID> --json` 获取补丁和下一步，按返回的命令应用。遇冲突先查看三方内容，保留业务意图。只在确有业务取舍时询问维护者。
- 执行返回的重建和增量步骤，再用 `patch <修复 ID> --verify` 验证、`patch <修复 ID> --accept` 写入 `verluma.lock`。中断后在同一工作树重跑 `patch`，完成后重跑 `updates` 列出剩余修复。

## AI 开发入口

- `pnpm context` 列出领域，`pnpm context users --json` 返回已安装切片、页面、权限及测试。已有业务变更参考[扩展流程](.agents/skills/extend-existing-feature/SKILL.md)。
- 先用 `pnpm verify --changed --plan` 查看检查范围，执行时去掉 `--plan`。可改用 `pnpm verify <文件路径>`。开发指引或工具变更运行 `pnpm agent:check`。
- 用 `--explain --json` 只读查看逐文件依据和缺失测试。实际执行加 `--json`，检查 `unitResults` 与 `rerun`。脚本类型单独跑 `pnpm verify --scripts`，版本与信任例外查 `pnpm context --toolchain`。
- 用 `pnpm verify <文件路径> --compare-tests --json` 核对根单测漏选线索。独立验收可用 `pnpm agent:eval` 记录实际报告并配对比较。
- 任务评测、诊断、服务用例和模块接入见[开发流程](docs/ai-workflow.md#按任务选择入口)。

## 资产索引

- [安全不变量](docs/security.md)、[测试指南](docs/testing.md)、[领域词汇](docs/glossary.md)、
  [开发与排障](docs/ai-workflow.md)。
- `libs/contract/src/core` 提供分页、游标、纯 JSON 原语、路由与审计声明。非生产 API 的 `/doc` 展示各作用域。
- `apps/api/src/shared` 提供认证主体、范围计划与 SQL 投影、SSE、错误映射和 DTO 投影。
- `apps/api/src/infra` 提供 DB 事务、Redis、存储与任务适配。
  限流用 Fastify 插件，分布式锁用 redlock-universal，重试用 Effect Schedule。
- `apps/api/src/features/_template` 与 `.agents/skills/new-vertical-slice` 提供切片样板。
  优先复用已有资产，同类用例达到三处再提炼。
- `pnpm slice` 生成切片，`pnpm logs` 查询开发宽事件。符号引用和重命名使用本地 TypeScript MCP，批量语法迁移用 `pnpm codemod`。
- `pnpm check:ci` 检查完整工程。派生工程用 `pnpm test <测试路径>` 定向验证。
- 模板仓用 `pnpm test:scope core` 或 `pnpm test:scope <模块>` 验证对应单测。PR 按变更选择装配场景，`node scripts/template/verify-matrix.ts` 验证完整矩阵。
