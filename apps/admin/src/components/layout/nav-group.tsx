import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from '@/components/ui/sidebar'
import { preloadRouteChunk } from '@/lib/route-chunks'
import { cn } from '@/lib/utils'
import { m } from '@/paraglide/messages.js'
import { useSettingsModalStore } from '@/stores/settings-modal-store'
import { Link, useLocation } from '@tanstack/react-router'
import { ChevronRight } from 'lucide-react'
import { useEffect, useState } from 'react'

import { getNavItemKey, isNavCollapsible, isNavItemActive, normalizeNavPath } from './navigation'
import {
  type NavCollapsible,
  type NavGroup as NavGroupProps,
  type NavItem,
  type NavLink,
} from './types'

type NavGroupViewProps = NavGroupProps & {
  open: boolean
  onOpenChange: (open: boolean) => void
}

/**
 * 递归渲染下拉菜单节点（支持 2/3+ 级子菜单），供图标收起侧栏与水平顶栏共用。
 */
export function NavDropdownNodes({
  items,
  href,
  onNavigate,
}: {
  readonly items: readonly NavItem[]
  readonly href: string
  readonly onNavigate?: () => void
}) {
  return (
    <>
      {items.map((item, index) => {
        const key = getNavItemKey(item, index)
        if (isNavCollapsible(item)) {
          const active = isNavItemActive(href, item)
          return (
            <DropdownMenuSub key={key}>
              <DropdownMenuSubTrigger
                className={cn(
                  active && 'bg-sidebar-active text-sidebar-active-foreground font-medium',
                )}
              >
                {item.icon && <item.icon />}
                <span className="max-w-52 truncate">{item.title}</span>
                {item.badge ? <span className="ms-auto text-xs">{item.badge}</span> : null}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <NavDropdownNodes items={item.items} href={href} onNavigate={onNavigate} />
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          )
        }

        const isSettingsLink = normalizeNavPath(String(item.url)) === '/settings'
        const active = isNavItemActive(href, item)
        if (isSettingsLink) {
          return (
            <DropdownMenuItem
              key={key}
              onPointerEnter={() => preloadRouteChunk(item.url)}
              onFocus={() => preloadRouteChunk(item.url)}
              onClick={() => {
                onNavigate?.()
                useSettingsModalStore.getState().openSettings()
              }}
            >
              {item.icon && <item.icon />}
              <span className="max-w-52 text-wrap">{item.title}</span>
              {item.badge ? <span className="ms-auto text-xs">{item.badge}</span> : null}
            </DropdownMenuItem>
          )
        }
        return (
          <DropdownMenuItem
            key={key}
            render={
              <Link
                to={item.url}
                preload={false}
                aria-current={active ? 'page' : undefined}
                onPointerEnter={() => preloadRouteChunk(item.url)}
                onFocus={() => preloadRouteChunk(item.url)}
                onClick={onNavigate}
                className={cn(
                  active && 'bg-sidebar-active text-sidebar-active-foreground font-medium',
                )}
              />
            }
          >
            {item.icon && <item.icon />}
            <span className="max-w-52 text-wrap">{item.title}</span>
            {item.badge ? <span className="ms-auto text-xs">{item.badge}</span> : null}
          </DropdownMenuItem>
        )
      })}
    </>
  )
}

/**
 * 通用垂直菜单列表：支持 1/2/3+ 级递归折叠与图标收起态悬浮下拉，
 * 供标准侧边栏、混合垂直子菜单与双列扩展面板共用。
 */
export function NavMenuItems({
  items,
  href,
  isIconCollapsed = false,
  indentTopLevel = true,
  className,
}: {
  readonly items: readonly NavItem[]
  readonly href: string
  readonly isIconCollapsed?: boolean
  readonly indentTopLevel?: boolean
  readonly className?: string
}) {
  return (
    <SidebarMenu className={cn('mt-0.5', className)}>
      {items.map((item, index) => {
        const key = getNavItemKey(item, index)

        if (!isNavCollapsible(item)) {
          return (
            <SidebarMenuLink key={key} item={item} href={href} indentTopLevel={indentTopLevel} />
          )
        }

        if (isIconCollapsed) {
          return (
            <SidebarMenuCollapsedDropdown
              key={key}
              item={item}
              href={href}
              indentTopLevel={indentTopLevel}
            />
          )
        }

        return (
          <SidebarMenuCollapsible
            key={key}
            item={item}
            href={href}
            indentTopLevel={indentTopLevel}
          />
        )
      })}
    </SidebarMenu>
  )
}

