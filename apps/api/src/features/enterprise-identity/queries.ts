import { and, eq, gt, isNotNull, isNull, sql } from 'drizzle-orm'
import { Effect, Option } from 'effect'
import { z } from 'zod'

import { AuditService } from '#infra/audit.layer'
import { AuthzService } from '#infra/authz.layer'
import { assertOutsideTransaction, DbService } from '#infra/db.layer'
import type { EnterpriseLoginEligibility } from '#infra/enterprise-identity/login'
import { SessionStoreService } from '#infra/session-store'
import { currentInstant } from '#shared/current-instant'
import { setUserDepartments } from '#shared/data-scope/strategy'
import { appError } from '#shared/errors'
import { SseHubService } from '#shared/sse-hub'
import { EnterpriseMappingSchema } from '@verluma/contract'
import { TENANT_SETTING_KEY } from '@verluma/db/columns'
import {
  enterpriseConnectors as connectors,
  enterpriseIdentities as identities,
  users,
} from '@verluma/db/schema'

import { grantKey, mapMember } from './logic.ts'
import { readEnterpriseDirectory } from './provisioning.ts'
import {
  type Connector,
  disableManagedAccount,
  findConnector,
  lockAccounts,
  lockVersion,
  previousRun,
  pendingApplication,
  reconcileGrants,
  saveBinding,
} from './repo.ts'

const confirmed = z.object({ mapping: EnterpriseMappingSchema })
const fresh = (ttl: number) => sql`clock_timestamp() - ${ttl} * interval '1 second'`

const source = Effect.fnUntraced(function* (tenantId: string, id: string, ttl: number) {
  const db = yield* DbService
  return yield* db.withTenant(
    tenantId,
    Effect.gen(function* () {
      const connector = yield* findConnector({ tenantId, id })
      if (!connector?.lastSuccessAt) {
        return null
      }
      // 整轮成功时间仅代表完整扫描。扩权待审或定向核对期间，允许使用仍有个人证据的来源。
      if (
        Temporal.Instant.compare(
          connector.lastSuccessAt.add({ seconds: ttl }),
          yield* currentInstant,
        ) <= 0
      ) {
        const [recent] = yield* db.use((d) =>
          d
            .select({ id: identities.id })
            .from(identities)
            .where(
              and(
                eq(identities.tenantId, tenantId),
                eq(identities.connectorId, id),
                eq(identities.status, 'active'),
                gt(identities.verifiedAt, fresh(ttl)),
              ),
            )
            .limit(1),
        )
        if (!recent) {
          return null
        }
      }
      const approved = yield* previousRun(connector, true)
      if (!approved || (yield* pendingApplication(connector, approved.version))) {
        return null
      }
      const report = confirmed.safeParse(approved.report)
      return report.success
        ? { connector, mapping: report.data.mapping, approvedVersion: approved.version }
        : null
    }),
  )
})

const activeBinding = ({ tenantId, id, platform }: Connector, subjectId: string, ttl: number) =>
  and(
    eq(identities.tenantId, tenantId),
    eq(identities.connectorId, id),
    eq(identities.subjectType, platform === 'feishu' ? 'open_id' : 'userid'),
    eq(identities.subjectId, subjectId),
    eq(identities.status, 'active'),
    gt(identities.verifiedAt, fresh(ttl)),
  )

