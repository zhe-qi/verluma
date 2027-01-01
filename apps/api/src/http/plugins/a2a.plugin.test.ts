import { Context, Effect } from 'effect'
import Fastify from 'fastify'
import { expect, it } from 'vitest'

import { AuthService } from '#infra/auth.layer'
import { CsvService } from '#infra/table-capabilities'
import { authLayerStub } from '#testing/stubs/index'

import { a2aPlugin } from './a2a.plugin.ts'

it('A2A 卡片在仅安装 XLSX 时撤下 CSV 技能，恢复后重新开放', async () => {
  const app = Fastify()
  const runtime = CsvService.of({ formats: ['xlsx'], templates: new Map() })
  try {
    await app.register(a2aPlugin, {
      auth: await Effect.runPromise(AuthService.pipe(Effect.provide(authLayerStub()))),
      publicUrl: 'https://example.test',
      baseContext: Context.make(CsvService, runtime),
    })
    const card = async () => (await app.inject('/.well-known/agent-card.json')).json()
    expect(await card()).toMatchObject({ skills: [], defaultOutputModes: [] })
    runtime.formats = ['csv']
    expect(await card()).toMatchObject({
      skills: [{ id: 'export-dicts-csv' }],
      defaultOutputModes: ['text/csv'],
    })
  } finally {
    await app.close()
  }
})
