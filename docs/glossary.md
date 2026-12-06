# 领域词汇表

> 跨切片统一标识符、中文规范名、禁用混用与源码真理源。与源码冲突时以源码为准。

## 1. 身份、认证与鉴权

| 英文首选词                 | 中文规范名          | 边界                                                                                                                  | 禁用混用                                                      | 真理源                                                     |
| :------------------------- | :------------------ | :-------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------ | :--------------------------------------------------------- |
| `AuthenticatedUser`        | 已认证主体          | `requireAuthMiddleware` 注入，经禁用态校验；含 `roles`、`dataScope`、`visibleDepartmentIds`、`subtreeDepartmentIds`。 | 非 `session`；勿用泛称 `user` 指代。                          | `apps/api/src/shared/request-context.ts`                   |
| `CurrentActor`             | 当前主体服务        | Effect `Context.Service`（无默认值，进 `R` 通道）；`public` 路由误调编译报错。                                        | 区分 `CurrentRequestContext`（`Context.Reference`，可缺省）。 | `apps/api/src/shared/request-context.ts`                   |
| `AuthzPrincipalSlice`      | 鉴权主体切片        | 进 Cedar WASM 的最小切片；角色实体 uid 用不可变 `id`。                                                                | 非完整 `AuthenticatedUser`；禁整行入 WASM。                   | `libs/authz/src/evaluator.ts`                              |
| `Permission` / `ACTIONS`   | 权限点 / 权限动作表 | `'user:read'`、`'ai:mutate'` 等 SSOT（含 `label`/`group`/`mutating`），三端共用。                                     | 禁裸 `string` 或另建枚举。                                    | `libs/contract/src/permissions.ts`                         |
| `Resource`（鉴权语境）     | 鉴权资源切片        | `AuthzResourceSlice`；动作级校验用 `GLOBAL_RESOURCE`（`resourceType: 'system'`）。                                    | 勿与文件资源混用。                                            | `libs/authz/src/evaluator.ts`                              |
| `Resource`（文件资源语境） | 文件资源            | `resources` 表对象存储实体（`resource:read`/`write`、`visibility`、预签名状态）。                                     | 勿称「文件」「附件」。                                        | `libs/contract/src/domains/resources/schema.ts`            |
| `Role`                     | 角色                | 权限点集合 + 部门范围；`id`（UUIDv7）不可变，`code` 仅可读属性。                                                      | 非 `Department`；禁 `code` 作 Cedar uid。                     | `libs/db/src/schema/org.ts`、`libs/authz/src/evaluator.ts` |
| `Session` / `authMode`     | 会话 / 认证方式     | Better Auth 会话；`authMode` 为 `cookie`/`bearer`/`public`；`sessionId` 用于 SSE 与 `readPageContext` 路由。          | 勿用 token / 凭证泛称。                                       | `apps/api/src/shared/request-context.ts`                   |

## 2. 组织与行级数据权限

