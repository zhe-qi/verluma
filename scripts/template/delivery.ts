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

export function isProjectFile(file: string) {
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
    file.startsWith('scripts/deploy/') ||
    file.startsWith('scripts/template/') ||
    file.startsWith('apps/api/dev/experiments/') ||
    file.startsWith('scripts/temp/') ||
    // 审查正文引用原仓库的证据和源码快照，不能只交付其中的 Markdown。
    file.startsWith('docs/audits/') ||
    file === 'docs/deployment-plan.md' ||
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
        adminComponentManifest,
        'libs/db/skills-lock.json',
        'scripts/ai-eval-cases.json',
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
