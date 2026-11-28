import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { m } from '@/paraglide/messages.js'
import { getLocale, locales, setLocale } from '@/paraglide/runtime.js'
import { Check, Languages } from 'lucide-react'

const localeNames = {
  'zh-CN': '简体中文',
  en: 'English',
}

export function LocaleSwitch() {
  const currentLocale = getLocale()
  const label = m.locale_switch()

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger
        aria-label={label}
        title={label}
        render={<Button variant="ghost" size="icon" className="scale-95 rounded-full" />}
      >
        <Languages aria-hidden="true" className="size-[1.2rem]" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {locales.map((locale) => (
          <DropdownMenuItem
            key={locale}
            lang={locale}
            aria-current={currentLocale === locale}
            onClick={() => void setLocale(locale)}
          >
            {localeNames[locale]}
            {currentLocale === locale && <Check aria-hidden="true" className="ms-auto" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
