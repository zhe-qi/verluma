import type { CreateHttpAppOptions } from '#http/app'
import { createAppRouters } from '#router'

// 在此校验完整路由，避免 HTTP 测试每次编辑都重新推导所有领域的过程类型。
export const createHttpTestRouters: () => CreateHttpAppOptions['routers'] = createAppRouters
