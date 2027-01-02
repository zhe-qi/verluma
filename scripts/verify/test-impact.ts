const features = 'apps/api/src/features/'

// 按源码路径登记跨目录调用。夹具依赖和文件是否随模块交付由模块地图独立描述。
const consumers = new Map([
  [
    'apps/api/src/testing/approval-adapters-fixture.ts',
    [features + 'approvals/adapters.test.ts', features + 'approvals/adapters.exports.test.ts'],
  ],
  [
    'apps/api/src/testing/department-authz-fixture.ts',
    [
      features + 'departments/user-authz-escalation.test.ts',
      features + 'departments/user-authz-escalation.exports.test.ts',
    ],
  ],
  [
    'apps/api/src/testing/contract-consistency-fixture.ts',
    [
      'apps/api/src/contract-consistency.test.ts',
      'apps/api/src/contract-consistency.authz.test.ts',
    ],
  ],
  // 助手服务、传输和页面回执在不同目录，模拟页面不能替代真实服务层断言。
  [
    features + 'ai/ai.service.ts',
    [
      features + 'ai/service.test.ts',
      features + 'ai-runs/receipts.test.ts',
      'apps/api/src/http/plugins/ai.plugin.test.ts',
    ],
  ],
  ['apps/admin/src/stores/ai-assistant-store.ts', ['apps/admin/src/features/ai/assistant.test.ts']],
  ['apps/api/src/infra/auth.layer.ts', ['apps/api/src/http/plugins/auth.plugin.test.ts']],
  [
    'apps/api/src/shared/data-scope/strategy.ts',
    [features + 'departments/user-query-cost.test.ts', features + 'ai/service.test.ts'],
  ],
  [
    'apps/api/src/shared/notice-visibility.ts',
    [
      features + 'notifications/notice-visibility.test.ts',
      features + 'notices/notices-inbox.test.ts',
    ],
  ],
  [
    'apps/api/src/testing/postgres-lock.ts',
    [
      features + 'imports/service.test.ts',
      features + 'departments/user-management-concurrency.test.ts',
      features + 'notices/remove-concurrency.test.ts',
    ],
  ],
  [
    'apps/api/src/testing/ai-quota-scripts.ts',
    [
      features + 'ai/eval.test.ts',
      features + 'ai/service.test.ts',
      'apps/api/src/http/plugins/ai.plugin.test.ts',
      'apps/api/src/infra/ai/quota.test.ts',
    ],
  ],
  // 导入服务直接执行行校验，并用结果决定真实持久化和错误工作簿。
  [
    features + 'imports/logic.ts',
    [features + 'imports/service.test.ts', features + 'system-closed-loop.test.ts'],
  ],
  // 站点名称的键和值在服务层组合校验，纯逻辑测试无法覆盖这条写入路径。
  [features + 'params/logic.ts', [features + 'params/service.test.ts']],
  [features + 'users/provisioning.ts', [features + 'imports/service.test.ts']],
  [features + 'users/queries.ts', [features + 'proposals/service.test.ts']],
  [
    features + 'users/service.ts',
    [
      features + 'roles/service.test.ts',
      features + 'system-closed-loop.test.ts',
      features + 'notices/notices-inbox.test.ts',
      'apps/api/src/infra/audit-log-drain.test.ts',
    ],
  ],
  [
    features + 'proposals/service.ts',
    ['apps/api/src/http/plugins/external.plugin.test.ts', features + 'exports/ai.test.ts'],
  ],
  [
    features + 'exports/service.ts',
    [
      features + 'approvals/adapters.exports.test.ts',
      features + 'departments/user-authz-escalation.exports.test.ts',
    ],
  ],
  [
    features + 'notices/service.ts',
    [features + 'approvals/adapters.test.ts', features + 'notifications/notice-visibility.test.ts'],
  ],
  [
    features + 'notifications/service.ts',
    [features + 'notices/notices-inbox.test.ts', features + 'approvals/adapters.test.ts'],
  ],
])

