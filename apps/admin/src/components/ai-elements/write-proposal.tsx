import { m } from '@/paraglide/messages.js'
import { ArrowRight, TriangleAlert } from 'lucide-react'

import type { AiWriteProposal } from '@verluma/contract'

export function WriteProposal({ proposal }: { readonly proposal: AiWriteProposal }) {
  const valueOrEmpty = (value: string | null) => value ?? m.ai_proposal_empty()

  return (
    <section
      aria-label={proposal.kind === 'update' ? m.ai_proposal_changes() : m.ai_proposal_preview()}
      className="min-w-0 space-y-2 rounded-md border p-2.5 text-xs"
    >
      <p className="font-medium wrap-anywhere">{proposal.actionLabel}</p>
      <dl className="space-y-2">
        <div>
          <dt className="text-muted-foreground">{m.ai_proposal_target()}</dt>
          <dd className="wrap-anywhere">{proposal.target.displayName}</dd>
        </div>
        {proposal.kind === 'update'
          ? proposal.changes.map(({ field, label, before, after }) => (
              <div key={field} className="space-y-1">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-1.5">
                  <span className="bg-destructive/10 rounded px-1.5 py-1 wrap-anywhere whitespace-pre-wrap">
                    <span className="sr-only">{m.ai_proposal_before()} </span>
                    <del>{valueOrEmpty(before)}</del>
                  </span>
                  <ArrowRight
                    aria-hidden
                    className="text-muted-foreground size-3.5 rtl:rotate-180"
                  />
                  <span className="bg-success/10 rounded px-1.5 py-1 wrap-anywhere whitespace-pre-wrap">
                    <span className="sr-only">{m.ai_proposal_after()} </span>
                    <ins className="no-underline">{valueOrEmpty(after)}</ins>
                  </span>
                </dd>
              </div>
            ))
          : proposal.previewFields.map(({ field, label, value }) => (
              <div key={field}>
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="wrap-anywhere whitespace-pre-wrap">{valueOrEmpty(value)}</dd>
              </div>
            ))}
      </dl>
      {proposal.riskNote && (
        <p className="bg-warning/10 flex items-start gap-1.5 rounded px-2 py-1.5 wrap-anywhere">
          <TriangleAlert aria-hidden className="text-warning mt-px size-3.5 shrink-0" />
          <span>{m.ai_proposal_risk({ note: proposal.riskNote })}</span>
        </p>
      )}
    </section>
  )
}
