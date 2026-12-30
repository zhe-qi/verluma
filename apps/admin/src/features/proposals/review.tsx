import { ProposalHint } from '@/app/modules/ai.gen'
import { downloadExport, exportListKeys } from '@/app/modules/exports.gen'
import { Can } from '@/components/can'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { invalidateDictItems } from '@/lib/dict-query'
import { formatDateTime } from '@/lib/format-date'
import { invalidateNoticeQueries } from '@/lib/notice-query'
import { orpc, orpcClient } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import {
  useIsMutating,
  useQuery,
  useMutation,
  useQueryClient,
  type QueryClient,
} from '@tanstack/react-query'
import { useLocation } from '@tanstack/react-router'
import { ArrowLeft, ClipboardCheck, RefreshCw } from 'lucide-react'
import { useEffect, useState } from 'react'
import { toast } from 'sonner'

import {
  ProposalLookupSchema,
  UuidSchema,
  type ProposalCard,
  type ProposalDecision,
} from '@verluma/contract'

const labels = {
  pending: m.proposal_pending,
  review: m.proposal_review,
  confirmed: m.proposal_confirmed,
  approved: m.proposal_approved,
  cancelled: m.proposal_cancelled,
  rejected: m.proposal_rejected,
  expired: m.proposal_expired,
  invalid: m.proposal_invalid,
}
const jobs = {
  pending: '已受理，等待生成',
  running: '文件生成中',
  succeeded: '文件已生成，下载时复核权限',
  failed: '文件生成失败',
}
function shortId(id: string) {
  return '…' + id.slice(-8)
}

function refreshExecutedChange(client: QueryClient, { state, diff, result }: ProposalCard) {
  if (!result || (state !== 'confirmed' && state !== 'approved')) {
    return
  }
  switch (result.kind) {
    case 'notice':
      invalidateNoticeQueries(client)
      return
    case 'item':
      if (diff.kind === 'item') {
        invalidateDictItems(client, diff.parent.id, diff.parent.code)
      }
      return
    case 'disable':
      void client.invalidateQueries({ queryKey: orpc.users.list.key() })
      void client.invalidateQueries({ queryKey: orpc.users.getById.key() })
      void client.invalidateQueries({ queryKey: orpc.users.listSessions.key() })
      void client.invalidateQueries({ queryKey: orpc.roles.listMembers.key() })
      return
    case 'export':
      for (const queryKey of exportListKeys()) {
        void client.invalidateQueries({ queryKey })
      }
  }
}

function Identifiers({ card }: { card: ProposalCard }) {
  const { diff, result } = card
  return (
    <details className="text-muted-foreground text-xs">
      <summary className="cursor-pointer">{m.proposal_identifiers()}</summary>
      <div className="mt-2 grid gap-1 tabular-nums select-text">
        <p>{m.proposal_version({ id: card.id, version: card.version })}</p>
        <p>{m.proposal_actor({ user: card.actorId })}</p>
        {card.reviewerId && <p>{m.proposal_reviewer({ user: card.reviewerId })}</p>}
        {card.decidedBy && <p>{m.proposal_decided_by({ user: card.decidedBy })}</p>}
        {diff.kind === 'notice' && <p>{m.proposal_notice_id({ id: diff.id })}</p>}
        {diff.kind === 'item' && <p>字典类型 {diff.parent.id}</p>}
        {diff.kind === 'disable' &&
          diff.targets.map((target) => (
            <p key={target.id}>
              <bdi>{target.username}</bdi> · 账号 {target.id} · 部门{' '}
              {target.departmentId ?? '未分配'}
            </p>
          ))}
        {result?.kind === 'item' && <p>新增字典项 {result.id}</p>}
        {result?.kind === 'export' && <p>导出任务 {result.id}</p>}
      </div>
    </details>
  )
}

