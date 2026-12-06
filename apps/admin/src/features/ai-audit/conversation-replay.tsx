import { Message, MessageText } from '@/components/ai-elements/message'
import { Reasoning } from '@/components/ai-elements/reasoning'
import { HiddenHistory } from '@/components/ai-elements/tool'
import { Can } from '@/components/can'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { Button } from '@/components/ui/button'
import { formatDateTime } from '@/lib/format-date'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'

import { AiMessageTextPartSchema, AiStoredToolPartSchema } from '@verluma/contract'

import { AuditExecutionCard, AuditLogLinks } from './audit-execution'

interface ReplayProps {
  readonly conversationId: string
  readonly executionId?: string
  readonly auditLogId?: string
  readonly onClose: () => void
  readonly onOpenLog: (id: string) => void
  readonly children: ReactNode
}

export function ConversationReplay({
  conversationId,
  executionId,
  auditLogId,
  onClose,
  onOpenLog,
  children,
}: ReplayProps) {
  const messages = useInfiniteQuery({
    ...orpc.ai.listAuditMessages.infiniteOptions({
      input: (cursor: string | undefined) => ({ id: conversationId, cursor, limit: 30 }),
      initialPageParam: undefined,
      getNextPageParam: (page) => page.nextCursor ?? undefined,
    }),
    staleTime: 0,
    refetchOnMount: 'always',
  })
  const items = messages.data?.pages.flatMap(({ items }) => items) ?? []
  const hasToolParts = items.some(
    (row) =>
      row.visibility === 'visible' &&
      (row.auditLogIds.length > 0 ||
        row.parts.some((part) => AiStoredToolPartSchema.safeParse(part).success)),
  )
  const tools = useInfiniteQuery({
    ...orpc.ai.listAuditToolExecutions.infiniteOptions({
      input: (page: number) => ({ conversationId, page, pageSize: 30 }),
      initialPageParam: 1,
      getNextPageParam: ({ pagination }) =>
        pagination.page < pagination.totalPages ? pagination.page + 1 : undefined,
    }),
    enabled: hasToolParts,
    staleTime: 0,
    refetchOnMount: 'always',
  })
  const visibleTools =
    tools.isError || tools.isRefetching
      ? []
      : (tools.data?.pages.flatMap(({ items }) =>
          items.flatMap((item) => (item.visibility === 'visible' ? [item] : [])),
        ) ?? [])
  const toolsByMessage = Map.groupBy(visibleTools, (tool) => tool.messageId)

  return (
    <DetailDrawerShell
      open
      onOpenChange={(open) => {
        if (!open) {
          onClose()
        }
      }}
      title={m.ai_audit_replay()}
      description={<code className="tabular-nums">{conversationId}</code>}
      contentClassName="sm:max-w-3xl"
      isLoading={messages.isPending || messages.isRefetching}
      isError={messages.isError && !messages.isFetchNextPageError}
      onRetry={() => void messages.refetch()}
    >
      <div className="space-y-4" aria-busy={messages.isFetching}>
        {executionId && auditLogId && (
          <Can permission="audit:read" fallback={<HiddenHistory />}>
            <LinkedExecution
              conversationId={conversationId}
              executionId={executionId}
              auditLogId={auditLogId}
              onOpenLog={onOpenLog}
            />
          </Can>
        )}
        {messages.hasNextPage && (
          <Button
            variant="outline"
            size="sm"
            disabled={messages.isFetching}
            onClick={() => void messages.fetchNextPage()}
          >
            {messages.isFetchNextPageError ? m.common_retry() : m.ai_audit_earlier()}
          </Button>
        )}
        {items.length === 0 && (
          <p className="text-muted-foreground text-sm">{m.ai_audit_no_messages()}</p>
        )}
        {items.toReversed().map((row) => {
          if (row.visibility === 'hidden') {
            return <HiddenHistory key={row.id} />
          }
          const attached = toolsByMessage.get(row.id) ?? []
          const loadedIds = new Set(attached.map(({ id }) => id))
          const renderedAuditIds = new Set(attached.flatMap(({ auditLogIds }) => auditLogIds))
          return (
            <article key={row.id} className="space-y-2">
              <div className="text-muted-foreground flex justify-between gap-2 text-xs tabular-nums">
                <span>{roleLabels[row.role]()}</span>
                <time dateTime={row.createdAt}>{formatDateTime(row.createdAt)}</time>
              </div>
              <Message role={row.role}>
                {row.parts.map((part, index) => {
                  const text = AiMessageTextPartSchema.safeParse(part).data
                  if (text) {
                    return text.type === 'reasoning' ? (
                      <Reasoning key={index} text={text.text} />
                    ) : (
                      <MessageText
                        key={index}
                        text={text.text}
                        markdown={row.role === 'assistant'}
                      />
                    )
                  }
                  const reference = AiStoredToolPartSchema.safeParse(part).data
                  return (
                    reference &&
                    !loadedIds.has(reference.executionId) && (
                      <p
                        key={reference.executionId}
                        className="text-muted-foreground rounded-md border p-2 text-xs"
                      >
                        {m.ai_audit_execution_id()}{' '}
                        <code className="tabular-nums">{reference.executionId}</code>
                      </p>
                    )
                  )
                })}
                {attached.map((execution) => (
                  <AuditExecutionCard
                    key={execution.id}
                    execution={execution}
                    onOpenLog={onOpenLog}
                  />
                ))}
              </Message>
              <AuditLogLinks
                ids={row.auditLogIds.filter((id) => !renderedAuditIds.has(id))}
                onOpen={onOpenLog}
              />
            </article>
          )
        })}
        {hasToolParts && (tools.hasNextPage || tools.isError) && (
          <Button
            variant="outline"
            size="sm"
            disabled={tools.isFetching}
            onClick={() =>
              void (tools.isError && !tools.isFetchNextPageError
                ? tools.refetch()
                : tools.fetchNextPage())
            }
          >
            {tools.isError ? m.common_retry() : m.ai_audit_more_tools()}
          </Button>
        )}
      </div>
      {children}
    </DetailDrawerShell>
  )
}

const roleLabels = {
  user: m.ai_audit_role_user,
  assistant: m.ai_title,
  system: m.ai_audit_role_system,
}

function LinkedExecution({
  conversationId,
  executionId,
  auditLogId,
  onOpenLog,
}: Required<Pick<ReplayProps, 'conversationId' | 'executionId' | 'auditLogId' | 'onOpenLog'>>) {
  const query = useQuery({
    ...orpc.ai.listAuditToolExecutions.queryOptions({
      input: { conversationId, auditLogId, page: 1, pageSize: 20 },
    }),
    staleTime: 0,
    refetchOnMount: 'always',
  })
  const item = query.isSuccess
    ? query.data.items.find(
        (row) =>
          row.visibility === 'visible' &&
          row.id === executionId &&
          row.auditLogIds.includes(auditLogId),
      )
    : undefined
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-medium">{m.ai_audit_linked_execution()}</h3>
      {query.isFetching ? (
        <p role="status" className="text-muted-foreground text-sm">
          {m.common_loading()}
        </p>
      ) : item?.visibility === 'visible' ? (
        <AuditExecutionCard execution={item} onOpenLog={onOpenLog} />
      ) : (
        <HiddenHistory />
      )}
    </div>
  )
}
