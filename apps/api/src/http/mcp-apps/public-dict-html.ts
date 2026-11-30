import { readFile, stat } from 'node:fs/promises'
import { resolve } from 'node:path'

import { resolveWorkspacePath } from '#shared/workspace-path'

const uiRoot = resolveWorkspacePath('apps/admin/src/mcp-apps/public-dict')
const entry = resolve(uiRoot, 'public-dict.tsx')
const template = resolve(uiRoot, 'public-dict.html')
const sources = [entry, template, resolve(uiRoot, 'public-dict.css'), resolve(uiRoot, 'host.ts')]

let cached: { revision: string; html: Promise<string> } | undefined

// 从源码启动时按需构建，并在界面源码修改后刷新。
export async function loadPublicDictHtml() {
  const stats = await Promise.all(sources.map((source) => stat(source)))
  const revision = stats.map(({ mtimeMs, size }) => `${mtimeMs}:${size}`).join(',')
  if (cached?.revision === revision) {
    return cached.html
  }

  const html = buildPublicDictHtml().catch((error: unknown) => {
    if (cached?.html === html) {
      cached = undefined
    }
    throw error
  })
  cached = { revision, html }
  return html
}

async function buildPublicDictHtml() {
  const { build } = await import('vite')
  const [html, output] = await Promise.all([
    readFile(template, 'utf8'),
    build({
      root: uiRoot,
      configFile: false,
      envDir: false,
      logLevel: 'warn',
      define: { 'process.env.NODE_ENV': JSON.stringify('production') },
      oxc: { jsx: { runtime: 'automatic', development: false } },
      build: {
        lib: { entry, name: 'VerlumaPublicDict', formats: ['iife'] },
        write: false,
      },
    }),
  ])
  const bundle = Array.isArray(output) ? output[0] : output
  const chunk = bundle && 'output' in bundle ? bundle.output[0] : undefined
  if (chunk?.type !== 'chunk' || !chunk.isEntry) {
    throw new Error('公开字典 MCP App 未生成入口脚本')
  }

  // 宿主收到一份 HTML 即可离线加载界面和脚本。
  const script = chunk.code.replaceAll(/<\/script/gi, '<\\/script')
  return html.replace('</body>', () => `<script>${script}</script></body>`)
}
