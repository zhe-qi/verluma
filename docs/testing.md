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
pnpm test:scope core                                   # 模板仓的核心单测
pnpm test:scope ai                                     # AI 模块及相关集成用例
pnpm test:scope notices departments --plan              # 预览两组实际选中的测试文件
pnpm --filter @verluma/admin test:browser:install      # 首次安装 Chromium
pnpm --filter @verluma/admin test:browser              # 组件与截图测试（无需起服务）
pnpm --filter @verluma/admin test:browser --update=all # 确认 UI 变更后更新当前平台基线
pnpm --filter @verluma/admin test:e2e                  # Playwright Smoke E2E
```

`pnpm check` 通过 `vp run` 执行任务图。管理台类型检查、类型感知 lint 和 Knip 等待 Paraglide 消息生成，全量单测等待静态检查通过。用 `pnpm exec vp run --dry-run --json check` 查看依赖和缓存状态，用 `pnpm exec vp run --no-cache check` 强制重新执行。有外部测试服务配置时，全量单测始终实际执行。

<!-- template:start -->

模板仓的 PR 按文件归属选择 Vitest 用例。core 和业务模块各跑自己的测试，同时改动多个范围时，合并文件清单后只执行一次。整文件依赖其他模块的测试可以使用这些模块的夹具。主分支推送、发布标签和手动触发的主 CI 保留全量单测。

模板验收单独验证交付结果。普通核心改动验证最小核，可选模块改动验证「核心 + 受影响模块及其装配依赖」。共享装配逻辑改动验证完整矩阵。每个派生工程检查迁移、注册表、权限、类型、构建和模块入口，并运行装配冒烟用例。裁剪部门的场景还在真实派生工程中运行用户与角色服务、主体缓存范围和历史计划 SQL 投影测试，覆盖仅本人可见及部门授权被拒绝的路径。新增模块复用同一套流程。可用 `node scripts/template/verify-matrix.ts --plan` 查看完整场景。

可选对照见 [PostgreSQL 18 试验](audits/2026-12-17-engineering-review/evidence/phase3-pg.md)和 [Effect 样本](audits/2026-12-17-engineering-review/evidence/phase3-effect.md)。`pnpm trial:pg` 仅接受显式指定的本机独立空库 `vl_phase3_trials`，无需运行迁移。

<!-- template:end -->

- 异步流程评审/测试：明确故障前已提交状态、重试可见结果与幂等边界；用队列替身时标明覆盖阶段。
- 安全负例与状态漂移：认证/鉴权拒绝用例须同时断言精确 4xx 状态码、错误码与持久态副作用（会话数、失败计数、待验证凭证），禁止 `>= 400` 宽泛断言；权限/脱敏回归须测“先存量写入 → 再撤权/停用角色/软删部门/收紧脱敏 → 重读业务与审计接口”。
- 真实 SDK 窄测试：`layerStub()` 不代替第三方 SDK 契约测试——S3 预签名须用真实 `@aws-sdk/client-s3` 核对非空上传签名参数，AI 须核对 SDK `onAbort` 取消后的账本结算，环境配置须验证通过校验的值可令 Fastify `ready()` 成功，表格解析须覆盖领域行列上限。

## 可选的本地初始化对照

```bash
node scripts/dev/pglite-trial.ts --baseline apps/api/src/infra/db.layer.test.ts apps/api/src/infra/session-store.test.ts
node scripts/dev/pglite-trial.ts apps/api/src/infra/db.layer.test.ts apps/api/src/infra/session-store.test.ts
```

同一组文件去掉 `--baseline` 后，直接调用标准 PGlite 夹具的文件至少有两份时，共用本轮迁移生成的只读空库快照。每次恢复独立数据库，退出时清理快照。要单测消息编译开销，保持其他参数不变，另加 `--lazy-messages`，在 Vite 首次解析管理台消息导入时才编译。常规测试入口和隔离策略保持原样。

## Browser Mode 视觉回归

- 命名：`*.browser.test.{ts,tsx}` 与组件同目录；用角色与可访问名称定位，`toMatchScreenshot()` 比对稳定态。
- `__screenshots__/` 按 OS 随测试提交；Linux 基线基于 `mcr.microsoft.com/playwright:v1.59.1-noble` + Node 26。
- 失败现场与 Trace 位于 `apps/admin/.vitest/index.html`。

## Property Test（`fast-check`）

- v5 使用 `import * as fc from 'fast-check'`。同步与异步谓词都用 `fc.property`，测试中必须等待 `await fc.assert(...)` 完成。
- 命名：`*.property.test.ts` 与源码同目录，仅测纯函数（金额转换、游标编解码、错误模板、状态跃迁、PATCH 白名单、数据范围计划）。
- 断言不变量（往返、幂等、与 `*_TRANSITIONS` 逐对一致），禁止复制被测实现。

## 增量变异测试（Stryker）

```bash
pnpm mutation                                          # 仅变异相对 HEAD 变更目标
pnpm mutation --since origin/main
pnpm mutation --files apps/api/src/features/users/logic.ts
pnpm mutation --dry-run
pnpm mutation:all
```

- 目标配置：`stryker.config.mjs`（`apps/api/src/features/**/logic.ts`、`apps/api/src/shared/scope-plan.ts`、`libs/contract/src/core/**/*.ts`）；增量筛选正则在 `scripts/codegen/mutation.ts` 的 `MUTABLE_PATTERNS`，新增目标两处同步改。
- **TS 7 绕过勿删**：`stryker.config.mjs` 将 `tsconfigFile` 指向不存在的 `stryker.tsconfig.json` 以跳过 TS 7 移除的 `parseConfigFileTextToJson`。
- 报告：`reports/mutation.json`（机读）/ `reports/mutation.html` / `reports/stryker-incremental.json`。优先消灭 **Survived**；等价变异在测试或 `logic.ts` 局部说明，禁全局关规则。

<!-- module:exports -->

## 本地导出 Smoke（完整预设）

`pnpm run setup --workflows` 并启动 API + Worker，设 `SMOKE_ADMIN_PASSWORD`（可选 `SMOKE_ADMIN_USERNAME`，默认 `admin`），运行 `node --env-file=.env scripts/dev/smoke-export.ts` 验证导出终态、资源 ID、UTF-8 BOM 与 CSV 表头。

<!-- endmodule -->
