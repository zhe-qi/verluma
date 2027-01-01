import { documentReadPermissions, StepEvidence } from '@/app/modules/context-engine.gen'
import { normalizeTabKey } from '@/app/routing/route-tabs'
import { Can, evaluateUserPermission } from '@/components/can'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import type { DictRunPage } from '@/features/system/dicts/dict-run-page'
import { applyServerError, extractServerError } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { isSigningOut, useAuthStore } from '@/stores/auth-store'
import { useLocation } from '@tanstack/react-router'
import { LoaderCircle, Sparkles } from 'lucide-react'
import { useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { toast } from 'sonner'

import {
  AiRunSchema,
  ContinueAiRunInputSchema,
  type AiRun,
  type ContinueAiRunInput,
  type CreateDictTypeInput,
} from '@verluma/contract'

import {
  canUseDictRun,
  continueInput,
  hasUnresolvedSave,
  registerDictRunPage,
  previousDictRun,
  rememberDictRun,
  releaseDictRun,
  type DictChatRun,
} from './dict-run-bridge'

type Receipt = ContinueAiRunInput['receipt']
type Phase = 'idle' | 'prompt' | 'checking' | 'clarify' | 'manual' | 'change' | 'reference'

interface PendingRun {
  readonly controller: AbortController
  readonly actorId: string
  waiting?: AiRun
  ready?: Promise<AiRun>
  advance?: (run: AiRun, receipt: Receipt) => Promise<AiRun>
  registered?: boolean
  recovering?: boolean
  blocked: boolean
  submitting?: boolean
  operationId?: string
  draftCode?: string
  draft?: AiRun
  clarify?: (answer: Receipt) => void
  reference?: (answer: Receipt) => void
  save?: (answer: Receipt) => void
}

function ReferenceReview({
  run,
  answer,
}: {
  readonly run: AiRun
  readonly answer: (receipt: Receipt) => void
}) {
  const { action, transientReference } = run
  if (action.type !== 'reference') {
    return null
  }
  const remaining = run.progress?.remainingReferences ?? 0
  const required = run.progress?.referenceRequired
  const canInspect = remaining > 1
  const canReview = action.status === 'evidence' && !!transientReference && remaining > 0
  return (
    <section className="max-h-[min(68dvh,var(--available-height))] space-y-3 overflow-auto text-sm wrap-anywhere">
      <p className="font-medium">{m.dicts_reference_goal({ code: action.code })}</p>
      {action.status === 'waive' && !required ? (
        <>
          <p role="alert">{m.dicts_reference_warn()}</p>
          <Button type="button" onClick={() => answer({ type: 'confirmWaiver' })}>
            {m.dicts_reference_proceed()}
          </Button>
        </>
      ) : (
        <>
          {canReview ? (
            <>
              <p className="text-muted-foreground text-xs">{m.dicts_reference_hint()}</p>
              <StepEvidence
                refId={transientReference}
                refs={run.transientReferences}
                readLabel={m.dicts_reference_read()}
                onRead={() => answer({ type: 'confirmReference' })}
              />
            </>
          ) : (
            <p role="status">
              {!canInspect
                ? m.dicts_reference_budget()
                : action.status === 'stale'
                  ? m.dicts_reference_changed()
                  : action.status === 'refuted'
                    ? m.ai_reference_refuted()
                    : action.status === 'conflict'
                      ? m.dicts_reference_conflict()
                      : action.status === 'unavailable'
                        ? m.dicts_reference_unavailable()
                        : m.dicts_reference_gap()}
            </p>
          )}
          {required ? (
            <p className="text-muted-foreground text-xs">{m.dicts_reference_required()}</p>
          ) : (
            <Button
              type="button"
              variant="outline"
              onClick={() => answer({ type: 'waiveReference' })}
            >
              {m.dicts_reference_waive()}
            </Button>
          )}
        </>
      )}
      <div className="flex flex-wrap gap-2">
        {canInspect && (
          <Button
            type="button"
            variant="outline"
            onClick={() => answer({ type: 'inspectReference' })}
          >
            {m.dicts_reference_check()}
          </Button>
        )}
        <Button type="button" variant="ghost" onClick={() => answer({ type: 'cancelled' })}>
          {m.dicts_assist_stop()}
        </Button>
      </div>
    </section>
  )
}

function reportResult(action: AiRun['action']) {
  if (action.type !== 'done') {
    throw new Error(m.dicts_assist_stale())
  }
  const { code } = action
  switch (action.result) {
    case 'opened':
    case 'cancelled':
      return
    case 'closed':
      toast.info(m.ai_receipt_closed())
      return
    case 'exhausted':
      toast.warning(m.dicts_assist_exhausted())
      return
    case 'found':
      if (!code) {
        throw new Error(m.dicts_assist_stale())
      }
      toast.info(m.dicts_assist_found({ code }))
      return
    case 'verified':
    case 'notFound':
      if (!code) {
        throw new Error(m.dicts_assist_stale())
      }
      if (action.result === 'verified') {
        toast.success(m.dicts_assist_verified({ code }))
      } else {
        toast.info(m.dicts_assist_missing({ code }))
      }
      return
    case 'unverified':
      toast.warning(m.dicts_assist_unverified())
      return
    case 'blocked':
      toast.info(m.dicts_draft_busy())
      break
  }
}

function rememberPending(pending: PendingRun, cursor: AiRun) {
  const { actorId, operationId } = pending
  const run =
    operationId && cursor.progress && !cursor.progress.operationId
      ? { ...cursor, progress: { ...cursor.progress, operationId } }
      : cursor
  rememberDictRun(actorId, run, true)
  const stored = previousDictRun(actorId, true)
  if (
    !stored ||
    stored.runId !== cursor.runId ||
    stored.callId !== cursor.callId ||
    stored.receipt.type !== 'resume' ||
    stored.receipt.operationId !== operationId
  ) {
    throw new Error(m.ai_receipt_storage())
  }
}

export function useDictRun({ blocked, onOpen, onDraft }: DictRunPage) {
  const user = useAuthStore((state) => state.auth.user)
  const href = useLocation({ select: (location) => location.href })
  const canRead = canUseDictRun(user)
  const canDraft = canRead && evaluateUserPermission(user, 'dict:write')
  const canReview = documentReadPermissions.some((permission) =>
    evaluateUserPermission(user, permission),
  )
  const [clarification, setClarification] =
    useState<Extract<AiRun['action'], { type: 'clarify' }>>()
  const [phase, setPhase] = useState<Phase>('idle')
  const [reference, setReference] = useState<AiRun>()
  const [referenceBlocked, setReferenceBlocked] = useState(false)
  const [lockCode, setLockCode] = useState(false)
  const [review, setReview] = useState<{ actorId: string; run: AiRun }>()
  const [unconfirmed, setUnconfirmed] = useState<string>()
  const [expired, setExpired] = useState(false)
  const [ending, setEnding] = useState<string>()
  // 弹窗与原操作绑定至关闭。隐藏或收到迟到回包都不能把它退回普通新增。
  const boundDraft = useRef<PendingRun | null>(null)
  const task = canDraft && review?.actorId === user?.id ? review?.run : undefined
  const active = useRef<PendingRun | null>(null)
  const tabId = useRef('')
  const revision = useRef(0)

  function stop(preserve = false) {
    const pending = active.current
    active.current = null
    pending?.controller.abort()
    pending?.clarify?.({ type: 'cancelled' })
    pending?.reference?.({ type: 'cancelled' })
    pending?.save?.({ type: 'cancelled' })
    const keep =
      preserve ||
      pending?.submitting ||
      pending?.recovering ||
      (pending?.waiting && hasUnresolvedSave(pending.waiting)) ||
      (pending?.draft && hasUnresolvedSave(pending.draft))
    if (pending?.submitting) {
      setUnconfirmed(pending.draftCode)
    }
    if (pending && !keep) {
      rememberDictRun(pending.actorId)
    }
    if (pending?.waiting && !keep) {
      if (
        pending.waiting.action.type === 'awaitSave' &&
        pending.waiting.progress?.confirmSave &&
        pending.operationId &&
        pending.actorId === useAuthStore.getState().auth.user?.id &&
        !isSigningOut()
      ) {
        void orpcClient.ai
          .continueRun(
            continueInput(pending.waiting, {
              type: 'discardDraft',
              operationId: pending.operationId,
            }),
            { signal: AbortSignal.timeout(3000) },
          )
          .catch((error: unknown) => applyServerError(error))
      } else {
        releaseDictRun(pending.waiting, pending.actorId, 'cancelled')
      }
    }
    revision.current++
    setLockCode(!!boundDraft.current)
    setReference(undefined)
    setPhase('idle')
  }

  useLayoutEffect(() => {
    if (!review) {
      return
    }
    if (review.actorId !== user?.id || !canDraft) {
      setReview(undefined)
      return
    }
    const remaining = Date.parse(review.run.expiresAt) - Date.now()
    setExpired(remaining <= 0)
    const timer = window.setTimeout(
      () => {
        setExpired(true)
        setPhase((current) => (current === 'change' ? 'idle' : current))
      },
      Math.max(0, remaining),
    )
    return () => window.clearTimeout(timer)
  }, [review, user?.id, canDraft])

  // Activity 隐藏、切换账号或筛选条件时，旧请求不能再操作当前页面。
  useLayoutEffect(() => {
    const leave = () => stop(true)
    const hide = () => {
      if (document.hidden) {
        stop()
      }
    }
    window.addEventListener('pagehide', leave)
    document.addEventListener('visibilitychange', hide)
    return () => {
      window.removeEventListener('pagehide', leave)
      document.removeEventListener('visibilitychange', hide)
      stop()
    }
  }, [user?.id, canRead, canDraft, canReview, href])

  useLayoutEffect(() => {
    // 用户在查询期间主动打开的表单即使已关闭，迟到的指令也不能重新接管。
    if (blocked && active.current) {
      active.current.blocked = true
    }
  }, [blocked])

  function nextView() {
    tabId.current ||= crypto.randomUUID()
    return { tabId: tabId.current, viewVersion: ++revision.current }
  }

  const receive = useEffectEvent((input: DictChatRun) => {
    if (input.view.viewVersion === revision.current && !active.current && !blocked) {
      void start(input)
    } else if (user) {
      releaseDictRun(input.run, user.id, 'blocked')
    }
  })

  const prompting = phase === 'prompt' || phase === 'change' || !!task || !!unconfirmed
  useLayoutEffect(() => {
    if (
      !canRead ||
      !user ||
      blocked ||
      prompting ||
      normalizeTabKey(window.location.pathname) !== '/system/dicts'
    ) {
      return
    }
    return registerDictRunPage({
      actorId: user.id,
      reserve: () => (active.current ? undefined : nextView()),
      accept: (input) => receive(input),
    })
  }, [blocked, prompting, canRead, canDraft, user?.id, href])

  const restore = useEffectEvent((reconnect: boolean) => {
    if (
      !user ||
      !canRead ||
      active.current ||
      document.hidden ||
      normalizeTabKey(window.location.pathname) !== '/system/dicts'
    ) {
      return
    }
    const resume = previousDictRun(user.id, reconnect)
    if (!resume) {
      return
    }
    const submitting = resume.receipt.type === 'resume' && !!resume.receipt.operationId
    if ((blocked || phase !== 'idle') && !submitting) {
      return
    }
    tabId.current = resume.tabId
    revision.current = resume.viewVersion
    void start({ resume, view: resume })
  })
  useLayoutEffect(() => {
    let mounted = true
    const reconnect = () => restore(true)
    window.addEventListener('online', reconnect)
    window.addEventListener('pageshow', reconnect)
    document.addEventListener('visibilitychange', reconnect)
    queueMicrotask(() => {
      if (mounted) {
        restore(false)
      }
    })
    return () => {
      mounted = false
      window.removeEventListener('online', reconnect)
      window.removeEventListener('pageshow', reconnect)
      document.removeEventListener('visibilitychange', reconnect)
    }
  }, [user?.id, canRead])

  async function start(
    input: string | DictChatRun | { resume: ContinueAiRunInput; view: ContinueAiRunInput },
    requireReference = false,
  ) {
    const recovering = typeof input !== 'string' && 'resume' in input
    const checkingSave =
      recovering && input.resume.receipt.type === 'resume' && !!input.resume.receipt.operationId
    if (
      !input ||
      active.current ||
      (blocked && !checkingSave) ||
      !user ||
      !canRead ||
      document.hidden ||
      isSigningOut()
    ) {
      return
    }
    const pending: PendingRun = {
      controller: new AbortController(),
      actorId: user.id,
      blocked,
      recovering,
    }
    const { signal } = pending.controller
    let expiry: number | undefined
    if (typeof input === 'string' || !('resume' in input)) {
      rememberDictRun(pending.actorId)
    }
    active.current = pending
    setPhase('checking')
    try {
      const view = typeof input === 'string' ? nextView() : input.view
      let handedOff = typeof input === 'string' || 'resume' in input
      function takeOver() {
        if (!handedOff && typeof input !== 'string' && 'takeOver' in input) {
          handedOff = input.takeOver()
        }
        return handedOff
      }

      function check(response: AiRun, previous?: AiRun) {
        signal.throwIfAborted()
        const run = AiRunSchema.safeParse(response).data
        const actor = useAuthStore.getState().auth.user
        if (
          !run ||
          document.hidden ||
          isSigningOut() ||
          actor?.id !== pending.actorId ||
          !canUseDictRun(actor) ||
          normalizeTabKey(window.location.pathname) !== '/system/dicts' ||
          run.tabId !== view.tabId ||
          run.viewVersion !== view.viewVersion ||
          (previous &&
            (run.runId !== previous.runId ||
              run.version !== previous.version + 1 ||
              run.callId === previous.callId)) ||
          (run.action.type !== 'done' && Date.parse(run.expiresAt) <= Date.now())
        ) {
          throw new Error(m.dicts_assist_stale())
        }
        pending.waiting = run.action.type === 'done' ? undefined : run
        if (pending.submitting && pending.waiting && pending.operationId) {
          rememberPending(pending, run)
        } else {
          rememberDictRun(pending.actorId, run, pending.submitting && !!pending.waiting)
        }
        if (run.action.type === 'done') {
          setReview(hasUnresolvedSave(run) ? { actorId: pending.actorId, run } : undefined)
          setUnconfirmed(undefined)
        }
        if (pending.waiting && expiry === undefined) {
          expiry = window.setTimeout(
            () => {
              if (active.current === pending) {
                stop()
                toast.warning(m.dicts_assist_stale())
              }
            },
            Math.max(0, Date.parse(run.expiresAt) - Date.now()),
          )
        }
        return run
      }

      async function advance(run: AiRun, receipt: Receipt) {
        check(run)
        pending.waiting = undefined
        const next = await orpcClient.ai.continueRun(continueInput(run, receipt), { signal })
        return check(next, run)
      }

      const first =
        typeof input === 'string'
          ? await orpcClient.ai.startRun(
              {
                intent: input,
                ...view,
                ...(requireReference && { requireReference: true as const }),
              },
              { signal },
            )
          : 'resume' in input
            ? await orpcClient.ai.continueRun(input.resume, { signal })
            : input.run
      if (typeof input !== 'string' && 'resume' in input) {
        const cursor = input.resume
        const restoring = cursor.receipt.type === 'resume'
        const current =
          restoring &&
          first.action.type === 'done' &&
          hasUnresolvedSave(first) &&
          first.version === cursor.version &&
          first.callId === cursor.callId
        if (
          first.runId !== cursor.runId ||
          (!current &&
            (first.version <= cursor.version ||
              first.version > cursor.version + (restoring ? 2 : 1) ||
              first.callId === cursor.callId)) ||
          (restoring &&
            first.action.type !== 'done' &&
            first.action.type !== 'clarify' &&
            first.action.type !== 'reference')
        ) {
          throw new Error(m.dicts_assist_stale())
        }
      }
      let run = check(first)
      // 恢复已交回页面，停止时应取消当前澄清或资料核对。未明保存仍保留原操作查账。
      if (!checkingSave && !hasUnresolvedSave(run)) {
        pending.recovering = false
      }
      if (run.action.type === 'clarify' && !pending.blocked && takeOver()) {
        const answer = Promise.withResolvers<Receipt>()
        pending.clarify = answer.resolve
        setClarification(run.action)
        setPhase('clarify')
        const receipt = await answer.promise
        pending.clarify = undefined
        signal.throwIfAborted()
        setPhase('checking')
        run = await advance(run, receipt)
      }

      async function reviewSource(current: AiRun): Promise<AiRun> {
        if (current.action.type !== 'reference' || pending.blocked || !takeOver()) {
          return current
        }
        if (
          current.action.status === 'pending' &&
          (current.progress?.remainingReferences ?? 0) > 1
        ) {
          return reviewSource(await advance(current, { type: 'inspectReference' }))
        }
        const answer = Promise.withResolvers<Receipt>()
        pending.reference = answer.resolve
        setReference(current)
        setPhase('reference')
        const receipt = await answer.promise
        pending.reference = undefined
        setReference(undefined)
        signal.throwIfAborted()
        setPhase('checking')
        return reviewSource(await advance(current, receipt))
      }
      run = await reviewSource(run)
      const { action } = run
      if (action.type === 'done') {
        if (
          typeof input !== 'string' &&
          'resume' in input &&
          (input.resume.receipt.type === 'reconcile' ||
            input.resume.receipt.type === 'closeUnverified')
        ) {
          const { attemptId } = input.resume.receipt
          const attempt = run.progress?.saves.find((item) => item.attemptId === attemptId)
          if (attempt?.status === 'verified') {
            toast.success(m.dicts_assist_verified({ code: attempt.code }))
          } else if (attempt?.status === 'closed') {
            toast.info(m.ai_receipt_closed())
          } else if (action.result === 'found' && action.code === attempt?.code) {
            reportResult(action)
          } else {
            toast.warning(m.dicts_assist_check_empty())
          }
        } else if (hasUnresolvedSave(run) && action.result !== 'found') {
          toast.warning(m.dicts_assist_unknown())
        } else {
          reportResult(action)
        }
        return
      }
      if (action.type === 'open' && !pending.blocked) {
        const dict = await orpcClient.dicts.getById({ id: action.id }, { signal })
        check(run)
        if (
          active.current.blocked ||
          dict.id !== action.id ||
          dict.code !== action.code ||
          !takeOver()
        ) {
          reportResult((await advance(run, { type: 'blocked' })).action)
          return
        }
        flushSync(() => onOpen(dict))
        reportResult((await advance(run, { type: 'opened', id: dict.id })).action)
        return
      }
      if (
        pending.blocked ||
        action.type !== 'draft' ||
        !canDraft ||
        !evaluateUserPermission(useAuthStore.getState().auth.user, 'dict:write') ||
        !takeOver()
      ) {
        reportResult((await advance(run, { type: 'blocked' })).action)
        return
      }

      // 保存或放弃可能早于预填回执。只绑定这一次弹窗的决定，保存失败时继续等用户修正。
      const applied = flushSync(() => onDraft({ code: action.code, name: action.name }))
      if (!applied) {
        reportResult((await advance(run, { type: 'blocked' })).action)
        return
      }
      const decision = Promise.withResolvers<Receipt>()
      pending.save = decision.resolve
      pending.operationId = run.progress?.operationId
      pending.draft = run
      pending.draftCode = action.code
      pending.advance = advance
      if (pending.operationId) {
        boundDraft.current = pending
      }
      setLockCode(!!pending.operationId)
      setPhase('manual')
      toast.info(m.dicts_assist_drafted({ code: action.code }))
      pending.ready = advance(run, { type: 'drafted', operationId: pending.operationId })
      const waiting = await pending.ready
      if (waiting.action.type !== 'awaitSave' || waiting.action.code !== action.code) {
        reportResult(waiting.action)
        return
      }
      const receipt = await decision.promise
      signal.throwIfAborted()
      const outcome = await advance(pending.waiting ?? waiting, receipt)
      if (
        hasUnresolvedSave(outcome) &&
        !(outcome.action.type === 'done' && outcome.action.result === 'found')
      ) {
        toast.warning(m.dicts_assist_unknown())
      } else {
        reportResult(outcome.action)
      }
    } catch (error) {
      if (!signal.aborted) {
        if (pending.submitting || pending.recovering) {
          setUnconfirmed(pending.draftCode ?? '*')
        }
        applyServerError(error)
      }
    } finally {
      clearTimeout(expiry)
      if (active.current === pending) {
        active.current = null
        setLockCode(!!boundDraft.current)
        setPhase('idle')
      }
    }
  }

  function finishDraft(id?: string) {
    const pending = active.current
    boundDraft.current = null
    setLockCode(false)
    setReferenceBlocked(false)
    if (pending?.save) {
      pending.save(
        id
          ? { type: 'saved', id }
          : pending.submitting
            ? { type: 'saveUnknown' }
            : pending.operationId && pending.draft?.progress?.confirmSave
              ? { type: 'discardDraft', operationId: pending.operationId }
              : { type: 'cancelled' },
      )
      pending.save = undefined
      setPhase('checking')
    }
  }

  // 仅用户按下保存后登记最终请求。登记和业务新增之间始终持有可恢复的原操作定位。
  async function beginSave(code: string, values: CreateDictTypeInput) {
    if (
      unconfirmed === code ||
      unconfirmed === '*' ||
      task?.progress?.saves.some((item) => item.status === 'unknown' && item.code === code)
    ) {
      throw new Error(m.dicts_assist_unknown())
    }
    const pending = active.current
    if (boundDraft.current && (boundDraft.current !== pending || !pending.save)) {
      throw new Error(m.dicts_assist_stale())
    }
    if (!pending?.save) {
      return
    }
    const { operationId, draft, actorId, ready, advance } = pending
    if (
      pending.submitting ||
      (operationId && pending.draftCode !== code) ||
      !draft ||
      document.hidden ||
      isSigningOut() ||
      actorId !== useAuthStore.getState().auth.user?.id
    ) {
      throw new Error(m.dicts_assist_stale())
    }
    if (operationId) {
      rememberPending(pending, pending.waiting ?? draft)
    }
    pending.submitting = true
    if (!operationId || !draft.progress?.confirmSave) {
      return operationId ? { operationId } : undefined
    }
    const waiting = await ready
    if (
      !waiting ||
      waiting.action.type !== 'awaitSave' ||
      waiting.action.code !== code ||
      !advance ||
      waiting.progress?.operationId !== operationId ||
      active.current !== pending ||
      boundDraft.current !== pending
    ) {
      throw new Error(m.dicts_assist_stale())
    }
    const registered = await advance(waiting, { type: 'submitting', operationId, values })
    if (active.current !== pending || boundDraft.current !== pending) {
      throw new Error(m.dicts_assist_stale())
    }
    if (
      registered.action.type === 'reference' &&
      registered.action.code === code &&
      registered.progress &&
      !registered.progress.saves.some((save) => save.attemptId === waiting.callId)
    ) {
      // 服务端明确未登记。结束本次交接，保留旧目标未明收据，直到关闭弹窗仍禁止普通新增。
      pending.submitting = false
      rememberDictRun(actorId, registered)
      pending.save({ type: 'cancelled' })
      pending.save = undefined
      setReferenceBlocked(true)
      throw new Error(m.dicts_reference_not_submitted())
    }
    if (
      registered.action.type !== 'awaitSave' ||
      registered.action.code !== code ||
      registered.progress?.operationId !== operationId ||
      !registered.progress.saves.some(
        (save) =>
          save.attemptId === waiting.callId && save.status === 'unknown' && save.code === code,
      )
    ) {
      throw new Error(m.dicts_assist_stale())
    }
    pending.registered = true
    return { operationId, runId: registered.runId }
  }

  function failSave(error: unknown) {
    const pending = active.current
    if (!pending?.save || !pending.submitting) {
      return
    }
    const { code, status } = extractServerError(error)
    if (
      !pending.operationId ||
      (!pending.draft?.progress?.confirmSave &&
        status &&
        status < 500 &&
        status !== 408 &&
        code !== 'IDEMPOTENCY_IN_FLIGHT')
    ) {
      pending.submitting = false
      return
    }
    setUnconfirmed(pending.draftCode)
    if (pending.draft?.progress?.confirmSave && !pending.registered) {
      // 登记回包本身丢失时游标可能已前进，不能用旧游标报告另一条决定。
      stop(true)
      return
    }
    pending.save({ type: 'saveUnknown' })
    pending.save = undefined
    setPhase('checking')
  }

  function continueTask(run: AiRun, receipt: Receipt) {
    const resume = continueInput(run, receipt)
    void start({ resume, view: resume })
  }

  function submit(data: FormData) {
    if (phase === 'prompt' && !task) {
      const intent = data.get('intent')
      if (typeof intent === 'string') {
        void start(intent.trim(), canReview && data.has('requireReference'))
      }
      return
    }
    const receipt = ContinueAiRunInputSchema.shape.receipt.safeParse({
      ...(phase === 'change' ? { type: 'changeGoal', prefill: canDraft } : { type: 'clarified' }),
      code: data.get('code'),
      name: data.get('name'),
    })
    if (!receipt.success) {
      toast.error(m.dicts_assist_invalid())
      return
    }
    if (phase === 'change' && task) {
      continueTask(task, receipt.data)
    } else {
      active.current?.clarify?.(receipt.data)
    }
  }

  const control = !canRead ? null : phase === 'checking' ? (
    <Button type="button" variant="outline" size="lg" onClick={() => stop()}>
      <LoaderCircle className="motion-safe:animate-spin" />
      {m.dicts_assist_stop()}
    </Button>
  ) : unconfirmed && !task && user ? (
    <Button
      type="button"
      variant="outline"
      size="lg"
      disabled={blocked}
      onClick={() => {
        const resume = previousDictRun(user.id, true)
        if (resume) {
          void start({ resume, view: resume })
        } else {
          setUnconfirmed(undefined)
          toast.warning(m.dicts_assist_stale())
        }
      }}
    >
      {m.dicts_assist_pending()}
    </Button>
  ) : (
    <Popover
      open={
        phase === 'prompt' || phase === 'clarify' || phase === 'change' || phase === 'reference'
      }
      onOpenChange={(open) => {
        if (!open && phase === 'reference') {
          active.current?.reference?.({ type: 'cancelled' })
        } else if (!open && phase === 'clarify') {
          active.current?.clarify?.({ type: 'cancelled' })
        } else if (phase === 'idle' || phase === 'prompt' || phase === 'change') {
          setPhase(open ? 'prompt' : 'idle')
        }
      }}
    >
      <PopoverTrigger
        render={<Button type="button" variant="outline" size="lg" disabled={blocked} />}
      >
        <Sparkles />
        {task ? m.dicts_assist_pending() : m.dicts_assist_title()}
      </PopoverTrigger>
      <PopoverContent align="start" initialFocus={false} className="w-[min(90vw,22rem)] p-4">
        {reference && phase === 'reference' ? (
          <ReferenceReview
            run={reference}
            answer={(receipt) => active.current?.reference?.(receipt)}
          />
        ) : task?.progress && phase === 'prompt' ? (
          <Can permission="dict:write">
            <div className="max-h-[65dvh] space-y-3 overflow-y-auto text-sm">
              <p role="status">{m.dicts_assist_unknown()}</p>
              {expired && <p>{m.ai_receipt_expired()}</p>}
              {task.progress.saves
                .filter((save) => save.status === 'unknown')
                .map((save) => (
                  <div key={save.attemptId} className="space-y-2">
                    <p className="wrap-anywhere">
                      {m.dicts_assist_pending_code({ code: save.code })}
                    </p>
                    <Button
                      type="button"
                      onClick={() =>
                        continueTask(task, { type: 'reconcile', attemptId: save.attemptId })
                      }
                    >
                      {m.dicts_assist_check()}
                    </Button>
                    {save.checkedAt && (
                      <Button
                        type="button"
                        variant="ghost"
                        onClick={() => setEnding(save.attemptId)}
                      >
                        {m.ai_receipt_close()}
                      </Button>
                    )}
                  </div>
                ))}
              <p className="text-muted-foreground text-xs tabular-nums">
                {m.dicts_assist_remaining({
                  version: task.progress.goalVersion,
                  count: task.progress.remainingReads,
                })}
              </p>
              <Button
                type="button"
                variant="outline"
                disabled={
                  expired || task.progress.remainingReads < 2 || task.progress.remainingGoals === 0
                }
                onClick={() => setPhase('change')}
              >
                {m.dicts_assist_change()}
              </Button>
            </div>
          </Can>
        ) : (
          <form
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault()
              submit(new FormData(event.currentTarget))
            }}
          >
            {phase === 'clarify' || phase === 'change' ? (
              <>
                <p className="text-sm font-medium">{m.dicts_assist_clarify()}</p>
                <Label className="flex-col items-start">
                  {m.dicts_col_code()}
                  <Input
                    name="code"
                    defaultValue={phase === 'clarify' ? clarification?.code : undefined}
                    required
                    maxLength={64}
                    placeholder={m.dicts_code_placeholder()}
                  />
                </Label>
                <Label className="flex-col items-start">
                  {m.dicts_col_name()}
                  <Input
                    name="name"
                    defaultValue={phase === 'clarify' ? clarification?.name : undefined}
                    required
                    maxLength={100}
                  />
                </Label>
              </>
            ) : (
              <Label className="flex-col items-start">
                {m.dicts_assist_goal()}
                <Textarea
                  className="max-h-40 leading-relaxed"
                  required
                  name="intent"
                  maxLength={500}
                  defaultValue={canDraft ? m.dicts_assist_example() : m.dicts_assist_read()}
                />
              </Label>
            )}
            {canReview && phase === 'prompt' && (
              <Label>
                <Checkbox name="requireReference" />
                {m.dicts_reference_enable()}
              </Label>
            )}
            <div className="flex flex-wrap items-center justify-between gap-2">
              {phase === 'clarify' && (
                <Button type="button" variant="ghost" onClick={() => stop()}>
                  {m.dicts_assist_stop()}
                </Button>
              )}
              <p className="text-muted-foreground text-xs">
                {canDraft ? m.dicts_assist_hint() : m.dicts_assist_read_only()}
              </p>
              <Button type="submit">{m.dicts_assist_start()}</Button>
            </div>
          </form>
        )}
      </PopoverContent>
    </Popover>
  )

  const notice = referenceBlocked ? (
    <p role="status" className="text-sm">
      {m.dicts_reference_not_submitted()}
    </p>
  ) : (unconfirmed || task) && blocked && phase !== 'manual' ? (
    <p role="status" className="text-sm">
      {m.dicts_assist_check_first()}
    </p>
  ) : null
  const closing = task?.progress?.saves.find(
    (save) => save.attemptId === ending && save.status === 'unknown',
  )
  return {
    control: (
      <>
        {control}
        {task && closing && (
          <ConfirmDialog
            open
            onOpenChange={() => setEnding(undefined)}
            title={m.ai_receipt_close()}
            desc={
              m.dicts_assist_pending_code({ code: closing.code }) + ' ' + m.ai_receipt_close_check()
            }
            confirmText={m.ai_receipt_close_confirm()}
            handleConfirm={() => {
              setEnding(undefined)
              continueTask(task, {
                type: 'closeUnverified',
                attemptId: closing.attemptId,
                checked: true,
              })
            }}
          />
        )}
      </>
    ),
    finishDraft,
    beginSave,
    failSave,
    notice,
    lockCode,
  }
}