// 仅复核已有身份。授权变更、建号及新增任职仍须经过同步预览和确认。
export const enterpriseLoginEligibility: EnterpriseLoginEligibility = {
  source,
  binding: (connector, subjectId, ttl) =>
    Effect.gen(function* () {
      const db = yield* DbService
      const { tenantId } = connector
      const [account] = yield* db.withTenant(
        tenantId,
        db.use((d) =>
          d
            .select({
              bindingId: identities.id,
              enterpriseManaged: users.enterpriseManaged,
              userId: users.id,
              epoch: users.sessionEpoch,
              twoFactorEnabled: users.twoFactorEnabled,
            })
            .from(identities)
            .innerJoin(users, eq(users.id, identities.userId))
            .where(
              and(
                activeBinding(connector, subjectId, ttl),
                eq(users.status, 'active'),
                eq(users.isSuperAdmin, false),
                isNull(users.deletedAt),
              ),
            ),
        ),
      )
      return account ?? null
    }),
  verify: ({ connector, mapping }, credentials, subjectId, account, ttl) =>
    Effect.gen(function* () {
      const db = yield* DbService
      const { tenantId, id, platform } = connector
      const identity = activeBinding(connector, subjectId, ttl)
      yield* assertOutsideTransaction('企业登录资格复核')
      const snapshot = yield* Effect.tryPromise({
        try: (signal) =>
          readEnterpriseDirectory(
            connector,
            credentials,
            {
              platform,
              rootDepartmentIds: mapping.roots,
              trackedSubjectIds: [subjectId],
              loginSubjectId: subjectId,
              loginRules: mapping.rules,
              roleIds: [...new Set(mapping.rules.flatMap((r) => r.externalRoleId ?? []))],
            },
            AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
          ),
        catch: () => appError('UNAUTHORIZED'),
      })
      const matches = snapshot.members.filter((member) => member.subjectId === subjectId)
      if (!snapshot.complete || matches.length !== 1 || !matches[0]) {
        return null
      }
      const mapped = mapMember(id, matches[0], mapping)
      const valid = new Set(mapped.grants.map(grantKey))
      const { userId, bindingId } = account
      const binding = and(identity, eq(identities.id, bindingId), eq(identities.userId, userId))
      const allowed = yield* db.withTenant(
        tenantId,
        Effect.gen(function* () {
          if (!(yield* lockVersion(connector))) {
            return false
          }
          const [user] = yield* lockAccounts([userId])
          if (!user || user.isSuperAdmin || user.status !== 'active') {
            return false
          }
          const [row] = yield* db.use((d) =>
            d
              .select({ owned: identities.departmentIds })
              .from(identities)
              .where(binding)
              .for('update'),
          )
          if (!row) {
            return false
          }
          const mine = user.grants.filter(
            (g) => g.source === platform && g.sourceId.startsWith(id + '/'),
          )
          const now = yield* currentInstant
          const current = user.membership?.userMemberships.map((m) => m.id) ?? []
          const local = current.filter((department) => !row.owned.includes(department))
          const primary = user.membership?.userDepartmentId
          const localPrimary = primary && local.includes(primary) ? primary : null
          const desired = mapped.departmentIds.filter((department) => !local.includes(department))
          const moved =
            user.enterpriseManaged &&
            (row.owned.length !== desired.length ||
              desired.some(
                (department) => !row.owned.includes(department) || !current.includes(department),
              ) ||
              (!localPrimary && primary !== mapped.primaryId))
          const removed = moved ? mine : mine.filter((g) => !valid.has(grantKey(g)))
          if (mapped.status === 'active' && !removed.length && !moved) {
            return (
              !mapped.unresolved.length &&
              mine.every((g) => g.expiresAt && Temporal.Instant.compare(g.expiresAt, now) > 0)
            )
          }
          // 完整反查才可收回本来源的授权。拒绝登录放在提交之后，避免回滚停用和会话撤销。
          yield* reconcileGrants(
            userId,
            platform,
            removed.map((g) => g.id),
            [],
            now,
          )
          // 调岗后等待同步确认新的主部门。保留本地独立任职，无法推断继任时保留旧归属供人工复核。
          const status = moved && mapped.status === 'active' ? 'pending' : mapped.status
          const clearOwned =
            status !== 'active' && user.enterpriseManaged && (!local.length || !!localPrimary)
          if (clearOwned) {
            yield* setUserDepartments(userId, localPrimary, local)
          }
          if (status !== 'active') {
            yield* saveBinding(connector, subjectId, userId, status, clearOwned ? [] : row.owned)
            if (status === 'left' && user.enterpriseManaged) {
              yield* disableManagedAccount(userId)
            }
          }
          const audit = yield* AuditService
          yield* audit.record('user', {
            action: 'user:assign-roles',
            resourceId: userId,
            beforeSnapshot: { departmentIds: current, removed: removed.map((g) => g.sourceId) },
            afterSnapshot: {
              connectorId: id,
              platform,
              status,
              trigger: 'login',
              version: String(connector.version),
              departmentIds: clearOwned ? local : current,
            },
          })
          const sessions = yield* SessionStoreService
          yield* sessions.revokeUserSessions(userId)
          const authz = yield* AuthzService
          yield* db.onAfterCommit(authz.invalidateUserCache(userId))
          const hub = Option.getOrUndefined(yield* Effect.serviceOption(SseHubService))
          if (hub) {
            yield* db.onAfterCommit(hub.disconnectUser(userId))
          }
          return false
        }),
      )
      if (!allowed) {
        return null
      }
      return {
        ...account,
        // Better Auth 的最终写事务独立于 Effect 事务，在同一连接显式建立租户上下文并锁定来源。
        verify: async (tx, expectedUserId) => {
          if (expectedUserId !== userId) {
            return false
          }
          await tx.execute(sql`select set_config(${TENANT_SETTING_KEY}, ${tenantId}, true)`)
          const [current] = await tx
            .select({ id: connectors.id })
            .from(connectors)
            .where(
              and(
                eq(connectors.id, id),
                eq(connectors.tenantId, tenantId),
                eq(connectors.version, connector.version),
                eq(connectors.platform, platform),
                eq(connectors.enterpriseId, connector.enterpriseId),
                eq(connectors.appId, connector.appId),
                isNotNull(connectors.lastSuccessAt),
              ),
            )
            .for('share')
          if (!current) {
            return false
          }
          const [live] = await tx
            .select({ id: identities.id })
            .from(identities)
            .where(binding)
            .for('share')
          return !!live
        },
      }
    }),
}
