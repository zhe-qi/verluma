---
name: debug-runtime
description: 定位 Verluma 请求错误、超时、断连、异步任务失败和前后端结果不一致。
---

# 运行时排障

1. 记录最小复现的角色、页面操作、输入和预期。先确认请求是否发出，保留 HTTP 状态、业务码和响应 traceId。不要把 Cookie、令牌或原始业务数据粘进报告。
2. 运行 `pnpm logs --trace <traceId> --verbose`。只看到拒绝响应时，核对路由守卫、会话和数据范围。请求超时时分别检查客户端取消、服务端连接超时和底层 IO 完成时间。
3. 异步故障按事件 ID 核对事务提交、待投递记录、入队、Worker 执行和终态。可用 `pnpm logs --job <任务名> --limit 20`。确认幂等边界后再考虑重放。
4. 没有日志时核对当前 API 实例及日志路径，可用 `--file` 指定开发宽事件文件。用 `pnpm run doctor` 核对配置与服务，区分轻量模式和真实服务。

在首次偏离预期的边界补断言，按[验证约定](../../../AGENTS.md#验证)记录修复前后的结果。SQL 数量异常时参考[查询优化](../optimize-query/SKILL.md)。
