import { Button } from '@/components/ui/button'
import { m } from '@/paraglide/messages.js'

export function MaintenanceError() {
  return (
    <div className="h-svh">
      <div className="m-auto flex h-full w-full flex-col items-center justify-center gap-2">
        <h1 className="text-[7rem] leading-tight font-bold tabular-nums">503</h1>
        <span className="font-medium">{m.error_page_maintenance()}</span>
        <p className="text-muted-foreground text-center text-sm">
          {m.error_page_maintenance_description()}
        </p>
        <div className="mt-6 flex gap-4">
          <Button variant="outline" onClick={() => window.location.reload()}>
            {m.error_page_reload()}
          </Button>
        </div>
      </div>
    </div>
  )
}
