import type { Span } from '@opentelemetry/api'
import type { UIMessage, UIMessageStreamWriter } from 'ai'
import { Effect, type Context } from 'effect'

import type { ClarificationGoal } from '#features/ai-runs/queries'
import { canonicalProjection } from '#features/ai/logic'
import {
  assertCurrentAiTurn,
  recordAiPageReadCredential,
  withCurrentAiAuthority,
  type AiChatTurn,
} from '#features/ai/service'
import type { AppRouterServices } from '#shared/module-manifest'
import type { CurrentActor } from '#shared/request-context'

import type { planPageNavigation } from './ai-page-action.ts'
import { countFilteredUsers, readAiBrowserPage } from './ai-page-read.ts'

export async function confirmPageNavigation(
  plan: NonNullable<ReturnType<typeof planPageNavigation>>,
  {
    turn,
    name,
    callId,
    writer,
    context,
    signal,
    span,
    clarify,
    resultSources,
  }: {
    turn: AiChatTurn
    name: string
    callId: string
    writer: UIMessageStreamWriter<UIMessage>
    context: Context.Context<AppRouterServices | CurrentActor>
    signal: AbortSignal
    span: Span | undefined
    clarify: (goal: ClarificationGoal) => Promise<boolean>
    resultSources: Set<string>
  },
) {
  const run = Effect.runPromiseWith(context)
  const { pathname, navigation, count } = plan
  const target = { pathname, field: 'filters' as const }
  const requestPage = (move: boolean) => (requestId: string) =>
    writer.write({
      type: 'data-page-read',
      transient: true,
      data: { requestId, ...target, ...(move && { navigation }) },
    })
  const checked = <A, E, R>(action: Effect.Effect<A, E, R>) =>
    withCurrentAiAuthority(Effect.andThen(assertCurrentAiTurn(turn), action))
  const start = performance.now()
  const result = await run(
    checked(readAiBrowserPage(target, turn.sourcePathname, requestPage(true), navigation)),
    { signal },
  )
  span?.setAttributes({
    'ai.page.wait_ms': Math.round(performance.now() - start),
    'ai.page.action': name,
    'ai.page.outcome':
      result.status === 'unavailable'
        ? 'reason' in result
          ? result.reason
          : 'unverified'
        : 'listFailed' in result
          ? 'partial'
          : navigation.waitFor,
  })
  if (result.status === 'unavailable') {
    if (
      'reason' in result &&
      result.reason === 'scope' &&
      pathname === '/system/users' &&
      !navigation.inherit &&
      navigation.waitFor === 'list' &&
      !navigation.search?.keyword &&
      !navigation.clear?.length &&
      navigation.search?.status &&
      !navigation.search.view &&
      (await clarify({
        type: 'scope',
        destination: pathname,
        status: navigation.search.status,
        count,
      }))
    ) {
      return (
        (navigation.confirmScope ? '请确认筛选范围。' : '页面已有其他条件。') +
        '要保留「当前列表」的条件，还是改为「所有可见用户」？也可以回复“算了”。'
      )
    }
    return '未能确认目标页面或筛选条件已就绪。请检查页面后重试。'
  }
  const id = await run(checked(recordAiPageReadCredential(turn, target, callId)), { signal })
  resultSources.add(id)
  if (navigation.waitFor === 'activated') {
    return '已打开' + result.title + '。'
  }
  const filters = 'activeFilters' in result ? result.activeFilters : undefined
  if (!filters) {
    return '已打开页面，未能核实筛选条件。'
  }
  const hidden = (key: string) => turn.redactions.has(key) || turn.redactions.has('activeFilters')
  const conditions = [
    pathname === '/system/users' &&
      !hidden('status') &&
      filters.status === 'active' &&
      '仅显示启用账号',
    pathname === '/system/users' &&
      !hidden('status') &&
      filters.status === 'disabled' &&
      '仅显示停用账号',
    !hidden('departmentId') && filters.departmentId && '限定了部门',
    !hidden('keyword') && filters.keyword && '已应用关键词',
  ].filter(Boolean)
  const description =
    result.title +
    (conditions.length
      ? '已应用筛选，' + conditions.join('、')
      : Object.keys(filters).some(hidden)
        ? '已应用筛选'
        : pathname === '/system/users'
          ? '已清空筛选条件'
          : '已清除关键词')
  if ('listFailed' in result) {
    return description + '，但列表加载失败，请刷新列表。'
  }
  if (!count || !turn.definitions.some((def) => def.name === 'queryUsers')) {
    return description + '。'
  }
  const total = await run(
    checked(countFilteredUsers(filters, turn.redactions)).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    ),
    { signal },
  )
  const current = await run(
    checked(readAiBrowserPage(target, pathname, requestPage(false), undefined)),
    { signal },
  )
  const same =
    current.status === 'available' &&
    'activeFilters' in current &&
    current.activeFilters &&
    canonicalProjection(current.activeFilters) === canonicalProjection(filters)
  await run(checked(Effect.void), { signal })
  return same && total !== undefined
    ? description + '，查询时共 ' + total + ' 人。'
    : '筛选曾生效，未能核实当前列表人数。'
}
