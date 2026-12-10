# `_template` — Verluma 后端垂直切片黄金样板

新增任意业务领域 `apps/api/src/features/<domain>/` 时，按以下对称结构落盘（简单 CRUD 省略空的 `logic.ts` 防空壳）：

```text
features/<domain>/
├─ logic.ts      # 纯函数核心：mapper（单表 1:1 用 createRowMapper(XxxSchema, [...])，跨表聚合/特殊投影才手写 to*()）/ 归一化 / 状态机 TRANSITIONS 表 / 语义化 DU + ts-pattern（无 IO / 无 Effect，可独立单测或跑 fast-check）
├─ repo.ts       # Drizzle 查询与条件原子 SQL（只依赖 DbService；严禁跨 feature 导入）
├─ service.ts    # Effect.fn("name") 线性编排 + Guard Clauses + 行级数据范围 + AuditService（禁 drizzle / schema；需要主体时 yield* CurrentActor）
├─ router.ts     # 极薄绑定 @orpc/effect handlerGen；admin/client 挂 requireAuthMiddleware 注入 CurrentActor
├─ module.ts     # 可选：声明模块依赖及对运行时的贡献
└─ *.test.ts     # 纯核心同步单测 + @effect/vitest + PGlite 非特权快照 + fastify.inject
```

边界由 `verluma/no-io-in-logic` / `no-sql-in-service` / `no-side-effects-in-repo` 三条 lint 规则机械拦截，规则见 `AGENTS.md`。

## 完整 CRUD 参考切片（按复杂度直接抄）

本目录的 `logic.ts` / `service.ts` 演示纯函数核心 + 状态跃迁穷尽收口；真实 CRUD 请直接参照以下 3 个黄金参考切片：

| 场景                         | 契约参考                            | 后端参考                        | 覆盖能力                                                                                                    |
| :--------------------------- | :---------------------------------- | :------------------------------ | :---------------------------------------------------------------------------------------------------------- |
| 基础单表 + 游标分页          | `libs/contract/src/domains/params/` | `apps/api/src/features/params/` | Offset + Cursor 分页、`*_PATCH_FIELDS` + `pickProvidedPatch`、只读原子保护                                  |
| 软删除 + 依赖检查 + 缓存失效 | `libs/contract/src/domains/roles/`  | `apps/api/src/features/roles/`  | `NOT EXISTS` 原子软删三态、`DeleteResultSchema`、防提权守卫、`invalidatePolicyCache()`                      |
| 行级数据范围 + 薄事务审计    | `libs/contract/src/domains/users/`  | `apps/api/src/features/users/`  | `resolveDataScope()` → `toScopeSql()`、`assertDataScopeAccess()`、`db.withTransaction` + `db.onAfterCommit` |

## 契约与实现统一红线（防幻觉自查清单）

1. **契约先行与响应体一致**：
   - 先在 `libs/contract/src/domains/<domain>/` 声明纯 JSON Zod v4 契约与权限点，再写后端切片。挂载后在非生产 API 的 `/doc` 中查看 Scalar 文档。
   - 列表统一用 `createOffsetQuerySchema` + `createOffsetPageSchema`（或游标版）；删除统一复用 `DeleteResultSchema`（`{ id, deleted: true }`）；PATCH 字段白名单单点声明 `*_PATCH_FIELDS`，由契约 `.refine(hasProvidedField)` 与 `repo.ts` 的 `pickProvidedPatch()` 共用。
   - 各路由 `.errors(...)` 仅声明该路由**实际会抛出**的错误码（不要把 `EMPTY_PATCH` 或 `UNIQUE_VIOLATION` 挂到 `DELETE` 上）。
