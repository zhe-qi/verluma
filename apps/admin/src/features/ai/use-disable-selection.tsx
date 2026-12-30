import { normalizeTabKey } from '@/app/routing/route-tabs'
import { Can, canUseOptionalAction } from '@/components/can'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { applyServerError, getRequestErrorStatus } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { getStoredValue, removeStoredValue, setStoredValue } from '@/lib/storage'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useLocation } from '@tanstack/react-router'
import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { z } from 'zod'

import {
  DisableSelectionHandoffSchema,
  DisableSelectionPreviewSchema,
  UuidSchema,
} from '@verluma/contract'

import { createPageRegistry } from './page-registry'

type Task = z.output<typeof DisableSelectionHandoffSchema>
type Page = {
  actorId: string
  view: Omit<Task, 'runId'>
  ids: readonly string[]
  busy: boolean
  accept(task: Task): void
}
type Preview = {
  page: Page
  task: Task
  data: z.output<typeof DisableSelectionPreviewSchema>
}
const route = '/system/users'
const pages = createPageRegistry<Page>()

function available(page: Page) {
  return (
    pages.current(route) === page &&
    navigator.onLine &&
    !document.hidden &&
    !isSigningOut() &&
    page.actorId === useAuthStore.getState().auth.user?.id &&
    normalizeTabKey(window.location.pathname) === route
  )
}

export function captureDisableSelection(threadKey: number) {
  const page = pages.current(route)
  if (!page || page.busy || !available(page)) {
    return
  }
  let revoked = false
  const { view } = page
  return {
    view,
    revoke() {
      revoked = true
    },
    receive(raw: unknown) {
      const task = DisableSelectionHandoffSchema.safeParse(raw).data
      const store = useAiAssistantStore.getState()
      if (
        revoked ||
        !task ||
        task.tabId !== view.tabId ||
        task.viewVersion !== view.viewVersion ||
        task.selectionVersion !== view.selectionVersion ||
        page.busy ||
        !store.open ||
        store.threadKey !== threadKey ||
        !available(page)
      ) {
        return
      }
      revoked = true
      store.setOpen(false)
      page.accept(task)
    },
  }
}

function previousTask(key: string) {
  const raw = getStoredValue(key, 'sessionStorage')
  if (raw) {
    try {
      return DisableSelectionHandoffSchema.parse(JSON.parse(raw))
    } catch {
      removeStoredValue(key, 'sessionStorage')
    }
  }
}