export function impactedTests(paths: string[]) {
  const extra = new Set<string>()
  for (const path of paths) {
    for (const test of consumers.get(path) ?? []) {
      extra.add(test)
    }
    if (
      /^apps\/api\/src\/(?:features\/ai-runs\/(?:service|repo|logic)|http\/(?:ai-stream-output|plugins\/ai\.plugin))\.ts$/.test(
        path,
      )
    ) {
      extra.add(features + 'ai-runs/receipts.test.ts')
      extra.add(features + 'ai/service.test.ts')
      extra.add('apps/api/src/http/plugins/ai.plugin.test.ts')
    }
    // module:printing
    if (/^(?:libs\/typst\/|apps\/api\/src\/features\/printing\/)/.test(path)) {
      extra.add('libs/typst/src/index.test.ts')
      extra.add('apps/api/src/http/plugins/printing.plugin.test.ts')
      extra.add(features + 'printing/examples/data.test.ts')
    }
    // endmodule
    // Go、Rust 及协议文件不在 Vitest 模块依赖图，显式关联两种格式的闭环。
    if (
      /^libs\/(?:csv|excelize)\/|^apps\/api\/src\/infra\/(?:spreadsheet|csv(?:-adapter|-context)?|workbook-(?:adapter|context)|table-(?:capabilities|components)|transfer-(?:policy|sheet))\.ts$/.test(
        path,
      )
    ) {
      for (const file of [
        // 组合测试还可能依赖另一组件，选测时再核对文件是否存在。
        // module:excelize
        'libs/excelize/src/protocol.test.ts',
        'apps/api/src/infra/context-engine/xlsx.component.test.ts',
        // endmodule
        // module:csv
        'libs/csv/src/assets.test.ts',
        'libs/csv/src/streams.test.ts',
        'libs/csv/src/pool.test.ts',
        'libs/csv/src/wasm.test.ts',
        'apps/api/src/infra/context-engine/csv.component.test.ts',
        // endmodule
        // module:exports
        'apps/api/src/infra/spreadsheet.test.ts',
        features + 'imports/service.test.ts',
        features + 'imports/transfer-formats.test.ts',
        features + 'exports/service.test.ts',
        features + 'exports/transfer.integration.test.ts',
        features + 'slices.test.ts',
        features + 'system-closed-loop.test.ts',
        // endmodule
      ]) {
        extra.add(file)
      }
    }
    // 模块 Schema 也要对照实际迁移、注释和种子，不能只跑对应业务切片。
    if (path.startsWith('libs/db/src/schema/')) {
      extra.add('libs/db/src/db.test.ts')
    }
    if (
      /^apps\/admin\/src\/(?:(?:lib\/notice-query|app\/events\/sse)\.ts|features\/system\/(?:notices\/(?:index|notice-form-dialog)|notifications\/notification-bell)\.tsx)$/.test(
        path,
      )
    ) {
      extra.add('apps/admin/src/lib/notice-query.test.ts')
    }
    if (
      path === 'apps/admin/src/app/events/sse.ts' ||
      path === 'apps/admin/src/lib/notice-query.ts'
    ) {
      extra.add('apps/admin/src/app/events/sse.test.ts')
    }
    if (/^apps\/api\/src\/infra\/(?:db\.layer|pglite-effect-adapter)\.ts$/.test(path)) {
      extra.add(features + 'imports/service.test.ts')
      extra.add('apps/api/src/infra/otel.layer.test.ts')
    }
    if (/^apps\/api\/src\/infra\/otel(?:\.layer|-redaction)\.ts$/.test(path)) {
      extra.add('apps/api/src/http/plugins/ai.plugin.test.ts')
    }
    const domain = /^apps\/api\/src\/features\/([^/]+)\/(?:repo|service)\.ts$/.exec(path)?.[1]
    if (
      domain &&
      ['users', 'roles', 'departments', 'notices', 'params', 'auth', 'audit-logs'].includes(domain)
    ) {
      extra.add(features + 'crud-query-cost.test.ts')
    }
    if (domain && ['users', 'roles', 'departments'].includes(domain)) {
      extra.add(features + 'departments/user-management-concurrency.test.ts')
      extra.add(features + 'departments/user-authz-escalation.test.ts')
      extra.add(features + 'departments/user-authz-escalation.exports.test.ts')
      if (domain !== 'roles') {
        extra.add(features + 'departments/user-query-cost.test.ts')
      }
    }
    if (path === features + 'exports/tasks.ts' || path === features + 'exports/service.ts') {
      extra.add('apps/api/src/http/app.test.ts')
    }
    // slices 随导入导出交付，也通过真实 RPC 验证用户会话、部门范围、审计和文件生命周期。
    if (
      path === features + 'exports/tasks.ts' ||
      /^apps\/api\/src\/features\/(?:audit-logs|auth|departments|dicts|exports|imports|params|resources|roles|users)\/(?:repo|router|service)\.ts$/.test(
        path,
      )
    ) {
      extra.add(features + 'slices.test.ts')
    }
    if (
      /^apps\/api\/src\/features\/(?:dashboard|dicts|notices|notifications|params)\/service\.ts$/.test(
        path,
      )
    ) {
      extra.add(features + 'cache-integration.test.ts')
    }
  }
  return [...extra].sort()
}
