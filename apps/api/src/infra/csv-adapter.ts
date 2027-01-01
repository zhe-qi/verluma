import { openCsv } from '#infra/csv'

import { parseCsv } from './csv-context.ts'

export const csv = {
  async open(size: number) {
    const pool = await openCsv(size)
    return {
      readCsv: pool.readCsv.bind(pool),
      writeCsv: pool.writeCsv.bind(pool),
      close: () => pool.close(),
      parse: (bytes: Uint8Array, signal: AbortSignal) => parseCsv(pool, bytes, signal),
    }
  },
}
