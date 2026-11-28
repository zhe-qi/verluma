import path from 'node:path'
import { fileURLToPath } from 'node:url'

import babel from '@rolldown/plugin-babel'
import tailwindcss from '@tailwindcss/vite'
import { tanstackRouter } from '@tanstack/router-plugin/vite'
import react, { reactCompilerPreset } from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

import { adminParaglidePlugin } from './project.inlang/paraglide.config.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const apiProxy = {
  '/api': {
    target: 'http://localhost:3000',
    changeOrigin: true,
  },
}

export default defineConfig(({ command }) => {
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
      // React Compiler：走官方 babel-plugin-react-compiler（1.0 稳定版），
      // Vite 8 已移除 plugin-react 的 babel 选项，需经 @rolldown/plugin-babel 挂载预设
      babel({
        presets: [compilerPreset],
      }),
      tailwindcss(),
    ],
    resolve: {
      alias: {
        ...(productionMessages && { '@/paraglide': productionMessages }),
        '@': path.resolve(__dirname, './src'),
      },
    },
    server: {
      port: 5173,
      // 允许 Cloudflare 临时隧道（TryCloudflare）回源，便于把管理台临时暴露给外部试用
      allowedHosts: ['.trycloudflare.com'],
      proxy: apiProxy,
    },
    preview: {
      port: 4173,
      // 生产产物预览同样支持 Cloudflare 隧道回源
      allowedHosts: ['.trycloudflare.com'],
      proxy: apiProxy,
    },
  }
})