| 英文首选词                     | 中文规范名       | 边界                                                                                                                | 禁用混用                                             | 真理源                                                    |
| :----------------------------- | :--------------- | :------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------- | :-------------------------------------------------------- |
| `Department`                   | 组织部门         | 部门树节点，行级可见性基本单位。                                                                                    | 角色管功能权限，部门管可见行。                       | `libs/db/src/schema/org.ts`                               |
| `DataScope`（`DataScopeType`） | 数据范围         | `ALL` / `DEPT_AND_CHILDREN` / `DEPT_ONLY` / `CUSTOM` / `SELF_ONLY`；强弱排序见 `DATA_SCOPE_RANK`。                  | 勿用 `scope` 泛指权限点；`CUSTOM` 是扁平子集非子树。 | `libs/contract/src/enums.ts`                              |
| `visibleDepartmentIds`         | 可见部门全集     | 标准部门范围 ∪ `CUSTOM` 扁平部门并集。                                                                              | 不可与 `subtreeDepartmentIds` 互换。                 | `apps/api/src/shared/request-context.ts`                  |
| `subtreeDepartmentIds`         | 子树闭合部门集合 | 仅 `DEPT_AND_CHILDREN` 展开的子树闭合集，排除 `CUSTOM`；缺省 fail-closed 为空集。                                   | 勿用于 `CUSTOM` 判定。                               | `apps/api/src/shared/request-context.ts`                  |
| `DataScopePlan`（`ScopePlan`） | 数据范围计划     | `resolveDataScope()` 产出的纯 DU：`ALL` / `DEPT_SET` / `DEPT` / `SELF`，零 SQL/ORM。                                | 禁在 `logic.ts`/`service.ts` 拼 `where`。            | `apps/api/src/shared/scope-plan.ts`                       |
| `toScopeSql()`                 | 范围 SQL 投影    | 唯一接触 Drizzle 列对象的适配器，列缺失 fail-closed 返回恒假。                                                      | 勿叫 `applyScope` / `scopeWhere`。                   | `apps/api/src/shared/scope-sql.ts`                        |
| `assertDataScopeAccess()`      | 单行范围守卫     | 目标行读写前防越级/跨部门校验。                                                                                     | 勿与 `resolveDataScope()` 混淆。                     | `apps/api/src/shared/data-scope.ts`                       |
| `Tenant` / `CurrentTenant`     | 租户 / 当前租户  | Opt-in PG RLS 边界：`tenantColumns` + `TENANT_SETTING_KEY = 'app.tenant_id'` + `tenantRlsPolicy()` + `withTenant`。 | 主干默认单租户；勿指代部门。                         | `libs/db/src/columns.ts`、`apps/api/src/shared/tenant.ts` |

## 3. 架构与契约

| 英文首选词                                               | 中文规范名                     | 边界                                                                                                            | 禁用混用                                                     | 真理源                                                              |
| :------------------------------------------------------- | :----------------------------- | :-------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------- | :------------------------------------------------------------------ |
| `Vertical Slice`                                         | 垂直切片                       | `libs/contract/src/domains/<domain>/` + `apps/api/src/features/<slice>/`；切片目录禁建子目录。                  | 勿混用 `module`/`feature`。                                  | `libs/registry-plugin/src/generate.ts`                              |
| `logic.ts` / `service.ts` / `repo.ts` / `router.ts`      | FCIS 四文件                    | 纯函数核心 / Effect 编排壳 / 仓储适配器 / 路由适配器。                                                          | `logic` 禁 effect/db；`service` 禁 drizzle；`repo` 只用 Db。 | `AGENTS.md`                                                         |
| `Contract`                                               | 契约                           | 纯 JSON Zod v4 Schema + 相对路径路由（无 `/api`/`/v1`，禁 `.transform()` 为 `Temporal`）。                      | 区分普通 TS `interface`。                                    | `libs/contract/src/core/meta.ts`                                    |
| `adminProcedure` / `clientProcedure` / `publicProcedure` | 契约路由三入口                 | 管理端 / 客户端 / 公开入口构造器。                                                                              | 禁切片内手调 `requireAuthenticatedUser`。                    | `libs/contract/src/core/meta.ts`                                    |
| `createRowMapper`                                        | 行映射器                       | 单表 1:1 投影；复杂投影用 `WithInstant<Dto, ...>` 派生行端口。                                                  | 禁手抄映射与 `{ ...row }` 透传。                             | `apps/api/src/shared/row-types.ts`                                  |
| `Wide Event`                                             | 单请求宽事件                   | 每请求/任务一条事件（`http`/`job`/`system`），含 `dbQueries`/事务/Cedar/N+1 告警；开发态写 `.logs/dev.ndjson`。 | 非 Pino 逐行日志。                                           | `libs/runtime/src/wide-event.ts`                                    |
| `ERROR_CATALOG` / `AppError`                             | 错误目录 / 应用错误            | 8 业务码 + 5 设施码（`INFRA_ERROR_CATALOG`）；`AppError` 由 `appError(code, ...)` 构造。                        | 禁裸 `throw` / 自造字符串码；区分 `ActionableToolError`。    | `libs/contract/src/core/errors.ts`、`apps/api/src/shared/errors.ts` |
| `CurrentTx` / `withTransaction` / `onAfterCommit`        | 当前事务 / 事务体 / 提交后钩子 | Fiber `Context.Reference`；事务内仅纯 DB 读写，外部 IO 放 `onAfterCommit`。                                     | 禁跨并发 Fiber 共享（`CrossFiberTransactionDefect`）。       | `apps/api/src/infra/db.layer.ts`                                    |
| `currentInstant` / `pgInstant`                           | 当前时刻 / 库内瞬时            | 经 Effect `Clock` + `Temporal` 生成；库列用 `pgInstant`。                                                       | 禁裸 `Date` / `Temporal.Now` / 硬编码 ISO。                  | `apps/api/src/shared/current-instant.ts`、`libs/db/src/columns.ts`  |
| `SseHub`                                                 | SSE 集线器                     | `SseHubService` 按作用域推送（`publishScope`/`disconnectScope`）。                                              | 非 WebSocket / `WebhookEvent`。                              | `apps/api/src/shared/sse-hub.ts`                                    |

