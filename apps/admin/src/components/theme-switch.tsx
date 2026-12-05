import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useTheme } from '@/context/theme-provider'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { Check, Moon, Sun } from 'lucide-react'

export function ThemeSwitch() {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon" className="rounded-full" />}>
        <Sun className="size-[1.2rem] scale-100 rotate-0 transition-all dark:scale-0 dark:-rotate-90" />
        <Moon className="absolute size-[1.2rem] scale-0 rotate-90 transition-all dark:scale-100 dark:rotate-0" />
        <span className="sr-only">{m.theme_switch_label()}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <ThemeMenuItems />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function ThemeMenuItems() {
  const { theme, setTheme } = useTheme()

  return (
    <>
      <DropdownMenuItem onClick={() => setTheme('light')}>
        {m.theme_light()}
        <Check size={14} className={cn('ms-auto', theme !== 'light' && 'hidden')} />
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => setTheme('dark')}>
        {m.theme_dark()}
        <Check size={14} className={cn('ms-auto', theme !== 'dark' && 'hidden')} />
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => setTheme('system')}>
        {m.theme_system()}
        <Check size={14} className={cn('ms-auto', theme !== 'system' && 'hidden')} />
      </DropdownMenuItem>
    </>
  )
}
