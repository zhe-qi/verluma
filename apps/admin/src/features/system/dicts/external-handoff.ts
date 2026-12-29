import { evaluateUserPermission } from '@/components/can'
import type { DictRunPage } from '@/features/system/dicts/dict-run-page'
import { getRequestErrorStatus, isTransientRequestError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { useEffectEvent, useLayoutEffect, useRef } from 'react'
import { toast } from 'sonner'

import { DictHandoffSchema, OpenHandoffSchema } from '@verluma/contract'

export function useExternalHandoff(page: DictRunPage) {
  const href = useLocation({ select: (l) => l.href })
  const user = useAuthStore((s) => s.auth.user)
  const navigate = useNavigate()
  const busy = useRef(false)
  const apply = useEffectEvent((value: unknown) => {
    if (!evaluateUserPermission(user, 'dict:read')) {
      toast.warning(m.dicts_handoff_invalid())
      return
    }
    if (page.blocked || busy.current) {
      toast.info(m.dicts_draft_busy())
      return
    }
    const result = DictHandoffSchema.parse(value)
    switch (result.kind) {
      case 'page':
        return
      case 'occupied':
        toast.info(m.dicts_handoff_occupied())
        return
      case 'detail':
        page.onOpen(result.dict)
        return
      case 'draft':
        if (!evaluateUserPermission(user, 'dict:write') || !page.onDraft(result.draft)) {
          toast.warning(m.dicts_handoff_invalid())
          return
        }
        toast.info(m.dicts_handoff_drafted())
    }
  })
  const actorId = user?.id
  const blocked = useEffectEvent(() => page.blocked)
  useLayoutEffect(() => {
    const url = new URL(href, window.location.origin)
    if (!actorId || url.pathname !== '/system/dicts' || !url.hash.startsWith('#handoff=')) {
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    busy.current = blocked()
    const current = () =>
      !signal.aborted &&
      !isSigningOut() &&
      window.location.pathname === url.pathname &&
      window.location.hash === url.hash &&
      useAuthStore.getState().auth.user?.id === actorId
    let retryToast: string | number | undefined
    async function open() {
      try {
        const input = OpenHandoffSchema.parse({ ref: url.hash.slice(9) })
        const result = await orpcClient.externalDicts.open(input, { signal })
        if (current()) {
          apply(result)
        }
      } catch (error) {
        if (!current()) {
          return
        }
        const status = getRequestErrorStatus(error)
        if (
          isTransientRequestError(error) ||
          status === 408 ||
          status === 429 ||
          (status && status >= 500)
        ) {
          retryToast = toast.error(m.handoff_open_failed(), {
            duration: Infinity,
            action: { label: m.common_retry(), onClick: () => current() && void open() },
          })
          return
        }
        toast.warning(m.dicts_handoff_invalid())
      }
      if (current()) {
        void navigate({ to: '/system/dicts', search: true, hash: '', replace: true })
      }
    }
    void open()
    return () => {
      controller.abort()
      if (retryToast !== undefined) {
        toast.dismiss(retryToast)
      }
    }
  }, [actorId, href, navigate])
  useLayoutEffect(() => {
    if (page.blocked) {
      busy.current = true
    }
  }, [page.blocked])
}
