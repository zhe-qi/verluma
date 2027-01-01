import { m } from '@/paraglide/messages.js'
import { Columns2, ListChecks } from 'lucide-react'

import { contextEngineSectionPermissions } from './access'

export const assessmentPage = {
  parentPath: '/context-engine/search',
  title: m.context_engine_workspace_assess,
  icon: ListChecks,
  permission: contextEngineSectionPermissions.assessment,
}
export const comparePage = {
  parentPath: '/context-engine/search',
  title: m.context_engine_compare_title,
  icon: Columns2,
  permission: contextEngineSectionPermissions.compare,
}

export function getContextEngineTabRoute(pathname: string) {
  switch (pathname) {
    case '/context-engine/assessment':
      return assessmentPage
    case '/context-engine/compare':
      return comparePage
    default:
      return undefined
  }
}
