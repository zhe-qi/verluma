import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { readDomainIndex } from '@verluma/registry-plugin'

import { toolchain } from '../dev/toolchain.ts'
import { runScript, tryAsync } from '../effect-script.ts'
import { impactedTests } from '../verify/test-impact.ts'
import { readTransitions, transitionMarkdown } from './state-transitions.ts'

function extraTests(domain: Awaited<ReturnType<typeof readDomainIndex>>[number]) {
  return impactedTests(domain.files.map((name) => domain.backend + '/' + name)).filter(
    (file) => existsSync(file) && !domain.tests.includes(file),
  )
}

await runScript(
  tryAsync(async () => {
    const {
      values,
      positionals: [name, ...rest],
    } = parseArgs({
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        manifest: { type: 'boolean' },
        toolchain: { type: 'boolean' },
        transitions: { type: 'boolean' },
        operation: { type: 'string' },
      },
    })
    if (
      rest.length ||
      (values.manifest &&
        (name || values.toolchain || values.transitions || values.operation !== undefined)) ||
      (name && values.toolchain) ||
      (values.transitions && (values.toolchain || values.operation !== undefined)) ||
      (values.operation !== undefined && (!name || !values.operation.trim()))
    ) {
      throw new Error(
        '用法：pnpm context [领域 [--operation [作用域.]操作] | [领域] --transitions | --manifest | --toolchain] [--json]',
      )
    }
    if (values.manifest) {
      const { readApplicationManifest } = await import('./application-manifest.ts')
      const manifest = await readApplicationManifest(extraTests)
      console.log(JSON.stringify(manifest, null, values.json ? 0 : 2))
      return manifest.status === 'partial' ? 1 : 0
    }
    if (values.toolchain) {
      console.log(JSON.stringify(toolchain(), null, values.json ? 0 : 2))
      return
    }
    const index = await readDomainIndex(process.cwd())
    const domain = index.find((d) => name === d.domain || name === d.id || name === d.key)
    if (name && !domain) {
      throw new Error('未找到该领域，可选：' + index.map((d) => d.domain).join('、'))
    }
    if (values.transitions) {
      const groups = (
        await Promise.all((domain ? [domain] : index).map((d) => readTransitions(d)))
      ).filter((d) => d !== undefined)
      if (domain && !groups.length) {
        throw new Error('该领域尚未接入状态跃迁查询')
      }
      console.log(values.json ? JSON.stringify(groups) : transitionMarkdown(groups))
      if (groups.some((g) => g.status === 'partial')) {
        return 1
      }
      return
    }
    if (domain) {
      const require = createRequire(import.meta.url)
      const ui = domain.frontend.length > 0 || domain.routes.length > 0
      const guides = ['AGENTS.md', 'docs/ai-workflow.md', 'apps/api/node_modules/effect/AGENTS.md']
      const skills = ['extend-existing-feature', 'write-service-test']
      if (ui) {
        guides.push('apps/admin/AGENTS.md')
        skills.push('admin-crud-page')
      }
      if (domain.files.includes('repo.ts')) {
        skills.push('drizzle', 'optimize-query')
      }
      if (
        domain.files.some((file) => ['ai.ts', 'agent.ts', 'external.ts'].includes(file)) ||
        domain.id === 'ai'
      ) {
        skills.push('extend-ai-capability')
      }
      if (domain.id === 'context-engine' || domain.id === 'ai') {
        skills.push('context-engine')
      }
      if (domain.id === 'imports' || domain.id === 'exports') {
        skills.push('data-transfer')
      }
      const stateTransitions = await readTransitions(domain)
      const context = {
        ...domain,
        stateTransitions,
        operation: values.operation
          ? await (
              await import('./operation-context.ts')
            ).readOperation(domain, values.operation, stateTransitions)
          : undefined,
        extraTests: extraTests(domain),
        guides: guides.filter((path) => existsSync(path)),
        skills: skills.filter((skill) => existsSync('.agents/skills/' + skill + '/SKILL.md')),
        versions: {
          node: process.version,
          typescript: require('typescript/package.json').version,
          effect: require('effect/package.json').version,
        },
      }
      console.log(JSON.stringify(context, null, values.json ? 0 : 2))
    } else if (values.json) {
      console.log(JSON.stringify(index))
    } else {
      console.log(index.map((d) => d.domain + '  ' + d.backend).join('\n'))
    }
  }),
)
