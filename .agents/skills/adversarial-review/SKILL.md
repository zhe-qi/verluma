---
name: adversarial-review
description: 合并前对 Verluma diff/PR 做只读对抗式审查时使用。重点抓状态机原子性、数据范围、事务外部 IO、PII、权限、契约漂移与 AI 水测试。
---

# 对抗式审查（只读）

## 角色

- 用全新上下文、只读视角审查；不要先看作者解释再找理由，先假设 diff 会出错。
- 只输出问题和验证建议，不直接改代码（除非用户明确要求修复）。
- 有子 Agent 能力时，优先起无历史包袱的只读 reviewer；否则按下面清单自查。

## 必查清单

1. **状态机与并发**
   - 状态/金额/库存跃迁是否条件原子 SQL（`UPDATE ... WHERE id = $1 AND status = $2 RETURNING *`），0 行是否 409？
   - SQL 谓词与 `*_TRANSITIONS` 是否共用同一真理源？是否存在先查后改？
2. **数据权限**
   - 列表是否 `resolveDataScope(actor, action)` → `toScopeSql()`？单条读改删是否按实际操作调用 `assertDataScopeAccess(actor, action, target)`？核对多角色授权来源、复合操作交集、空集、写回执、调岗前后及任务快照。
   - 无归属部门/跨部门/超管边界是否有测试？
3. **事务边界**
   - `db.withTransaction` 内是否混入 HTTP/SMS/S3/队列/Redis？外部副作用是否 `db.onAfterCommit`？
   - 失败补偿是否 `Effect.uninterruptible`？并发 Fiber 是否共享 `CurrentTx`？
4. **Effect 语义**
   - `Effect.promise` 是否被当成可捕获错误？`Effect.ignore` 是否吞不掉 Defect？
   - `Effect.gen` 内是否用 JS `try/catch/finally` 包裹 `yield*`？`Cause` 是否 `Cause.pretty`？
5. **契约与漂移**
   - 路由路径是否相对？Schema 是否纯 JSON？PATCH 白名单是否契约与 repo 共用？
   - 契约一致性测试是否通过？Scalar 文档中的接口路径和权限点是否与契约一致？
   - 类型推导与防重复：
     - 是否存在手抄与契约 DTO/上游类型高度重叠的 `interface`（未用 `WithInstant<Omit<...>>` / `Pick` / `Parameters<>`）？
     - 前端表单是否另起炉灶手写 `z.object` 而未基于 `Create*InputSchema` 派生？
     - 是否存在手写枚举字面量联合、用 `z.array(z.string())` 替代 `PermissionSchema`、或未标 `Record<EnumType, ...>` 的状态映射？
6. **安全与 PII**
   - 日志/审计/错误是否可能泄漏 token、Cookie、密码、手机号、身份证？
   - 新字段是否触发 PII 人工闸门而未询问用户？
7. **迁移**
   - 共享环境是否只执行已提交的迁移？破坏性 DDL 是否显式声明？索引是否 CONCURRENTLY？
8. **测试质量（Goodhart）**
   - 测试是否只是重复实现？删掉分支/改边界是否仍绿？
   - `logic.ts` 是否补 property test？关键状态跃迁是否有拒绝路径？
   - 必要时建议 `pnpm mutation --dry-run` 后只跑变更文件。

9. **查询成本**
   - 从路由预取、页面请求追到 repo 的实际 SQL。首屏是否加载折叠分支？分页、过滤、列选择和精确总数是否符合接口契约及页面用途？
   - 同一页主记录从 1 条增至多条后，关联查询次数是否随条数增长？写后回读或缓存失败重试时，哪些数据已经取得，哪些确实需要重新读取或加锁？
   - 证据是否对应问题？检查请求记录、实际 SQL 次数或代表性数据上的执行计划。核对权限、事务快照、分页单位和审计结果。参见[查询成本回归](../../../docs/ai-workflow.md#查询成本回归)。

10. **AI 高频盲点（机械护栏之外）**
    - **旁路与历史投影对称**：主入口（密码登录 / 写提案 / 导出）的锁、禁用态、`mustChangePassword` 与二次脱敏，是否在旁路（Passkey/2FA、AI 读工具审计、资源上限参数）同步落实？
    - **配置读写同源与 Fail-Closed**：同一参数的写入校验、环境变量规范化与消费解析是否共用真理源？安全前置查库或损坏配置是否错误地降级为 `null` / 默认值？
    - **停用态绑定与审计前值行锁**：目标管理/防越级/替换绑定是否漏掉未软删的 `disabled` 角色？修改/删除读取审计 `beforeSnapshot` 前是否在事务内加了行锁？
    - **两阶段中断与真实 SDK 边界**：领取 `COMMIT` 是否包在 `Effect.uninterruptibleMask` 内？第三方 SDK 行为（S3 预签名、AI SDK `onAbort`、Fastify 启动校验）是否仅用 stub 测过而未验证真实库语义？
    - **注释与 `else` 分支核对**：重点核查 `else` / `catch` / 降级分支是否与上方注释意图相反，以及标识符拼接是否错误使用 `split('.')`。

## 输出格式

按严重度排序：

```text
[BLOCKER|MAJOR|MINOR] <file:line> — <问题>
Why: <为什么会出错/被利用>
Fix: <最小修复方向>
Verify: <应补的测试或命令>
```

最后给一句结论：可以合并 / 修复后合并 / 需要设计讨论。不要用「看起来没问题」代替具体验证。

维护这份清单时，用已知缺陷和对应修复作为一对盲测样本，在独立上下文分别审查，核对漏报和误报。选样与复测方法见[验证清单](../../../docs/ai-workflow.md#缺陷与排障验证)。
