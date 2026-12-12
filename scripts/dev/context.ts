import process from 'node:process'
import { parseArgs } from 'node:util'

import { readDomainIndex } from '@verluma/registry-plugin'

import { runScript, tryAsync } from '../effect-script.ts'

await runScript(
  tryAsync(async () => {
    const {
      values,
      positionals: [name, ...rest],
    } = parseArgs({ allowPositionals: true, options: { json: { type: 'boolean' } } })
    if (rest.length) {
      throw new Error('用法：pnpm context [领域] [--json]')
    }
    const index = await readDomainIndex(process.cwd())
    const domain = index.find((d) => name === d.domain || name === d.id || name === d.key)
    if (name && !domain) {
      throw new Error('未找到该领域，可选：' + index.map((d) => d.domain).join('、'))
    }
    if (domain || values.json) {
      console.log(JSON.stringify(domain ?? index, null, values.json ? 0 : 2))
    } else {
      console.log(index.map((d) => d.domain + '  ' + d.backend).join('\n'))
    }
  }),
)
