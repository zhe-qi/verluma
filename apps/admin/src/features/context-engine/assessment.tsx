import { ListEmptyState } from '@/components/list-empty-state'
import { DetailDrawerShell } from '@/components/shells/detail-drawer-shell'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { applyServerError, getRequestErrorStatus } from '@/lib/error-handler'
import { orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { ORPCError } from '@orpc/client'
import { createStore, useSelector } from '@tanstack/react-store'
import { ArrowLeft } from 'lucide-react'
import { Fragment, useEffect, useEffectEvent, useRef, useState } from 'react'
import { toast } from 'sonner'

import {
  ContextAssessmentSchema,
  ContextEvidenceSchema,
  type ContextAssessment,
  type ContextAssessmentInput,
  type ContextEvidence,
} from '@verluma/contract'
import { ErrorDataSchema } from '@verluma/contract/errors'

import { AssessmentForm, type ExternalApproval } from './assessment-form'
import {
  AssessmentResults,
  AssessmentUsage,
  EvidenceDetail,
  type AssessmentMeter,
} from './assessment-results'
import type { RunSummary } from './run-history'
import { ToolPanels } from './tool-layout'

interface Review {
  request: ContextAssessmentInput
  result: ContextAssessment
  cursor?: string
  hideAt?: number
}

function expired(result: ContextAssessment) {
  return (
    result.status === 'stale' ||
    result.gaps.includes('sourceChanged') ||
    (!!result.recheckAt && Date.parse(result.recheckAt) <= Date.now())
  )
}

// 只在本标签页内按账号记中断次数。问题、外发授权、费用和正文都不跨页面保留。
const unconfirmed = createStore<ReadonlyMap<string, number>>(new Map())
let removeToast: (() => void) | undefined

function clearReminder(owner: string) {
  const next = new Map(unconfirmed.get())
  next.delete(owner)
  unconfirmed.setState(() => next)
}

function SettlementToast({ owner }: { owner: string }) {
  // Sonner 在下一帧才移除通知。切换账号的同一次渲染就要隐藏原账号的提示。
  const current = useAuthStore((state) => state.auth.user?.id)
  const pending = useSelector(unconfirmed, (state) => state.has(owner))
  return current === owner && pending ? m.context_engine_assess_settlement_unknown() : null
}

function remind(owner: string, leaving = false) {
  const next = new Map(unconfirmed.get())
  next.set(owner, (next.get(owner) ?? 0) + 1)
  unconfirmed.setState(() => next)
  if (!leaving || owner !== useAuthStore.getState().auth.user?.id) {
    return
  }
  removeToast?.()
  const id = toast.warning(<SettlementToast owner={owner} />, {
    duration: Infinity,
    closeButton: true,
    onDismiss: () => {
      // 切换账号或回到检索页时也会收到移除回调，不能替用户确认。
      if (removeToast === remove) {
        removeToast = undefined
        unsubscribe()
        clearReminder(owner)
      }
    },
  })
  const unsubscribe = useAuthStore.subscribe(({ auth }) => {
    if (auth.user?.id !== owner) {
      remove()
    }
  })
  function remove() {
    removeToast = undefined
    unsubscribe()
    toast.dismiss(id)
  }
  removeToast = remove
}

export function SettlementReminder() {
  const owner = useAuthStore((state) => state.auth.user?.id)
  const count = useSelector(unconfirmed, (pending) => owner && pending.get(owner))
  const warning = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (count) {
      removeToast?.()
      // 预算表单在窄屏上可能超过一屏。每次中断都要让提示回到视口。
      warning.current?.scrollIntoView({ block: 'center' })
    }
  }, [count])
  if (!owner || !count) {
    return null
  }
  return (
    <Card ref={warning} className="min-w-0 flex-row items-start gap-3 px-4">
      <p role="alert" className="text-destructive flex-1 wrap-anywhere">
        {m.context_engine_assess_settlement_unknown()}
      </p>
      <Button type="button" size="sm" variant="outline" onClick={() => clearReminder(owner)}>
        {m.common_close()}
      </Button>
    </Card>
  )
}

function rejectedBeforeDispatch(error: unknown) {
  // 最终交付核权也会返回 403。只有服务端明确确认未调用模型才免核账。
  return (
    error instanceof ORPCError &&
    getRequestErrorStatus(error) === 403 &&
    ErrorDataSchema.safeParse(error.data).data?.params?.modelDispatched === false
  )
}

