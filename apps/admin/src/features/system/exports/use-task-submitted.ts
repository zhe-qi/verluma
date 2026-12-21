import { evaluateUserPermission } from '@/components/can'
import { orpc } from '@/lib/orpc'
import { m } from '@/paraglide/messages.js'
import { useAuthStore } from '@/stores/auth-store'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate } from '@tanstack/react-router'
import { toast } from 'sonner'

export function useTaskSubmitted(tab: 'exports' | 'imports') {
  const client = useQueryClient()
  const navigate = useNavigate()
  const user = useAuthStore((state) => state.auth.user)
  const canRead = evaluateUserPermission(user, tab === 'imports' ? 'import:read' : 'export:read')
  return () => {
    const jobs = tab === 'imports' ? orpc.imports : orpc.exports
    void client.invalidateQueries({ queryKey: jobs.key() })
    toast.success(tab === 'imports' ? m.imports_toast_submitted() : m.exports_toast_submitted(), {
      action: canRead
        ? {
            label: m.transfer_view_tasks(),
            onClick: () => void navigate({ to: '/system/exports', search: { tab } }),
          }
        : undefined,
    })
  }
}
