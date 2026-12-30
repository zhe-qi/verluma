import { normalizeTabKey, resolveTabMeta } from '@/app/routing/route-tabs'
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from '@/components/ui/breadcrumb'
import { Link, useMatches } from '@tanstack/react-router'
import { Fragment } from 'react'

import { resolveNavBreadcrumbs } from './navigation'
import { useNavigation } from './use-navigation'

export function HeaderBreadcrumb() {
  const { pathname, visibleGroups } = useNavigation()
  const match = useMatches({ select: (matches) => matches.at(-1) })
  const currentPath = normalizeTabKey(match?.pathname ?? pathname)
  const standalonePage = match?.staticData.standalonePage
  const parentPath = standalonePage?.parentPath ?? currentPath
  const parentCrumbs = resolveNavBreadcrumbs(
    visibleGroups,
    parentPath,
    resolveTabMeta(parentPath).title,
  )
  const crumbs = standalonePage
    ? [...parentCrumbs, { title: standalonePage.title() }]
    : parentCrumbs

  return (
    <Breadcrumb className="max-md:no-scrollbar min-w-0 max-md:flex-1 max-md:overflow-x-auto max-md:overscroll-x-contain">
      <BreadcrumbList className="max-md:w-max max-md:flex-nowrap max-md:whitespace-nowrap">
        {crumbs.map((crumb, index) => {
          const isLast = index === crumbs.length - 1
          return (
            <Fragment key={isLast ? 'current-page' : `${crumb.title}-${index}`}>
              {index > 0 && <BreadcrumbSeparator />}
              <BreadcrumbItem className="min-w-0">
                {isLast ? (
                  <BreadcrumbPage key={currentPath} className="header-breadcrumb-page truncate">
                    {crumb.title}
                  </BreadcrumbPage>
                ) : crumb.url ? (
                  <BreadcrumbLink render={<Link to={crumb.url} className="truncate" />}>
                    {crumb.title}
                  </BreadcrumbLink>
                ) : (
                  <span className="truncate">{crumb.title}</span>
                )}
              </BreadcrumbItem>
            </Fragment>
          )
        })}
      </BreadcrumbList>
    </Breadcrumb>
  )
}
