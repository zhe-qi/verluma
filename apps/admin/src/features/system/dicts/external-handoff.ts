import { evaluateUserPermission } from '@/components/can'
import type { DictRunPage } from '@/features/system/dicts/dict-run-page'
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
    if (isSigningOut() || window.location.pathname !== '/system/dicts') {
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
    const parsed = OpenHandoffSchema.safeParse({ ref: url.hash.slice(9) })
    const controller = new AbortController()
    const { signal } = controller
    busy.current = blocked()
    async function open() {
      if (!parsed.success) {
        throw new Error(m.dicts_handoff_invalid())
      }
      const result = await orpcClient.externalDicts.open(parsed.data, { signal })
      if (
        !signal.aborted &&
        window.location.hash === url.hash &&
        useAuthStore.getState().auth.user?.id === actorId
      ) {
        apply(result)
      }
    }
    void open()
      .catch(() => {
        if (!signal.aborted) {
          toast.warning(m.dicts_handoff_invalid())
        }
      })
      .finally(() => {
        if (!signal.aborted && window.location.hash === url.hash) {
          void navigate({ to: '/system/dicts', search: true, hash: '', replace: true })
        }
      })
    return () => controller.abort()
  }, [actorId, href, navigate])
  useLayoutEffect(() => {
    if (page.blocked) {
      busy.current = true
    }
  }, [page.blocked])
}
