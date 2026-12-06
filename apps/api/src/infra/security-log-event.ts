import type { AuditLog, LoginLog } from '@verluma/contract'

export interface SecurityLogSource {
  readonly service: string
  readonly environment: string
}

export interface SecurityLogEvent {
  readonly schemaVersion: '1.0'
  readonly category: 'audit' | 'login'
  readonly eventId: string
  readonly occurredAt: string
  readonly traceId: string
  readonly actor: {
    readonly id: string | null
    readonly name: string | null
    readonly username?: string
    readonly departmentId: string | null
  }
  readonly action: string
  readonly outcome: 'success' | 'failed'
  readonly target?: { readonly type: string; readonly id: string | null }
  readonly context: {
    readonly ipAddress: string | null
    readonly userAgent: string | null
    readonly failureReason?: string
  }
  readonly changes?: {
    readonly before: Readonly<Record<string, unknown>> | null
    readonly after: Readonly<Record<string, unknown>> | null
  }
  readonly aiExecutionIds?: readonly string[]
  readonly source: SecurityLogSource
}

type SecurityLogRow<Row> = Omit<Row, 'createdAt'> & {
  readonly createdAt: Temporal.Instant | string
}

function serializeInstant(value: Temporal.Instant | string): string {
  return Temporal.Instant.from(value).toString()
}

export function toAuditSecurityLogEvent(
  row: SecurityLogRow<AuditLog>,
  source: SecurityLogSource,
  aiExecutionIds?: readonly string[],
): SecurityLogEvent {
  return {
    schemaVersion: '1.0',
    category: 'audit',
    eventId: row.id,
    occurredAt: serializeInstant(row.createdAt),
    traceId: row.traceId,
    actor: { id: row.actorId, name: row.actorName, departmentId: row.departmentId },
    action: row.action,
    outcome: 'success',
    target: { type: row.resourceType, id: row.resourceId },
    context: { ipAddress: row.ipAddress, userAgent: row.userAgent },
    ...(row.beforeSnapshot !== null || row.afterSnapshot !== null
      ? { changes: { before: row.beforeSnapshot, after: row.afterSnapshot } }
      : {}),
    ...(aiExecutionIds?.length ? { aiExecutionIds } : {}),
    source,
  }
}

export function toLoginSecurityLogEvent(
  row: SecurityLogRow<LoginLog>,
  source: SecurityLogSource,
): SecurityLogEvent {
  return {
    schemaVersion: '1.0',
    category: 'login',
    eventId: row.id,
    occurredAt: serializeInstant(row.createdAt),
    traceId: row.traceId,
    actor: {
      id: row.userId,
      name: row.userName,
      username: row.username,
      departmentId: row.departmentId,
    },
    action: row.eventType,
    outcome: row.status,
    context: {
      ipAddress: row.ipAddress,
      userAgent: row.userAgent,
      ...(row.failureReason === null ? {} : { failureReason: row.failureReason }),
    },
    source,
  }
}
