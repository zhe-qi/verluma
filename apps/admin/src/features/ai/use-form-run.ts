import { documentReadPermissions, StepEvidence } from '@/app/modules/context-engine.gen'
import { normalizeTabKey } from '@/app/routing/route-tabs'
import { canUseOptionalAction } from '@/components/can'
import type { AiCreateForm, AiFormPage, SavedForm } from '@/config/ai-form'
import { applyServerError } from '@/lib/error-handler'
import { invalidateNoticeQueries } from '@/lib/notice-query'
import { orpcClient } from '@/lib/orpc'
import { getStoredValue, removeStoredValue, setStoredValue } from '@/lib/storage'
import { m } from '@/paraglide/messages.js'
import { useAiAssistantStore } from '@/stores/ai-assistant-store'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useQueryClient } from '@tanstack/react-query'
import { useLocation } from '@tanstack/react-router'
import { createElement, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import type { z } from 'zod'

import {
  AiFormRunSchema,
  FinishFormRunInputSchema,
  type CreateNoticeInput,
  type FormRunResultSchema,
} from '@verluma/contract'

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
type Result = z.infer<typeof FormRunResultSchema>['result']
type PendingForm = { actorId: string; task: Pointer }
type Tracking = PendingForm & { checking: boolean; checked: boolean }
const reporting = new Map<string, Promise<Result | undefined>>()

function pendingRegistration(result: Result) {
  return result === 'waiting' || result === 'submitting' || result === 'unverified'
}

function key(actorId: string, pathname: string) {
  return 'ai.form.pending.' + JSON.stringify([actorId, pathname])
}

function sameActor(actorId: string) {
  return !isSigningOut() && useAuthStore.getState().auth.user?.id === actorId
}

function canSubmitNotice(actorId: string) {
  const user = useAuthStore.getState().auth.user
  return (
    sameActor(actorId) &&
    !!user &&
    !user.mustChangePassword &&
    !document.hidden &&
    normalizeTabKey(window.location.pathname) === '/system/notices' &&
    ['ai:use', 'notice:read', 'notice:write'].every((action) => canUseOptionalAction(user, action))
  )
}

function report(actorId: string, task: Pointer, receipt: Receipt) {
  const existing = reporting.get(task.runId)
  if (existing) {
    return existing
  }
  const request = sendReceipt(actorId, task, receipt).finally(() => reporting.delete(task.runId))
  reporting.set(task.runId, request)
  return request
}

async function sendReceipt(actorId: string, task: Pointer, receipt: Receipt) {
  if (!sameActor(actorId)) {
    return
  }
  const storage = key(actorId, task.pathname)
  try {
    const { result } = await orpcClient.ai.finishFormRun(
      { ...task, receipt },
      { signal: AbortSignal.timeout(10000) },
    )
    if (!sameActor(actorId)) {
      return
    }
    const unresolved = task.operationId && pendingRegistration(result)
    if (!unresolved && getStoredValue(storage, 'sessionStorage') === JSON.stringify(task)) {
      removeStoredValue(storage, 'sessionStorage')
    }
    if (normalizeTabKey(window.location.pathname) === task.pathname) {
      if (result === 'verified') {
        toast.success(m.ai_form_verified())
      } else if (result === 'notSubmitted') {
        toast.info(m.notices_receipt_not_submitted())
      } else if (task.operationId && result === 'waiting') {
        toast.warning(m.notices_receipt_waiting())
      } else if (result === 'closed') {
        toast.info(m.ai_receipt_closed())
      } else if (result === 'blocked') {
        toast.info(m.ai_form_blocked())
      } else if (result !== 'cancelled') {
        toast.warning(m.ai_form_unverified())
      }
    }
    return result
  } catch (error) {
    if (sameActor(actorId)) {
      applyServerError(error)
    }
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
  const [review, setReview] = useState<{ run: Run; answer: (yes: boolean) => void }>()
  const canReview = !!actor && documentReadPermissions.some((p) => canUseOptionalAction(actor, p))
  const active = useRef<
    (PendingForm & { submitted?: boolean; confirmedReference?: true; expiresAt: string }) | null
  >(null)
  const [tracking, setTracking] = useState<Tracking>()
  const queryClient = useQueryClient()
  const tracked =
    actor?.id === tracking?.actorId && pathname === tracking?.task.pathname ? tracking : undefined
  const noticePage = pathname === '/system/notices'
  const pendingNotice = noticePage && !!tracked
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
      pendingNotice ||
      normalizeTabKey(window.location.pathname) !== pathname
    ) {
      return
    }
    const actorId = actor.id
    const controller = new AbortController()
    const { signal } = controller
    let reply: ((yes: boolean) => void) | undefined
    const hide = () => {
      version.current++
      reply?.(false)
    }
    document.addEventListener('visibilitychange', hide)
    const page: Page = {
      actorId,
      reserve() {
        if (
          active.current ||
          reply ||
          document.hidden ||
          !sameActor(actorId) ||
          (noticePage && getStoredValue(key(actorId, pathname), 'sessionStorage'))
        ) {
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
          const task = {
            ...view,
            pathname: run.pathname,
            runId: run.runId,
            operationId: run.operationId,
          }
          try {
            if (run.transientReferences) {
              if (!noticePage || !run.operationId || !canReview || !ready()) {
                void report(actorId, task, { type: 'blocked' })
                return
              }
              const { promise, resolve } = Promise.withResolvers<boolean>()
              reply = resolve
              setReview({ run, answer: resolve })
              const timer = window.setTimeout(
                () => resolve(false),
                Math.max(0, Date.parse(run.expiresAt) - Date.now()),
              )
              const confirmed = await promise
              clearTimeout(timer)
              reply = undefined
              setReview((current) => (current?.run === run ? undefined : current))
              if (!confirmed) {
                void report(actorId, task, { type: 'cancelled' })
                return
              }
            }
            const prefill = ready() && (await prepare(run.fields, signal))
            if (prefill && ready() && Date.parse(run.expiresAt) > Date.now() && prefill()) {
              active.current = {
                actorId,
                task,
                expiresAt: run.expiresAt,
                ...(run.transientReferences && { confirmedReference: true as const }),
              }
              if (!task.operationId) {
                setStoredValue(key(actorId, pathname), JSON.stringify(task), 'sessionStorage')
              }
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
      reply?.(false)
      controller.abort()
      document.removeEventListener('visibilitychange', hide)
    }
  }, [
    allowed,
    actor?.id,
    tabId,
    pathname,
    href,
    options.blocked,
    noticePage,
    pendingNotice,
    canReview,
  ])

  async function check(pending: PendingForm, receipt: Receipt) {
    const { task, actorId } = pending
    if (!sameActor(actorId)) {
      return
    }
    if (task.operationId) {
      setTracking({ actorId, task, checking: true, checked: false })
    }
    const result = await report(actorId, task, receipt)
    if (!task.operationId || !sameActor(actorId)) {
      return
    }
    if (result === 'verified' && receipt.type !== 'saved') {
      invalidateNoticeQueries(queryClient)
    }
    setTracking((current) => {
      if (current?.task.runId !== task.runId) {
        return current
      }
      return !result || pendingRegistration(result)
        ? { actorId, task, checking: false, checked: result === 'unverified' }
        : undefined
    })
  }
  const recover = useEffectEvent((pending: PendingForm) => {
    void check(pending, { type: 'resume' })
  })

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
            recover({ actorId, task })
          }
        } catch {
          removeStoredValue(storage, 'sessionStorage')
        }
      }
    }
    queueMicrotask(restore)
    window.addEventListener('online', restore)
    if (noticePage) {
      window.addEventListener('pageshow', restore)
      document.addEventListener('visibilitychange', restore)
    }
    return () => {
      mounted = false
      window.removeEventListener('online', restore)
      window.removeEventListener('pageshow', restore)
      document.removeEventListener('visibilitychange', restore)
    }
  }, [actor?.id, allowed, pathname, noticePage])

  async function begin(values: CreateNoticeInput) {
    const pending = active.current
    if (
      !pending ||
      pending.submitted ||
      (pending.confirmedReference && !canReview) ||
      !allowed ||
      !canSubmitNotice(pending.actorId) ||
      !noticePage ||
      values.publishNow ||
      Date.parse(pending.expiresAt) <= Date.now()
    ) {
      throw new Error(m.ai_form_blocked())
    }
    const { actorId, task } = pending
    const storage = key(actorId, pathname)
    const pointer = JSON.stringify(task)
    setStoredValue(storage, pointer, 'sessionStorage')
    if (getStoredValue(storage, 'sessionStorage') !== pointer) {
      throw new Error(m.ai_receipt_storage())
    }
    pending.submitted = true
    setTracking({ actorId, task, checking: false, checked: false })
    const { operationId, runId } = task
    if (!operationId) {
      // 旧版交接缺少服务端操作号，禁止把同标题草稿自动认作本次保存。
      return { operationId: crypto.randomUUID() }
    }
    const result = await orpcClient.ai.finishFormRun(
      {
        ...task,
        receipt: {
          type: 'submitting',
          operationId,
          values,
          ...(pending.confirmedReference && { confirmedReference: pending.confirmedReference }),
        },
      },
      { signal: AbortSignal.timeout(10000) },
    )
    if (result.result === 'blocked' && active.current === pending) {
      if (getStoredValue(storage, 'sessionStorage') === pointer) {
        removeStoredValue(storage, 'sessionStorage')
      }
      setTracking(undefined)
      throw new Error(m.ai_reference_changed())
    }
    if (
      result.result !== 'submitting' ||
      active.current !== pending ||
      !canSubmitNotice(actorId) ||
      Date.parse(pending.expiresAt) <= Date.now() ||
      getStoredValue(storage, 'sessionStorage') !== pointer
    ) {
      throw new Error(m.ai_form_blocked())
    }
    return { operationId, runId }
  }

  function finish(saved?: SavedForm) {
    const pending = active.current
    active.current = null
    if (!pending) {
      return
    }
    if (!pending.task.operationId && pending.submitted) {
      setTracking(undefined)
      if (!saved) {
        toast.warning(m.notices_receipt_legacy())
        void report(pending.actorId, pending.task, { type: 'resume' })
        return
      }
    }
    if (saved) {
      void check(pending, {
        type: 'saved',
        id: saved.id,
        updatedAt: saved.updatedAt,
        values: saved.values,
      })
    } else if (!pending.submitted) {
      void report(pending.actorId, pending.task, { type: 'cancelled' })
    }
  }
  return {
    finish,
    notice: {
      review:
        allowed && canReview && review?.run.transientReferences
          ? {
              evidence: createElement(StepEvidence, {
                key: review.run.runId,
                refId: review.run.transientReferences[0]!,
                refs: review.run.transientReferences,
                readLabel: m.dicts_reference_read(),
                onRead: () => review.answer(true),
              }),
              cancel: () => review.answer(false),
            }
          : undefined,
      begin,
      pending: pendingNotice,
      checking: !!tracked?.checking,
      checked: !!tracked?.checked,
      check() {
        if (allowed && tracked && !tracked.checking) {
          void check(tracked, { type: 'resume' })
        }
      },
      close() {
        if (allowed && tracked?.checked && !tracked.checking && tracked.task.operationId) {
          void check(tracked, {
            type: 'closeUnverified',
            operationId: tracked.task.operationId,
            checked: true,
          })
        }
      },
    },
  }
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
