import { Button } from '@/components/ui/button'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useEffect, useMemo, useState } from 'react'

import { ContextEvidenceSchema, type ContextEvidence } from '@verluma/contract'

/** 同一组依据中任意一条过期或撤回，都不能用剩余片段完成确认。 */
export function StepEvidence({
  refId,
  refs,
  readLabel,
  onRead,
}: {
  readonly refId: string
  readonly refs?: readonly string[]
  readonly readLabel: string
  readonly onRead: () => void
}) {
  const requested = useMemo(() => refs ?? [refId], [refId, refs])
  const [sources, setSources] = useState<ContextEvidence[] | null>()
  useEffect(() => {
    const controller = new AbortController()
    let timer: number | undefined
    const read = async () => {
      if (
        !refId ||
        requested[0] !== refId ||
        requested.length > 8 ||
        new Set(requested).size !== requested.length
      ) {
        setSources(null)
        return
      }
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])
      try {
        const current = await Promise.all(
          requested.map(async (ref) =>
            ContextEvidenceSchema.parse(
              await orpcClient.contextEngine.readEvidence({ ref }, { signal }),
            ),
          ),
        )
        if (signal.aborted) {
          if (!controller.signal.aborted) {
            setSources(null)
          }
          return
        }
        if (current.some((source, i) => source.ref !== requested[i])) {
          setSources(null)
          return
        }
        setSources(current)
        timer = window.setTimeout(() => void read(), 5000)
      } catch {
        if (!controller.signal.aborted) {
          setSources(null)
        }
      }
    }
    void read()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [requested, refId])
  if (sources === null) {
    return <p role="status">{m.context_engine_unavailable()}</p>
  }
  if (
    !sources ||
    sources.length !== requested.length ||
    sources.some((source, i) => source.ref !== requested[i])
  ) {
    return <p role="status">{m.common_loading()}</p>
  }
  return (
    <div className="space-y-3 wrap-anywhere">
      {sources.map((source) => (
        <section key={source.ref} className="space-y-2">
          <p className="font-medium">{source.title}</p>
          <p className="text-muted-foreground text-xs">
            {m.context_engine_revision()} {source.revision}
          </p>
          {source.locations.map(({ label }, index) => (
            <p key={index}>{label}</p>
          ))}
          <blockquote
            className="max-h-40 overflow-auto rounded-md border p-2 whitespace-pre-wrap"
            tabIndex={0}
          >
            {source.text}
          </blockquote>
        </section>
      ))}
      {sources.some((item) => item.reviewRequired || item.precision !== 'exact') ? (
        <p role="status">{m.context_engine_source_review()}</p>
      ) : (
        <Button type="button" onClick={onRead}>
          {readLabel}
        </Button>
      )}
    </div>
  )
}
