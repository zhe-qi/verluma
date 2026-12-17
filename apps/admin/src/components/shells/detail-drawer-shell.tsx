import { Button } from '@/components/ui/button'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet'
import { Skeleton } from '@/components/ui/skeleton'
import type { DetailNavigation } from '@/hooks/use-linked-detail-drawer'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { AlertCircle, RefreshCw } from 'lucide-react'
import type { ReactNode } from 'react'

import { DetailNavigationActions } from './detail-navigation'

interface DetailDrawerShellProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly onOpenChangeComplete?: (open: boolean) => void
  readonly navigation?: DetailNavigation
  readonly title: string
  readonly description?: ReactNode
  readonly keepMounted?: boolean
  readonly contentClassName?: string
  readonly isLoading?: boolean
  readonly isError?: boolean
  readonly errorMessage?: string
  readonly onRetry?: () => void
  readonly footer?: ReactNode
  readonly children: ReactNode
}

/**
 * 透明详情抽屉骨架：统一右侧滑出抽屉的标题、加载骨架、错误态与底部操作栏。
 */
export function DetailDrawerShell({
  open,
  onOpenChange,
  onOpenChangeComplete,
  navigation,
  title,
  description,
  keepMounted,
  contentClassName,
  isLoading = false,
  isError = false,
  errorMessage = m.detail_load_failed(),
  onRetry,
  footer,
  children,
}: DetailDrawerShellProps) {
  // 共享元素需要在打开抽屉的同一帧可见，Base UI 的挂载状态会在布局阶段同步。
  const captureProps = keepMounted && open ? { hidden: false } : {}
  return (
    <Sheet open={open} onOpenChange={onOpenChange} onOpenChangeComplete={onOpenChangeComplete}>
      <SheetContent
        variant="inset"
        finalFocus={navigation?.returnFocus}
        keepMounted={keepMounted}
        {...captureProps}
        className={cn(
          'flex flex-col gap-0 p-0 sm:max-w-xl',
          navigation && '[&>[data-slot=sheet-close]]:top-4',
          contentClassName,
        )}
      >
        <SheetHeader
          className={cn(
            'border-border border-b px-6 py-4',
            navigation && 'gap-2 pe-12 sm:flex-row sm:items-start sm:justify-between',
          )}
        >
          <div className="flex min-w-0 flex-col gap-0.5">
            <SheetTitle className="text-base font-semibold">{title}</SheetTitle>
            {description && (
              <SheetDescription className="text-xs wrap-anywhere">{description}</SheetDescription>
            )}
          </div>
          {navigation && <DetailNavigationActions navigation={navigation} open={open} />}
        </SheetHeader>

        <div key={navigation?.id} className="flex-1 overflow-y-auto px-6 py-5">
          {isLoading ? (
            <div className="space-y-4">
              <Skeleton className="h-5 w-1/3" />
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-5 w-1/4" />
              <Skeleton className="h-32 w-full" />
            </div>
          ) : isError ? (
            <div className="flex flex-col items-center justify-center gap-3 py-12 text-center">
              <AlertCircle className="text-destructive size-6" />
              <p className="text-muted-foreground text-sm">{errorMessage}</p>
              {onRetry && (
                <Button variant="outline" size="sm" onClick={onRetry}>
                  <RefreshCw className="size-3.5" />
                  {m.common_retry()}
                </Button>
              )}
            </div>
          ) : (
            children
          )}
        </div>

        {footer && <SheetFooter className="px-6 py-4">{footer}</SheetFooter>}
      </SheetContent>
    </Sheet>
  )
}
