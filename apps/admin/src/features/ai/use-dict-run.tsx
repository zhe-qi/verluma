import { normalizeTabKey } from '@/app/routing/route-tabs'
import { evaluateUserPermission } from '@/components/can'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Textarea } from '@/components/ui/textarea'
import type { DictRunPage } from '@/features/system/dicts/dict-run-page'
import { applyServerError } from '@/lib/error-handler'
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
} from '@verluma/contract'

import {
  canUseDictRun,
  continueInput,
  registerDictRunPage,
  previousDictRun,
  rememberDictRun,
  releaseDictRun,
  type DictChatRun,
} from './dict-run-bridge'

type Receipt = ContinueAiRunInput['receipt']
type Phase = 'idle' | 'prompt' | 'checking' | 'clarify' | 'manual'

interface PendingRun {
  readonly controller: AbortController
  readonly actorId: string
  waiting?: AiRun
  blocked: boolean
  clarify?: (answer: Receipt) => void
  save?: (answer: Receipt) => void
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

export function useDictRun({ blocked, onOpen, onDraft }: DictRunPage) {
  const user = useAuthStore((state) => state.auth.user)
  const href = useLocation({ select: (location) => location.href })
  const canRead = canUseDictRun(user)
  const canDraft = canRead && evaluateUserPermission(user, 'dict:write')
  const [clarification, setClarification] =
    useState<Extract<AiRun['action'], { type: 'clarify' }>>()
  const [phase, setPhase] = useState<Phase>('idle')
  const active = useRef<PendingRun | null>(null)
  const tabId = useRef('')
  const revision = useRef(0)

  function stop(preserve = false) {
    const pending = active.current
    active.current = null
    pending?.controller.abort()
    pending?.clarify?.({ type: 'cancelled' })
    pending?.save?.({ type: 'cancelled' })
    if (pending && !preserve) {
      rememberDictRun(pending.actorId)
    }
    if (pending?.waiting && !preserve) {
      releaseDictRun(pending.waiting, pending.actorId, 'cancelled')
    }
    revision.current++
    setPhase('idle')
  }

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
  }, [user?.id, canRead, canDraft, href])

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

  const prompting = phase === 'prompt'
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
      phase !== 'idle' ||
      document.hidden ||
      normalizeTabKey(window.location.pathname) !== '/system/dicts'
    ) {
      return
    }
    const resume = previousDictRun(user.id, reconnect)
    if (!resume) {
      return
    }
    if (blocked) {
      rememberDictRun(user.id)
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
    queueMicrotask(() => {
      if (mounted) {
        restore(false)
      }
    })
    return () => {
      mounted = false
      window.removeEventListener('online', reconnect)
    }
  }, [user?.id, canRead])

  async function start(
    input: string | DictChatRun | { resume: ContinueAiRunInput; view: ContinueAiRunInput },
  ) {
    if (
      !input ||
      active.current ||
      blocked ||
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
      blocked: false,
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
        rememberDictRun(pending.actorId, run)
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
          ? await orpcClient.ai.startRun({ intent: input, ...view }, { signal })
          : 'resume' in input
            ? await orpcClient.ai.continueRun(input.resume, { signal })
            : input.run
      if (
        typeof input !== 'string' &&
        'resume' in input &&
        (first.runId !== input.resume.runId ||
          first.version <= input.resume.version ||
          first.version > input.resume.version + 2 ||
          first.callId === input.resume.callId ||
          (first.action.type !== 'done' && first.action.type !== 'clarify'))
      ) {
        throw new Error(m.dicts_assist_stale())
      }
      let run = check(first)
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

      const { action } = run
      if (action.type === 'done') {
        reportResult(action)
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
      setPhase('manual')
      toast.info(m.dicts_assist_drafted({ code: action.code }))
      const waiting = await advance(run, { type: 'drafted' })
      if (waiting.action.type !== 'awaitSave' || waiting.action.code !== action.code) {
        reportResult(waiting.action)
        return
      }
      reportResult((await advance(waiting, await decision.promise)).action)
    } catch (error) {
      if (!signal.aborted) {
        applyServerError(error)
      }
    } finally {
      clearTimeout(expiry)
      if (active.current === pending) {
        active.current = null
        setPhase('idle')
      }
    }
  }

  function finishDraft(id?: string) {
    const pending = active.current
    if (pending?.save) {
      pending.save(id ? { type: 'saved', id } : { type: 'cancelled' })
      pending.save = undefined
      setPhase('checking')
    }
  }

  function submit(data: FormData) {
    if (phase === 'prompt') {
      const intent = data.get('intent')
      if (typeof intent === 'string') {
        void start(intent.trim())
      }
      return
    }
    const receipt = ContinueAiRunInputSchema.shape.receipt.safeParse({
      type: 'clarified',
      code: data.get('code'),
      name: data.get('name'),
    })
    if (!receipt.success) {
      toast.error(m.dicts_assist_invalid())
      return
    }
    active.current?.clarify?.(receipt.data)
  }

  const control = !canRead ? null : phase === 'checking' ? (
    <Button type="button" variant="outline" size="lg" onClick={() => stop()}>
      <LoaderCircle className="motion-safe:animate-spin" />
      {m.dicts_assist_stop()}
    </Button>
  ) : (
    <Popover
      open={phase === 'prompt' || phase === 'clarify'}
      onOpenChange={(open) => {
        if (!open && phase === 'clarify') {
          active.current?.clarify?.({ type: 'cancelled' })
        } else if (phase === 'idle' || phase === 'prompt') {
          setPhase(open ? 'prompt' : 'idle')
        }
      }}
    >
      <PopoverTrigger
        render={<Button type="button" variant="outline" size="lg" disabled={blocked} />}
      >
        <Sparkles />
        {m.dicts_assist_title()}
      </PopoverTrigger>
      <PopoverContent align="start" initialFocus={false} className="w-[min(90vw,22rem)] p-4">
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault()
            submit(new FormData(event.currentTarget))
          }}
        >
          {phase === 'clarify' ? (
            <>
              <p className="text-sm font-medium">{m.dicts_assist_clarify()}</p>
              <Label className="flex-col items-start">
                {m.dicts_col_code()}
                <Input
                  name="code"
                  defaultValue={clarification?.code}
                  required
                  maxLength={64}
                  placeholder={m.dicts_code_placeholder()}
                />
              </Label>
              <Label className="flex-col items-start">
                {m.dicts_col_name()}
                <Input name="name" defaultValue={clarification?.name} required maxLength={100} />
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
      </PopoverContent>
    </Popover>
  )

  return { control, finishDraft }
}
