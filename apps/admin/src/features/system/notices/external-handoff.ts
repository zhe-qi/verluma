import { evaluateUserPermission } from '@/components/can'
import { getRequestErrorStatus, isTransientRequestError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useLocation, useNavigate } from '@tanstack/react-router'
import { useEffectEvent, useLayoutEffect, useRef } from 'react'
import { toast } from 'sonner'

import { NoticeHandoffSchema, OpenNoticeHandoffSchema } from '@verluma/contract'

import type { NoticeDraftEdit } from './notice-form-dialog'

export function useExternalNoticeHandoff(
  blocked: boolean,
  onDraft: (edit: NoticeDraftEdit) => void,
) {
  const user = useAuthStore((s) => s.auth.user)
  const actorId = user?.id
  const href = useLocation({ select: (location) => location.href })
  const navigate = useNavigate()
  // 请求返回前用户可能已经编辑并关闭表单。迟到的交接不能替换该次人工操作。
  const interrupted = useRef(false)
  const busy = useEffectEvent(() => blocked)
  const apply = useEffectEvent((value: unknown) => {
    if (blocked || interrupted.current) {
      toast.info(m.notices_handoff_busy())
      return
    }
    const edit = NoticeHandoffSchema.parse(value)
    if (
      edit.notice.status !== 'draft' ||
      !evaluateUserPermission(user, ['notice:read', 'notice:write'], 'all')
    ) {
      toast.warning(m.notices_handoff_invalid())
      return
    }
    onDraft(edit)
  })
  useLayoutEffect(() => {
    const url = new URL(href, window.location.origin)
    if (!actorId || url.pathname !== '/system/notices' || !url.hash.startsWith('#handoff=')) {
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    interrupted.current = busy()
    const current = () =>
      !signal.aborted &&
      !isSigningOut() &&
      window.location.pathname === url.pathname &&
      window.location.hash === url.hash &&
      useAuthStore.getState().auth.user?.id === actorId
    let retryToast: string | number | undefined
    async function open() {
      try {
        const input = OpenNoticeHandoffSchema.parse({ ref: url.hash.slice(9) })
        const result = await orpcClient.externalNotices.open(input, { signal })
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
        toast.warning(m.notices_handoff_invalid())
      }
      if (current()) {
        void navigate({ to: '/system/notices', search: true, hash: '', replace: true })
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
    if (blocked) {
      interrupted.current = true
    }
  }, [blocked])
}