function Changes({ card }: { card: ProposalCard }) {
  const { diff, result } = card
  switch (diff.kind) {
    case 'notice':
      return (
        <>
          <h3 className="font-medium">
            {m.proposal_notice_title()} · <bdi>{diff.before.title}</bdi>
          </h3>
          {card.state === 'pending' && (
            <p className="bg-warning/10 rounded-md p-3">
              {m.proposal_notice_warning()}{' '}
              {diff.approvalRequired
                ? m.proposal_notice_resubmit()
                : m.proposal_notice_old_approval()}
            </p>
          )}
          {(['title', 'content'] as const).map((key) =>
            diff.before[key] === diff.after[key] ? null : (
              <section key={key} className="min-w-0 space-y-2">
                <h4 className="font-medium">
                  {key === 'title' ? m.notices_form_title_label() : m.notices_form_content_label()}
                </h4>
                {/* 对照原始 Markdown，链接和内联标记只作为文本展示。 */}
                <div className="bg-muted rounded-md p-3">
                  <p className="text-muted-foreground mb-1 text-xs">{m.proposal_notice_before()}</p>
                  <p className="whitespace-pre-wrap" dir="auto">
                    {diff.before[key]}
                  </p>
                </div>
                <div className="bg-success/10 rounded-md p-3">
                  <p className="text-muted-foreground mb-1 text-xs">{m.proposal_notice_after()}</p>
                  <p className="whitespace-pre-wrap" dir="auto">
                    {diff.after[key]}
                  </p>
                </div>
              </section>
            ),
          )}
          {result?.kind === 'notice' && (
            <p role="status" className="tabular-nums">
              {m.proposal_notice_saved({ time: formatDateTime(result.updatedAt) })}
            </p>
          )}
        </>
      )
    case 'item':
      return (
        <>
          <h3 className="font-medium">
            新增字典项 · {diff.parent.name}（{diff.parent.code}）
          </h3>
          <p>{diff.parent.isPublic ? '公开可读' : '内部可读'}</p>
          <p>前提为类型仍启用、版本未变，且该值尚未使用。</p>
          <p className="bg-muted rounded-md p-3">
            标签 <bdi>{diff.label}</bdi>　值 <bdi>{diff.value}</bdi>　启用 · 排序 0 · 非默认项 ·
            无备注和扩展属性
          </p>
          {result?.kind === 'item' && (
            <p>
              已新增，实际值 <bdi>{result.value}</bdi>
            </p>
          )}
        </>
      )
    case 'disable':
      return (
        <>
          <h3 className="font-medium">批量停用 {diff.targets.length} 个账号</h3>
          <p>
            以下账号由启用转为停用，审批通过并执行后吊销登录会话。账号、部门或授权发生变化时需重新核对。
          </p>
          <ul className="divide-y">
            {diff.targets.map((t) => (
              <li className="py-2" key={t.id}>
                <bdi>{t.username}</bdi> · {shortId(t.id)}
                <div className="text-muted-foreground">
                  部门 {t.departmentId ? shortId(t.departmentId) : '未分配'} · 更新于{' '}
                  {formatDateTime(t.updatedAt)}
                </div>
              </li>
            ))}
          </ul>
          {result?.kind === 'disable' && <p>已停用 {result.ids.length} 个账号。</p>}
        </>
      )
    case 'export':
      return (
        <>
          <h3 className="font-medium">导出字典 CSV · {diff.rows.length} 行</h3>
          <p>
            {diff.status === 'active' ? '启用' : '停用'} · 关键词 {diff.keyword || '不限'}
            。仅在完整结果保持一致时生成文件。
          </p>
          <p>编码 / 名称 / 状态 / 排序号 / 创建时间</p>
          <ul className="divide-y">
            {diff.rows.map((row) => (
              <li key={row.id} className="py-1">
                {row.code} / <bdi>{row.name}</bdi> / {row.status === 'active' ? '启用' : '停用'} /{' '}
                {row.sortOrder} / {formatDateTime(row.createdAt)}
              </li>
            ))}
          </ul>
          {result?.kind === 'export' && (
            <>
              <p>{card.jobStatus ? jobs[card.jobStatus] : '状态未知，请在导出中心核对'}</p>
              {card.jobStatus === 'succeeded' && (
                <Button
                  onClick={() =>
                    void downloadExport(result.id).catch(() =>
                      toast.error('无法下载，请检查权限或文件有效期'),
                    )
                  }
                >
                  核权并下载
                </Button>
              )}
            </>
          )}
        </>
      )
  }
}
function Detail({ id, userId, onBack }: { id: string; userId: string; onBack: () => void }) {
  const queryClient = useQueryClient()
  const [reviewer, setReviewer] = useState('')
  const query = useQuery({
    queryKey: ['proposal', userId, id],
    queryFn: ({ signal }) => orpcClient.proposals.get({ id }, { signal }),
    retry: false,
    gcTime: 0,
  })
  const mutationKey = ['proposals', 'decide', userId, id]
  const deciding = useIsMutating({ mutationKey })
  const decision = useMutation({
    mutationKey,
    mutationFn: (input: ProposalDecision) => orpcClient.proposals.decide(input),
    retry: false,
    onSettled: async (receipt) => {
      // 确认响应可能丢失。只查原提案回执，不自动重放决定。
      const current = await query.refetch()
      const card = receipt?.result ? receipt : current.data
      if (card?.id === id && useAuthStore.getState().auth.user?.id === userId) {
        refreshExecutedChange(queryClient, card)
      }
    },
  })
  const card = query.data
  const backButton = (
    <Button className="text-muted-foreground" variant="ghost" onClick={onBack}>
      <ArrowLeft />
      {m.proposal_all()}
    </Button>
  )
  if (query.isError || !card || (card.diff.kind === 'notice' && card.actorId !== userId)) {
    return (
      <>
        <p>{query.isPending ? m.proposal_loading() : m.proposal_failed()}</p>
        <div>{backButton}</div>
      </>
    )
  }
  const owner = card.actorId === userId
  const pending = owner && card.state === 'pending'
  const reviewing = !owner && card.reviewerId === userId && card.state === 'review'
  const person = (actorId: string) =>
    actorId === userId ? m.proposal_me() : m.proposal_user({ id: shortId(actorId) })
  const busy = deciding > 0 || query.isFetching
  const act = (action: ProposalDecision['decision']) => {
    // 弹窗重开也共享提交状态。按钮禁用前的连续点击需同步检查。
    if (busy || queryClient.isMutating({ mutationKey })) {
      return
    }
    decision.mutate({ id: card.id, digest: card.digest, version: card.version, decision: action })
  }
  const detail = (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="bg-muted rounded-md px-2 py-1 font-medium">{labels[card.state]()}</span>
        <span className="text-muted-foreground">
          {card.source === 'external'
            ? m.proposal_external({ client: card.client })
            : m.proposal_embedded()}
        </span>
      </div>
      <Changes card={card} />
      <div className="grid gap-1.5 border-t pt-3 text-sm">
        <p>
          {m.proposal_actor({ user: person(card.actorId) })}
          {card.reviewerId && <> · {m.proposal_reviewer({ user: person(card.reviewerId) })}</>}
        </p>
        <p className="tabular-nums">
          {card.decidedBy && card.decidedAt
            ? m.proposal_decided_by({ user: person(card.decidedBy) }) +
              ' · ' +
              formatDateTime(card.decidedAt)
            : m.proposal_valid_until({ time: formatDateTime(card.expiresAt) })}
          {m.proposal_timezone()}
        </p>
        <Identifiers card={card} />
      </div>
      {owner &&
        card.source === 'embedded' &&
        card.result &&
        Date.parse(card.expiresAt) > Date.now() && (
          <ProposalHint id={card.id} key={card.jobStatus} />
        )}
      {decision.isError && (pending || reviewing) && (
        <p role="alert">{m.proposal_receipt_missing()}</p>
      )}
      {pending && card.diff.kind === 'disable' && (
        <Input
          aria-label="审批人用户 ID"
          placeholder="输入另一位审批人的用户 ID"
          value={reviewer}
          onChange={(e) => setReviewer(e.target.value.trim())}
        />
      )}
      <div className="flex flex-col gap-3 border-t pt-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center justify-between gap-1 sm:-ms-2">
          {backButton}
          <Button
            className="text-muted-foreground"
            variant="ghost"
            disabled={busy}
            onClick={() => void query.refetch()}
          >
            <RefreshCw className={query.isFetching ? 'animate-spin' : undefined} />
            {m.proposal_refresh()}
          </Button>
        </div>
        <div className="flex flex-wrap justify-end gap-2 empty:hidden max-sm:*:grow">
          {owner && (card.state === 'review' || card.state === 'pending') && (
            <Button disabled={busy} variant="ghost" onClick={() => act({ action: 'cancel' })}>
              {m.proposal_cancel()}
            </Button>
          )}
          {((pending && card.diff.kind !== 'disable') || reviewing) && (
            <Button disabled={busy} variant="outline" onClick={() => act({ action: 'reject' })}>
              {m.proposal_reject()}
            </Button>
          )}
          {pending &&
            (card.diff.kind === 'disable' ? (
              <Button
                disabled={
                  busy ||
                  !UuidSchema.safeParse(reviewer).success ||
                  reviewer.toLowerCase() === userId ||
                  card.diff.targets.some((t) => t.id === reviewer.toLowerCase())
                }
                onClick={() => act({ action: 'submit', reviewerId: reviewer })}
              >
                提交独立审批
              </Button>
            ) : (
              <Button disabled={busy} onClick={() => act({ action: 'confirm' })}>
                {card.diff.kind === 'notice' ? m.proposal_notice_confirm() : m.proposal_confirm()}
              </Button>
            ))}
          {reviewing && (
            <Button
              disabled={busy}
              variant="destructive"
              onClick={() => act({ action: 'approve' })}
            >
              批准并停用
            </Button>
          )}
        </div>
      </div>
    </>
  )
  return card.diff.kind === 'notice' ? (
    <Can
      permission={['notice:read', 'notice:write']}
      mode="all"
      fallback={
        <>
          <p>{m.proposal_failed()}</p>
          {backButton}
        </>
      }
    >
      {detail}
    </Can>
  ) : (
    detail
  )
}
function Inbox({ userId, select }: { userId: string; select: (id: string) => void }) {
  const [before, setBefore] = useState<string>()
  const page = useQuery({
    queryKey: ['proposals', userId, before],
    queryFn: ({ signal }) => orpcClient.proposals.list(before ? { before } : {}, { signal }),
    gcTime: 0,
    retry: false,
  })
  if (!page.data) {
    return <p>{page.isError ? m.proposal_list_failed() : m.proposal_loading()}</p>
  }
  return (
    <>
      {!page.data.length && <p>{m.proposal_list_empty()}</p>}
      {page.data.map((row) => (
        <button
          type="button"
          className="hover:bg-muted rounded-md border p-3 text-start"
          key={row.id}
          onClick={() => select(row.id)}
        >
          {row.assigned ? m.proposal_assigned() : m.proposal_mine()} ·{' '}
          {row.closed ? m.proposal_closed() : m.proposal_open()} ·{' '}
          <span className="tabular-nums">
            {formatDateTime(row.createdAt)}
            {m.proposal_timezone()}
          </span>
          <div className="text-muted-foreground text-xs tabular-nums">
            {m.proposal_short_id({ id: shortId(row.id) })}
          </div>
        </button>
      ))}
      {page.data.length === 20 && (
        <Button variant="outline" onClick={() => setBefore(page.data.at(-1)?.id)}>
          {m.proposal_older()}
        </Button>
      )}
      {before && (
        <Button variant="ghost" onClick={() => setBefore(undefined)}>
          {m.proposal_latest()}
        </Button>
      )}
    </>
  )
}
export function ProposalReview() {
  const userId = useAuthStore((s) => s.auth.user?.id)
  const hash = useLocation({ select: (l) => l.hash })
  const [active, setActive] = useState<string | null>(null)
  const pinned = import.meta.env.VITE_AGENT_WRITES === 'true'
  const capabilities = useQuery({
    queryKey: ['proposal-capabilities', userId],
    queryFn: ({ signal }) => orpcClient.proposals.capabilities({}, { signal }),
    enabled: Boolean(userId) && !pinned,
    gcTime: 0,
    retry: false,
  })
  useEffect(() => {
    function open(value: unknown) {
      const ref = ProposalLookupSchema.safeParse(value)
      if (ref.success) {
        setActive(ref.data.id)
      }
    }
    if (hash.startsWith('proposal=')) {
      open({ id: hash.slice(9) })
    }
    const receive = (event: Event) => {
      if (event instanceof CustomEvent) {
        open(event.detail)
      }
    }
    window.addEventListener('verluma:proposal', receive)
    return () => window.removeEventListener('verluma:proposal', receive)
  }, [hash])
  if (!userId) {
    return null
  }
  return (
    <>
      {(pinned || capabilities.data?.inbox || active !== null || hash.startsWith('proposal=')) && (
        <Button
          aria-label={m.proposal_title()}
          title={m.proposal_title()}
          variant="ghost"
          size="icon-sm"
          onClick={() => setActive('')}
        >
          <ClipboardCheck />
        </Button>
      )}
      <Dialog
        open={active !== null}
        onOpenChange={(open) => {
          if (!open) {
            setActive(null)
          }
        }}
      >
        <DialogContent className="max-h-[85dvh] overflow-y-auto wrap-anywhere sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{m.proposal_title()}</DialogTitle>
            <DialogDescription>{m.proposal_description()}</DialogDescription>
          </DialogHeader>
          {active ? (
            <Detail
              key={userId + active}
              id={active}
              userId={userId}
              onBack={() => setActive('')}
            />
          ) : active === '' ? (
            <Inbox userId={userId} select={setActive} />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  )
}
