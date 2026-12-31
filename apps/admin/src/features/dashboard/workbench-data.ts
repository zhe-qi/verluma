import { canUseOptionalAction, evaluateUserPermission, type AuthzSubject } from '@/components/can'

import {
  workbenchBoard,
  workbenchEntries,
  type DashboardRange,
  type WorkbenchCapabilities,
  type WorkbenchCard,
  type WorkbenchProjection,
} from '@verluma/contract'

export function dashboardCapabilities(user: AuthzSubject | null): WorkbenchCapabilities {
  return {
    audit: evaluateUserPermission(user, 'audit:read'),
    ops: canUseOptionalAction(user, 'ops:read'),
  }
}

export function cardSources(card: WorkbenchCard, caps: WorkbenchCapabilities) {
  const { scope } = card.props
  const allowed = scope === 'personal' || caps[scope]
  return {
    personal: allowed && (scope === 'personal' || card.type === 'Activities'),
    audit: allowed && caps.audit && (scope === 'audit' || card.type === 'Radar'),
    ops: allowed && scope === 'ops',
  }
}

/** 按授权范围和实际周期去重。最近活动与雷达分别复用同周期的个人与审计快照。 */
export function workbenchRequests(definition: WorkbenchProjection, caps: WorkbenchCapabilities) {
  const ranges = {
    charts: false,
    personal: new Set<DashboardRange>(),
    audit: new Set<DashboardRange>(),
    ops: new Set<DashboardRange>(),
  }
  const shared = workbenchBoard(definition).props.range
  for (const { card } of workbenchEntries(definition)) {
    if (card.type === 'Hidden') {
      continue
    }
    const range = card.props.range === 'shared' ? shared : card.props.range
    const sources = cardSources(card, caps)
    // 指标卡也会绘制迷你趋势图，隐藏或无权访问的卡片不触发下载。
    if (sources.personal || sources.audit || sources.ops) {
      switch (card.type) {
        case 'Metric':
        case 'Trend':
        case 'Distribution':
        case 'Radar':
          ranges.charts = true
          break
        case 'Modules':
        case 'Activities':
          break
      }
    }
    if (sources.personal) {
      ranges.personal.add(range)
    }
    if (sources.audit) {
      ranges.audit.add(range)
    }
    if (sources.ops) {
      ranges.ops.add(range)
    }
  }
  return ranges
}
