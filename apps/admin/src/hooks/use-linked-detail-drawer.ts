import { useNavigate, useRouter } from '@tanstack/react-router'
import { startTransition, useEffect, useId, useState } from 'react'

import { UuidSchema } from '@verluma/contract'

import { useDetailDrawer } from './use-detail-drawer'

export interface DetailNavigation {
  readonly id: string
  readonly index: number
  readonly count: number
  readonly previous?: () => void
  readonly next?: () => void
  readonly returnFocus: () => HTMLElement | null
}

/** 分享链接可能指向当前页之外的记录。详情始终由受权限保护的按 ID 查询加载。 */
export function useLinkedDetailDrawer(items: readonly { readonly id: string }[]) {
  const prefix = useId()
  const navigate = useNavigate()
  const router = useRouter()
  const [initial] = useState(() => router.state.location)
  const drawer = useDetailDrawer<string>(
    UuidSchema.safeParse('detailId' in initial.search ? initial.search.detailId : undefined).data ??
      null,
  )
  const id = drawer.selected ?? undefined
  const index = items.findIndex((item) => item.id === id)
  const detailId = drawer.open ? id : undefined

  // 先让 React 完成共享元素转场，再同步路由，避免导航抢先提交导致快照丢失。
  useEffect(() => {
    const { pathname, search } = router.state.location
    if (
      pathname !== initial.pathname ||
      ('detailId' in search ? search.detailId : undefined) === detailId
    ) {
      return
    }
    void navigate({
      to: '.',
      search: (current) => ({ ...current, detailId }),
      replace: true,
      resetScroll: false,
    })
  }, [detailId, initial.pathname, navigate, router])

  function step(offset: number) {
    const target = index + offset
    if (index < 0 || target < 0 || target >= items.length) {
      return undefined
    }
    return () => drawer.show(items[target].id)
  }

  const navigation: DetailNavigation | undefined = id
    ? {
        id,
        index,
        count: items.length,
        previous: step(-1),
        next: step(1),
        returnFocus: () => {
          const row = document.getElementById(prefix + id)
          const trigger = row?.querySelector<HTMLElement>('[data-slot="row-actions"] button')
          trigger?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          return trigger ?? null
        },
      }
    : undefined

  return {
    id,
    show: (item: { readonly id: string }) => drawer.show(item.id),
    getRowProps: ({ original }: { original: { id: string } }) => ({ id: prefix + original.id }),
    drawerProps: {
      navigation,
      open: drawer.open,
      onOpenChange: (open: boolean) => {
        startTransition(() => drawer.onOpenChange(open))
      },
      onOpenChangeComplete: drawer.onOpenChangeComplete,
    },
  }
}
