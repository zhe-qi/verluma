import './auth-layout.css'

import { Logo } from '@/assets/logo'
import { LocaleSwitch } from '@/components/locale-switch'
import { GlareHover } from '@/components/ui/glare-hover'
import { useSiteName } from '@/lib/startup-config'

type AuthLayoutProps = {
  children: React.ReactNode
}

export function AuthLayout({ children }: AuthLayoutProps) {
  const siteName = useSiteName()

  return (
    <main className="bg-muted/60 flex min-h-svh items-center justify-center px-4 py-6 sm:p-8">
      <div className="bg-card text-card-foreground shadow-foreground/5 grid w-full max-w-5xl overflow-hidden rounded-3xl border shadow-xl md:grid-cols-[0.9fr_1.1fr]">
        <GlareHover className="auth-brand isolate flex px-6 py-5 sm:px-9 md:min-h-[38rem] md:p-9 max-md:[&>[data-slot=glare]]:hidden">
          <div className="relative z-10 flex min-w-0 items-center gap-3 self-start">
            <Logo alt="" className="size-8" />
            <span className="text-base font-semibold tracking-tight wrap-anywhere">{siteName}</span>
          </div>
        </GlareHover>
        <div className="relative flex min-w-0 items-center justify-center px-5 pt-12 pb-8 sm:px-10 md:py-12">
          <div className="absolute end-3 top-2 md:end-4 md:top-4">
            <LocaleSwitch />
          </div>
          <div className="w-full max-w-sm">{children}</div>
        </div>
      </div>
    </main>
  )
}
