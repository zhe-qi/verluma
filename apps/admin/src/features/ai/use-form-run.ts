import { normalizeTabKey } from '@/app/routing/route-tabs'
import { canUseOptionalAction } from '@/components/can'
import type { AiCreateForm, AiFormPage, SavedForm } from '@/config/ai-form'
import { applyServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { getStoredValue, removeStoredValue, setStoredValue } from '@/lib/storage'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useLocation } from '@tanstack/react-router'
import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { z } from 'zod'

import { AiFormRunSchema, FinishFormRunInputSchema } from '@verluma/contract'

import { AI_CRUD_FORMS, AI_PAGE_PERMISSIONS } from './navigation.gen'
import { createPageRegistry } from './page-registry'

type Run = z.infer<typeof AiFormRunSchema>
type Pointer = Omit<z.infer<typeof FinishFormRunInputSchema>, 'receipt'>
type Receipt = z.infer<typeof FinishFormRunInputSchema>['receipt']
type Page = {
  actorId: string
  reserve: () =>
    | {
        view: Pick<Run, 'tabId' | 'viewVersion' | 'draftRevision'>
        accept: (run: Run) => void
      }
    | undefined
}
const pages = createPageRegistry<Page>()
// 首次挂载时 Activity 可能重新挂载页面。多次恢复只查同一个在途回执。
const reporting = new Set<string>()

function key(actorId: string, pathname: string) {
  return 'ai.form.pending.' + JSON.stringify([actorId, pathname])
}

function sameActor(actorId: string) {
  return !isSigningOut() && useAuthStore.getState().auth.user?.id === actorId
}

async function report(actorId: string, task: Pointer, receipt: Receipt) {
  if (!sameActor(actorId) || reporting.has(task.runId)) {
    return
  }
  reporting.add(task.runId)
  const storage = key(actorId, task.pathname)
  try {
    const { result } = await orpcClient.ai.finishFormRun(
      { ...task, receipt },
      {
        signal: AbortSignal.timeout(10000),
      },
    )
    if (!sameActor(actorId)) {
      return
    }
    if (getStoredValue(storage, 'sessionStorage') === JSON.stringify(task)) {
      removeStoredValue(storage, 'sessionStorage')
    }
    if (normalizeTabKey(window.location.pathname) !== task.pathname) {
      return
    }
    if (result === 'verified') {
      toast.success(m.ai_form_verified())
    } else if (result === 'blocked') {
      toast.info(m.ai_form_blocked())
    } else if (result !== 'cancelled') {
      toast.warning(m.ai_form_unverified())
    }
  } catch (error) {
    if (sameActor(actorId)) {
      applyServerError(error)
    }
  } finally {
    reporting.delete(task.runId)
  }
}

export function captureFormRun(threadKey: number, pathname: string) {
  const page = pages.current(pathname)
  const reservation = page?.reserve()
  if (!reservation || !page || document.hidden) {
    return
  }
  let revoked = false
  const { view } = reservation
  return {
    view,
    revoke() {
      revoked = true
    },
    receive(data: unknown) {
      const run = AiFormRunSchema.safeParse(data).data
      const store = useAiAssistantStore.getState()
      if (
        revoked ||
        !run ||
        run.pathname !== pathname ||
        run.tabId !== view.tabId ||
        run.viewVersion !== view.viewVersion ||
        run.draftRevision !== view.draftRevision ||
        Date.parse(run.expiresAt) <= Date.now() ||
        !sameActor(page.actorId) ||
        !store.open ||
        store.threadKey !== threadKey ||
        document.hidden ||
        pages.current(pathname) !== page
      ) {
        return
      }
      revoked = true
      store.setOpen(false)
      reservation.accept(run)
    },
  }
}

