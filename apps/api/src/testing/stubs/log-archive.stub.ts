import { randomUUID } from 'node:crypto'

import { Effect } from 'effect'

import {
  LogArchiveService,
  serializeArchiveRecords,
  type LogArchiveBatch,
} from '#infra/log-archive.layer'

/** 对称测试 Stub Layer：内存捕获归档批次并返回确定性 stub:// 位置 */
export function logArchiveLayerStub(captured?: LogArchiveBatch[]) {
  return LogArchiveService.layerAdapter({
    name: 'stub',
    archiveBatch: (batch) =>
      Effect.sync(() => {
        const sizeBytes = Buffer.byteLength(serializeArchiveRecords(batch.records))
        const location = `stub://${batch.category}/${randomUUID()}`
        captured?.push(batch)
        return { location, recordCount: batch.records.length, sizeBytes }
      }),
  })
}
