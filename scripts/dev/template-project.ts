// 需改写内容的文件。工作区清单在锁文件收敛后单独投影。
export const projectedFiles = [
  'package.json',
  'AGENTS.md',
  'apps/api/package.json',
  'apps/api/dev/deployment-check.mjs',
  'apps/api/dev/deployment-check/transfers.mjs',
  'apps/api/vite.config.ts',
  'apps/api/src/features/ai/module.ts',
  'apps/api/src/infra/context-engine/parse.test.ts',
  'apps/api/src/features/context-engine/provisioning.files.test.ts',
  'apps/api/src/features/proposals/service.ts',
  'apps/api/src/features/roles/agent.ts',
  'apps/api/src/infra/audit.layer.ts',
  'apps/api/src/shared/agent-query.ts',
  'apps/api/src/shared/principal-loader.ts',
  'apps/admin/messages/en.json',
  'apps/admin/messages/zh-CN.json',
  'apps/admin/src/app/modules/context-engine.absent.ts',
  'apps/admin/src/app/modules/context-engine.installed.ts',
  'apps/admin/src/app/modules/module-fallbacks.test.ts',
  'apps/admin/src/app/modules/exports.installed.ts',
  'apps/admin/src/components/ui/empty.tsx',
  'apps/admin/src/features/settings/two-factor-dialogs.tsx',
  'libs/csv/package.json',
  'libs/db/package.json',
  'libs/db/drizzle.config.ts',
  'libs/db/src/generate-baseline.ts',
  'libs/db/src/sql/initial-guards.sql',
  'apps/api/src/infra/env.ts',
  'Dockerfile',
  'apps/admin/Dockerfile',
  '.env.example',
  'apps/api/config/runtime.example.json',
  '.gitignore',
  '.dockerignore',
  '.github/workflows/ci.yml',
  'scripts/deploy/README.md',
  'scripts/deploy/storage/README.md',
  'scripts/deploy/manage.mjs',
  'scripts/deploy/storage/init.mjs',
  'scripts/deploy/bundle.mjs',
  'scripts/deploy/verify.mjs',
  'scripts/docker/smoke-api.ts',
  'scripts/dev/smoke-export.ts',
  'scripts/verify/test-impact.ts',
  'scripts/verify/verify.ts',
  'docs/versions.md',
  'docs/third-party-notices.md',
  'apps/admin/package.json',
  'README.md',
  'README.en.md',
  'docs/ai-workflow.md',
  'docs/testing.md',
  'llms.txt',
  '.agents/skills/admin-crud-page/SKILL.md',
  '.agents/skills/new-vertical-slice/SKILL.md',
]

