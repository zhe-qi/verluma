import { Button } from '@/components/ui/button'

export function MaintenanceError() {
  return (
    <div className="h-svh">
      <div className="m-auto flex h-full w-full flex-col items-center justify-center gap-2">
        <h1 className="text-[7rem] leading-tight font-bold tabular-nums">503</h1>
        <span className="font-medium">系统维护中</span>
        <p className="text-muted-foreground text-center text-sm">
          服务暂时不可用，我们正在尽快恢复，请稍后刷新页面。
        </p>
        <div className="mt-6 flex gap-4">
          <Button variant="outline" onClick={() => window.location.reload()}>
            刷新页面
          </Button>
        </div>
      </div>
    </div>
  )
}
