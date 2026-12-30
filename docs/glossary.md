# 领域词汇表

这份词汇表以完整模板为例。手上的项目少了某个目录时，先用 `pnpm context` 看已安装的业务领域，再用 `pnpm context users --json` 这样的命令查实际路径、权限和测试。

如果正在排查「能进页面，为什么看不到这条数据」，先区分三个问题。**认证**确认请求来自谁，**操作权限**决定能不能调用接口，**数据范围**决定能看到哪些记录。启用多租户后，记录还必须属于当前租户。

## 1. 身份、认证与鉴权

### 请求来自谁

- **会话 `Session`** 由 Better Auth 管理。`authMode` 标记本次请求使用 `cookie`、`bearer` 还是 `public`。`sessionId` 还用来把 SSE 和 `readPageContext` 请求发给对应会话。
- **已认证主体 `AuthenticatedUser`** 是 `requireAuthMiddleware` 核验账号状态后提供的用户信息。它带有生效角色的权限、默认范围、单项覆盖、各自的自定义部门和共享的归属子树。判断权限时需要这些信息，只有会话 ID 不够。
- **当前主体服务 `CurrentActor`** 让 Effect 代码读取已认证主体。它是没有默认值的 `Context.Service`，必须在 Effect 的环境类型 `R` 中提供。公开路由误调依赖它的服务会在编译时暴露。可缺省的请求上下文则用 `CurrentRequestContext`，类型是 `Context.Reference`。

定义见 `apps/api/src/shared/request-context.ts`。

### 能做什么

