import { ThemeColorPicker } from '@/components/theme-color-picker'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useLayout } from '@/context/layout-provider'
import { useTheme } from '@/context/theme-provider'
import { DATA_SCOPE_LABELS } from '@/lib/data-scope'
import { applyServerError } from '@/lib/error-handler'
import { orpc, orpcClient } from '@/lib/orpc'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { getLocale } from '@/paraglide/runtime.js'
import { useAuthStore } from '@/stores/auth-store'
import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog'
import { useQueryClient } from '@tanstack/react-query'
import { useNavigate, useSearch } from '@tanstack/react-router'
import {
  KeyRound,
  Monitor,
  Moon,
  Pencil,
  RotateCcw,
  Smartphone,
  Sun,
  UserRound,
  type LucideIcon,
} from 'lucide-react'
import { useState } from 'react'
import { toast } from 'sonner'

import { ChangePasswordDialog } from './change-password-dialog'
import { PasskeySettings } from './passkey-settings'
import { ProfileDialog } from './profile-dialog'
import { DEFAULT_SETTINGS_SECTION } from './sections'
import { TwoFactorDisableDialog, TwoFactorEnableDialog } from './two-factor-dialogs'
import { SettingsWorkspace } from './workspace'

const THEME_OPTIONS = [
  { value: 'light', label: m.settings_light(), icon: Sun },
  { value: 'dark', label: m.settings_dark(), icon: Moon },
  { value: 'system', label: m.settings_system_theme(), icon: Monitor },
] as const

const LAYOUT_VARIANT_OPTIONS = [
  { value: 'inset', label: m.settings_inset() },
  { value: 'sidebar', label: m.settings_standard() },
  { value: 'floating', label: m.settings_floating() },
] as const

const LAYOUT_COLLAPSIBLE_OPTIONS = [
  { value: 'icon', label: m.settings_collapse_icons() },
  { value: 'offcanvas', label: m.settings_collapse_hidden() },
] as const

const LAYOUT_NAV_MODE_OPTIONS = [
  { value: 'accordion', label: m.settings_accordion() },
  { value: 'multiple', label: m.settings_multi_expand() },
] as const

const TABLE_SCROLL_MODE_OPTIONS = [
  { value: 'page', label: m.settings_page_scroll() },
  { value: 'card', label: m.settings_card_scroll() },
] as const

const TAB_BAR_STYLE_OPTIONS = [
  { value: 'fused', label: m.settings_tab_bar_style_fused() },
  { value: 'classic', label: m.settings_tab_bar_style_classic() },
] as const

interface SegmentedOption<T extends string> {
  readonly value: T
  readonly label: string
  readonly icon?: LucideIcon
}

interface SegmentedControlProps<T extends string> {
  readonly value: T
  readonly options: readonly SegmentedOption<T>[]
  readonly onChange: (value: T) => void
  readonly ariaLabel: string
}

