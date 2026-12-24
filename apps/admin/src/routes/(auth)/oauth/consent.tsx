import { OAuthConsent } from '@/features/auth/oauth/consent'
import { createFileRoute } from '@tanstack/react-router'

export const Route = createFileRoute('/(auth)/oauth/consent')({
  component: OAuthConsent,
})