// 长有效期分段计时，页面进入后台或离开时立即失效，恢复前台不自动发起检索。
export function useEvidenceExpiry(at: number, invalidate: () => void) {
  const expire = useEffectEvent(invalidate)
  useEffect(() => {
    function clearHidden() {
      if (document.hidden) {
        expire()
      }
    }
    document.addEventListener('visibilitychange', clearHidden)
    window.addEventListener('pagehide', expire)
    return () => {
      document.removeEventListener('visibilitychange', clearHidden)
      window.removeEventListener('pagehide', expire)
    }
  }, [])
  useEffect(() => {
    if (at === Infinity) {
      return
    }
    let timer: ReturnType<typeof setTimeout>
    function schedule() {
      const remaining = at - Date.now()
      if (remaining > 0 && !document.hidden) {
        timer = setTimeout(schedule, Math.min(remaining, 2_147_000_000))
      } else {
        expire()
      }
    }
    schedule()
    return () => clearTimeout(timer)
  }, [at])
}

export function Assessment({
  back,
  historyAction,
  localReview,
  onRun,
}:
  | {
      historyAction?: React.ReactNode
      back: () => void
      localReview?: never
      onRun?: (run: RunSummary) => void
    }
  | { historyAction?: never; back?: never; onRun?: never; localReview: ContextAssessmentInput }) {
  const [review, setReview] = useState<Review>()
  const [usage, setUsage] = useState<AssessmentMeter>()
  const [notice, setNotice] = useState<string>()
  const [running, setRunning] = useState(false)
  const [detail, setDetail] = useState<ContextEvidence | 'loading'>()
  const pending = useRef<AbortController | null>(null)
  const awaitingReceipt = useRef<string | undefined>(undefined)

  function reset(message?: string) {
    const interrupted = awaitingReceipt.current
    awaitingReceipt.current = undefined
    pending.current?.abort()
    pending.current = null
    setRunning(false)
    setReview(undefined)
    setUsage(undefined)
    setDetail(undefined)
    setNotice(interrupted ? undefined : message)
    if (interrupted) {
      remind(interrupted)
    }
  }

  function expire(result?: ContextAssessment, message = m.context_engine_assess_expired()) {
    reset(message)
    if (result && (result.meter.calls.length || result.meter.outstandingCny !== undefined)) {
      // 即使付费返回时资料已经失效，也应展示已发生的用量，不携带任何旧正文和计算。
      const { meter, trace, runId, rules } = result
      setUsage({ meter, trace, runId, rules })
    }
  }

  const at = review?.result.recheckAt
  // 聊天内全量结果不在后台轮询。仅短时展示，继续查看须按当前受众和原代次重读。
  useEvidenceExpiry(Math.min(at ? Date.parse(at) : Infinity, review?.hideAt ?? Infinity), () => {
    if (review || pending.current) {
      expire(review?.result)
    }
  })

  useEffect(() => {
    return () => {
      pending.current?.abort()
      if (awaitingReceipt.current) {
        remind(awaitingReceipt.current, true)
        awaitingReceipt.current = undefined
      }
    }
  }, [])
  async function submit(request: ContextAssessmentInput, approval?: ExternalApproval) {
    const owner = useAuthStore.getState().auth.user?.id
    if (pending.current || !owner || document.hidden) {
      return
    }
    reset()
    const controller = new AbortController()
    const { signal } = controller
    // 服务端按检索预算结束本轮，额外预留五秒接收结果与费用回执，网络挂起时不重试。
    const transport = AbortSignal.any([
      signal,
      AbortSignal.timeout((request.budget?.deadlineMs ?? 15_000) + 5000),
    ])
    pending.current = controller
    setRunning(true)
    try {
      // 授权和金额只附着本次调用。不进入表单、复查快照、查询缓存、路由或本地存储。
      const input = approval
        ? {
            ...request,
            generate: approval.generate,
            ...(approval.cloudRetrieval && { cloudRetrieval: approval.cloudRetrieval }),
            budget: { ...request.budget, maxCostCny: approval.maxCostCny },
          }
        : { ...request, generate: false }
      awaitingReceipt.current = approval ? owner : undefined
      const start = performance.now()
      const packet = await orpcClient.contextEngine.assess(input, { signal: transport })
      transport.throwIfAborted()
      const parsed = ContextAssessmentSchema.safeParse(packet)
      if (!parsed.success || parsed.data.task !== request.task) {
        reset(m.context_engine_assess_failed())
        return
      }
      awaitingReceipt.current = undefined
      const result = parsed.data
      if (
        expired(result) ||
        (request.previousGeneration && request.previousGeneration !== result.generation)
      ) {
        expire(result)
        return
      }
      // 后端按原请求和当前代次重读累计证据。仅保留本轮的下一页，付费请求不可续查。
      const cursor = !approval && result.next === 'continueBatch' ? result.continuation : undefined
      onRun?.({
        kind: 'assessment',
        runId: result.runId,
        count: result.evidence.length,
        elapsedMs: performance.now() - start,
      })
      setReview({ request, result, cursor, hideAt: localReview ? Date.now() + 30_000 : undefined })
    } catch (error) {
      if (signal.aborted) {
        return
      }
      if (approval && (transport.aborted || !rejectedBeforeDispatch(error))) {
        reset()
      } else if (transport.aborted) {
        setNotice(m.error_timeout())
      } else {
        setNotice(
          request.previousGeneration
            ? m.context_engine_assess_expired()
            : m.context_engine_assess_failed(),
        )
        applyServerError(error)
      }
    } finally {
      if (pending.current === controller) {
        awaitingReceipt.current = undefined
        setRunning(false)
        pending.current = null
      }
    }
  }

  function continueBatch() {
    if (!review?.cursor) {
      return
    }
    if (expired(review.result)) {
      expire(review.result)
      return
    }
    void submit({
      ...review.request,
      previousGeneration: review.result.generation,
      cursor: review.cursor,
    })
  }

  async function open(item: ContextEvidence) {
    if (pending.current || !review) {
      return
    }
    if (expired(review.result)) {
      expire(review.result)
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    const transport = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    pending.current = controller
    setDetail('loading')
    try {
      const value = await orpcClient.contextEngine.readEvidence(
        { ref: item.ref },
        { signal: transport },
      )
      transport.throwIfAborted()
      // 第三方引用可能重复使用同一记录 ID。每次打开均重新读取，并检查正文、修订和定位。
      const fresh = ContextEvidenceSchema.safeParse(value)
      if (
        !fresh.success ||
        JSON.stringify(fresh.data) !== JSON.stringify(item) ||
        expired(review.result)
      ) {
        expire(review.result)
        return
      }
      setDetail(fresh.data)
    } catch (error) {
      if (signal.aborted) {
        return
      }
      if (transport.aborted) {
        expire(review.result, m.error_timeout())
      } else {
        expire(review.result)
        applyServerError(error)
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null
      }
    }
  }

  const Layout = localReview ? Fragment : ToolPanels
  return (
    <Layout>
      {localReview ? (
        !review && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={running}
            onClick={() =>
              void submit({
                ...localReview,
                budget: { maxBytes: 1_048_576, maxTokens: 1_048_576, candidates: 1024 },
              })
            }
          >
            {localReview.cursor
              ? m.context_engine_assess_continue()
              : m.context_engine_assess_recheck()}
          </Button>
        )
      ) : (
        <Card className="@container min-w-0 px-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="font-semibold">{m.context_engine_assess_title()}</h2>
            <div className="flex flex-wrap items-center gap-1">
              {historyAction}
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => {
                  reset()
                  back()
                }}
              >
                <ArrowLeft />
                {m.context_engine_assess_back()}
              </Button>
            </div>
          </div>
          <p className="text-muted-foreground text-xs leading-relaxed">
            {m.context_engine_assess_note()}
          </p>
          <AssessmentForm changed={() => reset()} busy={running || !!detail} submit={submit} />
        </Card>
      )}
      {!localReview && !review && !notice && (
        <Card className="min-w-0 gap-0 pb-0">
          <h2 className="border-b px-4 pb-4 font-semibold">
            {m.context_engine_workspace_report()}
          </h2>
          <ListEmptyState
            title={running ? m.common_loading() : m.context_engine_workspace_ready()}
          />
        </Card>
      )}
      {notice && (
        <Card className="min-w-0 px-4 wrap-anywhere tabular-nums">
          <p role="alert" className="text-destructive">
            {notice}
          </p>
          {usage && <AssessmentUsage result={usage} />}
        </Card>
      )}
      {review && (
        <AssessmentResults
          key={review.result.runId}
          result={review.result}
          busy={running || !!detail}
          open={(item) => void open(item)}
          continueBatch={review.cursor ? continueBatch : undefined}
          recheck={() =>
            void submit({ ...review.request, previousGeneration: review.result.generation })
          }
        />
      )}
      <DetailDrawerShell
        title={m.context_engine_details()}
        open={!!detail}
        isLoading={detail === 'loading'}
        onOpenChange={(visible) => {
          if (!visible) {
            pending.current?.abort()
            pending.current = null
            setDetail(undefined)
          }
        }}
      >
        {detail && detail !== 'loading' && <EvidenceDetail item={detail} />}
      </DetailDrawerShell>
    </Layout>
  )
}
