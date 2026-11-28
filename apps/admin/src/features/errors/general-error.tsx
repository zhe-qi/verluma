import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Link, useRouter } from '@tanstack/react-router'

interface GeneralErrorProps extends React.HTMLAttributes<HTMLDivElement> {
  readonly minimal?: boolean
}

export function GeneralError({ className, minimal = false }: GeneralErrorProps) {
  const { history } = useRouter()

  return (
    <div className={cn('h-svh w-full', className)}>
      <div className="m-auto flex h-full w-full flex-col items-center justify-center gap-2">
        {!minimal && <h1 className="text-[7rem] leading-tight font-bold tabular-nums">500</h1>}
        <span className="font-medium">{m.error_page_server_error()}</span>
        <p className="text-muted-foreground text-center text-sm">
          {m.error_page_server_error_description()}
        </p>
        {!minimal && (
          <div className="mt-6 flex gap-4">
            <Button variant="outline" onClick={() => history.go(-1)}>
              {m.error_page_back()}
            </Button>
            <Button nativeButton={false} render={<Link to="/" preload={false} />}>
              {m.error_page_home()}
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
