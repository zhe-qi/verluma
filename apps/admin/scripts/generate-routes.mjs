// 通过 Vite 的配置阶段触发与开发和生产构建相同的 TanStack Router 生成器。
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import { resolveConfig } from 'vite'

await resolveConfig({ configFile: false, plugins: [tanstackRouter({ target: 'react' })] }, 'build')
