import { inArray, sql, type SQLWrapper } from 'drizzle-orm'

import { outboxEvents } from '@verluma/db/schema'

export function noPendingWorkflowIntent(dedupeKey: SQLWrapper, taskNames: readonly string[]) {
  return sql`NOT EXISTS (
    SELECT 1 FROM ${outboxEvents} WHERE ${outboxEvents.dedupeKey} = ${dedupeKey}::text
      AND ${inArray(outboxEvents.taskName, [...taskNames])} AND ${outboxEvents.deliveredAt} IS NULL
  )`
}