/** 上游内容经过与创建工程时相同的改写，才能与派生项目做三方合并。 */
export function projectTemplateFile(path: string, content: Buffer, selected: ReadonlySet<string>) {
  const admin = [
    ...(selected.has('external') ? [] : ['@better-auth/oauth-provider']),
    ...(selected.has('ai') ? [] : ['ai', '@ai-sdk/react', '@shadcn/react', 'streamdown']),
    ...(selected.has('approvals') ? [] : ['@xyflow/react']),
  ]
  const api = [
    ...(selected.has('context-engine') ? [] : ['csv-parse']),
    ...(selected.has('ai') ? [] : ['ai', '@ai-sdk/openai-compatible']),
    ...(selected.has('external') ? [] : ['@better-auth/mcp', '@better-auth/oauth-provider']),
    ...(selected.has('printing') ? [] : ['@verluma/typst']),
    ...(selected.has('csv') ? [] : ['@verluma/csv']),
    ...(selected.has('excelize') ? [] : ['@verluma/excelize']),
    ...(selected.has('exports') || selected.has('excelize') ? [] : ['fflate']),
    ...(selected.has('enterprise-identity') || selected.has('context-engine') ? [] : ['saxes']),
  ]
  switch (path) {
    case 'apps/api/config/runtime.example.json': {
      const config = JSON.parse(content.toString('utf8'))
      if (!selected.has('exports')) {
        delete config.transfers
      }
      return Buffer.from(JSON.stringify(config, null, 2) + '\n')
    }
    case 'apps/admin/messages/en.json':
    case 'apps/admin/messages/zh-CN.json': {
      const messages = JSON.parse(content.toString('utf8'))
      for (const key of Object.keys(messages)) {
        if (
          (!selected.has('context-engine') && key.startsWith('context_engine_')) ||
          (!selected.has('printing') && key.startsWith('printing_')) ||
          (!selected.has('enterprise-identity') &&
            (key === 'nav_enterprise_identity' || key.startsWith('enterprise_identity_'))) ||
          (!selected.has('external') && key.startsWith('oauth_'))
        ) {
          delete messages[key]
        }
      }
      return Buffer.from(JSON.stringify(messages, null, 2) + '\n')
    }
    case 'libs/db/drizzle.config.ts':
    case 'apps/api/src/infra/env.ts':
    case 'Dockerfile':
    case 'apps/admin/Dockerfile':
    case '.env.example':
    case '.gitignore':
    case '.dockerignore':
    case '.github/workflows/ci.yml':
    case 'apps/api/dev/deployment-check.mjs':
    case 'apps/api/dev/deployment-check/transfers.mjs':
    case 'apps/api/vite.config.ts':
    case 'apps/api/src/features/ai/module.ts':
    case 'apps/api/src/infra/context-engine/parse.test.ts':
    case 'apps/api/src/features/context-engine/provisioning.files.test.ts':
    case 'apps/api/src/features/proposals/service.ts':
    case 'apps/api/src/features/roles/agent.ts':
    case 'apps/api/src/infra/audit.layer.ts':
    case 'apps/api/src/shared/agent-query.ts':
    case 'apps/api/src/shared/principal-loader.ts':
    case 'apps/admin/src/app/modules/context-engine.absent.ts':
    case 'apps/admin/src/app/modules/context-engine.installed.ts':
    case 'apps/admin/src/app/modules/module-fallbacks.test.ts':
    case 'apps/admin/src/app/modules/exports.installed.ts':
    case 'apps/admin/src/components/ui/empty.tsx':
    case 'apps/admin/src/features/settings/two-factor-dialogs.tsx':
    case 'scripts/deploy/manage.mjs':
    case 'scripts/deploy/storage/init.mjs':
    case 'scripts/deploy/bundle.mjs':
    case 'scripts/deploy/verify.mjs':
    case 'scripts/docker/smoke-api.ts':
    case 'scripts/dev/smoke-export.ts':
    case 'libs/db/src/generate-baseline.ts':
    case 'libs/db/src/sql/initial-guards.sql':
    case 'scripts/verify/test-impact.ts':
    case 'scripts/verify/verify.ts':
      return Buffer.from(
        content
          .toString('utf8')
          .replaceAll('\r\n', '\n')
          .replace(
            /^[ \t]*(?:#|\/\/|--) module:([a-z-]+)\n([\s\S]*?)^[ \t]*(?:#|\/\/|--) endmodule\n?/gm,
            (_match, id, body) => (selected.has(id) ? body : ''),
          ),
      )
    case 'libs/db/package.json': {
      const pkg = JSON.parse(content.toString('utf8'))
      if (!selected.has('context-engine')) {
        delete pkg.scripts['db:context:bind']
        delete pkg.scripts['db:context:vectors']
      }
      return Buffer.from(JSON.stringify(pkg, null, 2) + '\n')
    }
    case 'libs/csv/package.json': {
      const pkg = JSON.parse(content.toString('utf8'))
      delete pkg.scripts.bench
      delete pkg.scripts['bench:history']
      delete pkg.scripts['load:history']
      return Buffer.from(JSON.stringify(pkg, null, 2) + '\n')
    }
    case 'pnpm-workspace.yaml': {
      const removed = new Set([...admin, ...api])
      let inCatalog = false
      return Buffer.from(
        content
          .toString('utf8')
          .replaceAll('\r\n', '\n')
          .replace(/^# module:([a-z-]+)\n([\s\S]*?)^# endmodule\n?/gm, (_match, id, body) =>
            selected.has(id) ? body : '',
          )
          .split('\n')
          .filter((line) => {
            if (/^[^\s#]/.test(line)) {
              inCatalog = line.trim() === 'catalog:'
            }
            const name = /^  ['"]?([^'": ]+)['"]?: /.exec(line)?.[1]
            return !inCatalog || !name || !removed.has(name)
          })
          .join('\n'),
      )
    }
    case 'apps/admin/package.json':
    case 'apps/api/package.json': {
      const pkg = JSON.parse(content.toString('utf8'))
      if (path === 'apps/api/package.json' && !selected.has('ai')) {
        delete pkg.imports?.['#ai-capabilities']
      }
      if (path === 'apps/api/package.json' && !selected.has('printing')) {
        delete pkg.scripts['printing:examples']
        pkg.scripts.build = pkg.scripts.build.replace(' && node dist/printing-check.js', '')
      }
      for (const dep of path === 'apps/api/package.json' ? api : admin) {
        delete pkg.dependencies?.[dep]
        delete pkg.devDependencies?.[dep]
      }
      return Buffer.from(JSON.stringify(pkg, null, 2) + '\n')
    }
    case 'package.json': {
      const pkg = JSON.parse(content.toString('utf8'))
      if (!selected.has('ai')) {
        delete pkg.scripts['ai:eval']
      }
      if (!selected.has('printing')) {
        delete pkg.scripts['build:printing']
        delete pkg.scripts['test:printing']
      }
      if (!selected.has('excelize') && !selected.has('csv')) {
        delete pkg.scripts['build:transfers']
        delete pkg.scripts['test:transfers']
      } else if (!selected.has('excelize')) {
        pkg.scripts['build:transfers'] = 'pnpm --filter @verluma/csv build'
        pkg.scripts['test:transfers'] = 'pnpm --filter @verluma/csv test'
      } else if (!selected.has('csv')) {
        pkg.scripts['build:transfers'] = 'pnpm --filter @verluma/excelize build'
        pkg.scripts['test:transfers'] =
          'pnpm --filter @verluma/excelize test && pnpm test libs/excelize/src'
      }
      delete pkg.scripts.template
      delete pkg.scripts['template:check']
      delete pkg.scripts['test:scope']
      pkg.scripts['check:ci'] = pkg.scripts['check:ci'].replace(' && pnpm template:check', '')
      return Buffer.from(JSON.stringify(pkg, null, 2) + '\n')
    }
    case 'docs/versions.md':
    case 'docs/third-party-notices.md':
    case 'scripts/deploy/README.md':
    case 'scripts/deploy/storage/README.md':
    case 'docs/ai-workflow.md':
    case 'docs/testing.md':
    case 'llms.txt':
    case '.agents/skills/new-vertical-slice/SKILL.md':
    case '.agents/skills/admin-crud-page/SKILL.md':
    case 'AGENTS.md':
    case 'README.md':
    case 'README.en.md':
      return Buffer.from(
        content
          .toString('utf8')
          .replaceAll('\r\n', '\n')
          .replace(/<!-- template:start -->[\s\S]*?<!-- template:end -->\n\n?/g, '')
          .replace(
            /<!-- module:([a-z-]+) -->\n([\s\S]*?)<!-- endmodule -->\n?/g,
            (_match, id, body) => (selected.has(id) ? body : ''),
          )
          .split('\n')
          .filter(
            (line) =>
              !line.includes('pnpm test:scope ') &&
              (selected.has('ai') ||
                (!line.includes('extend-ai-capability') &&
                  !/^- \*\*AI (?:助手|assistant)/.test(line))),
          )
          .join('\n')
          .replace(/\n{3,}/g, '\n\n')
          .trimEnd() + '\n',
      )
    default:
      return content
  }
}