export function NavGroup({ title, items, open, onOpenChange }: NavGroupViewProps) {
  const { state, isMobile } = useSidebar()
  const href = useLocation({ select: (location) => location.href })
  const isIconCollapsed = state === 'collapsed' && !isMobile

  const menuList = <NavMenuItems items={items} href={href} isIconCollapsed={isIconCollapsed} />

  // 图标折叠态标签已被 CSS 隐藏，直接铺开菜单，避免分组被折叠后图标不可见
  if (isIconCollapsed) {
    return (
      <SidebarGroup className="py-1">
        <SidebarGroupLabel>{title}</SidebarGroupLabel>
        <SidebarGroupContent>{menuList}</SidebarGroupContent>
      </SidebarGroup>
    )
  }

  return (
    <Collapsible open={open} onOpenChange={onOpenChange} className="group/nav-group">
      <SidebarGroup className="py-1">
        <SidebarGroupLabel
          render={<CollapsibleTrigger />}
          className="group/label text-sidebar-foreground/60 h-9 w-full cursor-pointer justify-between text-xs font-medium tracking-wide"
          aria-label={m.nav_group_toggle_named({ title })}
        >
          <span className="truncate">{title}</span>
          <ChevronRight className="size-3 shrink-0 opacity-40 transition-transform duration-200 group-data-panel-open/label:rotate-90 rtl:rotate-180" />
        </SidebarGroupLabel>
        <CollapsibleContent className="CollapsibleContent">
          <SidebarGroupContent>{menuList}</SidebarGroupContent>
        </CollapsibleContent>
      </SidebarGroup>
    </Collapsible>
  )
}

function SidebarMenuLink({
  item,
  href,
  indentTopLevel,
}: {
  readonly item: NavLink
  readonly href: string
  readonly indentTopLevel: boolean
}) {
  const { setOpenMobile } = useSidebar()
  const settingsOpen = useSettingsModalStore((state) => state.open)
  const isSettingsLink = normalizeNavPath(String(item.url)) === '/settings'
  const active = isSettingsLink ? settingsOpen : isNavItemActive(href, item)

  if (isSettingsLink) {
    return (
      <SidebarMenuItem>
        <SidebarMenuButton
          isActive={active}
          tooltip={item.title}
          className={indentTopLevel ? 'ps-5' : undefined}
          onPointerEnter={() => preloadRouteChunk(item.url)}
          onFocus={() => preloadRouteChunk(item.url)}
          onClick={() => {
            setOpenMobile(false)
            useSettingsModalStore.getState().openSettings()
          }}
        >
          {item.icon && <item.icon />}
          <span>{item.title}</span>
        </SidebarMenuButton>
        {item.badge ? <SidebarMenuBadge>{item.badge}</SidebarMenuBadge> : null}
      </SidebarMenuItem>
    )
  }

  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={active}
        tooltip={item.title}
        className={indentTopLevel ? 'ps-5' : undefined}
        render={
          <Link
            to={item.url}
            preload={false}
            aria-current={active ? 'page' : undefined}
            onPointerEnter={() => preloadRouteChunk(item.url)}
            onFocus={() => preloadRouteChunk(item.url)}
            onClick={() => setOpenMobile(false)}
          />
        }
      >
        {item.icon && <item.icon />}
        <span>{item.title}</span>
      </SidebarMenuButton>
      {item.badge ? <SidebarMenuBadge>{item.badge}</SidebarMenuBadge> : null}
    </SidebarMenuItem>
  )
}

function SidebarSubCollapsible({
  item,
  href,
}: {
  readonly item: NavCollapsible
  readonly href: string
}) {
  const active = isNavItemActive(href, item)
  const branchActive = isNavItemActive(href, item, true)
  const [open, setOpen] = useState(branchActive)

  useEffect(() => {
    if (branchActive) {
      setOpen(true)
    }
  }, [branchActive])

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="group/sub-collapsible"
      render={<SidebarMenuSubItem />}
    >
      <CollapsibleTrigger render={<SidebarMenuSubButton isActive={active} />}>
        {item.icon && <item.icon />}
        <span className="truncate">{item.title}</span>
        {item.badge ? <span className="ms-auto text-xs">{item.badge}</span> : null}
        <ChevronRight className="ms-auto size-3.5 shrink-0 transition-transform duration-200 group-data-open/sub-collapsible:rotate-90 rtl:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="CollapsibleContent">
        <SidebarMenuSubTree items={item.items} href={href} />
      </CollapsibleContent>
    </Collapsible>
  )
}

