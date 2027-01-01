import { Can } from '@/components/can'
import { DashboardShell } from '@/components/shells/dashboard-shell'
import { authAccessKey, useAuthStore } from '@/stores/auth-store'
import { useLocation, useNavigate } from '@tanstack/react-router'

import { contextEngineSectionPermissions, type ContextEngineSection } from './access'
import { Assessment, SettlementReminder } from './assessment'
import { Comparison } from './comparison'
import { DocumentActions } from './document-actions'
import { DocumentSearch } from './document-search'
import { Evaluation } from './evaluation'
import { HistoryButton, recordRun, type RunSummary } from './run-history'

type PageProps = { section: ContextEngineSection }

function Content({ section }: PageProps) {
  const navigate = useNavigate()
  const hash = useLocation({ select: (location) => location.hash })
  const access = useAuthStore((state) => authAccessKey(state.auth.user))
  function record({ runId, kind, count, elapsedMs }: RunSummary) {
    if (authAccessKey(useAuthStore.getState().auth.user) !== access) {
      return
    }
    recordRun({ runId, kind, count, elapsedMs })
  }
  switch (section) {
    case 'library':
      return <DocumentActions />
    case 'assessment':
      return (
        <Assessment
          historyAction={<HistoryButton />}
          back={() => void navigate({ to: '/context-engine/search', hash: 'assess' })}
          onRun={record}
        />
      )
    case 'search':
      return (
        <DocumentSearch
          returnFocus={hash === 'assess'}
          historyLink={
            hash === 'history'
              ? () => void navigate({ to: '/context-engine/search', hash: '', replace: true })
              : undefined
          }
          onCompare={() => void navigate({ to: '/context-engine/compare' })}
          onAssess={() => void navigate({ to: '/context-engine/assessment' })}
          onRun={record}
        />
      )
    case 'compare':
      return (
        <Comparison
          onRun={(view, elapsedMs) => record({ kind: 'compare', runId: view.runId, elapsedMs })}
        />
      )
    case 'evaluation':
      return <Evaluation onRun={record} />
  }
}

export default function ContextEnginePage({ section }: PageProps) {
  const access = useAuthStore((state) => authAccessKey(state.auth.user))
  const content = (
    <>
      <Can permission="context:read">
        <SettlementReminder />
      </Can>
      <Content key={section} section={section} />
    </>
  )
  return (
    <Can key={access} permission={contextEngineSectionPermissions[section]} mode="all">
      {section === 'library' ? content : <DashboardShell>{content}</DashboardShell>}
    </Can>
  )
}
