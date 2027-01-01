import { basename } from 'node:path'

import { isDeploymentFile } from '../deploy/selection.mjs'
import { projectedFiles } from '../dev/template-project.ts'
import {
  anyOfModules,
  fixtureModules,
  generatedFileKind,
  moduleScenario,
  optionalOwners,
  requiredModules,
  testModulesForPath,
} from './modules.mjs'

export const adminComponentManifest = 'apps/admin/component-manifest.json'
const rootFiles = new Set([
  '.github/workflows/ci.yml',
  '.dockerignore',
  '.editorconfig',
  '.env.example',
  '.gitignore',
  '.gitleaksignore',
  '.oxfmtrc.json',
  '.oxlintrc.json',
  '.squawk.toml',
  '.vite-hooks/pre-commit',
  'AGENTS.md',
  'Dockerfile',
  'LICENSE',
  'README.md',
  'README.en.md',
  'docker-compose.yml',
  'knip.json',
  'llms.txt',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'stryker.config.mjs',
  'tsconfig.base.json',
  'tsconfig.json',
  'vite.config.ts',
  'vitest.config.ts',
])
export const adminLocaleFiles = new Set([
  'apps/admin/messages/en.json',
  'apps/admin/messages/zh-CN.json',
  'apps/admin/project.inlang/paraglide.config.ts',
  'apps/admin/project.inlang/settings.json',
  'apps/admin/project.inlang/cache/plugins/xf4mth017lm1',
  'apps/admin/vitest.setup.ts',
])

// 两包的已跟踪和未跟踪文件使用同一白名单。实验、编译产物与本地样本不交付。
export function isTransferSource(file: string) {
  if (/(?:^|\/)(?:target|dist|node_modules|experiment|bin|\.[^/]*)\//.test(file)) {
    return false
  }
  return (
    /^libs\/(?:csv|excelize)\/(?:package\.json|scripts\/build\.mjs|src\/(?:[\w-]+\/)*[\w-][\w.-]*\.ts)$/.test(
      file,
    ) ||
    /^libs\/excelize\/(?:scripts\/check\.mjs|(?:LICENSES|README)\.md|go\/(?:go\.(?:mod|sum)|(?:[\w-]+\/)*[\w-]+\.go))$/.test(
      file,
    ) ||
    file === 'libs/csv/LICENSES.md' ||
    /^libs\/csv\/rust\/(?:Cargo\.(?:toml|lock)|src\/(?:[\w-]+\/)*[\w-]+\.rs)$/.test(file)
  )
}

export function isContextEngineSource(file: string) {
  return (
    /^apps\/api\/src\/infra\/context-engine\/(?:Cargo\.(?:toml|lock)|[\w.-]+\.ts|embed(?:_test)?\.py|embeddings\.(?:in|lock)|src\/lib\.rs)$/.test(
      file,
    ) ||
    /^apps\/api\/src\/infra\/context-engine\/tantivy\/(?:Cargo\.(?:toml|lock)|src\/(?:main|disk|groups)\.rs)$/.test(
      file,
    )
  )
}

export function isProjectFile(file: string) {
  if (
    file.startsWith('apps/api/src/infra/context-engine/') ||
    file.startsWith('docs/context-engine/')
  ) {
    return isContextEngineSource(file)
  }
  if (file.startsWith('libs/typst/')) {
    return /^libs\/typst\/(?:package\.json|LICENSES\.md|scripts\/prepare\.ts|src\/[\w-][\w.-]*\.ts)$/.test(
      file,
    )
  }
  if (file.startsWith('apps/api/src/features/printing/templates/')) {
    return /^apps\/api\/src\/features\/printing\/templates\/(?:(?:catalog|check)\.ts|[a-z][a-z0-9-]*\.typ)$/.test(
      file,
    )
  }
  if (
    file === 'scripts/dev/pty.py' ||
    file === 'apps/api/src/features/printing/examples/check.py'
  ) {
    return true
  }
  if (/^libs\/(csv|excelize)\//.test(file)) {
    return isTransferSource(file)
  }
  if (file === 'docs/excelize.md' || file === 'docs/csv.md') {
    return false
  }
  if (rootFiles.has(file) || adminLocaleFiles.has(file) || isDeploymentFile(file)) {
    return true
  }
  if (file === 'apps/admin/.env.example' || file === 'apps/admin/.gitignore') {
    return true
  }
  if (!/^(apps|libs|scripts|docs|docker|\.agents\/skills)\//.test(file)) {
    return false
  }
  if (
    file === 'apps/api/src/testing/context-engine/legacy-parser.ts' ||
    file === 'apps/api/src/features/context-engine/parser.service.test.ts' ||
    file === 'libs/db/src/schema/legacy-sessions.ts' ||
    file === 'libs/db/src/schema/legacy-sessions.comments.ts' ||
    file.startsWith('libs/dev-console/') ||
    file.startsWith('scripts/deploy/') ||
    file.startsWith('scripts/template/') ||
    file.startsWith('scripts/tests/') ||
    file.startsWith('scripts/temp/') ||
    // 审查正文引用原仓库的证据和源码快照，不能只交付其中的 Markdown。
    file.startsWith('docs/audits/') ||
    // 设计与隔离实验引用原仓库路径，正式接入指南随切片交付。
    /^docs\/context-engine[-./]/.test(file) ||
    file === 'docs/ai-harness-task-design.md' ||
    file === 'docs/deployment-plan.md' ||
    file === 'docs/external-agent-plan.md' ||
    file.startsWith('apps/docs/')
  ) {
    return false
  }
  if (
    file
      .split('/')
      .some(
        (part, i) =>
          (part.startsWith('.') && !(i === 0 && part === '.agents')) ||
          [
            'dist',
            'coverage',
            'node_modules',
            'reports',
            'test-results',
            'playwright-report',
          ].includes(part),
      )
  ) {
    return false
  }
  // 业务包中的 JSON 按公开文件白名单交付，避免打包本机服务账号等配置。
  if (file.endsWith('.json')) {
    return (
      /^(?:apps|libs)\/[^/]+\/(?:package|tsconfig(?:\.[a-z]+)?)\.json$/.test(file) ||
      [
        'apps/admin/components.json',
        'apps/api/config/runtime.example.json',
        adminComponentManifest,
        'libs/db/skills-lock.json',
        'scripts/ai/ai-eval-cases.json',
      ].includes(file)
    )
  }
  return (
    /\.(?:ts|tsx|mjs|md|css|html|sql|cedar|conf|svg|png|jpg|webp|ico)$/.test(file) ||
    basename(file) === 'Dockerfile'
  )
}

export function describeTemplateFile(file: string) {
  const kind = generatedFileKind(file)
  if (kind) {
    return { kind, modules: requiredModules(file) as string[] }
  }
  if (isProjectFile(file)) {
    const anyOf = anyOfModules(file)
    return {
      kind: 'source' as const,
      modules: requiredModules(file) as string[],
      ...(anyOf.length ? { anyOf } : {}),
    }
  }
  return null
}

/** 交付规则、测试归属和实际依赖闭包分开展示，避免将跨模块测试当成业务依赖。 */
export function explainTemplateFile(file: string) {
  const rule = describeTemplateFile(file)
  return {
    kind: rule?.kind ?? 'excluded',
    owners: optionalOwners(file),
    ...(anyOfModules(file).length ? { anyOf: anyOfModules(file) } : {}),
    fixtures: fixtureModules(file),
    required: moduleScenario(rule?.modules ?? []).selected,
    projected: projectedFiles.includes(file) || file === 'pnpm-workspace.yaml',
    testModules: testModulesForPath(file),
  }
}
