---
name: new-vertical-slice
description: 在 Verluma 新增后端垂直切片或业务域时使用：契约先行、FCIS logic/service/repo/router 定责、权限点、聚合接线、脚手架命令与验收清单。
---

# 新增 Verluma 垂直切片

## 先读

1. [模块边界](../../../AGENTS.md#模块边界)与[核心工程约定](../../../AGENTS.md#核心工程约定)。
2. `apps/api/src/features/_template/README.md` 与 `template.test.ts`。
3. 非生产 API 的 `/doc` 提供 Scalar 接口文档，按作用域查看已有过程。
4. 真实黄金切片：
   - 基础单表 + 分页：`domains/params` + `features/params`
   - 软删除 + 依赖检查：`domains/roles` + `features/roles`
   - 行级数据范围 + 薄事务审计：`domains/users` + `features/users`

## 路线 A：纯规则切片（先跑脚手架）

```bash
pnpm slice <name> --label "<中文名>" --wire   # 需要业务分组时追加 --group <group>
```

- 生成 contract `schema.ts`/`admin.ts`（统一导出 `export const contract`）、features `logic.ts`/`service.ts`/`router.ts`（统一导出 `export const adminRouter`）、property test 与切片 README，禁止新建胶水 `index.ts`。
- 先用 `pnpm slice ... --dry-run` 核对修改清单。`--wire` 新增权限点、运行 `pnpm gen` 并同步 `cedar.schema.json`。
- 生成后按业务需求完善契约、状态跃迁和边界测试，初始属性测试位于 `logic.property.test.ts`。
- 在非生产 API 的 `/doc` 选择「管理端（admin）」，确认新增过程的路径与权限点。

## 路线 B：DB-backed CRUD

1. **契约先行**：在 `libs/contract/src/domains/<name>/` 写 `schema.ts`、`admin.ts`（及按需 `client.ts` / `public.ts`，统一导出 `export const contract = { ... }`，禁止创建 `index.ts`；需要业务分组时用 `domains/<group>/<name>/`）。
   - 路径必须相对（禁止 `/api`、`/v1`）；Schema 只输出纯 JSON。
   - 列表用 `createOffsetQuerySchema` / `createCursorQuerySchema`；删除复用 `DeleteResultSchema`。
   - PATCH 白名单单点声明 `*_PATCH_FIELDS`，契约 `.refine(hasProvidedField)` 与 repo 共用。
   - 路由 `.errors()` 只挂该路由实际会抛的错误码。
   - 权限字段：涉及权限点数组一律用 `PermissionSchema`（禁止退化为 `z.array(z.string())` 或 `NonEmptyStringSchema`）；DB 表对应列只加类型 `.$type<Permission[]>()`。
2. **权限点**：在领域的 `permissions.ts` 登记 `<resource>:<action>`，按下方步骤生成注册表后跑 `pnpm --filter @verluma/authz authz:sync`。
3. **数据库**：按 `safe-db-migration` Skill 新增表，先 `drizzle-kit generate`，不要 `push`。
4. **logic.ts**：纯函数核心（禁 `effect` / `#infra/*` / `@verluma/db*` / `node:*`）。单表 1:1 读模型映射统一使用 `#shared/row-types` 的 `createRowMapper(XxxSchema, ['createdAt', ...])`（零校验开销白名单投影）；仅跨表聚合或派生字段投影才手写 `to*()`（可配合 `WithInstant<Dto, ...>` 派生行端口），严禁 `{ ...row }` 展开透传。
   - 枚举与状态字面量：禁止手写与 `@verluma/contract/enums` 或 `@verluma/db` 枚举重合的字符串字面量联合类型，必须直接导入对应枚举类型（DB-only 枚举从 `pgEnum.enumValues` 导出 TS union）。
   - 端口类型派生：禁止手抄与契约 DTO 大面积重叠的 `interface`——复杂/JOIN 行端口统一基于 `WithInstant<Omit<Dto, ...>, ...>` 派生（参考 `dicts/logic.ts` / `users/logic.ts`），子集参数用 `Pick`，适配器包装优先 `Parameters<>`/`ReturnType<>`。
   - 壳层拼装字段：当读模型仅需额外拼装 1~3 个联表/壳层字段（如 `dictCode`、`departmentName`、`isCurrent`）时，同样优先用 `createRowMapper(XxxSchema.omit({ ... }), [...])` 投影本体字段，再用 `Parameters<typeof mapBase>[0]` 派生入站端口——严禁因多 1 个拼装字段就整段手抄其余字段；纯判定函数的局部实体入参优先 `Pick<Dto, ...>`（参考 `dicts/logic.ts` 的 `toDictItem`、`users/logic.ts` 的 `toAdminUser`、`auth/logic.ts` 的 `toOnlineSession`）。
5. **repo.ts**：只依赖 `DbService`；过滤条件内联给 `and()/or()`，禁止 `if + conditions.push`；状态跃迁用条件原子 SQL `UPDATE ... WHERE id = $1 AND status = $2`；枚举/状态字面量同样直接导入枚举类型，禁止手写重合的字符串联合。
   - 沿响应、审计和提交后副作用确认写入需要返回哪些字段。只需数量时用受影响行数，按实际变更对象刷新缓存时用 `RETURNING id`，需要写后状态时复用 `RETURNING` 的行。再次查询同一记录前，核对这次读取需要的锁、权限范围、关联字段或快照时点。
6. **service.ts**：`Effect.fn("domain.action")` 线性编排；禁 `drizzle-orm` / `@verluma/db/schema`；需要认证主体时 `yield* CurrentActor`（勿再手写 `requireAuthenticatedUser`）；预期错误用 `appError`；审计与多步写收进 `db.withTransaction`，外部副作用挂 `db.onAfterCommit`；端口类型同样优先基于契约 DTO 派生，禁止手抄同构 `interface`。
7. **router.ts / tasks.ts**：`router.ts` 统一按作用域导出 `adminRouter` / `clientRouter` / `publicRouter`，用 `implement(adminContract.<key>).$context<AppRouterContext>().use(requireAuthMiddleware)` + `handlerGen` 薄绑定，`public` 路由不挂认证中间件；若有异步任务则在 `tasks.ts` 统一导出 `createTasks()`。
8. **聚合接线**：运行 `pnpm gen` 刷新 `domains.gen.ts`、`routers.gen.ts`、`tasks.gen.ts` 与 `ai-capabilities.gen.ts`。开发态 `pnpm dev:api` 下的 Vite 插件也会自动刷新，`pnpm gen:check` 校验漂移与违规文件。
9. **前后端**：管理台页面用 `admin-crud-page` Skill；`<Can permission="...">` 只能消费强类型 `Permission`。
10. 默认保留人工入口。需要助手时按 [`extend-ai-capability`](../extend-ai-capability/SKILL.md) 显式开放。已安装 AI 时，脚手架另生成未注册的 `ai.ts.example`。已有 CRUD 可运行 `pnpm run slice orders --label 订单 --ai order`。审查契约、数据范围和白名单后，标准单条查询、偏移分页、列表搜索及新增预填用 `ai.ts` 的 `defineCrudAi`。只读共享查询仍用 `agent.ts`，同名工具只能注册一次。查询与核验复用本领域的 Service 和范围条件。运行生成器并验收关闭 AI 后的人工操作。

## 验收

```bash
pnpm gen:check
pnpm typecheck
pnpm test <新切片测试路径>
pnpm lint
pnpm knip
pnpm --filter @verluma/authz authz:validate
```

- 新增 `logic.ts` 后补 property test，并确认 `pnpm mutation` 能覆盖到该文件。
- 修复重复读写时，在对应行为用例中核对结果和查询次数上限。涉及批量操作时验证查询次数随数据量的变化，涉及缓存时验证实际失效的对象。示例见[查询成本回归](../../../docs/ai-workflow.md#查询成本回归)。
- 不要新增 npm 依赖；需要时先问用户。

## 可选模块接线

切片在 `module.ts` 导出满足 `ModuleManifest` 的 `moduleManifest`，声明 `id`、可选 `deps` 及 `contributes`。
扩展类型见 `apps/api/src/shared/module-manifest.ts`。运行 `pnpm gen` 后，运行时只装配依赖齐备的模块。
领域权限在契约侧 `domains/<domain>/permissions.ts` 声明，随后运行 `authz:sync`。
部门归属与可见范围由部门模块的 `scopeStrategy` 提供。测试替身从 `#testing/stubs/index` 导入。
