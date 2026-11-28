import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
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
        <span className="font-medium">系统发生内部错误</span>
        <p className="text-muted-foreground text-center text-sm">
          服务器处理请求时出现异常，请稍后重试或携带 TraceId 联系技术支持。
        </p>
        {!minimal && (
          <div className="mt-6 flex gap-4">
            <Button variant="outline" onClick={() => history.go(-1)}>
              返回上一页
            </Button>
            <Button nativeButton={false} render={<Link to="/" preload={false} />}>
              回到首页
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
