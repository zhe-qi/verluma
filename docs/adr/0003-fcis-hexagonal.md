# ADR 0003：FCIS + 六边形边界（函数核心 / Effect 壳 / 适配器）

- **状态**：已采纳
- **日期**：2026-11-25
- **关联**：[ADR 0001](./0001-architecture-baseline.md)（垂直切片基线）

## 背景

垂直切片已经落地，但边界仍靠约定维持，出现三类实际泄漏：

1. 6 个 `service.ts` 直接 `import { users } from '@verluma/db/schema'`，只为把列对象交给旧 `applyDataScope()`；
2. 纯映射（`mapResource` / `mapAdminUser` / `mapDepartment`…）与状态判定散落在壳层，只能靠 PGlite 集成测试覆盖；
3. `repo.ts` 可以自由 import 审计、鉴权等副作用端口，适配器与壳层的职责开始互相渗透。

结论：**不新增目录层**，而是把既有四个文件（`logic.ts` / `service.ts` / `repo.ts` / `router.ts`）按 FCIS + 六边形重新定责，并用静态工具把边界钉死。

## 决策

### 1. 四文件职责（每个垂直切片）

| 文件                     | 角色                          | 允许依赖                                                                    | 禁止依赖                                         |
| :----------------------- | :---------------------------- | :-------------------------------------------------------------------------- | :----------------------------------------------- |
| `logic.ts`               | 纯函数核心（Functional Core） | `@verluma/contract`、`ts-pattern`、纯工具、同目录纯类型                     | `effect`、`#infra/*`、`@verluma/db*`、`node:*`   |
| `service.ts`             | 命令壳（Imperative Shell）    | `effect`、`#shared/*`、`#infra/*.layer`、`repo.ts`、`logic.ts`              | `drizzle-orm`、`@verluma/db/schema`              |
| `repo.ts`                | 出站适配器（Driven Adapter）  | `drizzle-orm`、`@verluma/db/schema`、`#shared/scope-sql`、`#infra/db.layer` | 除 `DbService` 外的 `#infra/*`、`@verluma/authz` |
| `router.ts` / `tasks.ts` | 入站适配器（Driving Adapter） | `@orpc/*`、`contract`、本切片 `service.ts`                                  | 直接访问 `repo.ts` 的 SQL、拼装领域规则          |

`_template/README.md` 保持为黄金样板；`.test.ts` 不受边界规则约束。

### 2. Effect 在架构中的位置

Effect 不是「顺手用的库」，它承担六边形的三个概念：

- **端口**：`Effect<A, E, R>` 的 `R` 通道就是切片所需的出站端口集合（`DbService` / `StorageService` / `AuthzService`…），`Context.Service` 的 `Shape` 是端口方法签名；因此**不再为单一实现抽 `interface XxxRepository`**。
- **适配器与组合根**：`Layer` 是适配器实现，`runtime.ts` 的 `CoreAppLayer` 是组装根，`layerStub()` 是测试替身。
- **领域失败**：`E` 通道承载 `ERROR_CATALOG` 的 `Data.TaggedError`；`Clock` 是时间端口（禁用裸 `Date` / `Temporal.Now`），`Context.Reference` 承载请求上下文与 `CurrentTx`。

**FCIS 对 Effect 的反向约束**：`logic.ts` 不返回 `Effect`。返回 `Effect` 的函数是挂起的程序，不是纯函数；核心只返回普通值（DTO、计划、布尔、转移结果），由壳层用 Guard Clause 抬升为 `appError(...)`，从而保留毫秒级纯单测与 `fast-check` 的可能。

### 3. 数据范围的两段式

数据范围核心与 SQL 适配器拆分为两文件：

- `shared/scope-plan.ts`（纯核心，零 `drizzle-orm`）：`resolveDataScope(principal): DataScopePlan` 产出 `ALL | DEPT_SET | DEPT | SELF` 四种计划，并承载 `canAccessRow` / `evaluateGrantAuthority` / `evaluateTargetUserAuthority` 等纯判定；
- `shared/scope-sql.ts`（Drizzle 适配器）：仅保留 `toScopeSql(plan, columns): SQL | undefined`，是唯一知道列对象的地方。

壳层只把计划传给 repo（`listXRepo(input, resolveDataScope(actor))`），因此 `service.ts` 不再接触 `users.departmentId` 这类表结构；同时 `no-sql-in-service` 禁止 `service.ts` 导入 `#shared/scope-sql` 与 `#shared/sql-filters`，确保纯核心不会被 SQL 适配器反向污染。

### 4. 错误映射与语义化 DU（方案 C + `ts-pattern`）

- 简单判定 / 纯映射：核心返回普通值或 DTO，壳层直接消费；
- 多分支规则 / 带上下文的决策：核心返回贴合领域语义的 **Discriminated Union（DU）**（如 `DataScopePlan`、`ExportDownloadDecision`、`ResourceDownloadDecision`），并用 `ts-pattern` 的 `match(...).exhaustive()` 在核心与壳层收口，保证枚举或决策分支扩展时由编译器强制补齐（**仍禁止**返回泛化 `Either<L, R>` 形成两套错误通道）；
- 状态机：核心维护 `*_TRANSITIONS` 表 + `xxxSourcesFor(target)`，**条件原子 SQL 的 `WHERE status IN (...)` 与壳层的 `409` 判定共用同一张表**，避免两处状态字符串漂移。

### 5. 机械传感器

`scripts/oxlint-verluma-plugin.mjs` 新增三条规则（`.oxlintrc.json` 已启用）：

- `verluma/no-io-in-logic`
- `verluma/no-sql-in-service`
- `verluma/no-side-effects-in-repo`

边界不再依赖 Code Review 记忆，AI 与人类写错即被 `pnpm lint` 拦截。

## 后果

**收益**：核心可脱离数据库与 Effect 单测；替换适配器不需要改核心；表结构变更被收敛在 `repo.ts`；新增切片有唯一可复制的形状。

**代价**：核心入参不直接绑定 Drizzle 行类型——单表 1:1 读模型统一用 `#shared/row-types` 的 `createRowMapper(XxxSchema, [...])` 从契约 `.shape` 零校验派生（避免逐字段手抄；复杂聚合/特殊投影才手写 `to*()`，并可借助 `WithInstant<Dto, ...>` 派生行端口；列改名由 `tsc` 在 repo→logic 边界拦截，加列不破坏）；状态机需要维护一张表，规则变更时需同时确认 SQL 谓词。

**明确不做**：每切片 `domain/application/ports/adapters` 四层目录（与 ADR 0001「不要 DDD」冲突）；为单实现写 Repository 接口；核心返回 `Either` 再翻译成 Effect（两套错误通道）；在核心重做 Zod 校验。
