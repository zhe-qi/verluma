import { canUseOptionalAction } from '@/components/can'
import { useAuthStore } from '@/stores/auth-store'

export function getHomePath(): string {
  return canUseOptionalAction(useAuthStore.getState().auth.user, 'ai:use')
    ? '/ai-agent'
    : '/dashboard'
}
