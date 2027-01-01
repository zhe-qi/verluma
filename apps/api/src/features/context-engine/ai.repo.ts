import { randomUUID } from 'node:crypto'

import { sql } from 'drizzle-orm'
import { Effect } from 'effect'

import type { DbServiceShape } from '#infra/db.layer'
import { appError } from '#shared/errors'
import type { AiMemoryState, ChangeAiMemory } from '@verluma/contract'

type Profile = Omit<AiMemoryState, 'available' | 'status'> & {
  bank: string
  document: string | null
  synced: boolean
}

export function memoryRepo(db: DbServiceShape) {
  function profile(id: string) {
    return db.executeRows<Profile>(sql`
      SELECT o.bank, o.version, o.enabled, s.preference, s.document, s.synced_at IS NOT NULL AS synced,
        EXISTS (SELECT FROM memory_sources x WHERE x.user_id=o.user_id
          AND x.revoked_at IS NOT NULL AND x.cleaned_at IS NULL) AS "cleanupPending"
      FROM memory_owners o LEFT JOIN memory_sources s ON s.user_id=o.user_id AND s.revoked_at IS NULL
      WHERE o.user_id=${id}`)
  }
  const revoke = (id: string) =>
    db.executeRows<{ document: string }>(sql`
    UPDATE memory_sources SET preference=NULL, revoked_at=clock_timestamp(),
      next_attempt=CASE WHEN claim IS NULL THEN clock_timestamp() ELSE next_attempt END
    WHERE user_id=${id} AND revoked_at IS NULL RETURNING document`)

  // 调用方已持有账号写锁，更新偏好和待清理来源必须同事务提交。
  const change = Effect.fnUntraced(function* (
    id: string,
    { expectedVersion, change }: ChangeAiMemory,
  ) {
    yield* db.executeRows(sql`INSERT INTO memory_owners(user_id,bank) VALUES(${id},${randomUUID()})
      ON CONFLICT (user_id) DO NOTHING`)
    const [updated] = yield* db.executeRows<{ version: number; enabled: boolean }>(sql`
      UPDATE memory_owners SET version=version+1,
        enabled=COALESCE(${change === 'pause' ? false : change === 'resume' ? true : null}::boolean,enabled)
      WHERE user_id=${id} AND version=${expectedVersion} RETURNING version,enabled`)
    if (!updated) {
      return yield* appError('CONFLICT', { resource: '个人偏好' })
    }
    if (change === 'pause') {
      return []
    }
    if (change === 'resume') {
      return yield* db.executeRows<{
        document: string
      }>(sql`UPDATE memory_sources SET next_attempt=clock_timestamp()
        WHERE user_id=${id} AND revoked_at IS NULL AND synced_at IS NULL AND claim IS NULL RETURNING document`)
    }
    const work = yield* revoke(id)
    if (change !== 'delete') {
      if (!updated.enabled) {
        return yield* appError('UNPROCESSABLE_ENTITY', { reason: '请先恢复使用个人偏好' })
      }
      const document = randomUUID()
      yield* db.executeRows(sql`INSERT INTO memory_sources(document,user_id,version,preference)
        VALUES(${document},${id},${updated.version},${change})`)
      work.push({ document })
    }
    return work
  })

  function due(document?: string) {
    return db.executeRows<{ userId: string; document: string; revoked: boolean }>(sql`
      SELECT s.user_id AS "userId", s.document, s.revoked_at IS NOT NULL AS revoked FROM memory_sources s
      WHERE s.cleaned_at IS NULL AND s.next_attempt<=clock_timestamp()
        ${document ? sql`AND s.document=${document}` : sql``}
        AND NOT EXISTS (SELECT FROM memory_sources older WHERE older.user_id=s.user_id
          AND older.version<s.version AND older.cleaned_at IS NULL)
      ORDER BY (s.revoked_at IS NULL),s.next_attempt,s.document LIMIT 12`)
  }

  function claim(userId: string, document: string, claim: string) {
    return db.executeRows<{
      bank: string
      preference: AiMemoryState['preference']
      enabled: boolean
      synced: boolean
    }>(sql`UPDATE memory_sources s SET claim=${claim},next_attempt=clock_timestamp()+interval '90 seconds'
      FROM memory_owners o WHERE o.user_id=s.user_id AND o.user_id=${userId} AND s.document=${document}
        AND s.cleaned_at IS NULL AND s.next_attempt<=clock_timestamp()
        AND NOT EXISTS (SELECT FROM memory_sources older WHERE older.user_id=s.user_id
          AND older.version<s.version AND older.cleaned_at IS NULL)
      RETURNING o.bank,s.preference,o.enabled,s.synced_at IS NOT NULL AS synced`)
  }

  // 迟到的写回必须重新排队删除。撤销时原地清除偏好码，历史只留不可复用的版本和状态。
  function finish(
    document: string,
    claim: string,
    action: 'remove' | 'retain' | 'review',
    success: boolean,
  ) {
    return db.executeRows<{ document: string }>(sql`
      UPDATE memory_sources SET claim=NULL,
        synced_at=CASE WHEN ${success && action === 'retain'} AND revoked_at IS NULL THEN clock_timestamp() ELSE synced_at END,
        cleaned_at=CASE WHEN ${success && action === 'remove'} AND revoked_at IS NOT NULL THEN clock_timestamp() ELSE cleaned_at END,
        next_attempt=clock_timestamp()+CASE
          WHEN revoked_at IS NOT NULL AND ${action !== 'remove'} THEN interval '0 seconds'
          WHEN ${success} THEN interval '5 minutes' ELSE interval '1 minute' END
      WHERE document=${document} AND claim=${claim} RETURNING document`)
  }
  function lateWrite(document: string) {
    // 即便删除回执仍在路上，远端也可能先删除再写入。使该回执失效，重新按原键删除。
    return db.executeRows(sql`UPDATE memory_sources SET claim=NULL,cleaned_at=NULL,next_attempt=clock_timestamp()
      WHERE document=${document} AND revoked_at IS NOT NULL`)
  }
  function invalidate(userId: string, document: string) {
    return db.executeRows(sql`WITH revoked AS (
      UPDATE memory_sources SET preference=NULL,revoked_at=clock_timestamp(),next_attempt=clock_timestamp()
      WHERE user_id=${userId} AND document=${document} AND revoked_at IS NULL RETURNING user_id)
      UPDATE memory_owners SET version=version+1 FROM revoked r WHERE memory_owners.user_id=r.user_id`)
  }
  function defer(document: string) {
    return db.executeRows(sql`UPDATE memory_sources SET next_attempt=clock_timestamp()+interval '1 minute'
      WHERE document=${document} AND revoked_at IS NULL AND next_attempt<=clock_timestamp()`)
  }
  return { profile, change, due, claim, finish, lateWrite, invalidate, defer }
}
