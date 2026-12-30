// 与 LoginLogSchema 对齐，避免超长的请求头或账号快照导致日志列表校验失败。
export const LOGIN_LOG_LIMITS = {
  username: 254,
  userName: 100,
  ipAddress: 128,
  userAgent: 512,
  traceId: 128,
} as const

export function truncateLogRequest(request: {
  traceId: string
  ipAddress: string | null | undefined
  userAgent: string | null | undefined
}) {
  return {
    traceId: request.traceId.slice(0, LOGIN_LOG_LIMITS.traceId),
    ipAddress: request.ipAddress?.slice(0, LOGIN_LOG_LIMITS.ipAddress) ?? null,
    userAgent: request.userAgent?.slice(0, LOGIN_LOG_LIMITS.userAgent) ?? null,
  }
}
