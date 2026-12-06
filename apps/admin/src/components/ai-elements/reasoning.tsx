import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '@/components/ui/trace'
import { m } from '@/paraglide/messages.js'
import { Brain, LoaderCircle } from 'lucide-react'

export function Reasoning({
  text,
  streaming = false,
}: {
  readonly text: string
  readonly streaming?: boolean
}) {
  return (
    <Trace>
      <TraceCollapsible>
        <TraceCollapsibleTrigger>
          <TraceLine status={streaming ? 'running' : undefined}>
            <TraceIcon>
              {streaming ? <LoaderCircle className="motion-safe:animate-spin" /> : <Brain />}
            </TraceIcon>
            <TraceTitle>{m.ai_reasoning()}</TraceTitle>
          </TraceLine>
        </TraceCollapsibleTrigger>
        <TraceCollapsibleContent className="text-sm whitespace-pre-wrap">
          <div dir="auto">{text}</div>
        </TraceCollapsibleContent>
      </TraceCollapsible>
    </Trace>
  )
}