## 4. AI 助手与治理域

| 英文首选词                              | 中文规范名         | 边界                                                                                                                                                                    | 禁用混用                                           | 真理源                                                                               |
| :-------------------------------------- | :----------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------- | :----------------------------------------------------------------------------------- |
| `RuntimeContext`（`<runtime_context>`） | 运行时上下文数据段 | 每轮构造的不可信数据段（`nowIso`/`timezone`/`actor`/路由标题）；`<` 转 `\u003c`，经 `redactAiFields`；静态 Prompt 保持不变。                                            | 非 System Prompt，禁拼进 `instructions`。          | `apps/api/src/features/ai/logic.ts`                                                  |
| `RouteContext`（`AiRouteContext`）      | 路由上下文         | 前端仅传 `{ pathname }`（`AiNavigationSchema`），服务端校验 `AI_PAGE_PERMISSIONS[pathname]` 映射标题。                                                                  | 禁接收客户端自由 `title`；`pageContext` 仅旧兼容。 | `libs/contract/src/domains/ai/schema.ts`                                             |
| `PageRead`（工具 `readPageContext`）    | 页面深拉           | SSE `data-page-read` → `provide-page-context` → Redis Pub/Sub；读 `filters`/`selection`，绑定提问时 `sourcePathname`。                                                  | 服务端函数为 `readAiBrowserPage`。                 | `apps/api/src/http/ai-page-read.ts`                                                  |
| `ActionableToolError`                   | 可执行工具错误     | `{ kind: 'recoverable_error', error: { code, message, hint, candidates(≤5), retryable } }`。                                                                            | 区别于 `ERROR_CATALOG`；禁吞成泛化字符串。         | `libs/contract/src/domains/ai/schema.ts`                                             |
| `WriteProposal`（`AiWriteProposal`）    | 写操作提案         | 停在 `pending` 的待审批写卡片（`version`/`kind`/`target`/`changes`），`createPreview`/`updatePreview` 冻结前置条件、`publicProposal` 生成可展示预览，审批后执行真实写。 | 区别于已执行写操作与普通卡片。                     | `libs/contract/src/domains/ai/schema.ts`、`apps/api/src/shared/ai-write-proposal.ts` |
| `AiToolExecution`                       | 工具执行账本       | `ai_tool_executions` 行：状态、`scopeSnapshot`、`egressPolicyId`、脱敏指纹与 `ai_tool_execution_audit_logs` 关联。                                                      | 区分管理操作 `audit_logs`。                        | `libs/db/src/schema/ai.ts`                                                           |
| `Policy-Gated Immutable Snapshot`       | 授权闸门不可变快照 | 历史回放读当年脱敏快照 + `AiScopeSnapshot`（`redactSnapshotValues` 统一四投影裁剪）；校验同 actor/同部门/读权限/范围未收缩/脱敏未收紧/外发策略不变；写操作仍查现态。    | 非「回放重跑实时查询」。                           | `apps/api/src/shared/ai-snapshot-projection.ts`（`canAccessExecutionSnapshot`）      |
| `Department Anchor`                     | 部门锚点           | 会话/消息/执行行 `departmentId`；调岗即失配：历史卡片隐藏、依赖审批返 `409`。                                                                                           | 非 `DataScope`；勿称「部门快照」。                 | `libs/db/src/schema/ai.ts`                                                           |
| `AI_REDACT_FIELDS`                      | 外发脱敏字段       | 逗号分隔出站过滤字段；先结构化投影脱敏再拼接；变更使 `redactFieldsHash` 变化并裁剪历史正文。                                                                            | 疑似 PII 字段须先询问用户。                        | `apps/api/src/infra/env.ts`                                                          |
| `AI_PAGE_PERMISSIONS`                   | 页面权限映射       | `pathname → Permission` 白名单，无权/非法路径省略页面信息。                                                                                                             | 禁信前端 `title`/自由路径。                        | `libs/contract/src/domains/ai/schema.ts`                                             |

