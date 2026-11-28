import { Button } from '@/components/ui/button'
import { Link, useRouter } from '@tanstack/react-router'

export function NotFoundError() {
  const { history } = useRouter()

  return (
    <div className="h-svh">
      <div className="m-auto flex h-full w-full flex-col items-center justify-center gap-2">
        <h1 className="text-[7rem] leading-tight font-bold tabular-nums">404</h1>
        <span className="font-medium">页面不存在</span>
        <p className="text-muted-foreground text-center text-sm">
          您访问的页面可能已被移除或路径填写有误。
        </p>
        <div className="mt-6 flex gap-4">
          <Button variant="outline" onClick={() => history.go(-1)}>
            返回上一页
          </Button>
          <Button nativeButton={false} render={<Link to="/" preload={false} />}>
            回到首页
          </Button>
        </div>
      </div>
    </div>
  )
}
