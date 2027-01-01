import { Button } from '@/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import { ChevronDown } from 'lucide-react'
import type { ReactNode } from 'react'

export function ToolPanels({ children }: { children: ReactNode }) {
  return (
    <div className="@container/tool min-w-0">
      <div className="grid min-w-0 grid-cols-1 items-start gap-4 @4xl/tool:grid-cols-[minmax(20rem,36%)_minmax(0,1fr)]">
        {children}
      </div>
    </div>
  )
}

export function ToolOptions({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Collapsible className="min-w-0 border-t pt-3">
      <CollapsibleTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            className="h-auto w-full justify-between px-0 py-1 text-start whitespace-normal"
          />
        }
      >
        {title}
        <ChevronDown aria-hidden className="text-muted-foreground in-data-open:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent keepMounted className="min-w-0 pt-3">
        {children}
      </CollapsibleContent>
    </Collapsible>
  )
}
