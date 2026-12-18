import { evaluateUserPermission } from '@/components/can'
import type { SelectionPage } from '@/features/system/users/selection-page'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useLocation } from '@tanstack/react-router'
import { useEffect, useEffectEvent, useLayoutEffect, useState } from 'react'
import { toast } from 'sonner'
import type { z } from 'zod'

import { AiUserSelectionSchema } from '@verluma/contract'

type Selection = z.infer<typeof AiUserSelectionSchema>
let mounted: { actorId: string; receive: (action: Selection) => void } | undefined

export function captureUserSelection(threadKey: number) {
  const page = mounted
  if (!page || document.hidden) {
    return
  }
  const view = { tabId: crypto.randomUUID(), viewVersion: 1 }
  let revoked = false
  return {
    view,
    revoke() {
      revoked = true
    },
    receive(raw: unknown) {
      const action = AiUserSelectionSchema.safeParse(raw).data
      const store = useAiAssistantStore.getState()
      if (
        !action ||
        revoked ||
        mounted !== page ||
        !store.open ||
        store.threadKey !== threadKey ||
        document.hidden ||
        isSigningOut() ||
        page.actorId !== useAuthStore.getState().auth.user?.id ||
        action.tabId !== view.tabId ||
        action.viewVersion !== view.viewVersion ||
        Date.parse(action.expiresAt) <= Date.now()
      ) {
        return
      }
      revoked = true
      page.receive(action)
      store.setOpen(false)
    },
  }
}

export function useUserSelection(page: SelectionPage | undefined, ids: readonly string[]) {
  const actor = useAuthStore((state) => state.auth.user)
  const href = useLocation({ select: (location) => location.href })
  const [pending, setPending] = useState<{ action: Selection; source: string; actorId: string }>()
  const allowed =
    page &&
    !page.blocked &&
    actor &&
    !actor.mustChangePassword &&
    evaluateUserPermission(actor, ['ai:use', 'user:read', 'user:write'], 'all')
  const receive = useEffectEvent((action: Selection) => {
    if (page && actor) {
      setPending({ action, source: href, actorId: actor.id })
      page.applyFilters(action.departmentId)
    }
  })
  // 切页、手工选择、隐藏标签或权限变化都撤销已发出的请求。
  useLayoutEffect(() => {
    if (!allowed || pending || ids.length) {
      return
    }
    const actorId = actor.id
    let entry: typeof mounted
    function register() {
      entry = document.hidden
        ? undefined
        : { actorId, receive: (action: Selection) => receive(action) }
      mounted = entry
    }
    register()
    document.addEventListener('visibilitychange', register)
    return () => {
      document.removeEventListener('visibilitychange', register)
      if (mounted === entry) {
        mounted = undefined
      }
    }
  }, [allowed, actor?.id, href, ids, pending])

  const discard = useEffectEvent(() => {
    if (pending && ids === pending.action.ids) {
      page?.select([])
    }
    setPending(undefined)
  })
  useLayoutEffect(() => {
    if (!pending) {
      return
    }
    const cancel = () => discard()
    const timer = window.setTimeout(
      cancel,
      Math.max(0, Date.parse(pending.action.expiresAt) - Date.now()),
    )
    document.addEventListener('visibilitychange', cancel)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', cancel)
      cancel()
    }
  }, [pending])

  const apply = useEffectEvent(() => {
    if (!pending) {
      return
    }
    const { action, source, actorId } = pending
    if (
      !page ||
      !allowed ||
      actor.id !== actorId ||
      page.failed ||
      document.hidden ||
      isSigningOut() ||
      Date.parse(action.expiresAt) <= Date.now() ||
      (ids.length && ids !== action.ids)
    ) {
      discard()
      return
    }
    if (
      page.keyword ||
      page.status !== action.status ||
      page.departmentId !== action.departmentId ||
      page.page !== 1
    ) {
      if (href !== source) {
        discard()
      }
      return
    }
    if (page.loading) {
      return
    }
    if (
      page.total !== action.ids.length ||
      page.items.length !== Math.min(page.total, page.pageSize) ||
      page.items.some(
        (row) =>
          !action.ids.includes(row.id) ||
          row.departmentId !== page.departmentId ||
          row.status !== page.status ||
          row.isSuperAdmin ||
          row.id === actorId,
      )
    ) {
      toast.error(m.users_batch_list_changed())
      discard()
      return
    }
    // 等待实际表格选择提交，再送回完整集合。页面观察仍只发布截断样本。
    if (ids !== action.ids) {
      page.select(action.ids)
      return
    }
    const controller = new AbortController()
    const { runId, version, callId, tabId, viewVersion } = action
    void orpcClient.ai
      .verifyUserSelection(
        {
          runId,
          version,
          callId,
          tabId,
          viewVersion,
          departmentId: page.departmentId,
          status: page.status,
          ids: [...ids],
        },
        { signal: controller.signal },
      )
      .then(({ count }) => {
        if (controller.signal.aborted) {
          return
        }
        if (count !== ids.length) {
          discard()
          return
        }
        setPending(undefined)
        toast.success(m.users_selection_verified({ count }))
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          discard()
          applyServerError(error)
        }
      })
    return () => controller.abort()
  })
  // 只有实际查询或选择发生变化才撤销核对，普通重渲染不能重复发送回执。
  useEffect(
    () => apply(),
    [
      pending,
      allowed,
      actor?.id,
      href,
      ids,
      page?.keyword,
      page?.departmentId,
      page?.status,
      page?.total,
      page?.page,
      page?.pageSize,
      page?.items,
      page?.loading,
      page?.failed,
    ],
  )
  return Boolean(pending)
}
