// 这里描述实际调用关系。夹具依赖和模块交付归属仍由模板装配独立决定。
export function impactedTests(paths: string[]) {
  const extra = new Set<string>()
  const features = 'apps/api/src/features/'
  for (const path of paths) {
    if (
      /^apps\/admin\/src\/(?:lib\/(?:notice-query|sse)\.ts|features\/system\/(?:notices\/(?:index|notice-form-dialog)|notifications\/notification-bell)\.tsx)$/.test(
        path,
      )
    ) {
      extra.add('apps/admin/src/lib/notice-query.test.ts')
    }
    if (path === 'apps/admin/src/lib/sse.ts' || path === 'apps/admin/src/lib/notice-query.ts') {
      extra.add('apps/admin/src/lib/sse.test.ts')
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
      if (domain !== 'roles') {
        extra.add(features + 'departments/user-query-cost.test.ts')
      }
    }
    if (path === 'apps/api/src/infra/auth.layer.ts') {
      extra.add('apps/api/src/http/plugins/auth.plugin.test.ts')
    }
    // 导入服务直接执行行校验，并用结果决定真实持久化和错误工作簿。
    if (path === features + 'imports/logic.ts') {
      extra.add(features + 'imports/service.test.ts')
    }
    if (path === features + 'users/service.ts') {
      extra.add(features + 'notices/notices-inbox.test.ts')
      extra.add('apps/api/src/infra/audit-log-drain.test.ts')
    }
    if (path === features + 'notices/service.ts') {
      extra.add(features + 'approvals/adapters.test.ts')
    }
    if (
      /^apps\/api\/src\/features\/(?:dashboard|dicts|notices|notifications|params)\/service\.ts$/.test(
        path,
      )
    ) {
      extra.add(features + 'cache-integration.test.ts')
    }
    if (path === 'apps/api/src/shared/scope-strategy.ts') {
      extra.add(features + 'departments/user-query-cost.test.ts')
      extra.add(features + 'ai/service.test.ts')
    }
    if (path === 'apps/api/src/testing/postgres-lock.ts') {
      extra.add(features + 'imports/service.test.ts')
      extra.add(features + 'departments/user-management-concurrency.test.ts')
      extra.add(features + 'notices/remove-concurrency.test.ts')
    }
    if (path === 'apps/api/src/testing/ai-quota-scripts.ts') {
      extra.add(features + 'ai/service.test.ts')
      extra.add('apps/api/src/http/plugins/ai.plugin.test.ts')
    }
    if (path === 'apps/api/src/shared/notice-visibility.ts') {
      extra.add(features + 'notifications/notice-visibility.test.ts')
      extra.add(features + 'notices/notices-inbox.test.ts')
    }
  }
  return [...extra].sort()
}
