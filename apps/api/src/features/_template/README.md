# 新增后端切片

以「订单备注」为例，先让接口判断一条草稿能否启用。要把这次变更保存下来，再加数据库读写和审计。如果只想给现有功能加字段或筛选条件，先用 `pnpm context users --json` 查找相关文件，把 `users` 换成你的领域名即可。

## 先看本目录的例子

从 [template.test.ts](./template.test.ts) 里的一次发布操作看起。把编码为 `Demo_01` 的草稿发布后，结果是 `{ code: 'demo_01', status: 'published' }`。如果这条记录已经归档，再发布就会得到 `STATE_TRANSITION_CONFLICT`。

- [logic.ts](./logic.ts) 只做计算。`evaluateTemplateTransition` 规范化编码，再按 `TEMPLATE_TRANSITIONS` 判断能否变更，返回 `allowed`、`empty_code` 或 `invalid_transition`。
- [service.ts](./service.ts) 用 `Effect.fn` 定义操作，用 `match(...).exhaustive()` 逐一处理这三种结果。编码为空时返回 `BAD_REQUEST`，状态冲突时返回 `STATE_TRANSITION_CONFLICT`。
- [template.property.test.ts](./template.property.test.ts) 用 `fast-check` 生成编码和状态组合，检查规则。比如，同一编码规范化两次应得到相同结果。

本目录只有规则、服务和测试。它用 `published` 表示「已发布」。下面的脚手架示例用 `active` 表示「已启用」，并且会生成契约和管理端路由。

## 生成订单备注接口

在仓库根目录先预览文件路径。确认要把订单备注放在 `sales` 分组下，再运行第二条命令。不分组时，两条命令都去掉 `--group sales`，下文的文件路径和 `pnpm context` 参数也去掉 `sales/`。

```bash
pnpm slice order-note --group sales --label "订单备注" --wire --dry-run
pnpm slice order-note --group sales --label "订单备注" --wire
```

| 目录                                          | 生成的文件                                                                                    |
| --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `libs/contract/src/domains/sales/order-note/` | `schema.ts` 定义输入和输出，`admin.ts` 声明管理端接口。`--wire` 会按需添加 `permissions.ts`。 |
| `apps/api/src/features/sales/order-note/`     | `logic.ts`、`service.ts`、`router.ts`、`logic.property.test.ts` 和本切片的 `README.md`。      |

`--wire` 会登记或复用 `order-note:transition` 权限点，刷新注册表并同步 Cedar Schema。省略这个选项时，按生成的 README 补齐权限并运行 `pnpm gen` 和 `pnpm --filter @verluma/authz authz:sync`。不要用 `--force` 补注册，它会覆盖已有的生成文件。

```bash
pnpm context sales/order-note --json
pnpm test apps/api/src/features/sales/order-note/logic.property.test.ts
```

核对第一条命令列出的契约、后端目录和权限点。第二条命令只验证纯函数。

要试接口，先用有权限的账号登录管理台。打开非生产 API 的 `/doc`，在「管理端（admin）」里找到 `POST /admin/orderNote/transition`。管理端走 [RPC](../../http/admin-rpc-spec.ts)，完整路径是 `/api/rpc/admin/orderNote/transition`。请求体里的业务字段放在 `json` 下。

```json
{ "json": { "code": "Note_01", "from": "draft", "to": "active" } }
```

响应的 `json` 应为 `{ "code": "note_01", "status": "active" }`。把 `from` 改为 `archived` 再试，应返回 `409`。**示例直接使用请求中的 `from`，不会查表、保存备注或写审计。** 所以重复提交第一份请求仍会成功。

## 按业务修改接口

1. **先改契约。** 在 `schema.ts` 用 Zod v4 定义可传输的 JSON，时间用 ISO 字符串。`admin.ts` 导出 `contract`，路径只写资源部分，`.errors()` 只列这个接口会产生的业务错误。管理台表单复用 `@verluma/contract` 的 `CodeKeySchema`、枚举等校验规则。
2. **再改规则和测试。** 如果允许归档后重新启用，在 `logic.ts` 的 `*_TRANSITIONS` 中加入这条规则，并调整 `logic.property.test.ts` 的预期。需要新增状态时，一起修改契约和测试中的状态列表。没有独立计算的简单接口可省略 `logic.ts`。
3. **在服务里处理结果。** 用 `Effect.fn("domain.action")` 命名操作，先处理记录缺失等失败情况。预期错误用 `appError` 和 `ERROR_CATALOG` 中的错误码。SQL 和表列留给 `repo.ts`。
4. **核对访问权限。** [路由示例](../params/router.ts) 用 `handlerGen` 调用服务。`adminRouter` 和 `clientRouter` 挂 `requireAuthMiddleware`，服务用 `yield* CurrentActor` 取得操作者。`publicRouter` 不挂该中间件。常规接口的动作权限由 `createAccessMetaInterceptor()` 按契约检查，只有分支另需权限时才额外调用 `authorizeAction()`。

## 需要保存数据时

