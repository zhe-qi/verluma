import { randomUUID } from 'node:crypto'

import { Effect, Layer } from 'effect'

import { AuditService, CurrentAuditLogCollector, type AuditLogInput } from '#infra/audit.layer'

/** 对称测试 Stub Layer：内存捕获审计写入并与 CurrentAuditLogCollector 保持同步 */
export function auditLayerStub(sink?: AuditLogInput[]) {
  return Layer.succeed(
    AuditService,
    AuditService.of({
      record: (resourceType, entry) =>
        Effect.gen(function* () {
          const collector = yield* CurrentAuditLogCollector
          const id = randomUUID()
          sink?.push({ ...entry, resourceType })
          collector?.push(id)
          return id
        }),
    }),
  )
}
