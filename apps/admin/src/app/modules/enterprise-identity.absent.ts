import type { NavLink } from '@/components/layout/types'

export const enterpriseStepUpLabels: [string, () => string][] = []
export const enterpriseIdentityNavItems = (): NavLink[] => []

export const EnterpriseRecovery = (_props: { onDone: () => void }) => null
export const EnterpriseLogin = (_props: {
  disabled: boolean
  onPending: (pending: boolean) => void
  onComplete: (twoFactor: boolean) => Promise<void>
}) => null
export const managedSignInLabel = () => ''
export const managedEnrollHint = () => ''
