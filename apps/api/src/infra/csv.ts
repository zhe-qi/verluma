import { createCsvPool } from '@verluma/csv'

export type { CsvPool, CsvSource } from '@verluma/csv'

export function openCsv(size: number) {
  return createCsvPool({ size, maxQueue: size, queueTimeoutMs: 2000, shutdownTimeoutMs: 5000 })
}

export async function checkCsv() {
  const pool = await openCsv(1)
  await pool.close()
}
