import { getToolLabel } from '@/components/ai-elements/tool-result-cards'
import { Can } from '@/components/can'
import { buttonVariants } from '@/components/ui/button'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { authAccessKey, useAuthStore } from '@/stores/auth-store'
import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'

export function AiAuditSource({ auditLogId }: { readonly auditLogId: string }) {
  const access = useAuthStore(({ auth }) => authAccessKey(auth.user))
  return (
    <Can permission="ai:audit:read">
      <Source key={access} auditLogId={auditLogId} />
    </Can>
  )
}

function Source({ auditLogId }: { readonly auditLogId: string }) {
  const query = useQuery({
    ...orpc.ai.listAuditToolExecutions.queryOptions({
      input: { auditLogId, page: 1, pageSize: 20 },
    }),
    staleTime: 0,
  })
  if (!query.isSuccess || query.isFetching) {
    return null
  }
  const sources = query.data.items.filter(
    (item) => item.visibility === 'visible' && item.auditLogIds.includes(auditLogId),
  )
  if (!sources.length) {
    return null
  }
  return (
    <section className="mt-5 space-y-2 border-t pt-4">
      <h3 className="text-sm font-medium">{m.ai_audit_source()}</h3>
      {sources.map(
        (execution) =>
          execution.visibility === 'visible' && (
            <Link
              key={execution.id}
              className={buttonVariants({ variant: 'outline', size: 'sm' })}
              to="/audit/ai"
              search={{
                conversationId: execution.conversationId,
                executionId: execution.id,
                auditLogId,
              }}
            >
              {m.ai_audit_open_source({ tool: getToolLabel(execution.toolName) })}
            </Link>
          ),
      )}
    </section>
  )
}
