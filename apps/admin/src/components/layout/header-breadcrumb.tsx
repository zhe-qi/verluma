import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb'
import { resolveTabMeta } from '@/lib/route-tabs'
import { Link, useLocation } from '@tanstack/react-router'
import { Fragment } from 'react'

import { sidebarData } from './data/sidebar-data'
import { type NavLink } from './types'

interface Crumb {
  readonly title: string
  readonly url?: NavLink['url']
}

/**
 * 将当前路径解析为「分组 > 页面」面包屑；未收录的路由回退到标签页标题。
 */
function resolveCrumbs(pathname: string): readonly Crumb[] {
  const key = pathname === '/' ? '/' : pathname.replace(/\/$/, '')
  if (key === '/') {
    return [{ title: resolveTabMeta('/').title }]
  }

  for (const group of sidebarData.navGroups) {
    for (const item of group.items) {
      const hit = [item, ...(item.items ?? [])].find((entry) => entry.url === key)
      if (!hit) {
        continue
      }
      const crumbs: Crumb[] = [{ title: group.title }]
      if (hit !== item) {
        crumbs.push({ title: item.title })
      }
      crumbs.push({ title: hit.title })
      const last = crumbs.at(-1)
      if (crumbs.length > 1 && crumbs.at(-2)?.title === last?.title) {
        crumbs.splice(crumbs.length - 2, 1)
      }
      return crumbs
    }
  }

  return [{ title: resolveTabMeta(key).title }]
}

export function HeaderBreadcrumb() {
  const pathname = useLocation({ select: (location) => location.pathname })
  const crumbs = resolveCrumbs(pathname)

  return (
    <Breadcrumb className="min-w-0">
      <BreadcrumbList>
        {crumbs.map((crumb, index) => {
          const isLast = index === crumbs.length - 1
          return (
            <Fragment key={`${crumb.title}-${index}`}>
              {index > 0 && <BreadcrumbSeparator />}
              <BreadcrumbItem className="min-w-0">
                {isLast ? (
                  <BreadcrumbPage className="truncate">{crumb.title}</BreadcrumbPage>
                ) : crumb.url ? (
                  <BreadcrumbLink render={<Link to={crumb.url} className="truncate" />}>
                    {crumb.title}
                  </BreadcrumbLink>
                ) : (
                  <span className="hidden truncate sm:inline">{crumb.title}</span>
                )}
              </BreadcrumbItem>
            </Fragment>
          )
        })}
      </BreadcrumbList>
    </Breadcrumb>
  )
}