function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  ariaLabel,
}: SegmentedControlProps<T>) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className="border-border bg-muted inline-flex w-full items-center gap-0.5 rounded-lg border p-0.5 @xl/settings-panel:w-auto"
    >
      {options.map((option) => {
        const Icon = option.icon
        const active = option.value === value
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(option.value)}
            className={cn(
              'focus-visible:ring-ring inline-flex min-h-8 min-w-0 flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-md px-1.5 py-1 text-xs transition-colors outline-none focus-visible:ring-2 @xl/settings-panel:flex-none @xl/settings-panel:px-2.5',
              active
                ? 'bg-card text-foreground font-semibold shadow-sm'
                : 'text-muted-foreground hover:text-foreground font-medium',
            )}
          >
            {Icon ? (
              <Icon aria-hidden="true" className="hidden size-3.5 @sm/settings:block" />
            ) : null}
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

interface PaddingNumberInputProps {
  readonly id: string
  readonly label: string
  readonly value: number
  readonly onChange: (value: number) => void
}

function PaddingNumberInput({ id, label, value, onChange }: PaddingNumberInputProps) {
  return (
    <div className="space-y-2">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      <div className="flex items-center gap-2">
        <Input
          id={id}
          type="number"
          min={0}
          max={64}
          step={2}
          value={value}
          onChange={(event) => {
            const nextValue = event.target.valueAsNumber
            if (Number.isFinite(nextValue)) {
              onChange(nextValue)
            }
          }}
          className="w-full tabular-nums"
        />
        <span className="text-muted-foreground text-sm">px</span>
      </div>
    </div>
  )
}

export function Settings() {
  const section =
    useSearch({ strict: false, select: (search) => search.section }) ?? DEFAULT_SETTINGS_SECTION
  const navigate = useNavigate()
  const user = useAuthStore((state) => state.auth.user)
  const setProfile = useAuthStore((state) => state.auth.setProfile)
  const queryClient = useQueryClient()
  const { theme, setTheme, resetTheme } = useTheme()
  const {
    variant,
    setVariant,
    collapsible,
    setCollapsible,
    navMode,
    setNavMode,
    contentPadding,
    setContentPadding,
    defaultContentPadding,
    tableScrollMode,
    setTableScrollMode,
    tabBarStyle,
    setTabBarStyle,
    resetLayout,
  } = useLayout()
  const [paddingDialogOpen, setPaddingDialogOpen] = useState(false)
  const [draftHorizontalPadding, setDraftHorizontalPadding] = useState(contentPadding.horizontal)
  const [draftVerticalPadding, setDraftVerticalPadding] = useState(contentPadding.vertical)
  const [avatarDialogOpen, setAvatarDialogOpen] = useState(false)
  const [savingAvatar, setSavingAvatar] = useState(false)
  const [profileDialogOpen, setProfileDialogOpen] = useState(false)
  const [passwordDialogOpen, setPasswordDialogOpen] = useState(false)
  const [twoFactorEnableOpen, setTwoFactorEnableOpen] = useState(false)
  const [twoFactorDisableOpen, setTwoFactorDisableOpen] = useState(false)

  const dataScopeLabel = user ? DATA_SCOPE_LABELS[user.dataScope] : '—'
  const initial = user?.name.trim().charAt(0).toUpperCase() || null

  async function handleResetAvatar() {
    setSavingAvatar(true)
    try {
      await orpcClient.auth.updateAvatar({ objectKey: null })
      const me = await orpcClient.auth.me()
      setProfile(me)
      void queryClient.invalidateQueries({ queryKey: orpc.auth.me.key() })
      setAvatarDialogOpen(false)
      toast.success(m.settings_avatar_restored())
    } catch (error) {
      applyServerError(error)
    } finally {
      setSavingAvatar(false)
    }
  }

  function openPaddingDialog() {
    setDraftHorizontalPadding(contentPadding.horizontal)
    setDraftVerticalPadding(contentPadding.vertical)
    setPaddingDialogOpen(true)
  }

  function restoreDefaultPaddingDraft() {
    setDraftHorizontalPadding(defaultContentPadding.horizontal)
    setDraftVerticalPadding(defaultContentPadding.vertical)
  }

  function handleSavePadding() {
    setContentPadding({
      horizontal: draftHorizontalPadding,
      vertical: draftVerticalPadding,
    })
    setPaddingDialogOpen(false)
    toast.success(m.settings_padding_updated())
  }

  function handleResetAll() {
    resetTheme()
    resetLayout()
    toast.success(m.settings_preferences_restored())
  }

  return (
    <>
      <SettingsWorkspace
        section={section}
        onSectionChange={(section) => void navigate({ to: '/settings', search: { section } })}
        items={{
          appearance: [
            {
              title: m.settings_color_mode(),
              description: m.settings_color_mode_description(),
              keywords: m.settings_color_mode_keywords(),
              control: (
                <SegmentedControl
                  value={theme}
                  options={THEME_OPTIONS}
                  onChange={setTheme}
                  ariaLabel={m.settings_color_mode()}
                />
              ),
            },
            {
              title: m.settings_theme_color(),
              description: m.settings_theme_color_description(),
              keywords: m.settings_theme_color_keywords(),
              control: <ThemeColorPicker showValue />,
            },
          ],
          layout: [
            {
              title: m.settings_sidebar_style(),
              description: m.settings_sidebar_style_description(),
              keywords: m.settings_sidebar_style_keywords(),
              control: (
                <SegmentedControl
                  value={variant}
                  options={LAYOUT_VARIANT_OPTIONS}
                  onChange={setVariant}
                  ariaLabel={m.settings_sidebar_style()}
                />
              ),
            },
            {
              title: m.settings_tab_bar_style(),
              description: m.settings_tab_bar_style_description(),
              keywords: m.settings_tab_bar_style_keywords(),
              control: (
                <SegmentedControl
                  value={tabBarStyle}
                  options={TAB_BAR_STYLE_OPTIONS}
                  onChange={setTabBarStyle}
                  ariaLabel={m.settings_tab_bar_style()}
                />
              ),
            },
            {
              title: m.settings_collapse(),
              description: m.settings_collapse_description(),
              keywords: m.settings_collapse_keywords(),
              control: (
                <SegmentedControl
                  value={collapsible}
                  options={LAYOUT_COLLAPSIBLE_OPTIONS}
                  onChange={setCollapsible}
                  ariaLabel={m.settings_sidebar_collapse()}
                />
              ),
            },
            {
              title: m.settings_nav_groups(),
              description: m.settings_nav_groups_description(),
              keywords: m.settings_nav_groups_keywords(),
              control: (
                <SegmentedControl
                  value={navMode}
                  options={LAYOUT_NAV_MODE_OPTIONS}
                  onChange={setNavMode}
                  ariaLabel={m.settings_nav_groups_aria()}
                />
              ),
            },
            {
              title: m.settings_content_padding(),
              description: m.settings_padding_value({
                horizontal: contentPadding.horizontal,
                vertical: contentPadding.vertical,
              }),
              keywords: m.settings_content_padding_keywords(),
              control: (
                <Button type="button" variant="outline" size="sm" onClick={openPaddingDialog}>
                  <Pencil className="size-3.5" />
                  {m.settings_edit()}
                </Button>
              ),
            },
          ],
          tables: [
            {
              title: m.settings_scroll_mode(),
              description: m.settings_scroll_description(),
              keywords: m.settings_scroll_keywords(),
              control: (
                <SegmentedControl
                  value={tableScrollMode}
                  options={TABLE_SCROLL_MODE_OPTIONS}
                  onChange={setTableScrollMode}
                  ariaLabel={m.settings_table_scroll_mode()}
                />
              ),
            },
          ],
          profile: [
            {
              title: m.settings_avatar(),
              control: (
                <div className="flex items-center gap-3">
                  <Avatar className="size-10">
                    <AvatarImage src={user?.avatarUrl || '/images/avatar.jpg'} alt="" />
                    <AvatarFallback>{initial ?? <UserRound className="size-4" />}</AvatarFallback>
                  </Avatar>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={!user}
                    onClick={() => setAvatarDialogOpen(true)}
                  >
                    <Pencil className="size-3.5" />
                    {m.settings_edit_avatar()}
                  </Button>
                </div>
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
                  {m.settings_password_sign_in()}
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
            {
              title: m.settings_change_password(),
              description: m.settings_change_password_description(),
              keywords: m.settings_change_password_keywords(),
              control: (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setPasswordDialogOpen(true)}
                >
                  <KeyRound className="size-3.5" />
                  {m.settings_change_password()}
                </Button>
              ),
            },
            {
              title: m.settings_two_factor(),
              description: m.settings_two_factor_description(),
              keywords: m.settings_two_factor_keywords(),
              control: (
                <div className="flex items-center gap-2">
                  {user?.twoFactorEnabled ? (
                    <Badge variant="secondary">{m.settings_enabled()}</Badge>
                  ) : (
                    <Badge variant="outline">{m.settings_disabled()}</Badge>
                  )}
                  <Button
                    type="button"
                    variant={user?.twoFactorEnabled ? 'outline' : 'default'}
                    size="sm"
                    onClick={() =>
                      user?.twoFactorEnabled
                        ? setTwoFactorDisableOpen(true)
                        : setTwoFactorEnableOpen(true)
                    }
                  >
                    <Smartphone className="size-3.5" />
                    {user?.twoFactorEnabled ? m.settings_disable_2fa() : m.settings_enable_2fa()}
                  </Button>
                </div>
              ),
            },
          ],

          access: [
            {
              title: m.settings_department(),
              description: user?.departmentName ?? m.settings_unassigned(),
            },
            {
              title: m.settings_data_access(),
              description: dataScopeLabel,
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
        resetControl={
          <AlertDialog>
            <AlertDialogPrimitive.Trigger
              render={<Button type="button" variant="outline" size="sm" />}
            >
              <RotateCcw />
              {m.settings_restore_preferences()}
            </AlertDialogPrimitive.Trigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{m.settings_confirm_restore_preferences()}</AlertDialogTitle>
                <AlertDialogDescription>
                  {m.settings_restore_preferences_description()}
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>{m.settings_cancel()}</AlertDialogCancel>
                <AlertDialogCancel variant="default" onClick={handleResetAll}>
                  {m.settings_restore_defaults()}
                </AlertDialogCancel>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        }
      />

      <Dialog open={paddingDialogOpen} onOpenChange={setPaddingDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{m.settings_adjust_padding()}</DialogTitle>
            <DialogDescription>{m.settings_adjust_padding_description()}</DialogDescription>
          </DialogHeader>

          <div className="grid gap-4 py-2 sm:grid-cols-2">
            <PaddingNumberInput
              id="content-padding-horizontal"
              label={m.settings_horizontal_padding()}
              value={draftHorizontalPadding}
              onChange={setDraftHorizontalPadding}
            />
            <PaddingNumberInput
              id="content-padding-vertical"
              label={m.settings_vertical_padding()}
              value={draftVerticalPadding}
              onChange={setDraftVerticalPadding}
            />
          </div>

          <p className="text-muted-foreground text-xs">
            {m.settings_default_padding(defaultContentPadding)}
          </p>

          <DialogFooter className="sm:justify-between">
            <Button type="button" variant="outline" onClick={restoreDefaultPaddingDraft}>
              <RotateCcw className="size-3.5" />
              {m.settings_restore_defaults()}
            </Button>
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <Button type="button" variant="outline" onClick={() => setPaddingDialogOpen(false)}>
                {m.settings_cancel()}
              </Button>
              <Button type="button" onClick={handleSavePadding}>
                {m.settings_save()}
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={avatarDialogOpen} onOpenChange={setAvatarDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{m.settings_edit_avatar()}</DialogTitle>
            <DialogDescription>{m.settings_avatar_description()}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={savingAvatar}
              onClick={() => setAvatarDialogOpen(false)}
            >
              {m.settings_close()}
            </Button>
            <Button type="button" disabled={savingAvatar} onClick={() => void handleResetAvatar()}>
              {savingAvatar ? m.settings_avatar_restoring() : m.settings_restore_default_avatar()}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {user ? (
        <ProfileDialog
          open={profileDialogOpen}
          onOpenChange={setProfileDialogOpen}
          profile={user}
        />
      ) : null}

      <ChangePasswordDialog open={passwordDialogOpen} onOpenChange={setPasswordDialogOpen} />

      <TwoFactorEnableDialog open={twoFactorEnableOpen} onOpenChange={setTwoFactorEnableOpen} />

      <TwoFactorDisableDialog open={twoFactorDisableOpen} onOpenChange={setTwoFactorDisableOpen} />
    </>
  )
}