export function useDisableSelection(ids: readonly string[], blocked: boolean) {
  const actor = useAuthStore((state) => state.auth.user)
  const pathname = useLocation({ select: (location) => normalizeTabKey(location.pathname) })
  const allowed =
    actor &&
    !actor.mustChangePassword &&
    ['user:read', 'user:write', 'ai:use', 'ai:mutate', 'approval:read', 'approval:start'].every(
      (action) => canUseOptionalAction(actor, action),
    )
  const [tabId] = useState(() => (window.isSecureContext ? crypto.randomUUID() : undefined))
  const revision = useRef(0)
  const tracking = useRef(false)
  const sending = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const [reviewer, setReviewer] = useState('')
  const [preview, setPreview] = useState<Preview>()
  const [status, setStatus] = useState('')
  const [pending, setPending] = useState<{ key: string; task: Task }>()
  const storageKey = 'ai.disable.pending.' + actor?.id

  const unknownResult = pending?.key === storageKey ? pending.task : undefined

  function showResult(page: Page, id: string | null) {
    if (pages.current(route) === page) {
      removeStoredValue(storageKey, 'sessionStorage')
      setPending(undefined)
      page.busy = false
      tracking.current = false
      setStatus('')
      if (!id) {
        toast.warning(m.users_disable_none())
      } else if (available(page)) {
        window.dispatchEvent(new CustomEvent('verluma:proposal', { detail: { id } }))
      }
    }
  }

  async function lookup(page: Page, task: Task) {
    page.busy = true
    setPending({ key: storageKey, task })
    if (!available(page)) {
      return
    }
    try {
      const { id } = await orpcClient.ai.disableSelectionResult(task, {
        signal: AbortSignal.timeout(10000),
      })
      if (pages.current(route) === page) {
        showResult(page, id)
      }
    } catch (error) {
      if (available(page)) {
        applyServerError(error)
      }
    }
  }

  const synchronize = useEffectEvent(async (page: Page, task?: Task) => {
    if (!available(page) || sending.current || unknownResult) {
      return
    }
    page.busy = true
    tracking.current = true
    setStatus(m.users_disable_sync())
    try {
      const selected = [...page.ids]
      const sync = await orpcClient.ai.syncDisableSelection(
        { ...page.view, ids: selected },
        { signal: AbortSignal.timeout(10000) },
      )
      if (!available(page)) {
        return
      }
      if (sync.selectionVersion !== page.view.selectionVersion) {
        throw new Error(m.users_batch_list_changed())
      }
      setStatus('')
      if (!task) {
        toast.info(m.users_disable_changed())
        tracking.current = false
        return
      }
      if (selected.length < 2) {
        tracking.current = false
        toast.info(selected.length ? m.users_disable_single() : m.users_disable_empty())
        return
      }
      const data = DisableSelectionPreviewSchema.parse(
        await orpcClient.ai.previewDisableSelection(
          { ...task, ids: selected },
          { signal: AbortSignal.timeout(10000) },
        ),
      )
      if (!available(page)) {
        return
      }
      const targets = new Set(data.targets.map((target) => target.id))
      if (
        data.targets.length !== selected.length ||
        targets.size !== selected.length ||
        selected.some((id) => !targets.has(id)) ||
        Date.parse(data.expiresAt) <= Date.now()
      ) {
        throw new Error(m.users_batch_list_changed())
      }
      setReviewer('')
      setPreview({ page, task, data })
    } catch (error) {
      if (pages.current(route) === page) {
        setStatus(m.users_disable_unverified())
        applyServerError(error)
      }
    } finally {
      page.busy = false
    }
  })

  // 页面进入后台、改选或重连均使已捕获的页面对象失效。重连只能同步或查账。
  const current = useRef<Page | null>(null)
  const resume = useEffectEvent((page: Page) => {
    if (sending.current) {
      return
    }
    const previous = unknownResult ?? previousTask(storageKey)
    if (previous) {
      void lookup(page, previous)
    } else if (tracking.current) {
      if (navigator.onLine) {
        void synchronize(page)
      } else {
        setStatus(m.users_disable_offline())
      }
    }
  })
  useLayoutEffect(() => {
    tracking.current = false
    setStatus('')
  }, [actor?.id])
  useLayoutEffect(() => {
    if (!allowed || !tabId || pathname !== route || blocked) {
      return
    }
    let unregister: (() => void) | undefined
    const revoke = () => {
      unregister?.()
      current.current = null
      if (!sending.current) {
        setPreview(undefined)
      }
    }
    const register = () => {
      revoke()
      if (document.hidden) {
        return
      }
      const page: Page = {
        actorId: actor.id,
        busy: sending.current,
        view: { tabId, viewVersion: 1, selectionVersion: ++revision.current },
        ids,
        accept(task) {
          void synchronize(page, task)
        },
      }
      current.current = page
      unregister = pages.register(route, page)
      resume(page)
    }
    register()
    document.addEventListener('visibilitychange', register)
    window.addEventListener('online', register)
    window.addEventListener('offline', register)
    return () => {
      document.removeEventListener('visibilitychange', register)
      window.removeEventListener('online', register)
      window.removeEventListener('offline', register)
      revoke()
    }
  }, [actor?.id, allowed, tabId, blocked, ids, pathname])

  useLayoutEffect(() => {
    if (!preview || submitting) {
      return
    }
    const timeout = window.setTimeout(
      () => {
        setPreview(undefined)
        toast.info(m.users_disable_changed())
      },
      Math.max(0, Date.parse(preview.data.expiresAt) - Date.now()),
    )
    return () => clearTimeout(timeout)
  }, [preview, submitting])

  const validReviewer =
    UuidSchema.safeParse(reviewer).success && reviewer !== actor?.id && !ids.includes(reviewer)
  async function submit() {
    if (
      !preview ||
      !validReviewer ||
      !available(preview.page) ||
      sending.current ||
      preview.page.ids !== ids ||
      Date.parse(preview.data.expiresAt) <= Date.now()
    ) {
      return
    }
    const { task, page, data } = preview
    page.busy = true
    sending.current = true
    setSubmitting(true)
    // 仅保存定位信息。刷新或丢失响应时，不重放复核人和名单。
    setStoredValue(storageKey, JSON.stringify(task), 'sessionStorage')
    try {
      const { id } = await orpcClient.ai.submitDisableSelection(
        {
          ...task,
          ids: [...ids],
          digest: data.digest,
          reviewerId: reviewer,
        },
        { signal: AbortSignal.timeout(15000) },
      )
      showResult(current.current?.actorId === page.actorId ? current.current : page, id)
    } catch (error) {
      if (available(page) && (getRequestErrorStatus(error) ?? 500) < 500) {
        applyServerError(error)
      }
      await lookup(current.current?.actorId === page.actorId ? current.current : page, task)
    } finally {
      sending.current = false
      setSubmitting(false)
      setPreview(undefined)
    }
  }

  const control = !allowed ? null : preview && preview.page.actorId === actor.id ? (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !sending.current) {
          setPreview(undefined)
        }
      }}
    >
      <DialogContent className="sm:max-w-xl" showCloseButton={!submitting}>
        <DialogHeader>
          <DialogTitle>
            {m.users_disable_preview({ count: preview.data.targets.length })}
          </DialogTitle>
          <DialogDescription>{m.users_disable_detail()}</DialogDescription>
        </DialogHeader>
        <ul className="max-h-[40dvh] divide-y overflow-auto">
          {preview.data.targets.map(({ id, username }) => (
            <li key={id} className="py-2 break-all">
              <bdi>{username}</bdi> · {id}
            </li>
          ))}
        </ul>
        <Input
          aria-label={m.users_disable_reviewer()}
          placeholder={m.users_disable_reviewer()}
          disabled={submitting}
          value={reviewer}
          onChange={(e) => setReviewer(e.target.value.trim().toLowerCase())}
        />
        <Can permission="user:write">
          <Button disabled={!validReviewer || submitting} onClick={() => void submit()}>
            {m.users_disable_submit()}
          </Button>
        </Can>
      </DialogContent>
    </Dialog>
  ) : unknownResult ? (
    <p role="alert" className="text-sm">
      {m.users_disable_lookup()}
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          if (current.current) {
            void lookup(current.current, unknownResult)
          }
        }}
      >
        {m.users_disable_check()}
      </Button>
    </p>
  ) : status ? (
    <p role="status" className="text-sm">
      {status}
    </p>
  ) : null
  return { control, submitting }
}
