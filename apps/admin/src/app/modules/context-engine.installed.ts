import type { NavGroup } from '@/components/layout/types'
import { contextEngineSectionPermissions } from '@/features/context-engine/access'
import { m } from '@/paraglide/messages.js'
import { BookOpenText, BookOpen, Search, ChartNoAxesCombined } from 'lucide-react'

export const contextEnginePermissionMessages = {
  'context:read': [m.context_engine_title, m.context_engine_permission_read],
  'context:share': [m.context_engine_title, m.context_engine_permission_share],
  'context:write': [m.context_engine_title, m.context_engine_permission_write],
} as const

export function contextEngineNavGroups(): NavGroup[] {
  return [
    {
      id: 'context-engine',
      title: m.context_engine_title(),
      icon: BookOpenText,
      beforeLast: true,
      items: [
        {
          title: m.context_engine_library_title(),
          url: '/context-engine',
          exact: true,
          icon: BookOpen,
          permission: contextEngineSectionPermissions.library,
        },
        {
          title: m.context_engine_workspace_search(),
          url: '/context-engine/search',
          icon: Search,
          permission: contextEngineSectionPermissions.search,
        },
        {
          title: m.context_engine_quality(),
          url: '/context-engine/evaluation',
          icon: ChartNoAxesCombined,
          permission: contextEngineSectionPermissions.evaluation,
        },
      ],
    },
  ]
}

export const documentReadPermissions = ['context:read'] as const
export { DocumentAnswer, documentLocators } from '@/features/context-engine/document-answer'
// module:ai
export { StepEvidence } from '@/features/context-engine/step-evidence'
// endmodule

export { getContextEngineTabRoute } from '@/features/context-engine/tab-routes'
