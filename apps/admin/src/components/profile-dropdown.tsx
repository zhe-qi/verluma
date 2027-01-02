import { GITHUB_REPOSITORY_URL, GitHubIcon } from '@/assets/github'
import { SignOutDialog } from '@/components/sign-out-dialog'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { preloadSettingsModal } from '@/features/settings/settings-modal-host'
import useDialogState from '@/hooks/use-dialog-state'
import { displayUserName } from '@/lib/preset-labels'
import { m } from '@/paraglide/messages.js'
import { useAuthStore, useProfileImage } from '@/stores/auth-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useAppHotkeys, useFormatForAria, useFormatForDisplay } from '@tanstack/react-hotkeys'

function ProfileAvatar({
  src,
  name,
  decorative = false,
}: {
  readonly src?: string | null
  readonly name: string
  readonly decorative?: boolean
}) {
  return (
    <Avatar aria-hidden={decorative || undefined}>
      <AvatarImage src={src || '/images/avatar.jpg'} alt={decorative ? '' : name} />
      <AvatarFallback>{name.slice(0, 2).toUpperCase()}</AvatarFallback>
    </Avatar>
  )
}

export function ProfileDropdown() {
  const [open, setOpen] = useDialogState()
  const user = useAuthStore((state) => state.auth.user)
  const profileImage = useProfileImage()
  const displayName = user ? displayUserName(user) : m.user_signed_out()

  return (
    <>
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger
          render={<Button variant="ghost" className="relative h-8 w-8 rounded-full" />}
        >
          <ProfileAvatar src={profileImage} name={displayName} />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-56" align="end">
          <ProfileMenuItems showGitHub onSignOut={() => setOpen(true)} />
        </DropdownMenuContent>
      </DropdownMenu>

      <SignOutDialog open={!!open} onOpenChange={setOpen} />
    </>
  )
}

export function ProfileMenuItems({
  onSignOut,
  showAvatar = false,
  showGitHub = false,
}: {
  readonly onSignOut: () => void
  readonly showAvatar?: boolean
  readonly showGitHub?: boolean
}) {
  const openSettings = useSettingsModalStore((state) => state.openSettings)
  const shortcut = useAppHotkeys()['settings.toggle'].hotkey
  const formatForAria = useFormatForAria()
  const formatForDisplay = useFormatForDisplay()
  const user = useAuthStore((state) => state.auth.user)
  const profileImage = useProfileImage()
  const displayName = user ? displayUserName(user) : m.user_signed_out()
  const displayAccount = user?.username ? `@${user.username}` : ''

  return (
    <>
      <DropdownMenuGroup>
        <DropdownMenuLabel className="flex items-center gap-2 font-normal">
          {showAvatar && <ProfileAvatar src={profileImage} name={displayName} decorative />}
          <div className="flex flex-col gap-1.5">
            <p className="text-sm leading-none font-medium">{displayName}</p>
            {displayAccount ? (
              <p className="text-muted-foreground text-xs leading-none">{displayAccount}</p>
            ) : null}
          </div>
        </DropdownMenuLabel>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      <DropdownMenuGroup>
        <DropdownMenuItem
          aria-keyshortcuts={formatForAria(shortcut) || undefined}
          onPointerEnter={preloadSettingsModal}
          onFocus={preloadSettingsModal}
          onClick={() => openSettings()}
        >
          {m.user_menu_account()}
          {shortcut ? (
            <DropdownMenuShortcut>{formatForDisplay(shortcut)}</DropdownMenuShortcut>
          ) : null}
        </DropdownMenuItem>
      </DropdownMenuGroup>
      <DropdownMenuSeparator />
      {showGitHub && (
        <>
          <DropdownMenuItem
            nativeButton={false}
            render={<a href={GITHUB_REPOSITORY_URL} target="_blank" rel="noopener noreferrer" />}
          >
            <GitHubIcon />
            GitHub
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        </>
      )}
      <DropdownMenuItem variant="destructive" onClick={onSignOut}>
        {m.user_menu_sign_out()}
        <DropdownMenuShortcut className="text-current">⇧⌘Q</DropdownMenuShortcut>
      </DropdownMenuItem>
    </>
  )
}
