import { Button } from '@/components/ui/button'
import { Link, useRouter } from '@tanstack/react-router'

export function UnauthorisedError() {
  const { history } = useRouter()

  return (
    <div className="h-svh">
      <div className="m-auto flex h-full w-full flex-col items-center justify-center gap-2">
        <h1 className="text-[7rem] leading-tight font-bold tabular-nums">401</h1>
        <span className="font-medium">登录会话已失效</span>
        <p className="text-muted-foreground text-center text-sm">
          请重新登录以继续访问管理控制台。
        </p>
        <div className="mt-6 flex gap-4">
          <Button variant="outline" onClick={() => history.go(-1)}>
            返回上一页
          </Button>
          <Button nativeButton={false} render={<Link to="/sign-in" preload={false} />}>
            前往登录
          </Button>
        </div>
      </div>
    </div>
  )
}
