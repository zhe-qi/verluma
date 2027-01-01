import type { OptionalRouteLoaders } from '@/app/routing/route-chunks'
import { createElement } from 'react'

import type { ContextEngineSection } from './access'

function loadSection(section: ContextEngineSection) {
  return async () => {
    const { default: ContextEnginePage } = await import('@/features/context-engine')
    return { default: () => createElement(ContextEnginePage, { section }) }
  }
}

export const routeLoaders = {
  '/_authenticated/context-engine': loadSection('library'),
  '/_authenticated/context-engine_/search': loadSection('search'),
  '/_authenticated/context-engine_/assessment': loadSection('assessment'),
  '/_authenticated/context-engine_/compare': loadSection('compare'),
  '/_authenticated/context-engine_/evaluation': loadSection('evaluation'),
} as const satisfies OptionalRouteLoaders
