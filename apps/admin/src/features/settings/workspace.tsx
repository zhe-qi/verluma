import { Avatar, AvatarFallback, AvatarImage } from '@/components/ui/avatar'
import { type SettingsModalStyle } from '@/context/layout-provider'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { ChevronLeft, ChevronRight, Eye, Search, UserRound, X } from 'lucide-react'
import {
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from 'react'

import {
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  SETTINGS_SECTION_IDS,
  parseSettingsSection,
  type SettingsSectionId,
} from './sections'

const GROUPS = Object.entries(SETTINGS_GROUPS).map(([group, title]) => ({
  title,
  sections: SETTINGS_SECTION_IDS.filter((id) => SETTINGS_SECTIONS[id].group === group),
}))

interface SettingItem {
  readonly title: string
  readonly description?: string
  readonly keywords?: string
  readonly control?: ReactNode
  readonly detail?: ReactNode
}

interface SettingsAccountSummary {
  readonly name: string
  readonly subtitle: string
  readonly editAvatar: (() => void) | undefined
  readonly image: string
  readonly initial: string | null
}

interface SettingsWorkspaceProps {
  readonly section: SettingsSectionId
  readonly modalStyle: SettingsModalStyle
  readonly canGoBack: boolean
  readonly canGoForward: boolean
  readonly onGoBack: () => void
  readonly onGoForward: () => void
  readonly onSectionChange: (section: SettingsSectionId) => void
  readonly onClose: () => void
  readonly peeking: boolean
  readonly onPeekingChange: (peeking: boolean) => void
  readonly onDragStart: (event: PointerEvent<HTMLElement>) => void
  readonly onResetGeometry: (event: MouseEvent<HTMLElement>) => void
  readonly account: SettingsAccountSummary
  readonly items: Record<SettingsSectionId, readonly SettingItem[]>
}

export function SettingsWorkspace({
  section,
  modalStyle,
  canGoBack,
  canGoForward,
  onGoBack,
  onGoForward,
  onSectionChange,
  onClose,
  peeking,
  onPeekingChange,
  onDragStart,
  onResetGeometry,
  account,
  items,
}: SettingsWorkspaceProps) {
  const [query, setQuery] = useState('')
  const desktopSearchInput = useRef<HTMLInputElement>(null)
  const mobileSearchInput = useRef<HTMLInputElement>(null)
  const scrollAreaRef = useRef<HTMLDivElement>(null)

  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const searching = terms.length > 0

  const visibleSections = searching
    ? SETTINGS_SECTION_IDS.flatMap((id) => {
        const matches = items[id].filter((item) => {
          const text = [SETTINGS_SECTIONS[id].title, item.title, item.description, item.keywords]
            .filter(Boolean)
            .join(' ')
            .toLowerCase()
          return terms.every((term) => text.includes(term))
        })
        return matches.length ? [{ id, items: matches }] : []
      })
    : [{ id: section, items: items[section] }]

  const totalMatches = searching
    ? visibleSections.reduce((count, result) => count + result.items.length, 0)
    : 0

  useEffect(() => {
    scrollAreaRef.current?.scrollTo({ top: 0 })
  }, [section, searching])

  // 按住透视期间在 window 级兜底监听释放与失焦，避免指针移出窗口或切窗导致透视态卡住。
  useEffect(() => {
    if (!peeking) {
      return
    }
    const stopPeeking = () => onPeekingChange(false)
    window.addEventListener('pointerup', stopPeeking)
    window.addEventListener('pointercancel', stopPeeking)
    window.addEventListener('blur', stopPeeking)
    return () => {
      window.removeEventListener('pointerup', stopPeeking)
      window.removeEventListener('pointercancel', stopPeeking)
      window.removeEventListener('blur', stopPeeking)
    }
  }, [peeking, onPeekingChange])

  function handleSelectSection(nextSection: SettingsSectionId) {
    setQuery('')
    onSectionChange(nextSection)
  }

  function clearSearch(target: 'desktop' | 'mobile') {
    setQuery('')
    if (target === 'desktop') {
      desktopSearchInput.current?.focus()
    } else {
      mobileSearchInput.current?.focus()
    }
  }

  const activeSectionMeta = SETTINGS_SECTIONS[section]
  const isShadcn = modalStyle === 'shadcn'

  return (
    <div className="relative z-10 flex h-full min-h-0 w-full min-w-0 flex-col md:flex-row">
      {/* 左侧导航栏（桌面端） */}
      <aside className="lg-sidebar hidden w-58 shrink-0 flex-col md:flex lg:w-62">
        <div
          onPointerDown={onDragStart}
          onDoubleClick={onResetGeometry}
          className="space-y-3 p-3.5 pb-2.5 md:cursor-grab md:active:cursor-grabbing"
        >
          {/* 搜索输入框 */}
          <div className="lg-input relative flex h-9 items-center rounded-xl">
            <Search
              aria-hidden="true"
              className="text-muted-foreground pointer-events-none absolute start-2.5 size-3.5"
            />
            <input
              ref={desktopSearchInput}
              type="text"
              aria-label={m.settings_search()}
              placeholder={m.settings_search_placeholder()}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query) {
                  event.stopPropagation()
                  clearSearch('desktop')
                }
              }}
              className="text-foreground placeholder:text-muted-foreground h-full w-full bg-transparent ps-8 pe-7 text-xs outline-none"
            />
            {query ? (
              <button
                type="button"
                aria-label={m.settings_clear_search()}
                onClick={() => clearSearch('desktop')}
                className="text-muted-foreground hover:text-foreground focus-visible:ring-ring absolute end-1 grid size-6 cursor-pointer place-items-center rounded-md outline-none focus-visible:ring-2"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>

          {/* 账号概览入口（点击直接进入个人资料，不再在下方菜单重复列出） */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              aria-label={m.avatar_edit()}
              disabled={!account.editAvatar}
              onClick={account.editAvatar}
              className="focus-visible:ring-ring shrink-0 rounded-full focus-visible:ring-2"
            >
              <Avatar className="size-9 shrink-0 ring-1 ring-white/25">
                <AvatarImage src={account.image} alt="" />
                <AvatarFallback className="text-xs font-semibold">
                  {account.initial ?? <UserRound className="size-4" />}
                </AvatarFallback>
              </Avatar>
            </button>
            <button
              type="button"
              aria-current={!searching && section === 'profile' ? 'page' : undefined}
              data-active={!searching && section === 'profile' ? 'true' : undefined}
              onClick={() => handleSelectSection('profile')}
              className={cn(
                'lg-nav-item focus-visible:ring-ring flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-2 text-start outline-none focus-visible:ring-2',
                isShadcn && 'rounded-lg',
              )}
            >
              <div className="min-w-0 flex-1">
                <p className="text-foreground truncate text-sm leading-tight font-medium">
                  {account.name}
                </p>
                <p className="text-muted-foreground mt-0.5 truncate text-[0.6875rem] leading-tight">
                  {account.subtitle}
                </p>
              </div>
            </button>
          </div>
        </div>

        {/* 分类导航列表 */}
        <nav
          aria-label={m.settings_categories()}
          className="no-scrollbar flex-1 space-y-4 overflow-y-auto px-3 pt-1 pb-4"
        >
          {GROUPS.map((group) => (
            <div key={group.title} className="space-y-1">
              <p className="text-muted-foreground px-2.5 pb-1 text-[0.6875rem] font-medium tracking-wide">
                {group.title}
              </p>
              {group.sections
                .filter((id) => id !== 'profile')
                .map((id) => {
                  const meta = SETTINGS_SECTIONS[id]
                  const Icon = meta.icon
                  const active = !searching && section === id
                  return (
                    <button
                      key={id}
                      type="button"
                      aria-current={active ? 'page' : undefined}
                      data-active={active ? 'true' : undefined}
                      onClick={() => handleSelectSection(id)}
                      className={cn(
                        'lg-nav-item focus-visible:ring-ring flex min-h-9 w-full cursor-pointer items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-start text-[0.8125rem] outline-none focus-visible:ring-2',
                        isShadcn && 'rounded-lg',
                        active
                          ? 'text-foreground font-semibold'
                          : 'text-foreground/78 hover:text-foreground font-medium',
                      )}
                    >
                      <Icon
                        aria-hidden="true"
                        className={cn(
                          'size-4 shrink-0',
                          active ? 'text-foreground' : 'text-muted-foreground',
                        )}
                      />
                      <span className="truncate">{meta.title}</span>
                    </button>
                  )
                })}
            </div>
          ))}
        </nav>
      </aside>

      {/* 右侧内容舞台 */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* 顶部工具栏（支持拖拽移动、双击还原尺寸 + 历史回退/前进 + 透视背景 + 关闭） */}
        <header
          data-slot="settings-drag-handle"
          onPointerDown={onDragStart}
          onDoubleClick={onResetGeometry}
          className="flex shrink-0 touch-none items-center justify-between gap-2 border-b border-[var(--lg-divider)] px-4 py-2.5 select-none sm:px-5 md:cursor-grab md:active:cursor-grabbing"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="lg-pill inline-flex items-center overflow-hidden rounded-full p-0.5">
              <button
                type="button"
                disabled={!canGoBack}
                aria-label={m.settings_back()}
                title={m.settings_back()}
                onClick={onGoBack}
                className="text-foreground/80 hover:text-foreground focus-visible:ring-ring grid size-7 cursor-pointer place-items-center rounded-full transition-colors outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ChevronLeft className="size-4" />
              </button>
              <span aria-hidden="true" className="h-3.5 w-px bg-[var(--lg-divider)]" />
              <button
                type="button"
                disabled={!canGoForward}
                aria-label={m.settings_forward()}
                title={m.settings_forward()}
                onClick={onGoForward}
                className="text-foreground/80 hover:text-foreground focus-visible:ring-ring grid size-7 cursor-pointer place-items-center rounded-full transition-colors outline-none focus-visible:ring-2 disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ChevronRight className="size-4" />
              </button>
            </div>

            <h2
              id="settings-modal-active-heading"
              className="text-foreground truncate text-sm font-semibold"
            >
              {searching ? m.settings_search_results() : activeSectionMeta.title}
            </h2>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              aria-label={m.settings_peek()}
              aria-pressed={peeking}
              title={m.settings_peek()}
              onPointerDown={() => onPeekingChange(true)}
              onPointerUp={() => onPeekingChange(false)}
              onPointerLeave={() => onPeekingChange(false)}
              onPointerCancel={() => onPeekingChange(false)}
              onBlur={() => onPeekingChange(false)}
              onKeyDown={(event) => {
                if (event.key === ' ' || event.key === 'Enter') {
                  onPeekingChange(true)
                }
              }}
              onKeyUp={(event) => {
                if (event.key === ' ' || event.key === 'Enter') {
                  onPeekingChange(false)
                }
              }}
              className="lg-pill text-muted-foreground hover:text-foreground focus-visible:ring-ring grid size-8 cursor-pointer place-items-center rounded-full outline-none focus-visible:ring-2"
            >
              <Eye className="size-4" />
            </button>
            <button
              type="button"
              aria-label={m.settings_close()}
              title={m.settings_close()}
              onClick={onClose}
              className="lg-pill text-muted-foreground hover:text-foreground focus-visible:ring-ring grid size-8 cursor-pointer place-items-center rounded-full outline-none focus-visible:ring-2"
            >
              <X className="size-4" />
            </button>
          </div>
        </header>

        {/* 移动端搜索与分类切换条 */}
        <div className="space-y-2 border-b border-[var(--lg-divider)] px-4 py-2.5 md:hidden">
          <div className="lg-input relative flex h-9 items-center rounded-xl">
            <Search
              aria-hidden="true"
              className="text-muted-foreground pointer-events-none absolute start-2.5 size-3.5"
            />
            <input
              ref={mobileSearchInput}
              type="text"
              aria-label={m.settings_search()}
              placeholder={m.settings_search_placeholder()}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query) {
                  event.stopPropagation()
                  clearSearch('mobile')
                }
              }}
              className="text-foreground placeholder:text-muted-foreground h-full w-full bg-transparent ps-8 pe-7 text-sm outline-none"
            />
            {query ? (
              <button
                type="button"
                aria-label={m.settings_clear_search()}
                onClick={() => clearSearch('mobile')}
                className="text-muted-foreground hover:text-foreground focus-visible:ring-ring absolute end-1 grid size-6 cursor-pointer place-items-center rounded-md outline-none focus-visible:ring-2"
              >
                <X className="size-3.5" />
              </button>
            ) : null}
          </div>

          <select
            aria-label={m.settings_categories()}
            value={searching ? '' : section}
            onChange={(event) => handleSelectSection(parseSettingsSection(event.target.value))}
            className="lg-input text-foreground focus-visible:ring-ring h-9 w-full min-w-0 rounded-xl px-2.5 text-sm outline-none focus-visible:ring-2"
          >
            {searching ? (
              <option value="" disabled>
                {m.settings_search_results()}
              </option>
            ) : null}
            {GROUPS.map((group) => (
              <optgroup key={group.title} label={group.title}>
                {group.sections.map((id) => (
                  <option key={id} value={id}>
                    {SETTINGS_SECTIONS[id].title}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        </div>

        {/* 右侧独立滚动内容区 */}
        <div
          ref={scrollAreaRef}
          className="no-scrollbar min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-4 sm:px-6 sm:py-5"
        >
          {searching ? (
            <p role="status" className="text-muted-foreground text-xs">
              {totalMatches > 0
                ? m.settings_search_count({ count: totalMatches })
                : m.settings_search_empty()}
            </p>
          ) : null}

          {visibleSections.map(({ id, items: sectionItems }) => {
            const meta = SETTINGS_SECTIONS[id]
            return (
              <section
                key={id}
                aria-labelledby={
                  searching ? `settings-modal-${id}` : 'settings-modal-active-heading'
                }
                className="space-y-2.5"
              >
                {searching ? (
                  <h3
                    id={`settings-modal-${id}`}
                    className="text-muted-foreground px-1 text-xs font-semibold tracking-wide"
                  >
                    {meta.title}
                  </h3>
                ) : null}

                <div className="lg-card @container/settings-panel overflow-hidden rounded-2xl">
                  {sectionItems.map(
                    ({ title: itemTitle, description: itemDescription, control, detail }) => (
                      <div key={itemTitle} className="px-4 py-3.5 sm:px-4.5">
                        <div className="flex flex-col gap-2.5 @lg/settings-panel:flex-row @lg/settings-panel:items-center @lg/settings-panel:justify-between @lg/settings-panel:gap-5">
                          <div className="min-w-0 space-y-0.5">
                            <p className="text-foreground text-[0.84375rem] font-medium">
                              {itemTitle}
                            </p>
                            {itemDescription ? (
                              <p className="text-muted-foreground text-xs leading-relaxed wrap-anywhere">
                                {itemDescription}
                              </p>
                            ) : null}
                          </div>
                          {control ? (
                            <div className="flex items-center @lg/settings-panel:shrink-0">
                              {control}
                            </div>
                          ) : null}
                        </div>
                        {detail ? <div className="mt-3 min-w-0">{detail}</div> : null}
                      </div>
                    ),
                  )}
                </div>
              </section>
            )
          })}
        </div>
      </div>
    </div>
  )
}
