import { Effect } from 'effect'
import { z } from 'zod'

import { appError } from '#shared/errors'
import { DICT_ITEMS_PDF_LIMIT, DictItemSchema, DictTypeSchema } from '@verluma/contract'
import { CurrentWideEvent } from '@verluma/runtime'
import { TypstError, type TypstCompiler } from '@verluma/typst'

import { readDictItemsPdfRepo } from './repo.ts'
import { readPrintingTemplate, templates } from './templates/catalog.ts'

const dictItems = DictTypeSchema.pick({ name: true, code: true, status: true }).extend({
  items: z.array(DictItemSchema.pick({ label: true, value: true, status: true })),
})

export const renderDictItemsPdf = Effect.fn('printing.dictItems')(function* (
  dictTypeId: string,
  compiler: TypstCompiler,
) {
  const rows = yield* readDictItemsPdfRepo(dictTypeId)
  const first = rows[0]
  if (!first) {
    return yield* appError('NOT_FOUND', { resource: '字典' })
  }
  if (rows.length > DICT_ITEMS_PDF_LIMIT) {
    return yield* appError('UNPROCESSABLE_ENTITY', {
      reason: `此字典超过 ${DICT_ITEMS_PDF_LIMIT} 项，无法生成完整清单`,
    })
  }
  const parsed = dictItems.safeParse({
    name: first.name,
    code: first.code,
    status: first.status,
    items: rows.flatMap(({ item }) => (item ? [item] : [])),
  })
  if (!parsed.success) {
    return yield* appError('UNPROCESSABLE_ENTITY', { reason: '字典数据格式异常，请核对后重试' })
  }

  const metadata = { template: 'dict-items', version: templates['dict-items'].version } as const
  const wide = yield* CurrentWideEvent
  wide?.addFields(metadata)
  const pdf = yield* Effect.tryPromise({
    try: async (signal) =>
      compiler.compile({
        template: await readPrintingTemplate(metadata.template),
        data: parsed.data,
        signal,
      }),
    catch: (cause) => (cause instanceof TypstError ? cause : new TypstError('UNAVAILABLE')),
  })
  wide?.addField('pdfBytes', pdf.length)
  return { pdf, metadata }
})