- **权限点 `Permission`** 代表一项操作，例如 `user:read`。`pnpm gen` 汇总各领域的 `permissions.ts`，生成包含 `label`、`group` 和 `mutating` 的动作表 `ACTIONS`。复用 `libs/contract/src/permissions.ts` 的类型，避免另建字符串枚举。
- **角色 `Role`** 同时携带权限点和数据范围。创建后不能改 `code`，Cedar 识别角色时使用不可变的 UUIDv7 主键 `id`。表定义见 `libs/db/src/schema/roles.ts`。
- **鉴权主体 `AuthzPrincipalSlice`** 只包含 Cedar WASM 求值需要的字段。完整用户记录留在应用层。**鉴权资源 `AuthzResourceSlice`** 表示本次操作的对象，仅检查动作时使用 `GLOBAL_RESOURCE`，其 `resourceType` 为 `system`。见 `libs/authz/src/evaluator.ts`。
- **文件资源 `Resource`** 指 `resources` 表中关联存储对象的记录。讨论上传、下载或 `visibility` 时，用「文件资源」区分鉴权语境中的资源。对应权限点有 `resource:read` 和 `resource:write`，契约见 `libs/contract/src/domains/resources/schema.ts`。
- **危险操作复验 `StepUp`** 在用户已经登录后发起。管理端契约可声明 `required`、`always` 或 `mfa`，凭证绑定账号、会话和接口。与登录两步验证的区别见[复验说明](security.md#登录两步验证与危险操作复验)，实现见 `apps/api/src/shared/step-up.ts`。

## 2. 组织与行级数据权限

**组织部门 `Department`** 是部门树上的节点。**数据范围 `DataScopeType`** 是角色能看到哪些记录的规则。给角色授权时，除了比较 `DATA_SCOPE_RANK`，还要检查实际可见的部门。部门表在 `libs/db/src/schema/departments.ts`，范围枚举在 `libs/contract/src/enums.ts`。

| 范围                | 含义                               |
| ------------------- | ---------------------------------- |
| `ALL`               | 全量数据。已启用的租户隔离仍然生效 |
| `DEPT_AND_CHILDREN` | 本部门及下级部门                   |
| `DEPT_ONLY`         | 本部门                             |
| `CUSTOM`            | 明确选中的部门，不自动包含子部门   |
| `SELF_ONLY`         | 归本人所有的记录                   |

部门范围还会放行归本人所有的记录。未安装部门模块时，角色只能配置 `ALL` 和 `SELF_ONLY`。超管或显式全量角色保留全量范围，历史部门范围收窄为本人。

每个角色的 `scopeOverrides` 仅替换已授权操作的默认范围。对同一操作，`resolveActionAuthority(actor, action)` 返回合并后的可见部门 `visibleDepartmentIds`，以及来自该操作完整子树授权的 `subtreeDepartmentIds`。自定义部门只进入前者。跨操作没有统一的可见部门集合。

### 从范围规则到查询

1. `resolveDataScope(actor, action)` 计算**数据范围计划 `DataScopePlan`**。传入多个必要操作时取交集。结果为 `ALL`、`DEPT_SET`、`DEPT`、`SELF` 或空集 `NONE`，这一步不查库。见 `apps/api/src/shared/data-scope/plan.ts`。
2. 列表和统计用 `toScopeSql()` 把计划转换为部门或归属人条件。受限计划缺少可用条件时返回恒假。SQL 放在查询层，避免在 `logic.ts` 或 `service.ts` 拼接 `where`。见 `apps/api/src/shared/data-scope/sql.ts`。
3. 单条记录另用 `assertDataScopeAccess(actor, action, target)` 检查当前用户能否读写目标行。见 `apps/api/src/shared/data-scope/access.ts`。

**租户 `Tenant`** 是业务数据的隔离单位。一个租户里可以有多个部门。项目默认单租户。按需启用 PostgreSQL 行级安全策略（RLS）后，`tenantColumns` 和 `tenantRlsPolicy()` 定义表级约束，`CurrentTenant` 提供当前租户，`withTenant` 在事务中设置 `TENANT_SETTING_KEY` 对应的 `app.tenant_id`。见 `libs/db/src/columns.ts` 和 `apps/api/src/shared/tenant.ts`。

## 3. 架构与契约

**垂直切片（Vertical Slice）** 把同一个业务功能的实现放在一起。契约从 `libs/contract/src/domains/<domain>/` 查起，服务端从 `apps/api/src/features/<slice>/` 查起。两边都支持分组目录。注册表生成逻辑见 `libs/registry-plugin/src/generate.ts`。

**模块清单 `ModuleManifest`** 描述一个模块怎样接入工程。要改变模块标识、依赖、扩展点或可选模块交付的文件，改对应的 `module.ts`，再运行 `pnpm gen`。清单定义见 `apps/api/src/shared/module-manifest.ts`。

| 在切片里要做什么   | 文件         | 职责                                         |
| ------------------ | ------------ | -------------------------------------------- |
| 修改计算或状态规则 | `logic.ts`   | 纯函数，不访问数据库或 Effect 服务           |
| 串起业务步骤       | `service.ts` | 用 Effect 组织业务流程，把数据库操作交给仓储 |
| 调整查询或写入     | `repo.ts`    | 通过 `DbService` 访问数据库                  |
| 接收请求           | `router.ts`  | 把契约输入交给服务，依赖中间件提供的身份     |

- **契约 `Contract`** 用 Zod v4 校验运行时数据，路径相对，不带 `/api` 或 `/v1`。传输内容必须是纯 JSON，日期保留 ISO 字符串，不能在契约里用 `.transform()` 转成 `Temporal`。管理端、客户端和公开入口分别用 `adminProcedure`、`clientProcedure` 和 `publicProcedure`，切片内无需手动调用 `requireAuthenticatedUser`。见 `libs/contract/src/core/meta.ts`。
- **行映射器 `createRowMapper`** 用于单表到响应字段的一一映射。复杂查询用 `WithInstant<Dto, ...>` 描述返回行，按契约挑选字段，避免用 `{ ...row }` 透传数据库整行。见 `apps/api/src/shared/row-types.ts`。
- **应用错误 `AppError`** 用 `appError(code, ...)` 构造。业务错误登记在 `ERROR_CATALOG`，基础设施错误登记在 `INFRA_ERROR_CATALOG`。见 `libs/contract/src/core/errors.ts` 和 `apps/api/src/shared/errors.ts`。
- **当前事务 `CurrentTx`** 是当前 Fiber 的 `Context.Reference`。在 `withTransaction` 中执行数据库操作，把外部调用放到 `onAfterCommit`。并发 Fiber 共享事务会触发 `CrossFiberTransactionDefect`。见 `apps/api/src/infra/db.layer.ts`。
- **当前时刻 `currentInstant`** 从 Effect `Clock` 获取，用 `Temporal` 表达。数据库时间列用 `pgInstant`，业务代码避免直接读取系统时间或写死 ISO 时间。见 `apps/api/src/shared/current-instant.ts` 和 `libs/db/src/columns.ts`。
- **宽事件（Wide Event）** 把一次请求、任务或系统操作的关键信息记在一起。按 `http`、`job`、`system` 区分来源，可查看 `dbQueries`、事务耗时、Cedar 求值和 N+1 告警。开发环境写入 `.logs/dev.ndjson`。见 `libs/runtime/src/wide-event.ts`。
- **SSE 集线器 `SseHubService`** 通过 `publishScope` 按范围推送消息，用 `disconnectScope` 断开对应连接。见 `apps/api/src/shared/sse-hub.ts`。

## 4. AI 助手与治理域

### 助手能读到哪些页面信息

- **路由上下文 `AiRouteContext`** 只接受 `{ pathname }`。服务端从切片的 `AiPageCapability` 声明中查找路径、标题和所需权限，核验后才使用标题。见 `libs/contract/src/domains/ai/schema.ts` 和 `apps/api/src/shared/ai/capability-types.ts`。
- **按需读取页面 `readPageContext`** 需要筛选条件或选中项时才发起。服务端 `readAiBrowserPage` 通过 SSE 的 `data-page-read` 请求数据，浏览器用 `provide-page-context` 回传，Redis Pub/Sub 负责转发。读取绑定提问时的 `sourcePathname`。见 `apps/api/src/http/ai-page-read.ts`。
- **运行时上下文 `<runtime_context>`** 每轮包含 `nowIso`、`timezone`、`actor` 和路由标题等不可信数据。先用 `redactAiFields` 脱敏，再将 `<` 转义成 `\u003c`，与静态 `instructions` 分开。见 `apps/api/src/features/ai/logic.ts`。
- **可恢复的工具错误 `AiActionableToolError`** 用 `kind: 'recoverable_error'` 返回。保留 `code`、`message` 和 `retryable`，必要时附上 `hint` 和最多五个 `candidates`，便于用户重试或消除歧义。见 `libs/contract/src/domains/ai/schema.ts`。

### 提案、执行和历史记录

- **写操作提案 `AiWriteProposal`** 对应普通写卡片。`createPreview` 和 `updatePreview` 固定执行前提，`publicProposal` 生成可展示的预览。卡片处于 `pending` 时仍在等待确认。见 `libs/contract/src/domains/ai/schema.ts` 和 `apps/api/src/shared/ai/write-proposal.ts`。
- **受控操作提案 `Proposal`** 由内置或外部助手发起。`proposals` 保存变更预览、摘要和决定，具体操作决定由本人确认还是由另一名合资格人员复核。见 `libs/contract/src/domains/proposals/schema.ts`。
- **工具执行记录 `AiToolExecution`** 在 `ai_tool_executions` 中保存状态、`scopeSnapshot`、`egressPolicyId` 和脱敏指纹。查工具审计看 `ai_tool_execution_audit_logs`，查管理操作看 `audit_logs`。见 `libs/db/src/schema/ai.ts`。
- **历史快照** 保存当时的结果。回放前，`canAccessExecutionSnapshot` 重新检查主体、部门、读取权限、数据范围和外发策略，无需重跑当时的查询。见 `apps/api/src/shared/ai/snapshot-projection.ts`。
- **部门锚点** 是会话、消息或执行记录保存的 `departmentId`。调岗后若当前部门与它不匹配，历史卡片会隐藏，依赖原部门的审批返回 `409`。见 `libs/db/src/schema/ai.ts`。
- **外发脱敏字段 `AI_REDACT_FIELDS`** 用逗号分隔。先按字段脱敏，再组装发送给模型的内容。配置变化会改变 `redactFieldsHash`，历史正文随之隐藏，卡片和模型输入输出按新规则处理。遇到疑似个人信息先确认脱敏需求。见 `apps/api/src/infra/ai/env.ts`。

## 5. 异步与集成

排查导入导出时，先看 `stage` 判断是否等待确认、审批或已经取消（`cancelled`），再看 `status` 和行数。导入报告的 `reportStatus` 单独记录，报告失败时先核对已写入的行。

审批通过后，先查执行状态。「已投递」只表示引擎收到了任务，「审批通过」表示审批人同意了这次操作。等执行成功，变更才真正写入。

| 记录                                | 说明                                                                                                                                       | 到哪里查                                        |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| `OutboxEvent` 工作流投递记录        | 在业务事务内登记，提交后投递。待投递时，按任务名和非空去重键去重。送达只表示引擎已接单。                                                   | `libs/db/src/schema/outbox.ts`                  |
| `ApprovalInstance` 业务审批实例     | 按发起时的流程和业务版本表决。审批结束后，另看业务执行状态。                                                                               | `libs/db/src/schema/approvals.ts`               |
| `ApprovalNotification` 审批通知     | 按审批事件和收件人去重。正文和已读时间复用个人站内信，普通站内信未读数排除审批频道。                                                       | `libs/db/src/schema/approvals-notifications.ts` |
| `ExportJob` 导出任务                | `export_jobs` 记录 `pending`、`running`、`succeeded`、`failed`。支持 CSV 和 XLSX，权限为 `export:read` 和 `export:create`。                | `libs/contract/src/domains/exports/schema.ts`   |
| `ImportJob` 导入任务                | `import_jobs` 还可能出现 `partial_failed`。先核对成功行和错误报告，再决定哪些行需要重试。权限为 `import:read` 和 `import:create`。         | `libs/contract/src/domains/imports/schema.ts`   |
| `storage_delete_queue` 对象删除队列 | 资源软删除后，实际对象可能仍在等待回收。队列保存对象键、重试时间和失败原因。                                                               | `libs/db/src/schema/resources.ts`               |
| `WebhookEvent` 回调事件             | `webhook_events` 按渠道、商户和事件 ID 去重。运维模块用 `ops:read` 查看，用 `ops:write` 手工重放与补漏。                                   | `libs/db/src/schema/webhooks.ts`                |
| `Idempotency-Key` 幂等键            | `idempotency_keys` 按 `(scope, key)` 唯一，默认保留 24 小时，执行中的短租约为 2 分钟。一个业务对象可对应不同操作，不能直接用业务主键替代。 | `libs/db/src/schema/idempotency.ts`             |

## 6. 命名规则

- 权限点按领域声明，例如 `user:read`、`approval:vote`、`ai:audit:read`。`ops:webhook_replay` 这样的审计动作仅用于记录发生了什么。
- 状态机用 `*_TRANSITIONS` 声明允许的变化，数据库按旧状态做条件更新，冲突时由服务返回 `409`。判别联合用 `kind`、`status` 或 `state` 区分分支，并用 `match(...).exhaustive()` 处理所有情况。
- 错误码使用全大写下划线命名，登记到对应错误目录。工具错误的 `code` 以工具契约为准。
- 环境变量按 `AI_`、`OTEL_`、`S3_`、`DATABASE_`、`HATCHET_` 等前缀分组。`BETTER_AUTH_SECRET` 只用于认证。
- `libs/*` 和 `apps/api` 的相对导入带 `.ts` 后缀。`@/` 别名用于管理台。