在 `libs/db/src/schema/` 定义并导出表，补上中文注释和外键删除规则。先运行 `pnpm gen` 刷新表定义，再用 `pnpm --filter @verluma/db db:generate` 生成结构迁移。审查 SQL 后，运行 `pnpm --filter @verluma/db db:comments:generate` 生成注释迁移，再按[测试指南](../../../../../docs/testing.md#修改数据库)检查 DDL 和迁移结果。

在切片中新增 `repo.ts`，只依赖 `DbService`，不要跨切片导入仓储。下面三处实现可以按需参考。

| 要解决的问题                   | 先看哪里                                                                  | 再看哪里                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| 列表分页、局部更新和只读保护   | [系统参数契约](../../../../../libs/contract/src/domains/params/schema.ts) | [分页查询与更新](../params/repo.ts)、[修改前的检查](../params/service.ts)                             |
| 角色仍有关联用户时不能删除     | [角色接口](../../../../../libs/contract/src/domains/roles/admin.ts)       | [软删除时的 `NOT EXISTS` 条件](../roles/repo.ts)、[防越级检查与提交后的缓存失效](../roles/service.ts) |
| 列表和单条操作都要限制可见范围 | [用户接口](../../../../../libs/contract/src/domains/users/admin.ts)       | [计算范围并检查单条记录](../users/service.ts)、[把范围写入查询](../users/repo.ts)                     |

### 查询和返回值

- 按页码查询用 `createOffsetQuerySchema` 和 `createOffsetPageSchema`，按游标查询用 `createCursorQuerySchema` 和 `createCursorPageSchema`。删除成功用 `DeleteResultSchema` 返回 `{ id, deleted: true }`。
- PATCH 允许修改的字段在 `*_PATCH_FIELDS` 中列一次。契约用 `hasProvidedField` 拒绝空更新，仓储用 `pickProvidedPatch` 只取传入的字段。
- 列表先由服务调用 `resolveDataScope(actor, action)`，仓储用 `toScopeSql()` 生成范围条件。把可选条件直接传给 `and()` 或 `or()`，`undefined` 会被忽略。列表和总数共用条件，单条读写用 `assertDataScopeAccess(actor, action, target)` 检查可见性。读取与修改分别传实际操作。多项必要权限逐项鉴权后传操作数组取交集，`NONE` 不允许任何行。
- 在 `logic.ts` 用 [`createRowMapper`](../params/logic.ts) 按契约挑选字段，并将指定的 `Temporal.Instant` 列转成 ISO 字符串。跨表或需要计算的字段再单独映射，可用 `WithInstant` 推导类型。不要用 `{ ...row }` 把整行返回给调用方。

### 并发写入和审计

两个人同时启用一条草稿，只有一个人应该成功。在同一条 `UPDATE ... WHERE id = $1 AND status = $2 RETURNING ...` 里检查旧状态并写入新状态。允许的变更取自 `*_TRANSITIONS`。已确认可见的草稿若状态已变，更新返回零行，服务应返回 `409`。扣库存或改金额也要把前置条件放进更新语句。

需要审计时，对照[系统参数的契约](../../../../../libs/contract/src/domains/params/admin.ts)和[服务](../params/service.ts)完成两处修改。

1. 契约用 `#core/audit` 的 `audited(...)` 声明写操作。规则复数可推导资源名，不规则复数或涉及多张表时显式指定 `resource`。已发布的接口改名时用 `action` 保留原动作名。
2. 服务用 `yield* AuditService` 取得 `audit`，在同一个 `db.withTransaction` 内写入业务数据并调用 `audit.record`。传入资源名、`action`、`resourceId` 和适用的 `beforeSnapshot`、`afterSnapshot`。关联对象保留 ID，敏感值先脱敏。新增资源类型时，按需更新[看板的 `MODULE_LABELS`](../../../../admin/src/features/dashboard/dashboard-panels.tsx)。

事务内只做数据库操作。若总数和列表分两次查，按顺序 `yield*`，不要让多个 Fiber 共享 `CurrentTx`。缓存失效、S3 操作和 SSE 通知放到提交后，可用 `db.onAfterCommit`。

Hatchet 任务若需要可靠投递，在业务事务中调用 [`recordWorkflowIntents`](../../infra/outbox.ts)，任务定义声明 `outbox: true`。每条记录用 `subjectId` 关联业务对象，显式传入 `dedupeKey`。同一任务尚未投递时，相同的键只保留第一次的输入。每次都要投递就传 `null`。

### 后台任务和可选模块

有后台任务时在 `tasks.ts` 导出 `createTasks()`。可选模块在 `module.ts` 导出符合 [`ModuleManifest`](../../shared/module-manifest.ts) 的 `moduleManifest`，用 `id` 标识模块，`files` 列出模块独有的文件，`deps` 声明依赖，`contributes` 提供扩展。部门归属和可见范围由部门模块的 `scopeStrategy` 提供。

## 提交前验证

- 增加或移动契约、路由、任务和模块后，运行 `pnpm gen` 和 `pnpm gen:check`。权限有变化时同步 Cedar Schema，再运行 `pnpm --filter @verluma/authz authz:validate`。
- 用 `@effect/vitest` 补服务测试，替身从 `#testing/stubs/index` 导入。用 PGlite 检查写入和回滚，用 `fastify.inject` 检查有权限和受限账号的响应与数据库结果。
- 用[真实 PostgreSQL](../../../../../docs/testing.md#可选的真实服务) 验证两个请求同时启用同一条草稿，检查只有一个请求成功、只写入一条审计记录。
- 运行 `pnpm verify --changed --plan` 查看检查范围，再运行 `pnpm verify --changed`。分层约束由 `verluma/no-io-in-logic`、`verluma/no-sql-in-service` 和 `verluma/no-side-effects-in-repo` 检查，详见[工程约定](../../../../../AGENTS.md#核心工程约定)。
