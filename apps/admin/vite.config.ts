import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { Agent } from 'node:http'
import { Socket } from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { callbackify } from 'node:util'

import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig, loadEnv, type Plugin, type ProxyOptions } from 'vite-plus'

import { resolveDevApi } from '../../scripts/dev/api-endpoint.ts'
import { adminParaglidePlugin } from './project.inlang/paraglide.config.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function createApiProxy(mode: string) {
  // 代理只读取 API 监听端口，管理台的 VITE_* 变量仍从应用目录加载。
  const { APP_PORT = '3000' } = loadEnv(mode, path.resolve(__dirname, '../..'), 'APP_PORT')
  const configuredOrigin = `http://localhost:${APP_PORT}`
  const agent = new Agent({ keepAlive: true })
  // 在已连接的套接字上确认端口归属，再允许代理发送请求头和 Cookie。
  // 两次检查之间若 API 停机且端口被其他服务接手，新连接会在发送数据前关闭。
  agent.createConnection = (options, callback) => {
    if (!callback) {
      throw new Error('代理连接缺少回调')
    }
    const socket = new Socket()
    let socketError: Error | undefined
    const captureError = (error: Error) => {
      socketError = error
    }
    socket.on('error', captureError)
    const connect = async () => {
      const expected = await resolveDevApi(configuredOrigin)
      const port = Number(options.port)
      const host = options.hostname ?? options.host ?? 'localhost'
      socket.connect(port, host)
      await once(socket, 'connect')
      const active = await resolveDevApi(configuredOrigin)
      const url = new URL(active.origin)
      if (
        expected.record !== active.record ||
        Number(url.port || 80) !== port ||
        url.hostname.replace(/^\[|\]$/g, '') !== host
      ) {
        throw new Error('开发 API 已切换端口')
      }
    }
    callbackify(connect)((failure: Error | null) => {
      socket.off('error', captureError)
      const error = failure ?? socketError ?? null
      if (error) {
        socket.destroy()
      }
      callback(error, socket)
    })
    return undefined
  }
  return {
    '/api': {
      agent,
      changeOrigin: true,
      configure(_proxy, options) {
        options.bypass = async (request, response) => {
          try {
            options.target = (await resolveDevApi(configuredOrigin)).origin
          } catch {
            response
              ?.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' })
              .end('管理台尚未连接到 Verluma API')
            return request.url
          }
        }
      },
    },
  } satisfies Record<string, ProxyOptions>
}

export default defineConfig(({ command, mode }) => {
  const apiProxy = command === 'serve' ? createApiProxy(mode) : undefined
  // 生产构建按消息拆分以便摇树优化，使用独立目录避免覆盖开发和类型检查的产物。
  const productionMessages =
    command === 'build' ? path.resolve(__dirname, '.paraglide-build') : undefined
  const compilerPreset = reactCompilerPreset()
  // 生成的消息模块没有 React 组件，无需通过 Babel 和 React Compiler。
  compilerPreset.rolldown.filter = {
    ...compilerPreset.rolldown.filter,
    id: { exclude: /[/\\](?:paraglide|\.paraglide-build)[/\\]/ },
  }

  return {
    plugins: [
      adminParaglidePlugin(productionMessages),
      tanstackRouter({
        target: 'react',
        autoCodeSplitting: true,
      }),
      react(),
      // Vite+ 与 Babel 插件发布各自的 Rolldown 声明，接口一致但 tsc 比较递归类型时超出深度。
      babel({ presets: [compilerPreset] }) as Promise<Plugin>,
      tailwindcss(),
    ],
    resolve: {
      alias: {
        ...(command === 'serve' &&
          process.env.VERLUMA_DEV_LITE === '1' && {
            '@/config/exports.gen': path.resolve(__dirname, 'src/config/exports.absent.ts'),
            '@/config/printing.gen': path.resolve(__dirname, 'src/config/printing.absent.ts'),
          }),
        ...(productionMessages && { '@/paraglide': productionMessages }),
        '@': path.resolve(__dirname, './src'),
      },
    },
    // 助手及常用重型依赖按需加载或预优化，避免首次打开路由时开发服务器重载页面。
    optimizeDeps: {
      include: [
        ...(existsSync(path.join(__dirname, 'src/config/ai.installed.ts'))
          ? ['@ai-sdk/react', 'ai', 'streamdown']
          : []),
        'recharts',
        '@tanstack/react-table',
        'lucide-react',
        'cmdk',
      ],
    },
    build: {
      rolldownOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) {
              return
            }
            if (
              /[/\\]node_modules[/\\](?:\.pnpm[/\\][^/\\]+[/\\]node_modules[/\\])?(?:react|react-dom|scheduler)[/\\]/.test(
                id,
              )
            ) {
              return 'vendor-react'
            }
            if (
              /[/\\]node_modules[/\\](?:\.pnpm[/\\][^/\\]+[/\\]node_modules[/\\])?@tanstack[/\\]/.test(
                id,
              )
            ) {
              return 'vendor-tanstack'
            }
            if (
              /[/\\]node_modules[/\\](?:\.pnpm[/\\][^/\\]+[/\\]node_modules[/\\])?zod[/\\]/.test(id)
            ) {
              return 'vendor-zod'
            }
          },
        },
      },
    },
    server: {
      port: 5173,
      proxy: apiProxy,
    },
    preview: {
      port: 4173,
      proxy: apiProxy,
    },
  }
})
