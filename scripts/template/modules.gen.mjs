// 此文件由 @verluma/registry-plugin 自动生成，请勿手动修改。

export const moduleDeliverables = {
  ai: {
    files: [
      'apps/api/src/features/ai/**',
      'libs/contract/src/domains/ai/**',
      'libs/db/src/schema/ai*.ts',
      'apps/api/src/features/*/ai.ts',
      'apps/api/src/http/ai-*.ts',
      'apps/api/src/http/plugins/ai.plugin*.ts',
      'apps/api/src/shared/ai-*.ts',
      'apps/api/src/infra/ai*.ts',
      'apps/admin/src/config/ai.installed.ts',
      'apps/admin/src/features/ai/**',
      'apps/admin/src/features/ai-audit/**',
      'apps/admin/src/components/ai-elements/**',
      'apps/admin/src/routes/_authenticated/audit/ai.tsx',
      'apps/admin/e2e/ai-*.spec.ts',
      'scripts/ai-eval*',
    ],
    guardExempt: ['ai_conversations', 'ai_tool_executions'],
  },
  departments: {
    files: [
      'apps/api/src/features/departments/**',
      'libs/contract/src/domains/departments/**',
      'libs/db/src/schema/departments*.ts',
      'apps/admin/src/config/departments.installed.ts',
      'apps/admin/src/features/system/departments/**',
      'apps/admin/src/routes/_authenticated/system/departments.tsx',
    ],
    guardExempt: [],
  },
  exports: {
    files: [
      'apps/api/src/features/exports/**',
      'libs/contract/src/domains/exports/**',
      'libs/db/src/schema/exports*.ts',
      'apps/api/src/http/plugins/a2a.*',
      'libs/contract/src/extensions/export-audit.installed.ts',
      'apps/admin/src/config/exports.installed.ts',
      'apps/admin/src/features/system/exports/**',
      'apps/admin/src/routes/_authenticated/system/exports.tsx',
      'scripts/dev/smoke-export.ts',
    ],
    guardExempt: [],
  },
  imports: {
    files: [
      'apps/api/src/features/imports/**',
      'libs/contract/src/domains/imports/**',
      'libs/db/src/schema/imports*.ts',
    ],
    guardExempt: [],
  },
  ops: {
    files: [
      'apps/api/src/features/ops/**',
      'libs/contract/src/domains/ops/**',
      'libs/db/src/schema/ops*.ts',
      'apps/admin/src/config/ops.installed.ts',
      'apps/admin/src/features/system/ops-monitor/**',
      'apps/admin/src/features/system/webhooks/**',
      'apps/admin/src/routes/_authenticated/system/ops-monitor.tsx',
      'apps/admin/src/routes/_authenticated/system/webhooks.tsx',
    ],
    guardExempt: [],
  },
}

export const moduleDependencies = {
  a2a: ['exports', 'dicts'],
  ai: [],
  departments: [],
  dicts: [],
  exports: ['resources'],
  imports: ['resources'],
  mcp: [],
  notices: [],
  ops: [],
}
