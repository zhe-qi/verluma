import { preloadRouteChunk } from '@/app/routing/route-chunks'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { Link, useNavigate } from '@tanstack/react-router'
import { ChevronDown } from 'lucide-react'

import { NavDropdownNodes } from './nav-group'
import { findFirstNavLeaf, isNavCollapsible, isNavItemActive, normalizeNavPath } from './navigation'
import { type NavGroup } from './types'
import { useNavigation } from './use-navigation'

interface HorizontalNavProps {
  /** all: 水平布局展示全部菜单（带多级下拉）；top-level: 混合布局仅展示一级模块 */
  readonly mode: 'all' | 'top-level'
  readonly className?: string
}

export function HorizontalNav({ mode, className }: HorizontalNavProps) {
  const navigate = useNavigate()
  const { href, visibleGroups, activeGroup } = useNavigation()

  function handleSelectTopGroup(group: NavGroup) {
    const leaf = findFirstNavLeaf(group.items)
    if (leaf && normalizeNavPath(String(leaf.url)) === '/settings') {
      useSettingsModalStore.getState().openSettings()
      return
    }
    if (group.id === activeGroup?.id) {
      return
    }
    if (leaf) {
      void navigate({ to: leaf.url })
    }
  }

  function renderNavChip(group: NavGroup) {
    const Icon = group.icon
    const isActive = group.id === activeGroup?.id
    const singleLeaf =
      mode === 'all' && group.items.length === 1 && !isNavCollapsible(group.items[0]!)
        ? group.items[0]!
        : null

    const chipClass = cn(
      'focus-visible:ring-ring relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2',
      isActive
        ? 'bg-header-active text-header-active-foreground'
        : 'text-header-foreground/75 hover:bg-header-accent hover:text-header-accent-foreground',
    )

    if (mode === 'top-level') {
      const firstLeaf = findFirstNavLeaf(group.items)
      return (
        <button
          key={group.id}
          type="button"
          data-nav-group-id={group.id}
          aria-current={isActive ? 'true' : undefined}
          onPointerEnter={() => {
            if (firstLeaf) {
              preloadRouteChunk(firstLeaf.url)
            }
          }}
          onFocus={() => {
            if (firstLeaf) {
              preloadRouteChunk(firstLeaf.url)
            }
          }}
          onClick={() => handleSelectTopGroup(group)}
          className={chipClass}
        >
          {Icon ? <Icon className="size-4 shrink-0" /> : null}
          <span>{group.title}</span>
        </button>
      )
    }

    if (singleLeaf) {
      if (normalizeNavPath(String(singleLeaf.url)) === '/settings') {
        return (
          <button
            key={group.id}
            type="button"
            data-nav-group-id={group.id}
            onPointerEnter={() => preloadRouteChunk(singleLeaf.url)}
            onFocus={() => preloadRouteChunk(singleLeaf.url)}
            onClick={() => useSettingsModalStore.getState().openSettings()}
            className={chipClass}
          >
            {Icon ? <Icon className="size-4 shrink-0" /> : null}
            <span>{group.title}</span>
          </button>
        )
      }
      const leafActive = isNavItemActive(href, singleLeaf)
      return (
        <Link
          key={group.id}
          to={singleLeaf.url}
          preload={false}
          data-nav-group-id={group.id}
          aria-current={leafActive ? 'page' : undefined}
          onPointerEnter={() => preloadRouteChunk(singleLeaf.url)}
          onFocus={() => preloadRouteChunk(singleLeaf.url)}
          className={chipClass}
        >
          {Icon ? <Icon className="size-4 shrink-0" /> : null}
          <span>{group.title}</span>
        </Link>
      )
    }

    return (
      <DropdownMenu key={group.id} modal={false}>
        <DropdownMenuTrigger
          data-nav-group-id={group.id}
          className={cn(chipClass, 'data-popup-open:bg-header-accent')}
        >
          {Icon ? <Icon className="size-4 shrink-0" /> : null}
          <span>{group.title}</span>
          <ChevronDown className="size-3.5 opacity-65 transition-transform duration-150 [[data-popup-open]_&]:rotate-180" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" sideOffset={6} className="min-w-44">
          <DropdownMenuGroup>
            <DropdownMenuLabel>{group.title}</DropdownMenuLabel>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <NavDropdownNodes items={group.items} href={href} />
        </DropdownMenuContent>
      </DropdownMenu>
    )
  }

  return (
    <nav
      data-slot="horizontal-nav"
      data-horizontal-mode={mode}
      aria-label={m.ui_sidebar_title()}
      className={cn(
        'no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overscroll-x-contain px-0.5 py-1',
        className,
      )}
    >
      {visibleGroups.map(renderNavChip)}
    </nav>
  )
}
