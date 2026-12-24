import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import process from 'node:process'
import { parseArgs } from 'node:util'

import { readDomainIndex } from '@verluma/registry-plugin'

import { runScript, tryAsync } from '../effect-script.ts'
import { impactedTests } from './test-impact.ts'
import { toolchain } from './toolchain.ts'

await runScript(
  tryAsync(async () => {
    const {
      values,
      positionals: [name, ...rest],
    } = parseArgs({
      allowPositionals: true,
      options: { json: { type: 'boolean' }, toolchain: { type: 'boolean' } },
    })
    if (rest.length || (name && values.toolchain)) {
      throw new Error('用法：pnpm context [领域 | --toolchain] [--json]')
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
      const extraTests = impactedTests(
        domain.files.map((name) => domain.backend + '/' + name),
      ).filter((file) => existsSync(file) && !domain.tests.includes(file))
      const context = {
        ...domain,
        extraTests,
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
