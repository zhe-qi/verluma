import { Clock, Effect, Layer, Option } from 'effect'

import { enterpriseEventPlugin } from '#http/plugins/enterprise-events.plugin'
import { loadEnterpriseConfig, type EnterpriseJob as Job } from '#infra/enterprise-identity/config'
import { openCredentials, type CredentialKeyring } from '#infra/enterprise-identity/credentials'
import { consumeDingTalkEvents } from '#infra/enterprise-identity/dingtalk-stream'
import { consumeFeishuEvents } from '#infra/enterprise-identity/feishu-stream'
import { makeEnterpriseLogin } from '#infra/enterprise-identity/login'
import { EnvService, type AppEnv } from '#infra/env'
import { RedisService } from '#infra/redis.layer'
import { appError } from '#shared/errors'
import type { ModuleManifest } from '#shared/module-manifest'
import { CurrentTenant, tenantScopedKey } from '#shared/tenant'

import { hasDepartmentScope } from '../../composition/scope-mode.gen.ts'
import { drainEnterpriseEvents, enqueueEnterpriseEvent } from './notifications.ts'
import { enterpriseLoginEligibility } from './queries.ts'
import { assertUnmappedDepartment } from './repo.ts'
import { approvedSource, reconcileEnterprise, type DirectoryReader } from './service.ts'

const startStream = Effect.fnUntraced(function* (job: Job, keyring: CredentialKeyring) {
  const { connector } = yield* approvedSource(job.connectorId)
  if (connector.platform !== (job.dingtalkStream ? 'dingtalk' : 'feishu')) {
    return yield* Effect.fail(new Error('事件接收方式与应用平台不符'))
  }
  const { platform, appId, enterpriseId } = connector
  const credentials = yield* Effect.try({
    try: () => openCredentials(connector, keyring, connector.credentials),
    catch: () => new Error('企业凭证不可用'),
  })
  const consume = job.dingtalkStream ? consumeDingTalkEvents : consumeFeishuEvents
  yield* consume({ platform, appId, enterpriseId }, credentials, (eventId) =>
    enqueueEnterpriseEvent(job.connectorId, platform, 'stream', eventId).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ),
  )
})

/** 只有持有可续期租约的 Worker 才能发起核对。丢失租约或停机时关闭该连接器的所有子任务。 */
export const runEnterpriseJob = Effect.fnUntraced(function* (
  job: Job | Pick<Job, 'connectorId' | 'tenantId'>,
  keyring: CredentialKeyring,
  read?: DirectoryReader,
) {
  const redis = yield* RedisService
  const leader = Effect.scoped(
    Effect.gen(function* () {
      if ('intervalSeconds' in job && (job.dingtalkStream || job.feishuStream)) {
        yield* Effect.forkScoped(
          Effect.forever(
            startStream(job, keyring).pipe(
              Effect.catch(() =>
                Effect.logWarning('企业事件连接连续失败，30 秒后重新读取凭证并恢复，保留定时核对', {
                  connectorId: job.connectorId,
                }),
              ),
              Effect.andThen(Effect.sleep('30 seconds')),
            ),
          ),
        )
      }
      const poll = reconcileEnterprise(job.connectorId, keyring, undefined, read).pipe(
        Effect.flatMap((result) =>
          result.state === 'applied'
            ? Effect.void
            : Effect.logWarning('企业同步待核对', {
                connectorId: job.connectorId,
                state: result.state,
              }),
        ),
        Effect.catch((error) =>
          Effect.logWarning('企业同步未完成', { connectorId: job.connectorId, code: error.code }),
        ),
      )
      let nextPoll = 0
      // 定时与事件核对共用一个串行循环。回调可以独立启用，未配置定时任务时不主动拉取。
      yield* Effect.forever(
        Effect.gen(function* () {
          if ('intervalSeconds' in job && (yield* Clock.currentTimeMillis) >= nextPoll) {
            yield* poll
            nextPoll = (yield* Clock.currentTimeMillis) + job.intervalSeconds * 1000
          }
          const count = yield* drainEnterpriseEvents(job.connectorId, keyring, read).pipe(
            Effect.catch((error) =>
              Effect.logWarning('企业事件队列暂不可用', {
                connectorId: job.connectorId,
                code: error.code,
              }).pipe(Effect.as(0)),
            ),
          )
          if (!count) {
            yield* Effect.sleep('1 second')
          }
        }),
      )
    }),
  ).pipe(Effect.provideService(CurrentTenant, { tenantId: job.tenantId }))
  const lock = tenantScopedKey(job.tenantId, 'enterprise-worker', job.connectorId)
  yield* Effect.forever(
    redis.withLock(lock, { ttlMs: 30000, retryAttempts: 0 }, leader).pipe(
      Effect.catch((error) =>
        error.code === 'CONFLICT'
          ? Effect.void
          : Effect.logWarning('企业同步租约不可用', {
              connectorId: job.connectorId,
              code: error.code,
            }),
      ),
      Effect.andThen(Effect.sleep('15 seconds')),
    ),
  )
})

