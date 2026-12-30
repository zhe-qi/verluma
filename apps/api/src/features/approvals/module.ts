import { Effect, Layer } from 'effect'

import { CurrentTx, DbService } from '#infra/db.layer'
import { ApprovalWithdrawn } from '#shared/approval-withdrawn'
import { ModuleRegistry, type ModuleManifest } from '#shared/module-manifest'
import { approvalBusinessExecutions } from '@verluma/db/schema'

import { makeApprovalNotifications } from './notifications.ts'
import {
  ApprovalBusinessAdapters,
  ApprovalNotifications,
  ApprovalOrganization,
  type ApprovalBusinessAdapter,
} from './ports.ts'
import { approvalRepo } from './repo.ts'

const approvalRequirement = Effect.fnUntraced(function* (businessType: string) {
  const repo = approvalRepo(yield* DbService)
  if (yield* CurrentTx) {
    yield* repo.lockBusinessType(businessType, 'share')
  }
  return (yield* repo.activeDefinitionId(businessType)) !== undefined
})

function approvalLayers() {
  return Layer.mergeAll(
    // 撤回是不可逆终态。无锁读取，避免与先锁实例再锁业务行的执行器互锁。
    Layer.succeed(
      ApprovalWithdrawn,
      Effect.fnUntraced(function* (instanceId: string) {
        const row = yield* approvalRepo(yield* DbService).resubmission(instanceId)
        return row.status === 'withdrawn'
      }),
    ),
    Layer.effect(ApprovalNotifications, makeApprovalNotifications()),
    Layer.effect(
      ApprovalOrganization,
      Effect.gen(function* () {
        const { approvalOrganization } = yield* ModuleRegistry
        const db = yield* DbService
        return {
          available: approvalOrganization !== undefined,
          leaders: (applicantId: string) =>
            approvalOrganization
              ? approvalOrganization.leaders(applicantId).pipe(Effect.provideService(DbService, db))
              : Effect.succeed([]),
        }
      }),
    ),
    Layer.effect(
      ApprovalBusinessAdapters,
      Effect.gen(function* () {
        const registry = yield* ModuleRegistry
        const db = yield* DbService
        const adapters: [string, ApprovalBusinessAdapter][] = []
        for (const registration of registry.approvalBusinessAdapters) {
          const adapter = yield* registration.make
          const execute: ApprovalBusinessAdapter['execute'] = (input) =>
            db.withTransaction(
              Effect.gen(function* () {
                const [claim] = yield* db.use((d) =>
                  d
                    .insert(approvalBusinessExecutions)
                    .values({ instanceId: input.instanceId })
                    .onConflictDoNothing()
                    .returning({ instanceId: approvalBusinessExecutions.instanceId }),
                )
                if (claim) {
                  yield* adapter.execute(input)
                }
              }),
            )
          adapters.push([registration.businessType, { ...adapter, execute }])
        }
        return Object.fromEntries(adapters)
      }),
    ),
  )
}

export const moduleManifest = {
  id: 'approvals',
  registry: { bindings: ['admin:approvals'] },
  files: [
    'apps/api/src/features/approvals/**',
    'libs/contract/src/domains/approvals/**',
    'libs/db/src/schema/approvals*.ts',
    'apps/admin/src/components/base-node.tsx',
    'apps/admin/src/components/base-handle.tsx',
    'apps/admin/src/features/_approval-flow/**',
    'apps/admin/src/features/approvals/**',
    'apps/admin/src/routes/_authenticated/approval-flow.tsx',
    'apps/admin/src/routes/_authenticated/approval-flow_.*.tsx',
    'apps/admin/src/routes/_authenticated/approvals.tsx',
    'apps/admin/e2e/approvals-*.spec.ts',
  ],
  contributes: { layers: [approvalLayers], approvalRequirement },
} satisfies ModuleManifest
