import { GITHUB_REPOSITORY_URL, GitHubIcon } from '@/assets/github'
import { LocaleMenuItems } from '@/components/locale-switch'
import { ProfileMenuItems } from '@/components/profile-dropdown'
import { Search } from '@/components/search'
import { SignOutDialog } from '@/components/sign-out-dialog'
import { ThemeMenuItems } from '@/components/theme-switch'
import { Button, buttonVariants } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { NotificationBell } from '@/features/system/notifications/notification-bell'
import useDialogState from '@/hooks/use-dialog-state'
import { m } from '@/paraglide/messages.js'
import { Bell, Languages, Menu, SunMoon } from 'lucide-react'

export function MobileHeaderActions() {
  const [signOutOpen, setSignOutOpen] = useDialogState()

  return (
    <>
      <a
        aria-label="GitHub"
        className={buttonVariants({ variant: 'ghost', size: 'icon' })}
        href={GITHUB_REPOSITORY_URL}
        target="_blank"
        rel="noopener noreferrer"
      >
        <GitHubIcon className="size-5" />
      </a>
      <NotificationBell
        renderTrigger={({ anchor, unreadCount, openInbox }) => (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger
              ref={anchor}
              aria-label={m.header_more_actions()}
              render={<Button variant="ghost" size="icon" className="relative" />}
            >
              <Menu aria-hidden="true" className="size-5" />
              {unreadCount > 0 && (
                <span className="bg-destructive absolute end-1 top-1 size-1.5 rounded-full" />
              )}
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-48">
              <Search menuItem />
              <DropdownMenuItem onClick={openInbox}>
                <Bell aria-hidden="true" />
                {m.inbox_center()}
                {unreadCount > 0 && (
                  <span className="text-muted-foreground ms-auto tabular-nums">
                    {unreadCount > 99 ? '99+' : unreadCount}
                  </span>
                )}
              </DropdownMenuItem>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <Languages aria-hidden="true" />
                  {m.locale_switch()}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent side="left">
                  <LocaleMenuItems />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <SunMoon aria-hidden="true" />
                  {m.theme_switch_label()}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent side="left">
                  <ThemeMenuItems />
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              <DropdownMenuSeparator />
              <ProfileMenuItems showAvatar onSignOut={() => setSignOutOpen(true)} />
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      />
      <SignOutDialog open={!!signOutOpen} onOpenChange={setSignOutOpen} />
    </>
  )
}
