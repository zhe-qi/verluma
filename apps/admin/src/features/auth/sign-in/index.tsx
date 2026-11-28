import { m } from '@/paraglide/messages.js'
import { useSearch } from '@tanstack/react-router'

import { AuthLayout } from '../auth-layout'
import { UserAuthForm } from './components/user-auth-form'

export function SignIn() {
  const { redirect } = useSearch({ from: '/(auth)/sign-in' })

  return (
    <AuthLayout>
      <UserAuthForm redirectTo={redirect} />
      <p className="text-muted-foreground mt-6 text-xs leading-relaxed">{m.login_notice()}</p>
    </AuthLayout>
  )
}
