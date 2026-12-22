import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { ProposalHint } from '@/config/ai.gen'
import { downloadExport } from '@/config/exports.gen'
import { formatDateTime } from '@/lib/format-date'
import { orpcClient } from '@/lib/orpc'
import { useAuthStore } from '@/stores/auth-store'
import { useQuery, useMutation } from '@tanstack/react-query'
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
  pending: '待本人处理',
  review: '等待独立审批',
  confirmed: '本人已确认',
  approved: '审批通过',
  cancelled: '已取消',
  rejected: '已拒绝',
  expired: '已过期',
  invalid: '目标已变化，请重新发起',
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

function Identifiers({ card }: { card: ProposalCard }) {
  const { diff, result } = card
  return (
    <details className="text-muted-foreground text-xs">
      <summary className="cursor-pointer">核对完整编号</summary>
      <div className="mt-2 grid gap-1 select-text">
        <p>
          操作 {card.id} · 版本 {card.version}
        </p>
        <p>发起人 {card.actorId}</p>
        {card.reviewerId && <p>审批人 {card.reviewerId}</p>}
        {card.decidedBy && <p>决定人 {card.decidedBy}</p>}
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
  const [reviewer, setReviewer] = useState('')
  const query = useQuery({
    queryKey: ['proposal', userId, id],
    queryFn: ({ signal }) => orpcClient.proposals.get({ id }, { signal }),
    retry: false,
    gcTime: 0,
  })
  const decision = useMutation({
    mutationFn: (input: ProposalDecision) => orpcClient.proposals.decide(input),
    retry: false,
    onSettled: () => query.refetch(),
  })
  const card = query.data
  const backButton = (
    <Button className="text-muted-foreground" variant="ghost" onClick={onBack}>
      <ArrowLeft />
      全部操作
    </Button>
  )
  if (query.isError || !card) {
    return (
      <>
        <p>{query.isError ? '无法核对该操作，请检查登录、委托和当前权限。' : '正在核对操作…'}</p>
        <div>{backButton}</div>
      </>
    )
  }
  const owner = card.actorId === userId
  const pending = owner && card.state === 'pending'
  const reviewing = !owner && card.reviewerId === userId && card.state === 'review'
  const person = (actorId: string) => (actorId === userId ? '我' : '用户 ' + shortId(actorId))
  const busy = decision.isPending || query.isFetching
  const act = (action: ProposalDecision['decision']) =>
    decision.mutate({ id: card.id, digest: card.digest, version: card.version, decision: action })
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <span className="bg-muted rounded-md px-2 py-1 font-medium">{labels[card.state]}</span>
        <span className="text-muted-foreground">
          {card.source === 'external' ? '外部委托 · ' + card.client : '内置助手'}
        </span>
      </div>
      <Changes card={card} />
      <div className="grid gap-1.5 border-t pt-3 text-sm">
        <p>
          发起人 {person(card.actorId)}
          {card.reviewerId && <> · 审批人 {person(card.reviewerId)}</>}
        </p>
        <p>
          {card.decidedBy && card.decidedAt
            ? '决定人 ' + person(card.decidedBy) + ' · ' + formatDateTime(card.decidedAt)
            : '有效期至 ' + formatDateTime(card.expiresAt)}
          （北京时间）
        </p>
        <Identifiers card={card} />
      </div>
      {owner &&
        card.source === 'embedded' &&
        card.result &&
        Date.parse(card.expiresAt) > Date.now() && (
          <ProposalHint id={card.id} key={card.jobStatus} />
        )}
      {decision.isError && <p role="alert">未取得决定回执。请先刷新核对状态，避免重复提交。</p>}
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
            刷新回执
          </Button>
        </div>
        <div className="flex flex-wrap justify-end gap-2 empty:hidden max-sm:*:grow">
          {owner && (card.state === 'review' || card.state === 'pending') && (
            <Button disabled={busy} variant="ghost" onClick={() => act({ action: 'cancel' })}>
              取消任务
            </Button>
          )}
          {((pending && card.diff.kind !== 'disable') || reviewing) && (
            <Button disabled={busy} variant="outline" onClick={() => act({ action: 'reject' })}>
              拒绝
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
                确认执行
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
    return <p>{page.isError ? '无法加载操作记录' : '正在查询…'}</p>
  }
  return (
    <>
      {!page.data.length && <p>暂无操作</p>}
      {page.data.map((row) => (
        <button
          type="button"
          className="hover:bg-muted rounded-md border p-3 text-start"
          key={row.id}
          onClick={() => select(row.id)}
        >
          {row.assigned ? '指派给我' : '我发起的'} · {row.closed ? '已结束' : '待处理'} ·{' '}
          {formatDateTime(row.createdAt)}（北京时间）
          <div className="text-muted-foreground text-xs">操作 {shortId(row.id)}</div>
        </button>
      ))}
      {page.data.length === 20 && (
        <Button variant="outline" onClick={() => setBefore(page.data.at(-1)?.id)}>
          更早记录
        </Button>
      )}
      {before && (
        <Button variant="ghost" onClick={() => setBefore(undefined)}>
          返回最新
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
          aria-label="受控操作"
          title="受控操作"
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
            <DialogTitle>受控操作</DialogTitle>
            <DialogDescription>
              请核对发起人、范围和实际变更。关闭窗口不会撤销任务。
            </DialogDescription>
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
