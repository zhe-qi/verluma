import process from 'node:process'

import { CONTRACT_SCOPES, MCP_CONTRACT_SCOPES, OPENAPI_CONTRACT_SCOPES } from '@verluma/contract'

const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'
const CYAN = '\x1b[36m'
const GREEN = '\x1b[32m'
const YELLOW = '\x1b[33m'

export interface StartupBannerInfo {
  readonly env: string
  readonly role: string
  readonly listenUrl: string
  readonly docsEnabled: boolean
  readonly startupMs?: number
  readonly hatchet: {
    readonly provider: 'stub' | 'real'
    readonly dashboardUrl?: string
  }
}

export interface StartupBannerOptions {
  /** 强制开关颜色与 OSC 8 超链接；缺省按 TTY / NO_COLOR / TERM 自动探测 */
  readonly color?: boolean
  /** 分隔线宽度上限；缺省读取 `process.stdout.columns`，兜底 60 */
  readonly columns?: number
}

function detectColor(): boolean {
  return (
    process.stdout.isTTY === true &&
    process.env.NO_COLOR === undefined &&
    process.env.TERM !== 'dumb'
  )
}

function resolveRuleWidth(columns: number | undefined): number {
  const width = columns ?? (process.stdout.isTTY ? process.stdout.columns : 60)
  return Math.min(Math.max(width, 20), 72)
}

/**
 * `pnpm dev` 启动总览卡片：单列 key/value、分隔线、可选 ANSI 色彩与 OSC 8 可点击链接。
 * 仅 TTY 上色，CI / 管道 / 单测自动退化为纯文本；RPC / OpenAPI / MCP 路径从契约作用域动态派生。
 */
export function formatStartupBanner(
  info: StartupBannerInfo,
  options: StartupBannerOptions = {},
): string {
  const color = options.color ?? detectColor()
  const paint = (code: string, text: string): string => (color ? `${code}${text}${RESET}` : text)
  const dim = (text: string): string => paint(DIM, text)
  const href = (url: string, text: string): string =>
    color ? `\x1b]8;;${url}\x1b\\${paint(CYAN, text)}\x1b]8;;\x1b\\` : text

  const base = info.listenUrl.replace(/\/$/, '')
  const absolute = (path: string): string => `${base}${path}`
  const separator = dim(' · ')

  const rows: readonly (readonly [string, string])[] = [
    ['base', href(base, base)],
    [
      'http',
      `${href(absolute('/healthz'), '/healthz')}${separator}${href(absolute('/readyz'), '/readyz')}`,
    ],
    ['auth', '/api/auth/*'],
    ['rpc', `/api/rpc/{${CONTRACT_SCOPES.join(',')}}/*`],
    ...(OPENAPI_CONTRACT_SCOPES.length > 0
      ? [['openapi', `/api/v1/{${OPENAPI_CONTRACT_SCOPES.join(',')}}/*`] as const]
      : []),
    ...(MCP_CONTRACT_SCOPES.length > 0
      ? [['mcp', href(absolute('/api/mcp'), '/api/mcp')] as const]
      : []),
    ...(info.docsEnabled
      ? [
          [
            'docs',
            `${href(absolute('/doc'), '/doc')}${separator}${href(absolute('/spec.json'), '/spec.json')}`,
          ] as const,
        ]
      : []),
    [
      'hatchet',
      info.hatchet.provider === 'stub'
        ? dim('stub · 仅记录派发，任务不会自动执行')
        : info.hatchet.dashboardUrl !== undefined && info.hatchet.dashboardUrl.length > 0
          ? `${paint(GREEN, 'real')}${separator}${href(info.hatchet.dashboardUrl, info.hatchet.dashboardUrl)}`
          : `${paint(GREEN, 'real')}${dim(' · 控制台地址未配置')}`,
    ],
  ]

  const envBadge = paint(info.env === 'production' ? YELLOW : GREEN, info.env)
  const footer = [
    paint(GREEN, info.startupMs !== undefined ? `ready in ${info.startupMs} ms` : 'ready'),
    dim(`APP_ROLE=${info.role}`),
    dim(`node ${process.version}`),
    dim(`pid ${process.pid}`),
  ].join(separator)

  return [
    '',
    `  ${paint(BOLD, 'Verluma API')}${dim('  ·  ')}${envBadge}`,
    `  ${dim('─'.repeat(resolveRuleWidth(options.columns)))}`,
    ...rows.map(([label, value]) => `  ${dim(label.padEnd(10))}${value}`),
    '',
    `  ${footer}`,
    '',
  ].join('\n')
}
