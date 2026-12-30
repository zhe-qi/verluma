---
name: write-service-test
description: 编写 Verluma Effect 服务、数据库、事务副作用、权限拒绝或并发回归测试。
---

# 服务回归测试

根据 `pnpm context <领域> --json` 选择最近的同层测试。纯规则使用属性测试，服务编排使用 @effect/vitest，HTTP 边界用 Fastify inject。

- 复用 [PGlite 测试基建](../../../apps/api/src/testing/pglite-harness.ts)和[已有服务替身](../../../apps/api/src/testing/stubs/index.ts)。同连接读写用 runInRollbackTx，验证真实提交与提交后通知时使用独立提交并清表。避免同一 CurrentTx 跨并发 Fiber。
- 用 CurrentActor 提供主体。拒绝用例检查精确错误码、数据库前后状态和通知次数。成功用例核对审计快照、返回 DTO 和缓存失效对象。
- 验证禁止执行、重试、幂等或中断时，按[测试指南](../../../docs/testing.md#用-spy-验证-effect-副作用)在每个用例内用 `Spy.effect` 包住单次副作用。用 `Spy.runs` 核对实际执行次数与退出结果，保留业务状态断言。`Spy.calls` 只记录函数调用。
- 并发用例中，`Spy.awaitRuns` 只确认开始。等任务或作用域结束后逐项检查 `exit`，要求纯中断时用 `Cause.hasInterruptsOnly` 排除清理缺陷。
- 用真实角色权限、默认范围、自定义部门和单项覆盖构造主体。覆盖读写分离、同操作并集、多项交集、空集、本人、缺列及管理态停用绑定。验证旧缓存时在事务外确认实际命中和回源次数。
- 并发锁与跨进程缓存使用独立连接和对应测试 URL。用例跳过时报告缺少的变量名，禁止输出变量值。以[测试说明](../../../docs/testing.md)区分真实服务、PGlite 与替身。
- 用 `pnpm test <文件路径>` 运行目标断言。缺陷修复按[验证约定](../../../AGENTS.md#验证)保留前后结果。
