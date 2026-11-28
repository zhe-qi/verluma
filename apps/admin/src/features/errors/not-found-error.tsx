import { Button } from '@/components/ui/button'
import { m } from '@/paraglide/messages.js'
import { Link, useRouter } from '@tanstack/react-router'

export function NotFoundError() {
  const { history } = useRouter()

  return (
    <div className="h-svh">
      <div className="m-auto flex h-full w-full flex-col items-center justify-center gap-2">
        <h1 className="text-[7rem] leading-tight font-bold tabular-nums">404</h1>
        <span className="font-medium">{m.error_page_not_found()}</span>
        <p className="text-muted-foreground text-center text-sm">
          {m.error_page_not_found_description()}
        </p>
        <div className="mt-6 flex gap-4">
          <Button variant="outline" onClick={() => history.go(-1)}>
            {m.error_page_back()}
          </Button>
          <Button nativeButton={false} render={<Link to="/" preload={false} />}>
            {m.error_page_home()}
          </Button>
        </div>
      </div>
    </div>
  )
}
