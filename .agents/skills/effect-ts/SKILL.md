---
name: effect-ts
description: Use this skill when setting up a repository that uses the Effect Typescript library.
---

# 使用 Verluma 已安装的 Effect

仓库已通过 pnpm catalog 和锁文件统一 Effect 版本。不要重复安装或将开发依赖改为 latest。

写 Effect 代码前完整阅读 [当前安装版指南](../../../apps/api/node_modules/effect/AGENTS.md)。同一会话已经完整读过且安装内容未变时可直接沿用。API 以本仓安装包的源码和类型为准。

服务约定见[核心工程约定](../../../AGENTS.md#核心工程约定)。处理事务、授权和中断时结合 [服务回归测试](../write-service-test/SKILL.md) 检查业务结果和底层副作用。
