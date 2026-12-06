# 测试命令与约定

## 分层与命令

| 层                         | 工具                                         | 目标                              |
| :------------------------- | :------------------------------------------- | :-------------------------------- |
| 契约原语 / `logic.ts`      | Vitest + `fast-check`                        | 不变量与边界输入                  |
| `logic.ts` / contract core | Stryker + `@stryker-mutator/vitest-runner`   | 增量变异检测漏测分支              |
| `service.ts` / `repo.ts`   | `@effect/vitest` + PGlite + Fastify `inject` | 事务、数据范围、错误码、SQL 次数  |
| 管理台组件                 | Vitest Browser Mode + Chromium               | 交互与视觉回归                    |
| 管理台页面                 | Playwright Smoke E2E（模拟 API）             | 登录 / CRUD / 错误映射 / 403 兜底 |

```bash
pnpm test                                              # 全量单测；pnpm test <路径> 零匹配即失败
pnpm --filter @verluma/admin test:browser:install      # 首次安装 Chromium
pnpm --filter @verluma/admin test:browser              # 组件与截图测试（无需起服务）
pnpm --filter @verluma/admin test:browser --update=all # 确认 UI 变更后更新当前平台基线
pnpm --filter @verluma/admin test:e2e                  # Playwright Smoke E2E
```

- 异步流程评审/测试：明确故障前已提交状态、重试可见结果与幂等边界；用队列替身时标明覆盖阶段。
- 安全负例与状态漂移：认证/鉴权拒绝用例须同时断言精确 4xx 状态码、错误码与持久态副作用（会话数、失败计数、待验证凭证），禁止 `>= 400` 宽泛断言；权限/脱敏回归须测“先存量写入 → 再撤权/停用角色/软删部门/收紧脱敏 → 重读业务与审计接口”。
- 真实 SDK 窄测试：`layerStub()` 不代替第三方 SDK 契约测试——S3 预签名须用真实 `@aws-sdk/client-s3` 核对非空上传签名参数，AI 须核对 SDK `onAbort` 取消后的账本结算，环境配置须验证通过校验的值可令 Fastify `ready()` 成功，表格解析须覆盖领域行列上限。

## Browser Mode 视觉回归

- 命名：`*.browser.test.{ts,tsx}` 与组件同目录；用角色与可访问名称定位，`toMatchScreenshot()` 比对稳定态。
- `__screenshots__/` 按 OS 随测试提交；Linux 基线基于 `mcr.microsoft.com/playwright:v1.59.1-noble` + Node 26。
- 失败现场与 Trace 位于 `apps/admin/.vitest/index.html`。

## Property Test（`fast-check`）

- 命名：`*.property.test.ts` 与源码同目录，仅测纯函数（金额转换、游标编解码、错误模板、状态跃迁、PATCH 白名单、数据范围计划）。
- 断言不变量（往返、幂等、与 `*_TRANSITIONS` 逐对一致），禁止复制被测实现。

## 增量变异测试（Stryker）

```bash
pnpm mutation                                          # 仅变异相对 HEAD 变更目标
pnpm mutation -- --since origin/main
pnpm mutation -- --files apps/api/src/features/users/logic.ts
pnpm mutation -- --dry-run
pnpm mutation:all
```

- 目标配置：`stryker.config.mjs`（`apps/api/src/features/**/logic.ts`、`apps/api/src/shared/scope-plan.ts`、`libs/contract/src/core/**/*.ts`）；增量筛选正则在 `scripts/codegen/mutation.mjs` 的 `MUTABLE_PATTERNS`，新增目标两处同步改。
- **TS 7 绕过勿删**：`stryker.config.mjs` 将 `tsconfigFile` 指向不存在的 `stryker.tsconfig.json` 以跳过 TS 7 移除的 `parseConfigFileTextToJson`。
- 报告：`reports/mutation.json`（机读）/ `reports/mutation.html` / `reports/stryker-incremental.json`。优先消灭 **Survived**；等价变异在测试或 `logic.ts` 局部说明，禁全局关规则。

## 本地导出 Smoke（完整预设）

`pnpm run setup --workflows` 并启动 API + Worker，设 `SMOKE_ADMIN_PASSWORD`（可选 `SMOKE_ADMIN_USERNAME`，默认 `admin`），运行 `node --env-file=.env scripts/dev/smoke-export.mjs` 验证导出终态、资源 ID、UTF-8 BOM 与 CSV 表头。