function SidebarMenuSubTree({
  items,
  href,
}: {
  readonly items: readonly NavItem[]
  readonly href: string
}) {
  const { setOpenMobile } = useSidebar()

  return (
    <SidebarMenuSub>
      {items.map((subItem, index) => {
        const key = getNavItemKey(subItem, index)
        if (isNavCollapsible(subItem)) {
          return <SidebarSubCollapsible key={key} item={subItem} href={href} />
        }

        const isSettingsLink = normalizeNavPath(String(subItem.url)) === '/settings'
        const active = isNavItemActive(href, subItem)
        if (isSettingsLink) {
          return (
            <SidebarMenuSubItem key={key}>
              <SidebarMenuSubButton
                render={<button type="button" />}
                onPointerEnter={() => preloadRouteChunk(subItem.url)}
                onFocus={() => preloadRouteChunk(subItem.url)}
                onClick={() => {
                  setOpenMobile(false)
                  useSettingsModalStore.getState().openSettings()
                }}
              >
                {subItem.icon && <subItem.icon />}
                <span>{subItem.title}</span>
                {subItem.badge ? <span className="ms-auto text-xs">{subItem.badge}</span> : null}
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          )
        }
        return (
          <SidebarMenuSubItem key={key}>
            <SidebarMenuSubButton
              isActive={active}
              render={
                <Link
                  to={subItem.url}
                  preload={false}
                  aria-current={active ? 'page' : undefined}
                  onPointerEnter={() => preloadRouteChunk(subItem.url)}
                  onFocus={() => preloadRouteChunk(subItem.url)}
                  onClick={() => setOpenMobile(false)}
                />
              }
            >
              {subItem.icon && <subItem.icon />}
              <span>{subItem.title}</span>
              {subItem.badge ? <span className="ms-auto text-xs">{subItem.badge}</span> : null}
            </SidebarMenuSubButton>
          </SidebarMenuSubItem>
        )
      })}
    </SidebarMenuSub>
  )
}

function SidebarMenuCollapsible({
  item,
  href,
  indentTopLevel,
}: {
  readonly item: NavCollapsible
  readonly href: string
  readonly indentTopLevel: boolean
}) {
  const active = isNavItemActive(href, item)
  const branchActive = isNavItemActive(href, item, true)
  const [open, setOpen] = useState(branchActive)

  useEffect(() => {
    if (branchActive) {
      setOpen(true)
    }
  }, [branchActive])

  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="group/collapsible"
      render={<SidebarMenuItem />}
    >
      <CollapsibleTrigger
        render={
          <SidebarMenuButton isActive={active} className={indentTopLevel ? 'ps-5' : undefined} />
        }
      >
        {item.icon && <item.icon />}
        <span>{item.title}</span>
        {item.badge ? <span className="ms-auto text-xs">{item.badge}</span> : null}
        <ChevronRight className="ms-auto transition-transform duration-200 group-data-open/collapsible:rotate-90 rtl:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="CollapsibleContent">
        <SidebarMenuSubTree items={item.items} href={href} />
      </CollapsibleContent>
    </Collapsible>
  )
}

function SidebarMenuCollapsedDropdown({
  item,
  href,
  indentTopLevel,
}: {
  readonly item: NavCollapsible
  readonly href: string
  readonly indentTopLevel: boolean
}) {
  return (
    <SidebarMenuItem>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <SidebarMenuButton
              isActive={isNavItemActive(href, item)}
              title={item.title}
              className={indentTopLevel ? 'ps-5' : undefined}
            />
          }
        >
          {item.icon && <item.icon />}
          <span>{item.title}</span>
        </DropdownMenuTrigger>
        <DropdownMenuContent side="right" align="start" sideOffset={4}>
          <DropdownMenuGroup>
            <DropdownMenuLabel>
              {item.title} {item.badge ? `(${item.badge})` : ''}
            </DropdownMenuLabel>
          </DropdownMenuGroup>
          <DropdownMenuSeparator />
          <NavDropdownNodes items={item.items} href={href} />
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  )
}