## 5. 异步与集成

| 英文首选词                         | 中文规范名       | 边界                                                                                              | 禁用混用                | 真理源                                        |
| :--------------------------------- | :--------------- | :------------------------------------------------------------------------------------------------ | :---------------------- | :-------------------------------------------- |
| `ExportJob`                        | 异步导出任务     | `export_jobs`（`pending`/`running`/`succeeded`/`failed`，`csv`/`xlsx`；`export:read`/`create`）。 | 勿与 `ImportJob` 混称。 | `libs/contract/src/domains/exports/schema.ts` |
| `ImportJob`                        | 异步导入任务     | `import_jobs`（另含 `partial_failed` 与错误报告；`import:read`/`create`）。                       | 同上。                  | `libs/contract/src/domains/imports/schema.ts` |
| `WebhookEvent`                     | Webhook 回调事件 | `webhook_events` 原始回调（验签/重放；`ops:read`/`write`）。                                      | 勿与 `Notice` 混用。    | `libs/db/src/schema/ops.ts`                   |
| `Idempotency`（`Idempotency-Key`） | 幂等键           | `idempotency_keys`（`in_flight`/`succeeded`/`failed`，`(scope, key)` 唯一，24h TTL）。            | 勿用业务主键替代。      | `libs/db/src/schema/ops.ts`                   |

## 6. 命名规则

| 类别     | 规则                                                                  | 禁用                                         |
| :------- | :-------------------------------------------------------------------- | :------------------------------------------- |
| 权限点   | `资源:动作`，动作限定 `read`/`write`/`create`/`revoke`/`use`/`mutate` | `user:view`、`user:delete`、`user.*`         |
| 状态机   | `*_TRANSITIONS` 表，条件原子 SQL 与壳层 `409` 共用                    | `service.ts` 手写 `if (status === ...)` 瀑布 |
| 语义 DU  | 判别字段用 `kind`/`status`/`state`，壳层 `match(...).exhaustive()`    | 对同一判别字段写连续 `if`                    |
| 错误码   | `UPPER_SNAKE`，登记于 `ERROR_CATALOG` / `INFRA_ERROR_CATALOG`         | 自造码、与 `ActionableToolError.code` 混用   |
| 环境变量 | `UPPER_SNAKE` 按前缀分组：`AI_`/`OTEL_`/`S3_`/`DATABASE_`/`HATCHET_`  | 无前缀变量、复用 `BETTER_AUTH_SECRET`        |
| 导入路径 | 相对路径带 `.ts` 后缀；契约禁 `/api`/`/v1` 前缀                       | `libs/*` 与 `apps/api` 用 `@/` 别名          |