function workerLayer(env: AppEnv) {
  const file = env.ENTERPRISE_SYNC_CONFIG_FILE
  if (env.APP_ROLE !== 'worker' || !file) {
    return Layer.empty
  }
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const ttl = env.ENTERPRISE_GRANT_TTL_SECONDS
      if (!hasDepartmentScope || !ttl || !env.ENTERPRISE_EXPANSION_THRESHOLD) {
        return yield* Effect.fail(new Error('企业同步缺少部门模块、授权有效期或扩权阈值'))
      }
      const config = yield* loadEnterpriseConfig(file)
      if (config.jobs.some((job) => job.intervalSeconds >= ttl)) {
        return yield* Effect.fail(new Error('企业核对间隔必须短于授权有效期'))
      }
      const scheduled = new Set(config.jobs.map((job) => job.connectorId))
      for (const job of config.jobs) {
        yield* Effect.forkScoped(runEnterpriseJob(job, config.keyring))
      }
      if (config.tenantId) {
        for (const { connectorId } of config.callbacks) {
          if (!scheduled.has(connectorId)) {
            yield* Effect.forkScoped(
              runEnterpriseJob({ tenantId: config.tenantId, connectorId }, config.keyring),
            )
          }
        }
      }
    }),
  )
}

const departmentReference = Effect.gen(function* () {
  let tenantId = Option.getOrUndefined(yield* Effect.serviceOption(CurrentTenant))?.tenantId
  if (!tenantId) {
    const file = Option.getOrUndefined(
      yield* Effect.serviceOption(EnvService),
    )?.ENTERPRISE_SYNC_CONFIG_FILE
    if (!file) {
      return undefined
    }
    const config = yield* loadEnterpriseConfig(file).pipe(
      Effect.mapError(() =>
        appError('VALIDATION_ERROR', undefined, { why: '企业同步配置不可用，请先核对部门映射' }),
      ),
    )
    const tenants = new Set(config.jobs.map((job) => job.tenantId))
    tenantId = config.tenantId ?? (tenants.size === 1 ? config.jobs[0]?.tenantId : undefined)
    if (!tenantId) {
      return yield* appError('VALIDATION_ERROR', undefined, {
        why: '企业同步缺少明确的管理租户，无法核对部门映射',
      })
    }
  }
  const selected = tenantId
  return {
    tenantId: selected,
    assertUnused: (id: string) => assertUnmappedDepartment(selected, id),
  }
})

export const moduleManifest = {
  id: 'enterprise-identity',
  registry: { bindings: ['admin:enterprise-identity'] },
  files: [
    'libs/contract/src/domains/enterprise-identity/**',
    'apps/admin/e2e/enterprise-identity.spec.ts',
    'apps/admin/src/features/system/enterprise-identity/**',
    'apps/admin/src/features/auth/enterprise-identity/**',
    'apps/admin/src/routes/_authenticated/system/enterprise-identity.tsx',
    'apps/api/src/features/enterprise-identity/**',
    'apps/api/src/http/plugins/enterprise-events.plugin*.ts',
    'apps/api/src/infra/enterprise-identity/**',
    'apps/api/src/testing/enterprise-directory-fixture.ts',
    'libs/db/src/schema/enterprise-identity*.ts',
  ],
  contributes: {
    departmentReference,
    auth: (env) => makeEnterpriseLogin(env, enterpriseLoginEligibility),
    layers: [workerLayer],
    httpPlugins: [enterpriseEventPlugin],
  },
} satisfies ModuleManifest
