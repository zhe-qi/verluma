import { InputGroupButton } from '@/components/ui/input-group'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'
import { Progress } from '@base-ui/react/progress'
import { Gauge } from 'lucide-react'

export function Context({
  usedTokens,
  contextWindowTokens,
}: {
  readonly usedTokens: number | undefined
  readonly contextWindowTokens: number | undefined
}) {
  const ratio =
    usedTokens !== undefined && contextWindowTokens ? usedTokens / contextWindowTokens : undefined
  const locale = getLocale()
  const percent =
    ratio === undefined
      ? undefined
      : ratio.toLocaleString(locale, { style: 'percent', maximumFractionDigits: 1 })

  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={10}
        closeDelay={100}
        aria-label={percent ? m.ai_context_percent({ percent }) : m.ai_context_title()}
        render={<InputGroupButton variant="outline" size="sm" className="shrink-0 px-2" />}
      >
        <Gauge aria-hidden />
        {percent}
      </PopoverTrigger>
      <PopoverContent side="top" className="w-64 max-w-[calc(100vw-2rem)] gap-3 p-3">
        <div className="flex items-center justify-between gap-3">
          <span className="font-medium">{m.ai_context_title()}</span>
          <span className="text-muted-foreground text-xs tabular-nums">
            {usedTokens?.toLocaleString(locale) ?? '—'} /{' '}
            {contextWindowTokens?.toLocaleString(locale) ?? '—'}
          </span>
        </div>
        {ratio === undefined ? (
          <p className="text-muted-foreground text-xs">{m.ai_context_unavailable()}</p>
        ) : (
          <>
            <Progress.Root
              value={Math.min(100, ratio * 100)}
              aria-label={m.ai_context_used()}
              aria-valuetext={percent}
            >
              <Progress.Track className="bg-muted h-1.5 overflow-hidden rounded-full">
                <Progress.Indicator className="bg-primary h-full rounded-full" />
              </Progress.Track>
            </Progress.Root>
            {ratio > 0 && <p className="text-muted-foreground text-xs">{m.ai_context_latest()}</p>}
          </>
        )}
      </PopoverContent>
    </Popover>
  )
}
