import { execFile } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'

import { createScreenTileRenderer } from '../src/index.ts'

const { values } = parseArgs({
  options: {
    url: { type: 'string' },
    offline: { type: 'boolean' },
    output: { type: 'string' },
    'expected-id': { type: 'string', default: '305419896' },
  },
})
if (values.url && values.offline) {
  throw new Error('--url 与 --offline 互斥')
}
const run = promisify(execFile)
const root = fileURLToPath(new URL('../', import.meta.url))
const output = values.output ? resolve(values.output) : join(root, 'benchmark-output')
const id = Number(values['expected-id'])
// 固定公开测试向量，无需读取生产密钥。
const secret = 'verluma-public-screen-benchmark-v1'
const tiles = await createScreenTileRenderer(secret, true)(id)
await mkdir(output, { recursive: true })
await run('cargo', ['build', '--locked', '--release', '--bin', 'veilmark-trace'], { cwd: root })

const requireAdmin = createRequire(new URL('../../../apps/admin/package.json', import.meta.url))
const { chromium } = requireAdmin('playwright')
const defaultUrl = 'http://localhost:5173/example'
async function discoverPage() {
  if (values.offline || values.url) {
    return values.url
  }
  try {
    const response = await fetch(defaultUrl, { signal: AbortSignal.timeout(2000) })
    return response.ok ? defaultUrl : undefined
  } catch {
    return undefined
  }
}
const url = await discoverPage()
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chromium' })
const source = url ? '管理台 /example（E2E 数据桩）' : '离线表格及抽屉样本'
process.stderr.write(`截图来源：${source}\n`)

function offlinePage(theme) {
  const rows = Array.from(
    { length: 12 },
    (_, i) =>
      `<tr><td>status_${i + 1}</td><td>业务状态 ${i + 1}</td><td>已启用</td><td>${i}</td></tr>`,
  ).join('')
  return `<!doctype html><meta charset="utf-8"><style>
  *{box-sizing:border-box}body{margin:0;display:flex;font:15px system-ui;background:var(--bg);color:var(--fg);
  --bg:#fff;--card:#fff;--fg:#18181b;--edge:#e4e4e7}body.dark{--bg:#09090b;--card:#18181b;--fg:#fafafa;--edge:#3f3f46}
  nav,aside,table{background:var(--card);border:1px solid var(--edge)}nav,aside{padding:32px;width:220px;height:100vh}
  main{flex:1;padding:32px}table{width:100%;border-collapse:collapse}td,th{border-bottom:1px solid var(--edge);padding:12px;text-align:left}
  </style><body class="${theme}"><nav>Verluma<p>控制台</p>系统管理<p>字典管理</p></nav><main><h1>CRUD 样板页</h1><p>搜索字典</p>
  <table><thead><tr><th>编码</th><th>名称</th><th>状态</th><th>排序</th></tr></thead><tbody>${rows}</tbody></table></main>
  <aside><h2>字典详情</h2><p>通用状态</p><p>已启用</p></aside></body>`
}

async function capture(theme) {
  const page = await browser.newPage({
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    colorScheme: theme,
    locale: 'zh-CN',
  })
  try {
    if (url) {
      if (process.env.E2E_BASE_URL) {
        throw new Error('此基准使用 E2E 数据桩，请先取消 E2E_BASE_URL')
      }
      const { installMockApi } = await import('../../../apps/admin/e2e/fixtures/mock-api.ts')
      await installMockApi(page)
      await page.route('**/api/rpc/admin/watermarks/issue', (route) =>
        route.fulfill({
          json: {
            json: {
              traceCode: 'WM-23456789',
              payloadId: id,
              blindTile: null,
              issuedAt: Temporal.Instant.fromEpochMilliseconds(0).toString(),
            },
          },
        }),
      )
      await page.addInitScript((mode) => localStorage.setItem('vite-ui-theme', mode), theme)
      await page.goto(url)
      await page.locator('table').getByText('record_status', { exact: true }).waitFor()
      await page.waitForFunction(
        (mode) => document.documentElement.classList.contains('dark') === (mode === 'dark'),
        theme,
      )
    } else {
      await page.setContent(offlinePage(theme))
    }
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: join(output, `clean-${theme}.png`), animations: 'disabled' })
    await page.evaluate(
      async ({ dataUrl, mode, tilePx }) => {
        const tile = new Image()
        tile.src = dataUrl
        await tile.decode()
        const overlay = document.createElement('div')
        Object.assign(overlay.style, {
          position: 'fixed',
          inset: '0',
          zIndex: '2147483647',
          pointerEvents: 'none',
          backgroundImage: `url("${dataUrl}")`,
          backgroundRepeat: 'repeat',
          backgroundSize: `${tilePx}px ${tilePx}px`,
          mixBlendMode: mode === 'dark' ? 'screen' : 'multiply',
        })
        document.body.append(overlay)
      },
      {
        dataUrl: theme === 'dark' ? tiles.darkPngDataUrl : tiles.lightPngDataUrl,
        mode: theme,
        tilePx: tiles.tilePx,
      },
    )
    await page.screenshot({ path: join(output, `${theme}.png`), animations: 'disabled' })
  } finally {
    await page.close()
  }
}
try {
  await capture('light')
  await capture('dark')
} finally {
  await browser.close()
}

const args = ['bench', '--format', 'json', '--expected-id', String(id)]
for (const name of ['light', 'dark', 'clean-light', 'clean-dark']) {
  args.push(`--${name}`, join(output, `${name}.png`))
}
let stdout
try {
  const result = await run(join(root, 'target/release/veilmark-trace'), args, {
    env: { ...process.env, WATERMARK_BLIND_SECRET: secret },
  })
  stdout = result.stdout
} catch (error) {
  if (error.code !== 2) {
    throw error
  }
  stdout = error.stdout
}
const report = JSON.parse(stdout)
report.source = source
report.browser = browser.version()
report.viewport = [1440, 900]
report.deviceScaleFactor = 1
const md = [
  '# 截图基准实测',
  '',
  `来源为${source}，Chromium ${report.browser}，1440×900，DPR 1。预期载荷为 ${id}。`,
  '',
  '|主题|条件|通道|载荷 ID|置信值|门禁|',
  '|---|---|---|---:|---:|---|',
  ...report.rows.map(
    ({ theme, attack, detection, pass }) =>
      `|${theme}|${attack}|${detection?.channel ?? '未检出'}|${detection?.payloadId ?? '—'}|${detection?.confidence.toFixed(3) ?? '—'}|${pass ? '通过' : '失败'}|`,
  ),
  '',
  `无水印截图按通道计算的误报率为 ${report.falsePositives}/${report.cleanChannelTests}（${100 * report.falsePositiveRate}%）。`,
  '',
  `整体门禁${report.pass ? '通过' : '失败'}。`,
  '',
].join('\n')
await writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n')
await writeFile(join(output, 'report.md'), md)
process.stdout.write(md)
process.exitCode = report.pass ? 0 : 2