2. **权限分工**：
   - 功能权限点（RBAC）已由 `createAccessMetaInterceptor()` 依据契约 `accessMeta` 统一拦截，`service.ts` 不重复调用 `authorizeAction()`（除非单个接口内按分支动态加权）。
   - 认证主体：`admin` / `client` 的 `router.ts` 用 `.use(requireAuthMiddleware)` 注入 `CurrentActor`，`service.ts` 需要主体时 `yield* CurrentActor`；`public` 路由不挂中间件，误用会编译报错。
   - 行级数据范围：列表侧 `resolveDataScope(actor)` 产出纯计划 → `repo.ts` 用 `toScopeSql()` 投影 SQL；单条读改删调用 `assertDataScopeAccess()`。表列对象只允许出现在 `repo.ts`。
3. **查询与并发安全**：
   - `repo.ts` 过滤条件一律内联给 `and(...)` / `or(...)`（`undefined` 自动丢弃），严禁 `if + conditions.push`。
   - 分页的 `count()` 与 `select()` 在 `repo.ts` 内默认保持顺序 `yield*`，避免上层包进 `db.withTransaction` 时触发跨 Fiber 事务 Defect。
4. **状态跃迁与原子写**：
   - 金额/库存/状态跃迁一律走条件原子 `UPDATE ... WHERE id = $1 AND status = $2 RETURNING *`，0 行返回 `409`；状态字符串从 `logic.ts` 的 `*_TRANSITIONS` 表推导，禁止在 SQL 与 409 两处各写一份。
5. **编排、事务与审计**：
   - 新写 `service.ts` 统一优先使用 `Effect.fn("domain.action")`（保留清晰 span 追踪名，减少样板）；DTO 映射（含 `Temporal` → ISO 字符串）一律放 `logic.ts`。单表 1:1 读模型映射统一使用 `#shared/row-types` 的 `createRowMapper(XxxSchema, [...])`（零校验开销白名单投影），仅跨表聚合或派生字段投影才手写 `to*()`（可配合 `WithInstant<Dto, ...>` 派生行端口）；严禁 `{ ...row }` 展开透传。
   - 写审计是两处协作：契约 `admin.ts` 用 `#core/audit` 的 `audited(procedure, options?)` 声明该路由允许产生的审计事件（`Singular` 仅适用于规则复数，多表/不规则复数主资源显式传 `resource`，已发布路由重命名时传 `action` 固定旧动作名）；`service.ts` 负责在与写操作相同的事务内调用 `audit.record(resource, { action, resourceId, beforeSnapshot, afterSnapshot })`（例如 `audit.record('user', { action: 'user:assign-roles', ... })`），涉及关联对象时在快照中记录关联 ID。对一致性要求高的多步写与审计放在同一个 `db.withTransaction`，缓存失效、S3 或 SSE 在提交后执行。需要可靠入队的 Hatchet 任务复用 `recordWorkflowIntents` 在同一事务登记，并在任务定义声明 `outbox: true`。每条意图用 `subjectId` 关联业务对象，显式传 `dedupeKey`。同一任务仍待投递时，相同键保留首条输入；传 `null` 可逐条登记。
   - 若引入全新的 `resourceType`，按需同步更新管理台看板的 `MODULE_LABELS`（`apps/admin/src/features/dashboard/dashboard-panels.tsx`）。
6. **前端表单同源**：
   - `apps/admin` 表单直接复用 `@verluma/contract` 的原子 Schema（如 `CodeKeySchema`、枚举 Schema），防止前后端校验口径漂移。

## 可选模块接线

切片在 `module.ts` 导出满足 `ModuleManifest` 的 `moduleManifest`，声明 `id`、可选 `deps` 及 `contributes`。
扩展类型见 `apps/api/src/shared/module-manifest.ts`。运行 `pnpm gen` 后，运行时只装配依赖齐备的模块。
领域权限在契约侧 `domains/<domain>/permissions.ts` 声明，随后运行 `authz:sync`。
部门归属与可见范围由部门模块的 `scopeStrategy` 提供。测试替身从 `#testing/stubs/index` 导入。
