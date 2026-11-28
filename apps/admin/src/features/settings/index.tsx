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
  { value: 'light', label: '浅色', icon: Sun },
  { value: 'dark', label: '深色', icon: Moon },
  { value: 'system', label: '跟随系统', icon: Monitor },
] as const

const LAYOUT_VARIANT_OPTIONS = [
  { value: 'inset', label: '内嵌' },
  { value: 'sidebar', label: '标准' },
  { value: 'floating', label: '悬浮' },
] as const

const LAYOUT_COLLAPSIBLE_OPTIONS = [
  { value: 'icon', label: '图标收起' },
  { value: 'offcanvas', label: '完全隐藏' },
] as const

const LAYOUT_NAV_MODE_OPTIONS = [
  { value: 'accordion', label: '手风琴' },
  { value: 'multiple', label: '多组展开' },
] as const

const TABLE_SCROLL_MODE_OPTIONS = [
  { value: 'page', label: '页面滚动' },
  { value: 'card', label: '卡片滚动' },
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
      toast.success('已恢复默认头像')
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
    toast.success('内容区内边距已更新')
  }

  function handleResetAll() {
    resetTheme()
    resetLayout()
    toast.success('已恢复默认控制台偏好')
  }

  return (
    <>
      <SettingsWorkspace
        section={section}
        onSectionChange={(section) => void navigate({ to: '/settings', search: { section } })}
        items={{
          appearance: [
            {
              title: '色彩模式',
              description: '跟随系统会随操作系统明暗设置自动切换。',
              keywords: '浅色 深色 明暗 夜间 跟随系统 主题',
              control: (
                <SegmentedControl
                  value={theme}
                  options={THEME_OPTIONS}
                  onChange={setTheme}
                  ariaLabel="色彩模式"
                />
              ),
            },
            {
              title: '主题色',
              description: '默认使用黑白中性色，可自定义强调色。',
              keywords: '强调色 配色 自定义颜色 主题',
              control: <ThemeColorPicker showValue />,
            },
          ],
          layout: [
            {
              title: '侧边栏风格',
              description: '影响导航栏与内容区的组合方式。',
              keywords: '导航栏 内嵌 悬浮 标准',
              control: (
                <SegmentedControl
                  value={variant}
                  options={LAYOUT_VARIANT_OPTIONS}
                  onChange={setVariant}
                  ariaLabel="侧边栏风格"
                />
              ),
            },
            {
              title: '折叠方式',
              description: '侧边栏收起后的占位形态。',
              keywords: '侧边栏 导航栏 图标收起 完全隐藏',
              control: (
                <SegmentedControl
                  value={collapsible}
                  options={LAYOUT_COLLAPSIBLE_OPTIONS}
                  onChange={setCollapsible}
                  ariaLabel="侧边栏折叠方式"
                />
              ),
            },
            {
              title: '分组展开方式',
              description: '手风琴同一时刻仅展开一个导航分组，多组展开可同时保留多个。',
              keywords: '侧边栏 导航栏 手风琴 多组展开',
              control: (
                <SegmentedControl
                  value={navMode}
                  options={LAYOUT_NAV_MODE_OPTIONS}
                  onChange={setNavMode}
                  ariaLabel="导航分组展开方式"
                />
              ),
            },
            {
              title: '内容区内边距',
              description: `左右 ${contentPadding.horizontal}px · 上下 ${contentPadding.vertical}px`,
              keywords: '页面 间距 留白 内容密度',
              control: (
                <Button type="button" variant="outline" size="sm" onClick={openPaddingDialog}>
                  <Pencil className="size-3.5" />
                  编辑
                </Button>
              ),
            },
          ],
          tables: [
            {
              title: '滚动方式',
              description:
                '页面滚动随整页一起滚动；卡片滚动固定表头工具栏，表格铺满页面并在卡片内滚动。',
              keywords: '列表 滚动 表头 页面滚动 卡片滚动',
              control: (
                <SegmentedControl
                  value={tableScrollMode}
                  options={TABLE_SCROLL_MODE_OPTIONS}
                  onChange={setTableScrollMode}
                  ariaLabel="表格滚动方式"
                />
              ),
            },
          ],
          profile: [
            {
              title: '头像',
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
                    编辑头像
                  </Button>
                </div>
              ),
            },
            {
              title: '显示名称',
              description: user?.name ?? '未设置',
              keywords: '姓名 昵称',
              control: (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!user}
                  onClick={() => setProfileDialogOpen(true)}
                >
                  <Pencil className="size-3.5" />
                  编辑
                </Button>
              ),
            },
            {
              title: '登录账号',
              description: user?.username ? `@${user.username}` : '未设置用户名',
              keywords: '用户名',
              control: <span className="text-muted-foreground text-xs">用户名 + 密码登录</span>,
            },
          ],
          security: [
            {
              title: '通行密钥',
              description: '使用设备解锁或安全密钥登录控制台。',
              keywords: 'Passkey WebAuthn Windows Hello 指纹 安全密钥',
              detail: <PasskeySettings />,
            },
            {
              title: '修改密码',
              description: '更新登录密码，可选择同时退出其他设备会话。',
              keywords: '登录密码 其他设备 会话',
              control: (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => setPasswordDialogOpen(true)}
                >
                  <KeyRound className="size-3.5" />
                  修改密码
                </Button>
              ),
            },
            {
              title: '两步验证（2FA / TOTP）',
              description: '登录时需额外输入动态验证码，建议长期开启。',
              keywords: '双因素 双重认证 动态验证码 MFA',
              control: (
                <div className="flex items-center gap-2">
                  {user?.twoFactorEnabled ? (
                    <Badge variant="secondary">已开启</Badge>
                  ) : (
                    <Badge variant="outline">未开启</Badge>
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
                    {user?.twoFactorEnabled ? '关闭两步验证' : '开启两步验证'}
                  </Button>
                </div>
              ),
            },
          ],

          access: [
            { title: '所属部门', description: user?.departmentName ?? '未分配' },
            { title: '数据权限', description: dataScopeLabel, keywords: '数据范围' },
            {
              title: '角色',
              description: user?.roles.length ? user.roles.join('、') : '未分配',
              control: user?.isSuperAdmin ? <Badge variant="secondary">超级管理员</Badge> : null,
            },
            { title: '用户 ID', description: user?.id ?? '—', keywords: '标识 编号' },
            {
              title: '已授予权限点',
              detail: (
                <div className="flex flex-wrap gap-1.5">
                  {user?.isSuperAdmin ? (
                    <Badge variant="secondary">超级管理员 · 全量通行</Badge>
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
                    <span className="text-muted-foreground text-xs">暂无显式权限点</span>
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
              恢复默认偏好
            </AlertDialogPrimitive.Trigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>恢复默认偏好？</AlertDialogTitle>
                <AlertDialogDescription>
                  当前浏览器的界面外观、布局与密度和数据表格偏好将一并恢复默认值。
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel>取消</AlertDialogCancel>
                <AlertDialogCancel variant="default" onClick={handleResetAll}>
                  恢复默认
                </AlertDialogCancel>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        }
      />

      <Dialog open={paddingDialogOpen} onOpenChange={setPaddingDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>调整内容区内边距</DialogTitle>
            <DialogDescription>
              分别设置左右与上下留白，保存后所有内容页立即生效。
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-4 py-2 sm:grid-cols-2">
            <PaddingNumberInput
              id="content-padding-horizontal"
              label="左右内边距"
              value={draftHorizontalPadding}
              onChange={setDraftHorizontalPadding}
            />
            <PaddingNumberInput
              id="content-padding-vertical"
              label="上下内边距"
              value={draftVerticalPadding}
              onChange={setDraftVerticalPadding}
            />
          </div>

          <p className="text-muted-foreground text-xs">
            默认值：左右 {defaultContentPadding.horizontal}px，上下 {defaultContentPadding.vertical}
            px。
          </p>

          <DialogFooter className="sm:justify-between">
            <Button type="button" variant="outline" onClick={restoreDefaultPaddingDraft}>
              <RotateCcw className="size-3.5" />
              恢复默认
            </Button>
            <div className="flex flex-col-reverse gap-2 sm:flex-row">
              <Button type="button" variant="outline" onClick={() => setPaddingDialogOpen(false)}>
                取消
              </Button>
              <Button type="button" onClick={handleSavePadding}>
                保存
              </Button>
            </div>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={avatarDialogOpen} onOpenChange={setAvatarDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>编辑头像</DialogTitle>
            <DialogDescription>安全图片转码服务上线前统一使用默认头像。</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={savingAvatar}
              onClick={() => setAvatarDialogOpen(false)}
            >
              关闭
            </Button>
            <Button type="button" disabled={savingAvatar} onClick={() => void handleResetAvatar()}>
              {savingAvatar ? '恢复中…' : '恢复默认头像'}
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
