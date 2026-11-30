import { createRowMapper } from '#shared/row-types'
import { OnlineSessionSchema, type OnlineSession } from '@verluma/contract'

/**
 * 在线会话本体字段白名单投影：用户画像字段由壳层联表拼装，故从 Schema 中 `Omit` 掉；
 * 时间列转 ISO 8601 字符串。纯核心的入站端口不依赖 Drizzle 与 Effect。
 */
const mapOnlineSessionBase = createRowMapper(
  OnlineSessionSchema.omit({
    userName: true,
    username: true,
    userEmail: true,
    departmentId: true,
    isCurrent: true,
  }),
  ['expiresAt', 'createdAt'],
)

/** 在线会话行：本体切片 + 壳层联表拼装的用户画像字段。 */
type OnlineSessionRow = {
  readonly session: Parameters<typeof mapOnlineSessionBase>[0]
} & Readonly<Pick<OnlineSession, 'userName' | 'username' | 'userEmail' | 'departmentId'>>

/**
 * 纯函数核心：会话行 → 契约 DTO。
 * `isCurrent` 由壳层比对当前请求会话 ID 后传入，保持本函数无上下文依赖。
 */
export function toOnlineSession(row: OnlineSessionRow, isCurrent: boolean): OnlineSession {
  const { session, userName, username, userEmail, departmentId } = row
  return {
    ...mapOnlineSessionBase(session),
    userName,
    username,
    userEmail,
    departmentId,
    isCurrent,
  }
}
