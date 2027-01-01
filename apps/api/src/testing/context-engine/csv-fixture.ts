import { Effect } from 'effect'

import { ContextDatabase } from '#features/context-engine/ports'
import type { ContextSourceMap } from '@verluma/contract'

// 固定已发布版本的定位，测试不安装任何组件时的重建与统计。
export function csvMap(columns: number, heights: number[]): ContextSourceMap {
  let lastLine = 0
  return {
    format: 'csv',
    version: 1,
    parserVersion: 'csv-v1',
    reviewRequired: false,
    regions: heights.map((height, i) => {
      const firstLine = lastLine + 1
      lastLine += height
      return {
        kind: 'cells',
        role: 'table',
        sheet: 'CSV',
        firstLine,
        lastLine,
        startRow: i + 1,
        endRow: i + 1,
        startColumn: 1,
        endColumn: columns,
      }
    }),
  }
}

export function historicalCsv(columns: number, heights: number[]) {
  return <A, E, R>(load: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const runtime = yield* ContextDatabase
      return yield* load.pipe(
        Effect.provideService(ContextDatabase, {
          ...runtime!,
          parser: {
            formats: ['csv'],
            parse: async (_, bytes) => ({
              body: Buffer.from(bytes).toString(),
              sourceMap: csvMap(columns, heights),
            }),
          },
        }),
      )
    })
}
