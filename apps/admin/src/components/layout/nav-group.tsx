import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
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
import { m } from '@/paraglide/messages.js'
import { Link, useLocation } from '@tanstack/react-router'
import { ChevronRight } from 'lucide-react'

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

export function NavGroup({ title, items, open, onOpenChange }: NavGroupViewProps) {
  const { state, isMobile } = useSidebar()
  const href = useLocation({ select: (location) => location.href })
  const isIconCollapsed = state === 'collapsed' && !isMobile

  const menuList = (
    <SidebarMenu className="mt-0.5">
      {items.map((item) => {
        const key = `${item.title}-${item.url ?? 'group'}`

        if (!item.items) {
          return <SidebarMenuLink key={key} item={item} href={href} />
        }

        if (isIconCollapsed) {
          return <SidebarMenuCollapsedDropdown key={key} item={item} href={href} />
        }

        return <SidebarMenuCollapsible key={key} item={item} href={href} />
      })}
    </SidebarMenu>
  )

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

function SidebarMenuLink({ item, href }: { item: NavLink; href: string }) {
  const { setOpenMobile } = useSidebar()
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        isActive={checkIsActive(href, item)}
        tooltip={item.title}
        className="ps-5"
        render={
          <Link
            to={item.url}
            preload={false}
            aria-current={checkIsActive(href, item) ? 'page' : undefined}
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

function SidebarMenuCollapsible({ item, href }: { item: NavCollapsible; href: string }) {
  const { setOpenMobile } = useSidebar()
  return (
    <Collapsible
      defaultOpen={checkIsActive(href, item, true)}
      className="group/collapsible"
      render={<SidebarMenuItem />}
    >
      <CollapsibleTrigger
        render={<SidebarMenuButton isActive={checkIsActive(href, item)} className="ps-5" />}
      >
        {item.icon && <item.icon />}
        <span>{item.title}</span>
        {item.badge ? <span className="ms-auto text-xs">{item.badge}</span> : null}
        <ChevronRight className="ms-1 transition-transform duration-200 group-data-open/collapsible:rotate-90 rtl:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className="CollapsibleContent">
        <SidebarMenuSub>
          {item.items.map((subItem) => (
            <SidebarMenuSubItem key={subItem.title}>
              <SidebarMenuSubButton
                isActive={checkIsActive(href, subItem)}
                render={
                  <Link
                    to={subItem.url}
                    preload={false}
                    aria-current={checkIsActive(href, subItem) ? 'page' : undefined}
                    onClick={() => setOpenMobile(false)}
                  />
                }
              >
                {subItem.icon && <subItem.icon />}
                <span>{subItem.title}</span>
                {subItem.badge ? <span className="ms-auto text-xs">{subItem.badge}</span> : null}
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          ))}
        </SidebarMenuSub>
      </CollapsibleContent>
    </Collapsible>
  )
}

function SidebarMenuCollapsedDropdown({ item, href }: { item: NavCollapsible; href: string }) {
  return (
    <SidebarMenuItem>
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <SidebarMenuButton
              isActive={checkIsActive(href, item)}
              title={item.title}
              className="ps-5"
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
          {item.items.map((sub) => (
            <DropdownMenuItem
              key={`${sub.title}-${sub.url}`}
              render={
                <Link
                  to={sub.url}
                  preload={false}
                  aria-current={checkIsActive(href, sub) ? 'page' : undefined}
                  className={
                    checkIsActive(href, sub)
                      ? 'bg-sidebar-active text-sidebar-active-foreground font-medium'
                      : ''
                  }
                />
              }
            >
              {sub.icon && <sub.icon />}
              <span className="max-w-52 text-wrap">{sub.title}</span>
              {sub.badge && <span className="ms-auto text-xs">{sub.badge}</span>}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </SidebarMenuItem>
  )
}

export function checkIsActive(href: string, item: NavItem, mainNav = false) {
  return (
    href === item.url ||
    href.split('?')[0] === item.url ||
    item.items?.some((i) => i.url === href) ||
    (mainNav && href.split('/')[1] !== '' && href.split('/')[1] === item.url?.split('/')[1])
  )
}
