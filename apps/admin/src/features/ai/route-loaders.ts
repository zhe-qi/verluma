import type { OptionalRouteLoaders } from '@/app/routing/route-chunks'

import { AiAssistantHome } from './assistant-drawer'

export const routeLoaders = {
  // 登录布局已引入首页容器，直接挂载，预热只下载真正按需加载的对话模块。
  '/_authenticated/ai-agent': {
    component: AiAssistantHome,
    preload: () => import('./assistant-thread'),
  },
} as const satisfies OptionalRouteLoaders
