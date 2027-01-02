import { managedSignInLabel } from '@/app/modules/enterprise-identity.gen'
import { taskCenterPermissions } from '@/app/modules/exports.gen'
import { StatusBadge } from '@/components/status-badge'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { useSidebar } from '@/components/ui/sidebar'
import { useLayout } from '@/context/layout-provider'
import { useTheme } from '@/context/theme-provider'
import { notificationToastKinds, resetNotificationToasts } from '@/lib/notification-preferences'
import { displayUserName } from '@/lib/preset-labels'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'
import { useAuthStore, useProfileImage } from '@/stores/auth-store'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { useTabsStore } from '@/stores/tabs-store'
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog'
import { useCustomHotkeys, type AppHotkeyId } from '@tanstack/react-hotkeys'
import { Copy, KeyRound, Pencil, Smartphone, UserRound } from 'lucide-react'
import { lazy, Suspense, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'

import { ActiveSessionsSettings } from './active-sessions-settings'
import { ChangePasswordDialog } from './change-password-dialog'
import { NotificationPreferenceControl } from './notification-preference-control'
import { PasskeySettings } from './passkey-settings'
import { ProfileDialog } from './profile-dialog'
import { SETTINGS_SECTIONS } from './sections'
import { ShortcutControl, shortcutLabels } from './shortcut-control'
import {
  RegenerateRecoveryCodesDialog,
  TwoFactorDisableDialog,
  TwoFactorEnableDialog,
} from './two-factor-dialogs'
import { useAppearanceSettings } from './use-appearance-settings'
import { useLayoutSettings } from './use-layout-settings'
import { useTableSettings } from './use-table-settings'
import { useWindowGeometry, type ResizeEdge } from './use-window-geometry'
import { SettingsWorkspace } from './workspace'

const AvatarDialog = lazy(() => import('./avatar/dialog'))

const RESIZE_HANDLES: readonly { readonly edge: ResizeEdge; readonly className: string }[] = [
  { edge: 'n', className: 'inset-x-3 top-0 h-1.5 cursor-ns-resize' },
  { edge: 's', className: 'inset-x-3 bottom-0 h-1.5 cursor-ns-resize' },
  { edge: 'w', className: 'inset-y-3 left-0 w-1.5 cursor-ew-resize' },
  { edge: 'e', className: 'inset-y-3 right-0 w-1.5 cursor-ew-resize' },
  { edge: 'nw', className: 'top-0 left-0 size-3.5 cursor-nwse-resize' },
  { edge: 'ne', className: 'top-0 right-0 size-3.5 cursor-nesw-resize' },
  { edge: 'sw', className: 'bottom-0 left-0 size-3.5 cursor-nesw-resize' },
  { edge: 'se', className: 'right-0 bottom-0 size-3.5 cursor-nwse-resize' },
]

export function SettingsModal() {
  const { resetCustomHotkeys } = useCustomHotkeys()
  const open = useSettingsModalStore((state) => state.open)
  const section = useSettingsModalStore((state) => state.section)
  const history = useSettingsModalStore((state) => state.history)
  const historyIndex = useSettingsModalStore((state) => state.historyIndex)
  const setOpen = useSettingsModalStore((state) => state.setOpen)
  const selectSection = useSettingsModalStore((state) => state.selectSection)
  const goBack = useSettingsModalStore((state) => state.goBack)
  const goForward = useSettingsModalStore((state) => state.goForward)

  const user = useAuthStore((state) => state.auth.user)
  const profileImage = useProfileImage()
  const savingAvatar = useAuthStore(({ auth }) => Boolean(auth.pendingAvatar))
  const twoFactorAvailable = user?.twoFactorAvailable === true
  const canRegenerateCodes = twoFactorAvailable && user.twoFactorEnabled && !user.enterpriseManaged
  const { resetTheme } = useTheme()
  const { settingsModalStyle, resetLayout } = useLayout()
  const { setWidth: setSidebarWidth } = useSidebar()
  const setTabCacheEnabled = useTabsStore((state) => state.setCacheEnabled)
  const popupRef = useRef<HTMLDivElement>(null)
  const { rect, interacting, startDrag, startResize, resetGeometry } = useWindowGeometry(
    open,
    popupRef,
  )
  const [peeking, setPeeking] = useState(false)
  const [avatarOpen, setAvatarOpen] = useState(false)
  const [profileDialogOpen, setProfileDialogOpen] = useState(false)
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false)
  const [twoFactorEnableOpen, setTwoFactorEnableOpen] = useState(false)
  const [twoFactorDisableOpen, setTwoFactorDisableOpen] = useState(false)
  const [recoveryCodesOpen, setRecoveryCodesOpen] = useState(false)

  useEffect(() => {
    if (!open) {
      setPeeking(false)
      setAvatarOpen(false)
      setProfileDialogOpen(false)
      setPasswordDialogOpen(false)
      setTwoFactorEnableOpen(false)
      setTwoFactorDisableOpen(false)
      setRecoveryCodesOpen(false)
      return
    }
    const frame = requestAnimationFrame(() => {
      const popup = popupRef.current
      if (popup && !popup.contains(document.activeElement)) {
        popup.focus({ preventScroll: true })
      }
    })
    return () => cancelAnimationFrame(frame)
  }, [open])

  const displayName = user ? displayUserName(user) : m.user_signed_out()
  const initial = displayName.trim().charAt(0).toUpperCase() || null

  function handleOpenChange(nextOpen: boolean) {
    if (!nextOpen) {
      setPeeking(false)
    }
    setOpen(nextOpen)
  }

  function handleResetAll() {
    resetTheme()
    resetLayout()
    setTabCacheEnabled(false)
    setSidebarWidth(undefined)
    resetCustomHotkeys()
    if (user) {
      resetNotificationToasts(user.id)
    }
    toast.success(m.settings_preferences_restored())
  }

  async function handleCopyUserId() {
    if (!user?.id) {
      return
    }
    try {
      await navigator.clipboard.writeText(user.id)
      toast.success(m.settings_copied({ label: m.settings_user_id() }))
    } catch {
      toast.error(m.settings_copy_failed())
    }
  }

  const appearanceSettings = useAppearanceSettings(handleResetAll)
  const layout = useLayoutSettings()
  const tables = useTableSettings()

  return (
    <>
      <DialogPrimitive.Root open={open} onOpenChange={handleOpenChange}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Backdrop
            data-slot="settings-modal-backdrop"
            data-settings-style={settingsModalStyle}
            data-peeking={peeking ? 'true' : undefined}
            className="lg-backdrop data-open:animate-in data-open:fade-in-0 data-closed:animate-out data-closed:fade-out-0 fixed inset-0 isolate z-50 duration-150"
          />
          <DialogPrimitive.Popup
            ref={popupRef}
            tabIndex={-1}
            data-slot="settings-glass-window"
            data-settings-style={settingsModalStyle}
            data-peeking={peeking ? 'true' : undefined}
            data-interacting={interacting ? 'true' : undefined}
            initialFocus={false}
            style={
              rect
                ? {
                    left: `${rect.x}px`,
                    top: `${rect.y}px`,
                    width: `${rect.width}px`,
                    height: `${rect.height}px`,
                  }
                : undefined
            }
            className={cn(
              'lg-window text-popover-foreground data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 fixed z-50 overflow-hidden rounded-2xl text-sm outline-none sm:rounded-[22px]',
              !rect &&
                'start-1/2 top-1/2 h-[min(86svh,700px)] w-[min(920px,calc(100vw-1rem))] -translate-x-1/2 -translate-y-1/2 sm:h-[min(680px,calc(100svh-3rem))] sm:w-[min(920px,calc(100vw-2rem))] rtl:translate-x-1/2',
            )}
          >
            <DialogPrimitive.Title className="sr-only">{m.settings_title()}</DialogPrimitive.Title>
            <DialogPrimitive.Description className="sr-only">
              {SETTINGS_SECTIONS[section].description}
            </DialogPrimitive.Description>

            {RESIZE_HANDLES.map(({ edge, className }) => (
              <div
                key={edge}
                aria-hidden="true"
                data-resize-edge={edge}
                onPointerDown={startResize(edge)}
                className={cn('absolute z-30 hidden touch-none md:block', className)}
              />
            ))}

            <SettingsWorkspace
              section={section}
              modalStyle={settingsModalStyle}
              canGoBack={historyIndex > 0}
              canGoForward={historyIndex < history.length - 1}
              onGoBack={goBack}
              onGoForward={goForward}
              onSectionChange={selectSection}
              onClose={() => handleOpenChange(false)}
              peeking={peeking}
              onPeekingChange={setPeeking}
              onDragStart={startDrag}
              onResetGeometry={resetGeometry}
              account={{
                editAvatar: savingAvatar ? undefined : () => setAvatarOpen(true),
                name: displayName,
                subtitle: user?.username ? `@${user.username}` : m.settings_account_subtitle(),
                image: profileImage || '/images/avatar.jpg',
                initial,
              }}
              items={{
                ...appearanceSettings,
                layout,
                tables,
                shortcuts: (Object.keys(shortcutLabels) as AppHotkeyId[]).map((id) => ({
                  title: shortcutLabels[id](),
                  description:
                    id === 'command-menu.open' ? m.settings_shortcut_find_description() : undefined,
                  keywords: m.settings_shortcut_keywords(),
                  control: <ShortcutControl id={id} />,
                })),
                notifications: user
                  ? notificationToastKinds.flatMap((kind) => {
                      if (kind !== 'notice' && taskCenterPermissions.length === 0) {
                        return []
                      }
                      const title = {
                        notice: m.settings_notification_notice,
                        import: m.settings_notification_import,
                        export: m.settings_notification_export,
                      }[kind]()
                      return [
                        {
                          title,
                          control: (
                            <NotificationPreferenceControl
                              userId={user.id}
                              kind={kind}
                              label={title}
                            />
                          ),
                        },
                      ]
                    })
                  : [],
                profile: [
                  {
                    title: m.settings_avatar(),
                    control: (
                      <Button
                        variant="ghost"
                        size="icon-lg"
                        className="size-10 rounded-full"
                        aria-label={m.avatar_edit()}
                        disabled={!user || savingAvatar}
                        onClick={() => setAvatarOpen(true)}
                      >
                        <Avatar className="size-10 ring-1 ring-white/25">
                          <AvatarImage src={profileImage || '/images/avatar.jpg'} alt="" />
                          <AvatarFallback>
                            {initial ?? <UserRound className="size-4" />}
                          </AvatarFallback>
                        </Avatar>
                      </Button>
                    ),
                  },
                  {
                    title: m.settings_display_name(),
                    description: user?.name ?? m.settings_unset(),
                    keywords: m.settings_display_name_keywords(),
                    control: (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!user}
                        className="lg-pill border-transparent shadow-none"
                        onClick={() => setProfileDialogOpen(true)}
                      >
                        <Pencil className="size-3.5" />
                        {m.settings_edit()}
                      </Button>
                    ),
                  },
                  {
                    title: m.settings_username(),
                    description: user?.username ? `@${user.username}` : m.settings_username_unset(),
                    keywords: m.settings_username_keywords(),
                    control: (
                      <span className="text-muted-foreground text-xs">
                        {user?.enterpriseManaged
                          ? managedSignInLabel()
                          : m.settings_password_sign_in()}
                      </span>
                    ),
                  },
                ],
                security: [
                  {
                    title: m.settings_passkey(),
                    description: m.settings_passkey_description(),
                    keywords: m.settings_passkey_keywords(),
                    detail: <PasskeySettings />,
                  },
                  ...(user?.enterpriseManaged
                    ? []
                    : [
                        {
                          title: m.settings_change_password(),
                          description: m.settings_change_password_description(),
                          keywords: m.settings_change_password_keywords(),
                          control: (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="lg-pill border-transparent shadow-none"
                              onClick={() => setPasswordDialogOpen(true)}
                            >
                              <KeyRound className="size-3.5" />
                              {m.settings_change_password()}
                            </Button>
                          ),
                        },
                      ]),
                  ...(twoFactorAvailable
                    ? [
                        {
                          title: m.settings_two_factor(),
                          description: m.settings_two_factor_description(),
                          keywords: m.settings_two_factor_keywords(),
                          control: (
                            <div className="flex items-center gap-2">
                              {user.twoFactorEnabled ? (
                                <StatusBadge tone="success">{m.settings_enabled()}</StatusBadge>
                              ) : (
                                <StatusBadge tone="neutral">{m.settings_disabled()}</StatusBadge>
                              )}
                              <Button
                                type="button"
                                disabled={user.twoFactorRequired && user.twoFactorEnabled}
                                variant={user.twoFactorEnabled ? 'outline' : 'default'}
                                size="sm"
                                className={
                                  user.twoFactorEnabled
                                    ? 'lg-pill border-transparent shadow-none'
                                    : undefined
                                }
                                onClick={() =>
                                  user.twoFactorEnabled
                                    ? setTwoFactorDisableOpen(true)
                                    : setTwoFactorEnableOpen(true)
                                }
                              >
                                <Smartphone className="size-3.5" />
                                {user.twoFactorEnabled
                                  ? user.twoFactorRequired
                                    ? m.step_up_required_badge()
                                    : m.settings_disable_2fa()
                                  : m.settings_enable_2fa()}
                              </Button>
                            </div>
                          ),
                        },
                      ]
                    : []),
                  {
                    title: m.settings_active_sessions(),
                    description: m.settings_active_sessions_description(),
                    keywords: m.settings_active_sessions_keywords(),
                    detail: <ActiveSessionsSettings />,
                  },
                  ...(canRegenerateCodes
                    ? [
                        {
                          title: m.settings_recovery_codes(),
                          description: m.settings_recovery_codes_description(),
                          control: (
                            <Button
                              variant="outline"
                              size="sm"
                              className="lg-pill"
                              onClick={() => setRecoveryCodesOpen(true)}
                            >
                              {m.settings_recovery_regenerate()}
                            </Button>
                          ),
                        },
                      ]
                    : []),
                ],
                access: [
                  {
                    title: m.settings_department(),
                    description: user?.departmentName ?? m.settings_unassigned(),
                  },
                  {
                    title: m.settings_data_access(),
                    description: user ? m.settings_data_access_per_operation() : '—',
                    keywords: m.settings_data_access_keywords(),
                  },
                  {
                    title: m.settings_roles(),
                    description: user?.roles.length
                      ? user.roles.join(getLocale() === 'en' ? ', ' : '、')
                      : m.settings_unassigned(),
                    control: user?.isSuperAdmin ? (
                      <Badge variant="secondary">{m.settings_super_admin()}</Badge>
                    ) : null,
                  },
                  {
                    title: m.settings_user_id(),
                    description: user?.id ?? '—',
                    keywords: m.settings_user_id_keywords(),
                    control: user?.id ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="icon-sm"
                        aria-label={m.settings_copy()}
                        className="lg-pill border-transparent shadow-none"
                        onClick={() => void handleCopyUserId()}
                      >
                        <Copy className="size-3.5" />
                      </Button>
                    ) : null,
                  },
                  {
                    title: m.settings_granted_permissions(),
                    detail: (
                      <div className="flex flex-wrap gap-1.5">
                        {user?.isSuperAdmin ? (
                          <Badge variant="secondary">{m.settings_super_admin_access()}</Badge>
                        ) : user?.permissions.length ? (
                          user.permissions.map((permission) => (
                            <Badge
                              key={permission}
                              variant="outline"
                              className="h-auto max-w-full font-mono wrap-anywhere whitespace-normal"
                            >
                              {permission}
                            </Badge>
                          ))
                        ) : (
                          <span className="text-muted-foreground text-xs">
                            {m.settings_no_permissions()}
                          </span>
                        )}
                      </div>
                    ),
                  },
                ],
              }}
            />
          </DialogPrimitive.Popup>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>

      {open && avatarOpen && user && (
        <Suspense fallback={null}>
          <AvatarDialog key={user.id} profile={user} close={() => setAvatarOpen(false)} />
        </Suspense>
      )}
      {user ? (
        <ProfileDialog
          open={profileDialogOpen}
          onOpenChange={setProfileDialogOpen}
          profile={user}
        />
      ) : null}

      <ChangePasswordDialog open={passwordDialogOpen} onOpenChange={setPasswordDialogOpen} />

      {twoFactorAvailable && (
        <>
          <TwoFactorEnableDialog open={twoFactorEnableOpen} onOpenChange={setTwoFactorEnableOpen} />
          <TwoFactorDisableDialog
            open={twoFactorDisableOpen}
            onOpenChange={setTwoFactorDisableOpen}
          />
        </>
      )}

      {open && recoveryCodesOpen && canRegenerateCodes ? (
        <RegenerateRecoveryCodesDialog key={user.id} onClose={() => setRecoveryCodesOpen(false)} />
      ) : null}
    </>
  )
}