export function useAiFormRun(pathname: string, options: AiFormPage) {
  const actor = useAuthStore((state) => state.auth.user)
  const href = useLocation({ select: (location) => location.href })
  const allowed =
    actor &&
    !actor.mustChangePassword &&
    options.required.length > 0 &&
    ['ai:use', ...options.required].every((action) => canUseOptionalAction(actor, action))
  const [tabId] = useState(() => (window.isSecureContext ? crypto.randomUUID() : undefined))
  const revision = useRef(0)
  const version = useRef(0)
  const active = useRef<{ actorId: string; task: Pointer } | null>(null)
  const readDraft = useEffectEvent(() => options.getDraft?.())
  const prepare = useEffectEvent((fields: Run['fields'], signal: AbortSignal) =>
    options.prepare(fields, signal),
  )

  useLayoutEffect(() => {
    revision.current++
    if (
      !allowed ||
      !tabId ||
      options.blocked ||
      normalizeTabKey(window.location.pathname) !== pathname
    ) {
      return
    }
    const actorId = actor.id
    const controller = new AbortController()
    const { signal } = controller
    const hide = () => {
      version.current++
    }
    document.addEventListener('visibilitychange', hide)
    const page: Page = {
      actorId,
      reserve() {
        if (active.current || document.hidden || !sameActor(actorId)) {
          return
        }
        const draft = readDraft()
        const view = { tabId, viewVersion: ++version.current, draftRevision: revision.current }
        const ready = () =>
          !signal.aborted &&
          !document.hidden &&
          sameActor(actorId) &&
          pages.current(pathname) === page &&
          version.current === view.viewVersion &&
          revision.current === view.draftRevision &&
          readDraft() === draft
        async function apply(run: Run) {
          const task = { ...view, pathname: run.pathname, runId: run.runId }
          try {
            const prefill = ready() && (await prepare(run.fields, signal))
            if (prefill && ready() && Date.parse(run.expiresAt) > Date.now() && prefill()) {
              active.current = { actorId, task }
              setStoredValue(key(actorId, pathname), JSON.stringify(task), 'sessionStorage')
              return
            }
          } catch (error) {
            if (!signal.aborted) {
              applyServerError(error)
            }
          }
          void report(actorId, task, { type: 'blocked' })
        }
        return { view, accept: (run) => void apply(run) }
      },
    }
    const unregister = pages.register(pathname, page)
    return () => {
      unregister()
      controller.abort()
      document.removeEventListener('visibilitychange', hide)
    }
  }, [allowed, actor?.id, tabId, pathname, href, options.blocked])

  useLayoutEffect(() => {
    if (!allowed) {
      return
    }
    const actorId = actor.id
    const storage = key(actorId, pathname)
    let mounted = true
    function restore() {
      if (!mounted || active.current || !navigator.onLine || document.hidden) {
        return
      }
      const raw = getStoredValue(storage, 'sessionStorage')
      if (raw) {
        try {
          const task = FinishFormRunInputSchema.omit({ receipt: true }).parse(JSON.parse(raw))
          if (task.pathname === pathname) {
            void report(actorId, task, { type: 'resume' })
          }
        } catch {
          removeStoredValue(storage, 'sessionStorage')
        }
      }
    }
    queueMicrotask(restore)
    window.addEventListener('online', restore)
    return () => {
      mounted = false
      window.removeEventListener('online', restore)
    }
  }, [actor?.id, allowed, pathname])

  function finish(saved?: SavedForm) {
    const pending = active.current
    active.current = null
    if (pending) {
      void report(
        pending.actorId,
        pending.task,
        saved
          ? { type: 'saved', id: saved.id, updatedAt: saved.updatedAt, values: saved.values }
          : { type: 'cancelled' },
      )
    }
  }
  return { finish }
}

export function getAiCreateForm(pathname: string): AiCreateForm | undefined {
  const forms: Readonly<Record<string, { permission: string; input: readonly string[] }>> =
    AI_CRUD_FORMS
  const pages: Readonly<Record<string, string>> = AI_PAGE_PERMISSIONS
  if (Object.hasOwn(forms, pathname) && Object.hasOwn(pages, pathname)) {
    const { permission, input } = forms[pathname]
    return { required: [pages[pathname], permission], input }
  }
}
